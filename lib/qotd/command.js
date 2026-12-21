// ---------------------------------------------------------------------------
// /qotd: question sets for Question of the Day and Would You Rather (owner only)
// ---------------------------------------------------------------------------
//
// Every subcommand acts on the server it is run in. Every reply is ephemeral and pings
// nobody. Replacing a set's items and deleting a set both need a Confirm button, routed
// through handleInteractionCreate like /purge's, which re-checks the owner on every press.

const crypto = require('node:crypto');
const {
    ActionRowBuilder,
    ApplicationCommandOptionType,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    PermissionFlagsBits
} = require('discord.js');
const { LOG_COLORS, QOTD_CONFIRM_TIMEOUT_MS } = require('../config');
const { sendStaffLog } = require('../staff-log');
const { guildLabel } = require('../utils');
const activity = require('../activity');
const setsLib = require('./sets');
const store = require('./store');
const copy = require('./copy');
const qotd = require('./index');

const NO_PINGS = { parse: [] };
const CUSTOM_ID_PREFIX = 'qotd';
const DOWNLOAD_TIMEOUT_MS = 15 * 1000;
const REJECTIONS_SHOWN = 15;
const EXPORT_FILES_PER_MESSAGE = 10;

const TYPE_CHOICES = [
    { name: 'Question of the Day', value: 'qotd' },
    { name: 'Would You Rather', value: 'wyr' }
];

const nameOption = (description, required = true) => ({
    name: 'name',
    description,
    type: ApplicationCommandOptionType.String,
    required,
    autocomplete: true,
    max_length: setsLib.LIMITS.setName
});

const typeOption = {
    name: 'type',
    description: 'Question of the Day or Would You Rather',
    type: ApplicationCommandOptionType.String,
    required: true,
    choices: TYPE_CHOICES
};

const windowOptions = [
    {
        name: 'window_start',
        description: 'Seasonal window start, month-day like 12-01 (Eastern date)',
        type: ApplicationCommandOptionType.String,
        required: false
    },
    {
        name: 'window_end',
        description: 'Seasonal window end, month-day like 12-26 (inclusive)',
        type: ApplicationCommandOptionType.String,
        required: false
    }
];

