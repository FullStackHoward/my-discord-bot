// ---------------------------------------------------------------------------
// /radar-dm-games, and the review card and panel components
// ---------------------------------------------------------------------------
//
// Owner only, through the same VICER_ADMIN check /radar-games and /purge use. A top-level
// command of its own rather than more subcommands on /radar-games, because that one is
// registered only where the weekly digest runs and is about digest grouping; this one is
// registered wherever Radar is.

const { ApplicationCommandOptionType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const activity = require('../../activity');
const { escapeName } = require('../dm-plan');
const dmGames = require('./index');

const { store, panel } = dmGames;

const AUTOCOMPLETE_MAX = 25;
const LIST_MAX = 1900;

const statusChoices = [
    { name: 'Pending', value: 'pending' },
    { name: 'Allowed', value: 'allowed' },
    { name: 'Blocked', value: 'blocked' }
];

const gameOption = description => ({
    name: 'game',
    description,
    type: ApplicationCommandOptionType.String,
    required: true,
    autocomplete: true,
    max_length: 100
});

const statusOption = description => ({
    name: 'status',
    description,
    type: ApplicationCommandOptionType.String,
    required: false,
    choices: statusChoices
});

const RADAR_DM_GAMES_COMMAND = {
    name: 'radar-dm-games',
    description: 'Choose which games Vice Radar may DM about (owner only)',
    defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
    options: [
        {
            name: 'review',
            description: 'Allow or block games in bulk',
            type: ApplicationCommandOptionType.Subcommand,
            options: [statusOption('Which games to show (default: pending)')]
        },
        {
            name: 'allow',
            description: 'Let Vice Radar DM about a game',
            type: ApplicationCommandOptionType.Subcommand,
            options: [gameOption('The game, as Discord shows it. Any name works, even one nobody has played yet')]
        },
        {
            name: 'block',
            description: 'Stop Vice Radar DMing about a game',
            type: ApplicationCommandOptionType.Subcommand,
            options: [gameOption('The game, as Discord shows it')]
        },
        {
            name: 'reset',
            description: 'Return a game to undecided',
            type: ApplicationCommandOptionType.Subcommand,
            options: [gameOption('The game, as Discord shows it')]
        },
        {
            name: 'list',
            description: 'Show games as a plain list',
            type: ApplicationCommandOptionType.Subcommand,
            options: [statusOption('Which games to show (default: all)')]
        },
        {
            name: 'policy',
            description: 'What happens to games nobody has decided on yet',
            type: ApplicationCommandOptionType.Subcommand,
            options: [{
                name: 'mode',
                description: 'allowlist holds them (default); blocklist lets them DM',
                type: ApplicationCommandOptionType.String,
                required: true,
                choices: [
                    { name: 'allowlist: undecided games stay quiet', value: 'allowlist' },
                    { name: 'blocklist: undecided games send DMs', value: 'blocklist' }
                ]
            }]
        }
    ]
};

function ephemeral(content) {
    return { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
}

async function refuseStranger(interaction) {
    await interaction.reply(ephemeral('❌ This is owner only.'));
    console.warn(`Unauthorized ${interaction.commandName || interaction.customId} attempt by ${interaction.user.tag} (${interaction.user.id})`);
}

function radarIsOn(guildId) {
    // Required lazily: radar requires the registry, which this module wraps.
    return Boolean(require('../index').radarConfigFor(guildId));
}

const STATUS_WORDS = { allowed: 'allowed', blocked: 'blocked', pending: 'reset to undecided' };

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

async function handleRadarDmGamesCommand(interaction) {
    if (!activity.isActivityOwner(interaction.user.id)) return refuseStranger(interaction);

    const guildId = interaction.guildId;
    if (!guildId || !radarIsOn(guildId)) {
        return interaction.reply(ephemeral('Vice Radar is not configured for this server.'));
    }

    const action = interaction.options.getSubcommand();

    if (action === 'review') {
        const status = interaction.options.getString('status') || store.STATUS_PENDING;
        return interaction.reply({ ...renderPanel(guildId, status, 0), flags: MessageFlags.Ephemeral });
    }

    if (action === 'list') {
        const status = interaction.options.getString('status');
        const entries = store.listEntries(guildId, status);
        if (entries.length === 0) return interaction.reply(ephemeral('No games here yet.'));

        const lines = entries.map(entry =>
            `· **${escapeName(entry.label)}**: ${entry.status}, peak ${entry.peakConcurrent || 0}`);
        let text = lines.join('\n');
        if (text.length > LIST_MAX) text = `${text.slice(0, LIST_MAX)}\n…`;

        return interaction.reply(ephemeral(text));
    }

    if (action === 'policy') {
        const mode = interaction.options.getString('mode');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const { before, after, pending } = await dmGames.setPolicy(guildId, mode);
        const plural = pending === 1 ? 'game' : 'games';

        if (before === after) return interaction.editReply(`Policy is already **${after}**. Nothing changed.`);

        return interaction.editReply(after === 'blocklist'
            ? `Policy is now **blocklist**. ${pending} pending ${plural} will start sending DMs.`
            : `Policy is now **allowlist**. ${pending} pending ${plural} will stop sending DMs until you allow them.`);
    }

    if (action === 'allow' || action === 'block' || action === 'reset') {
        const name = String(interaction.options.getString('game') || '').trim();
        if (!name) return interaction.reply(ephemeral('Give me a game name.'));

        const status = action === 'allow' ? store.STATUS_ALLOWED
            : action === 'block' ? store.STATUS_BLOCKED
                : store.STATUS_PENDING;

        // Deferred: an Allow sends any held DMs for a live match before it returns.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const { entry, previous, note } = await dmGames.decide(guildId, name, status, interaction.user.id);
        const unchanged = previous === status ? ' (it already was)' : '';
        const seedWarning = status === store.STATUS_PENDING && store.isSeeded(name)
            ? '\nIt is in RADAR_DM_ALLOWED_GAMES, so the next restart allows it again. Block it to make it stick.'
            : '';

        return interaction.editReply(
            `**${escapeName(entry.label)}** is ${STATUS_WORDS[status]}${unchanged}.`
            + (note ? `\n${note}` : '')
            + seedWarning
        );
    }

    return interaction.reply(ephemeral('Unknown subcommand.'));
}

// The status a subcommand moves a game to. Games already there are left out of its
// suggestions, so allowing a new game does not mean scrolling past the allowed ones.
const TARGET_STATUS = {
    allow: store.STATUS_ALLOWED,
    block: store.STATUS_BLOCKED,
    reset: store.STATUS_PENDING
};

// Registry games matching what has been typed, pending ones first, then most played.
// Anything typed is still accepted on submit, so a game nobody has played yet can be
// allowed in advance, and a game hidden here can still be typed out in full.
async function handleRadarDmGamesAutocomplete(interaction) {
    if (!activity.isActivityOwner(interaction.user.id) || !interaction.guildId) return interaction.respond([]);

    const query = String(interaction.options.getFocused() || '').trim().toLowerCase();
    const target = TARGET_STATUS[interaction.options.getSubcommand(false)];
    const entries = store.listEntries(interaction.guildId)
        .filter(entry => entry.status !== target);
    const pendingFirst = [
        ...entries.filter(entry => entry.status === store.STATUS_PENDING),
        ...entries.filter(entry => entry.status !== store.STATUS_PENDING)
    ];

    const matches = pendingFirst
        .filter(entry => !query || String(entry.label).toLowerCase().includes(query))
        .slice(0, AUTOCOMPLETE_MAX)
        .map(entry => {
            const label = panel.optionLabel(entry.label);
            return { name: label, value: label };
        });

    return interaction.respond(matches);
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

function renderPanel(guildId, status, page, notice = null) {
    const safeStatus = store.STATUSES.includes(status) ? status : store.STATUS_PENDING;

    return panel.reviewPanel({
        entries: store.listEntries(guildId, safeStatus),
        status: safeStatus,
        page,
        policy: store.policyFor(guildId),
        notice
    });
}

async function handlePanelSelect(interaction, parsed) {
    const status = parsed.action === 'allow' ? store.STATUS_ALLOWED : store.STATUS_BLOCKED;

    // Acknowledged first: allowing a game with a live match sends its DMs, which can take
    // longer than the three seconds Discord allows.
    await interaction.deferUpdate();

    const labels = [];
    const notes = [];

    for (const id of interaction.values) {
        const result = await dmGames.decideById(interaction.guildId, id, status, interaction.user.id);
        if (!result) continue;

        labels.push(escapeName(result.entry.label));
        if (result.note) notes.push(`${escapeName(result.entry.label)}: ${result.note}`);
    }

    const notice = labels.length > 0
        ? `${status === store.STATUS_ALLOWED ? '✅ Allowed' : '⛔ Blocked'}: ${labels.join(', ')}${notes.length ? `\n${notes.join('\n')}` : ''}`
        : 'Those games were not found. They may have aged out.';

    return interaction.editReply(renderPanel(interaction.guildId, parsed.status, parsed.page, notice.slice(0, 600)));
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

async function handleCardButton(interaction, parsed) {
    const status = parsed.action === 'allow' ? store.STATUS_ALLOWED : store.STATUS_BLOCKED;
    const found = store.getEntryById(interaction.guildId, parsed.id);

    if (!found) {
        return interaction.reply(ephemeral('That game is no longer in the list. Use /radar-dm-games allow or block instead.'));
    }

    // The card is updated in place first, which also acknowledges the press, then the
    // decision runs. An Allow with a live match sends DMs, which can be slow.
    const now = Date.now();
    await interaction.update(panel.decidedCardPayload({
        embed: interaction.message?.embeds?.[0],
        id: found.entry.id,
        status,
        decidedBy: interaction.user.id,
        decidedAt: now,
        note: dmGames.isEnvBlocked(found.entry.label) && status === store.STATUS_ALLOWED
            ? 'It is also listed in RADAR_DM_IGNORED_GAMES, which wins: no DMs until it is removed from there.'
            : null
    }));

    await dmGames.decide(interaction.guildId, found.entry.label, status, interaction.user.id, { skipCardSync: true });
}

async function handleDmGameComponent(interaction) {
    const parsed = panel.parseCustomId(interaction.customId);

    if (!parsed) {
        return interaction.reply(ephemeral('That control is out of date. Run /radar-dm-games review again.'));
    }

    if (!activity.isActivityOwner(interaction.user.id)) return refuseStranger(interaction);

    if (parsed.kind === 'card' && interaction.isButton?.()) return handleCardButton(interaction, parsed);

    if (parsed.kind === 'panel-select' && interaction.isStringSelectMenu?.()) {
        return handlePanelSelect(interaction, parsed);
    }

    if (parsed.kind === 'panel-page') {
        return interaction.update(renderPanel(interaction.guildId, parsed.status, parsed.page));
    }

    return interaction.reply(ephemeral('That control is out of date. Run /radar-dm-games review again.'));
}

module.exports = {
    RADAR_DM_GAMES_COMMAND,
    handleRadarDmGamesCommand,
    handleRadarDmGamesAutocomplete,
    handleDmGameComponent,
    isDmGameComponent: panel.isDmGameComponent,
};