const QOTD_COMMAND = {
    name: 'qotd',
    description: 'Question of the Day and Would You Rather sets (owner only)',
    defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
    options: [
        {
            name: 'upload',
            description: 'Add a CSV or JSON file of questions to a set, creating it if needed',
            type: ApplicationCommandOptionType.Subcommand,
            options: [
                {
                    name: 'file',
                    description: '.csv (header text,tag or a,b,tag) or .json, up to 1 MB',
                    type: ApplicationCommandOptionType.Attachment,
                    required: true
                },
                nameOption('The set to add to or create'),
                typeOption,
                {
                    name: 'mode',
                    description: 'add (default) merges into the set; replace swaps out every item, after a Confirm',
                    type: ApplicationCommandOptionType.String,
                    required: false,
                    choices: [
                        { name: 'add', value: 'add' },
                        { name: 'replace', value: 'replace' }
                    ]
                },
                ...windowOptions
            ]
        },
        {
            name: 'sets',
            description: 'List this server\'s sets',
            type: ApplicationCommandOptionType.Subcommand
        },
        {
            name: 'toggle',
            description: 'Enable or disable a set',
            type: ApplicationCommandOptionType.Subcommand,
            options: [nameOption('The set to enable or disable')]
        },
        {
            name: 'window',
            description: 'Set a set\'s seasonal window, or leave both dates blank to make it a base set',
            type: ApplicationCommandOptionType.Subcommand,
            options: [nameOption('The set to change'), ...windowOptions]
        },
        {
            name: 'delete',
            description: 'Delete a set, after a Confirm',
            type: ApplicationCommandOptionType.Subcommand,
            options: [nameOption('The set to delete')]
        },
        {
            name: 'preview',
            description: 'Which sets are active today and a sample post. Uses nothing up',
            type: ApplicationCommandOptionType.Subcommand,
            options: [typeOption]
        },
        {
            name: 'post-now',
            description: 'Post the next one now and mark today\'s slot handled',
            type: ApplicationCommandOptionType.Subcommand,
            options: [typeOption]
        },
        {
            name: 'export',
            description: 'Download a set, or every set, as JSON that /qotd upload takes back',
            type: ApplicationCommandOptionType.Subcommand,
            options: [nameOption('The set to export (default: every set)', false)]
        }
    ]
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ephemeral(content, extra = {}) {
    return { content: String(content).slice(0, 1900), flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS, ...extra };
}

function edit(content, extra = {}) {
    return { content: String(content).slice(0, 1900), allowedMentions: NO_PINGS, ...extra };
}

function typeLabel(type) {
    return copy.TYPE_LABELS[type] || type;
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function itemSummary(type, item) {
    const text = type === 'wyr' ? `${item.a} / ${item.b}` : item.text;
    const short = text.length > 140 ? `${text.slice(0, 139)}…` : text;
    return `• ${short}${item.tag ? ` _(${item.tag})_` : ''}`;
}

async function downloadAttachment(attachment) {
    const response = await fetch(attachment.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`the download failed with HTTP ${response.status}`);

    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > setsLib.LIMITS.uploadBytes) throw new Error('the file is over 1 MB');

    return text;
}

// The upload's rejected rows and warnings, for the reply and the staff log.
function parseReport(parsed) {
    const lines = [];

    if (parsed.rejected.length > 0) {
        lines.push(`**Rejected (${parsed.rejected.length}):**`);
        for (const { label, reason } of parsed.rejected.slice(0, REJECTIONS_SHOWN)) lines.push(`• ${label}: ${reason}`);
        if (parsed.rejected.length > REJECTIONS_SHOWN) lines.push(`• …and ${parsed.rejected.length - REJECTIONS_SHOWN} more`);
    }

    if (parsed.duplicates.length > 0) {
        lines.push(`**Repeated inside the file (${parsed.duplicates.length}):** ${parsed.duplicates.slice(0, 10).join(', ')}${parsed.duplicates.length > 10 ? ', …' : ''}`);
    }

    if (parsed.warnings.length > 0) {
        lines.push(`**Accepted, but has a link (${parsed.warnings.length}):** ${parsed.warnings.slice(0, 10).join(', ')}${parsed.warnings.length > 10 ? ', …' : ''}`);
    }

    return lines;
}

function guildSetsOrReply(guildId) {
    try {
        return { sets: qotd.loadGuildSets(guildId) };
    } catch (error) {
        return { error: `❌ The question sets file could not be read, so nothing was changed: ${error.message}\nFix or move \`${store.SETS_PATH}\` on the server, then try again.` };
    }
}

// ---------------------------------------------------------------------------
// Confirm buttons
// ---------------------------------------------------------------------------

const pending = new Map();

function confirmRow(token, label, disabled) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:confirm:${token}`)
            .setLabel(label)
            .setStyle(ButtonStyle.Danger)
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:cancel:${token}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disabled)
    );
}

function askToConfirm(interaction, body, label, action) {
    const token = crypto.randomBytes(8).toString('hex');

    const expiryTimer = setTimeout(() => {
        const entry = pending.get(token);
        if (!entry || entry.consumed) return;
        pending.delete(token);
        entry.interaction.editReply(edit('⌛ That expired. Nothing was changed.', { components: [confirmRow(token, label, true)] })).catch(() => {});
    }, QOTD_CONFIRM_TIMEOUT_MS);
    expiryTimer.unref?.();

    pending.set(token, { ...action, label, invokerId: interaction.user.id, interaction, expiryTimer, consumed: false });

    return interaction.editReply(edit(
        `${body}\n\n_This expires in ${Math.round(QOTD_CONFIRM_TIMEOUT_MS / 60000)} minutes._`,
        { components: [confirmRow(token, label, false)] }
    ));
}

function isQotdButton(customId) {
    return typeof customId === 'string' && customId.startsWith(`${CUSTOM_ID_PREFIX}:`);
}

async function handleQotdButton(interaction) {
    const [, action, token] = interaction.customId.split(':');
    const entry = pending.get(token);

    if (!entry) {
        return interaction.reply(ephemeral('⌛ That is no longer valid. Nothing was changed.'));
    }

    if (!activity.isActivityOwner(interaction.user.id) || interaction.user.id !== entry.invokerId) {
        await activity.logUnauthorizedAttempt(interaction);
        return interaction.reply(ephemeral('❌ Only the person who ran the command can confirm it.'));
    }

    // Consumed before any await, so a double press cannot apply it twice.
    if (entry.consumed) return interaction.reply(ephemeral('⏳ That button has already been used.'));

    entry.consumed = true;
    clearTimeout(entry.expiryTimer);
    pending.delete(token);

    const disabled = [confirmRow(token, entry.label, true)];

    if (action !== 'confirm') {
        return interaction.update(edit('✋ Cancelled. Nothing was changed.', { components: disabled }));
    }

    let message;

    try {
        message = entry.kind === 'delete' ? applyDelete(entry) : applyReplace(entry);
    } catch (error) {
        return interaction.update(edit(`❌ Nothing was changed: ${error.message}`, { components: disabled }));
    }

    await interaction.update(edit(message, { components: disabled }));

    await sendStaffLog(entry.guildId, {
        color: LOG_COLORS.qotd,
        title: entry.kind === 'delete' ? '🗑️ Question Set Deleted' : '♻️ Question Set Replaced',
        description: `${message}\nBy <@${interaction.user.id}>.`
    });
}

function applyDelete(entry) {
    store.updateSets(entry.guildId, sets => {
        if (!sets[entry.setId]) throw new Error(`the set "${entry.setName}" no longer exists`);
        delete sets[entry.setId];
    });
    store.forgetBag(entry.guildId, entry.setId);
    store.flush();

    return `🗑️ Deleted the ${typeLabel(entry.type)} set **${entry.setName}** in ${guildLabel(entry.guildId)}.`;
}

function applyReplace(entry) {
    const set = store.updateSets(entry.guildId, sets => {
        const target = sets[entry.setId];
        if (!target) throw new Error(`the set "${entry.setName}" no longer exists`);
        target.items = entry.items;
        if (entry.window !== undefined) target.window = entry.window;
        return target;
    });

    return `♻️ Replaced every item in the ${typeLabel(entry.type)} set **${set.name}** in ${guildLabel(entry.guildId)}: it now has ${plural(set.items.length, 'item')}. Questions that were already in it keep their place in the rotation.`;
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function handleUpload(interaction, guildId) {
    const attachment = interaction.options.getAttachment('file', true);
    const name = setsLib.normalizeText(interaction.options.getString('name', true));
    const type = interaction.options.getString('type', true);
    const mode = interaction.options.getString('mode') || 'add';

    if (!name) return interaction.editReply(edit('❌ The set needs a name.'));
    if (name.length > setsLib.LIMITS.setName) return interaction.editReply(edit(`❌ Set names are at most ${setsLib.LIMITS.setName} characters.`));

    // undefined keeps an existing set's window as it is.
    let window;
    const windowStart = interaction.options.getString('window_start');
    const windowEnd = interaction.options.getString('window_end');

    if (windowStart || windowEnd) {
        try {
            window = setsLib.parseWindow(windowStart, windowEnd);
        } catch (error) {
            return interaction.editReply(edit(`❌ ${error.message}.`));
        }
    }

    if (attachment.size > setsLib.LIMITS.uploadBytes) return interaction.editReply(edit('❌ The file is over 1 MB.'));

    let parsed;

    try {
        const text = await downloadAttachment(attachment);
        parsed = setsLib.parseUpload({ filename: attachment.name, text, type });
    } catch (error) {
        return interaction.editReply(edit(`❌ Nothing was uploaded: ${error.message}.`));
    }

    const { sets, error } = guildSetsOrReply(guildId);
    if (error) return interaction.editReply(edit(error));

    const found = setsLib.findSet(sets, name);

    if (found && found[1].type !== type) {
        return interaction.editReply(edit(`❌ **${found[1].name}** is a ${typeLabel(found[1].type)} set, not ${typeLabel(type)}. Pick another name or the matching type.`));
    }

    const report = parseReport(parsed);
    const sample = parsed.items.slice(0, 3).map(item => itemSummary(type, item));

    if (parsed.items.length === 0) {
        return interaction.editReply(edit([`❌ No usable items in **${attachment.name}**, so nothing was changed.`, ...report].join('\n')));
    }

    if (parsed.items.length > setsLib.LIMITS.itemsPerSet) {
        return interaction.editReply(edit(`❌ The file has ${parsed.items.length} items; a set holds at most ${setsLib.LIMITS.itemsPerSet}. Nothing was changed.`));
    }

    if (mode === 'replace' && found) {
        const [setId, set] = found;
        const kept = setsLib.mergeItems(type, [], parsed.items);
        const before = new Set(set.items.map(item => item.id));
        const staying = kept.items.filter(item => before.has(item.id)).length;

        return askToConfirm(interaction, [
            `♻️ **Replace every item in ${set.name}?** It has ${plural(set.items.length, 'item')} now and would have ${plural(kept.items.length, 'item')} from **${attachment.name}**.`,
            `${staying} of them are already in the set, ${set.items.length - staying} current item(s) would be removed.`,
            ...(window !== undefined ? [`Window: ${setsLib.describeWindow(window)}`] : []),
            ...report,
            '',
            '**First items:**',
            ...sample
        ].join('\n'), `Replace ${plural(kept.items.length, 'item')}`, {
            kind: 'replace', guildId, setId, setName: set.name, type, items: kept.items, window
        });
    }

    let result;

    try {
        result = store.updateSets(guildId, current => {
            const existing = setsLib.findSet(current, name);

            if (!existing) {
                const setId = setsLib.newSetId(name, Object.keys(current));
                current[setId] = { name, type, enabled: true, window: window ?? null, items: parsed.items };
                return { created: true, setId, set: current[setId], added: parsed.items.length, duplicates: 0 };
            }

            const [setId, set] = existing;
            const merged = setsLib.mergeItems(type, set.items, parsed.items);
            if (merged.items.length > setsLib.LIMITS.itemsPerSet) {
                throw new Error(`the set would have ${merged.items.length} items, over the ${setsLib.LIMITS.itemsPerSet} limit`);
            }

            set.items = merged.items;
            if (window !== undefined) set.window = window;
            return { created: false, setId, set, added: merged.added, duplicates: merged.duplicates };
        });
    } catch (caught) {
        return interaction.editReply(edit(`❌ Nothing was changed: ${caught.message}.`));
    }

    const { set } = result;
    const headline = result.created
        ? `✅ Created the ${typeLabel(type)} set **${set.name}** with ${plural(result.added, 'item')}.`
        : `✅ Added ${plural(result.added, 'item')} to **${set.name}**, which now has ${set.items.length}.`;

    const lines = [
        headline,
        `${plural(parsed.rejected.length, 'row')} rejected, ${result.duplicates + parsed.duplicates.length} duplicate(s) skipped. Window: ${setsLib.describeWindow(set.window)}.`,
        ...(mode === 'replace' ? ['_There was no set by that name to replace, so it was created._'] : []),
        ...report,
        '',
        '**First items in the file:**',
        ...sample
    ];

    await interaction.editReply(edit(lines.join('\n')));

    await sendStaffLog(guildId, {
        color: LOG_COLORS.qotd,
        title: '📥 Questions Uploaded',
        description: `${headline}\nIn ${guildLabel(guildId)}, by <@${interaction.user.id}>, from \`${attachment.name}\`.`,
        fields: [
            { name: 'Rejected', value: `${parsed.rejected.length}`, inline: true },
            { name: 'Duplicates', value: `${result.duplicates + parsed.duplicates.length}`, inline: true },
            { name: 'Window', value: setsLib.describeWindow(set.window), inline: true }
        ]
    });
}

async function handleSetsList(interaction, guildId) {
    const { sets, error } = guildSetsOrReply(guildId);
    if (error) return interaction.editReply(edit(error));

    const entries = Object.entries(sets);
    if (entries.length === 0) return interaction.editReply(edit('No sets yet. Add one with `/qotd upload`.'));

    const today = qotd.todayKey(Date.now());
    const bags = store.guildState(guildId).bags;
    const lines = [`**Question sets in ${guildLabel(guildId)}** (today is ${today} Eastern)`, ''];

    for (const type of setsLib.TYPES) {
        const ofType = entries.filter(([, set]) => set.type === type);
        if (ofType.length === 0) continue;

        lines.push(`__${typeLabel(type)}__`);
        for (const [setId, set] of ofType) {
            const status = setsLib.setStatus(set, bags[setId], today);
            const window = set.window
                ? `window ${set.window.start} to ${set.window.end} (${status.active ? 'open today' : 'closed today'})`
                : 'base';
            lines.push(`${set.enabled === false ? '⏸️' : '✅'} **${set.name}**: ${set.items.length} items, ${status.remaining} left in the bag, ${window}`);
        }
        lines.push('');
    }

    return interaction.editReply(edit(lines.join('\n')));
}

async function resolveNamedSet(interaction, guildId) {
    const { sets, error } = guildSetsOrReply(guildId);
    if (error) {
        await interaction.editReply(edit(error));
        return null;
    }

    const name = interaction.options.getString('name', true);
    const found = setsLib.findSet(sets, name);

    if (!found) {
        await interaction.editReply(edit(`❌ No set called **${setsLib.normalizeText(name)}** in this server. \`/qotd sets\` lists them.`));
        return null;
    }

    return found;
}

async function handleToggle(interaction, guildId) {
    const found = await resolveNamedSet(interaction, guildId);
    if (!found) return;

    const set = store.updateSets(guildId, sets => {
        const target = sets[found[0]];
        target.enabled = target.enabled === false;
        return target;
    });

    return interaction.editReply(edit(`${set.enabled ? '✅ Enabled' : '⏸️ Disabled'} **${set.name}**.`));
}

async function handleWindow(interaction, guildId) {
    const found = await resolveNamedSet(interaction, guildId);
    if (!found) return;

    let window;

    try {
        window = setsLib.parseWindow(interaction.options.getString('window_start'), interaction.options.getString('window_end'));
    } catch (error) {
        return interaction.editReply(edit(`❌ ${error.message}.`));
    }

    const set = store.updateSets(guildId, sets => {
        sets[found[0]].window = window;
        return sets[found[0]];
    });

    return interaction.editReply(edit(window
        ? `🗓️ **${set.name}** is now seasonal, ${setsLib.describeWindow(window)} (Eastern dates, inclusive).`
        : `🗓️ **${set.name}** is now a base set, with no window.`));
}

async function handleDelete(interaction, guildId) {
    const found = await resolveNamedSet(interaction, guildId);
    if (!found) return;

    const [setId, set] = found;

    return askToConfirm(interaction,
        `🗑️ **Delete the ${typeLabel(set.type)} set ${set.name}?** Its ${plural(set.items.length, 'item')} go with it. \`/qotd export\` first if you may want them back.`,
        'Delete set',
        { kind: 'delete', guildId, setId, setName: set.name, type: set.type });
}

async function handlePreview(interaction, guildId) {
    const type = interaction.options.getString('type', true);
    const { sets, error } = guildSetsOrReply(guildId);
    if (error) return interaction.editReply(edit(error));

    const today = qotd.todayKey(Date.now());
    const bags = store.guildState(guildId).bags;
    const ofType = Object.entries(sets).filter(([, set]) => set.type === type && set.enabled !== false);
    const open = ofType.filter(([, set]) => set.window && setsLib.windowContains(set.window, today.slice(5)));
    const openWithItems = open.filter(([setId, set]) => setsLib.setStatus(set, bags[setId], today).remaining > 0);

    const lines = [
        `**${typeLabel(type)} preview for ${guildLabel(guildId)}**, ${today} Eastern, posts at ${qotd.slotLabel(type)}`,
        open.length > 0
            ? `Seasonal sets open today: ${open.map(([, set]) => `**${set.name}**`).join(', ')}${openWithItems.length === 0 ? ' (all used up, so base sets fill in)' : ''}`
            : 'No seasonal set is open today, so base sets are used.',
        `Enabled ${typeLabel(type)} sets: ${ofType.length}`
    ];

    const picked = qotd.sampleDraw(guildId, type, Date.now(), sets);

    if (!picked) {
        lines.push('', 'Nothing would be posted: there is no enabled set with questions.');
        return interaction.editReply(edit(lines.join('\n')));
    }

    lines.push('', `A sample from **${picked.set.name}**${picked.item.tag ? `, tag ${picked.item.tag}` : ''}. Nothing was used up; the real draw is random.`);

    return interaction.editReply(edit(lines.join('\n'), { embeds: qotd.buildPost(type, picked).embeds }));
}

async function handlePostNow(interaction, guildId) {
    const type = interaction.options.getString('type', true);
    const nowMs = Date.now();
    const before = store.guildState(guildId).handled[type];
    const alreadyPosted = before?.dateKey === qotd.todayKey(nowMs) && before.result === 'posted';

    const outcome = await qotd.postDraw(guildId, type, nowMs, { manual: true });

    if (outcome.status !== 'posted') {
        const reasons = {
            'no-content': `there is no enabled ${typeLabel(type)} set with questions`,
            'sets-unreadable': `the question sets file could not be read (${outcome.error?.message})`,
            'no-guild': 'the server could not be reached',
            'channel-missing': `the channel \`${outcome.channelId}\` is missing or not a text channel`,
            'no-permission': `the bot is missing ${outcome.missing?.join(', ')} in <#${outcome.channel?.id}>`,
            'post-failed': `the send failed (${outcome.error?.message})`
        };
        return interaction.editReply(edit(`❌ Nothing was posted: ${reasons[outcome.status] || outcome.status}.`));
    }

    await qotd.reportPosted(guildId, type, outcome, nowMs);

    await sendStaffLog(guildId, {
        color: LOG_COLORS.qotd,
        title: `${type === 'wyr' ? '🤔' : '☀️'} ${typeLabel(type)} Posted By Hand`,
        description: `Posted in <#${outcome.channel.id}> with \`/qotd post-now\` by <@${interaction.user.id}>. Today's scheduled ${typeLabel(type)} will not post again.`,
        fields: qotd.drawFields(type, outcome.picked)
    });

    const notes = [];
    if (alreadyPosted) notes.push('Today\'s slot had already posted, so this was an extra one.');
    if (!qotd.isQotdEnabled()) notes.push('QOTD_ENABLED is off, so the schedule is still only rehearsing.');
    if (outcome.missingForReactions.length > 0 || outcome.reactionErrors.length > 0) notes.push('⚠️ The 🅰️ and 🅱️ reactions could not all be added; see the staff log.');

    return interaction.editReply(edit([
        `✅ Posted the ${typeLabel(type)} in <#${outcome.channel.id}> from **${outcome.picked.set.name}**. Today's slot is marked handled.`,
        ...notes
    ].join('\n')));
}

function exportFile(setId, set) {
    const body = {
        name: set.name,
        type: set.type,
        enabled: set.enabled !== false,
        window: set.window || null,
        items: set.items.map(item => setsLib.exportItem(set.type, item))
    };

    return new AttachmentBuilder(Buffer.from(`${JSON.stringify(body, null, 2)}\n`, 'utf8'), { name: `${setId}.${set.type}.json` });
}

async function handleExport(interaction, guildId) {
    const { sets, error } = guildSetsOrReply(guildId);
    if (error) return interaction.editReply(edit(error));

    const name = interaction.options.getString('name');
    let entries;

    if (name) {
        const found = setsLib.findSet(sets, name);
        if (!found) return interaction.editReply(edit(`❌ No set called **${setsLib.normalizeText(name)}** in this server.`));
        entries = [found];
    } else {
        entries = Object.entries(sets);
        if (entries.length === 0) return interaction.editReply(edit('No sets to export.'));
    }

    const howToRestore = entries
        .map(([, set]) => `• **${set.name}**: \`/qotd upload\` with name \`${set.name}\`, type \`${set.type}\`${set.window ? `, window_start \`${set.window.start}\`, window_end \`${set.window.end}\`` : ''}`)
        .join('\n');

    const batches = [];
    for (let i = 0; i < entries.length; i += EXPORT_FILES_PER_MESSAGE) batches.push(entries.slice(i, i + EXPORT_FILES_PER_MESSAGE));

    await interaction.editReply(edit(
        `📦 ${plural(entries.length, 'set')} from ${guildLabel(guildId)}. To restore one:\n${howToRestore}`,
        { files: batches[0].map(([setId, set]) => exportFile(setId, set)) }
    ));

    for (const batch of batches.slice(1)) {
        await interaction.followUp(ephemeral('📦 More sets:', { files: batch.map(([setId, set]) => exportFile(setId, set)) }));
    }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

const HANDLERS = {
    upload: handleUpload,
    sets: handleSetsList,
    toggle: handleToggle,
    window: handleWindow,
    delete: handleDelete,
    preview: handlePreview,
    'post-now': handlePostNow,
    export: handleExport
};

async function handleQotdCommand(interaction) {
    if (!activity.isActivityOwner(interaction.user.id)) {
        await activity.logUnauthorizedAttempt(interaction);
        return interaction.reply(ephemeral('❌ You do not have permission to use /qotd.'));
    }

    const guildId = interaction.guildId;

    if (!qotd.qotdConfigFor(guildId)) {
        return interaction.reply(ephemeral('❌ Question of the Day is not configured for this server.'));
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const handler = HANDLERS[interaction.options.getSubcommand()];
    if (!handler) return interaction.editReply(edit('❌ Unknown subcommand.'));

    try {
        return await handler(interaction, guildId);
    } catch (error) {
        console.error('QOTD: /qotd failed:', error);
        return interaction.editReply(edit(`❌ Something went wrong: ${error.message}`)).catch(() => {});
    }
}

async function handleQotdAutocomplete(interaction) {
    if (!activity.isActivityOwner(interaction.user.id) || !qotd.qotdConfigFor(interaction.guildId)) {
        return interaction.respond([]);
    }

    let sets;

    try {
        sets = qotd.loadGuildSets(interaction.guildId);
    } catch (error) {
        return interaction.respond([]);
    }

    const typed = setsLib.normalizeText(interaction.options.getFocused()).toLowerCase();
    let type = null;

    try {
        type = interaction.options.getString('type');
    } catch (error) {
        type = null;
    }

    const choices = Object.values(sets)
        .filter(set => !type || set.type === type)
        .filter(set => !typed || set.name.toLowerCase().includes(typed))
        .slice(0, 25)
        .map(set => ({
            name: `${set.name} (${set.type}, ${set.items.length} items${set.window ? ', seasonal' : ''})`.slice(0, 100),
            value: set.name
        }));

    return interaction.respond(choices);
}

module.exports = {
    QOTD_COMMAND,
    handleQotdCommand,
    handleQotdAutocomplete,
    handleQotdButton,
    isQotdButton,
    // Testing seams.
    _pending: pending,
};
