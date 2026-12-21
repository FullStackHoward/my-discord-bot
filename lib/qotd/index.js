// ---------------------------------------------------------------------------
// Question of the Day and Would You Rather (Vice Gamers and Vice Creators)
// ---------------------------------------------------------------------------
//
// Two scheduled posts a day per server, in its main chat: a Question of the Day at
// 10:00 AM Eastern and a Would You Rather at 6:00 PM Eastern, by the clock all year.
// Questions come from sets Howard uploads per server with /qotd (lib/qotd/command.js);
// seasonal sets with a date window take over while their window is open.
//
// Same scheduler shape as Member of the Week: an immediate tick at boot, then one a
// minute, and whether a slot is due is decided inside the tick, so a restart catches up.
// A slot is marked handled for the day as soon as its post is sent, before the reactions,
// and written to disk at once, so a restart cannot post it twice.
//
// Until QOTD_ENABLED is "true" each slot writes one staff-log rehearsal a day with a
// sample, and nothing is posted or used up.
//
// Posts never ping anyone: every send passes allowedMentions { parse: [] }, and uploads
// reject mention syntax and placeholders outright.

const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const {
    VG_GUILD_ID,
    VC_GUILD_ID,
    SERVER_CONFIGS,
    LOG_COLORS,
    LOBBY_TZ,
    QOTD_ENABLED,
    QOTD_HOUR,
    QOTD_MINUTE,
    WYR_HOUR,
    WYR_MINUTE,
    QOTD_LATE_LIMIT_MINUTES,
    WYR_LATE_LIMIT_MINUTES
} = require('../config');
const { sendStaffLog, errorField } = require('../staff-log');
const { resolveGuild, guildLabel } = require('../utils');
const time = require('../lobby/time');
const setsLib = require('./sets');
const store = require('./store');
const copy = require('./copy');

const NO_PINGS = { parse: [] };

const PROBLEM_LOG_INTERVAL_MS = 60 * 60 * 1000;
const lastProblemLoggedAt = new Map();

// Testing seam for the switch, which is otherwise fixed at boot.
let enabledOverride = null;

function isQotdEnabled() {
    return enabledOverride === null ? QOTD_ENABLED : enabledOverride;
}

const SLOTS = {
    qotd: { hour: QOTD_HOUR, minute: QOTD_MINUTE, lateLimit: QOTD_LATE_LIMIT_MINUTES },
    wyr: { hour: WYR_HOUR, minute: WYR_MINUTE, lateLimit: WYR_LATE_LIMIT_MINUTES }
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function qotdConfigFor(guildId) {
    if (!guildId || (guildId !== VG_GUILD_ID && guildId !== VC_GUILD_ID)) return null;

    const config = SERVER_CONFIGS[guildId]?.qotd;
    if (!config || !config.channelId) return null;

    return config;
}

function configuredQotdGuildIds() {
    return [VG_GUILD_ID, VC_GUILD_ID].filter(guildId => qotdConfigFor(guildId));
}

function slotLabel(type) {
    const { hour, minute } = SLOTS[type];
    const suffix = hour < 12 ? 'AM' : 'PM';
    const hour12 = hour % 12 === 0 ? 12 : hour % 12;
    return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function todayKey(nowMs) {
    return time.localIsoDate(nowMs, LOBBY_TZ);
}

function localMinutes(nowMs) {
    const parts = time.localParts(nowMs, LOBBY_TZ);
    return parts.hour * 60 + parts.minute;
}

// This server's sets from the sets file, read fresh. Throws store.SetsFileError.
function loadGuildSets(guildId) {
    return store.readSets().guilds[guildId]?.sets || {};
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

// What would be drawn now, without using anything up. Returns the draw result or null.
function sampleDraw(guildId, type, nowMs, sets = loadGuildSets(guildId)) {
    const entry = store.guildState(guildId);
    return setsLib.draw({ sets, bags: entry.bags, type, today: todayKey(nowMs), lastTag: entry.lastTag[type] });
}

// ---------------------------------------------------------------------------
// The posts
// ---------------------------------------------------------------------------

function buildPost(type, picked) {
    const embed = new EmbedBuilder().setColor(copy.COLOR);

    if (type === 'wyr') {
        embed.setTitle(copy.WYR_TITLE)
            .setDescription(copy.wyrDescription(picked.item))
            .setFooter({ text: copy.WYR_FOOTER });
    } else {
        embed.setTitle(copy.QOTD_TITLE)
            .setDescription(copy.qotdDescription(picked.item))
            .setFooter({ text: copy.qotdFooter(picked.seasonal ? picked.set.name : null) });
    }

    return { embeds: [embed], allowedMentions: NO_PINGS };
}

const REQUIRED_PERMISSIONS = [
    ['ViewChannel', PermissionsBitField.Flags.ViewChannel],
    ['SendMessages', PermissionsBitField.Flags.SendMessages],
    ['EmbedLinks', PermissionsBitField.Flags.EmbedLinks]
];

// Posting goes ahead without these; the reactions fail and are logged.
const REACTION_PERMISSIONS = [
    ['AddReactions', PermissionsBitField.Flags.AddReactions],
    ['ReadMessageHistory', PermissionsBitField.Flags.ReadMessageHistory]
];

// { channel, missing, missingForReactions }. `channel` is null when it is gone or not a
// text channel.
async function resolvePostChannel(guild, channelId) {
    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) return { channel: null, missing: [], missingForReactions: [] };

    const permissions = channel.permissionsFor?.(guild.members.me);
    const lacks = list => list.filter(([, flag]) => !permissions?.has(flag)).map(([name]) => name);

    return { channel, missing: lacks(REQUIRED_PERMISSIONS), missingForReactions: lacks(REACTION_PERMISSIONS) };
}

// Draws, posts and records one item now. Shared by the tick and /qotd post-now. Logs
// nothing itself; the caller reports the outcome.
//
// Returns { status, ... }: posted, no-content, sets-unreadable, no-guild,
// channel-missing, no-permission or post-failed.
async function postDraw(guildId, type, nowMs, { manual = false } = {}) {
    const config = qotdConfigFor(guildId);
    if (!config) return { status: 'not-configured' };

    let picked;

    try {
        picked = sampleDraw(guildId, type, nowMs);
    } catch (error) {
        if (error instanceof store.SetsFileError) return { status: 'sets-unreadable', error };
        throw error;
    }

    if (!picked) return { status: 'no-content' };

    const guild = await resolveGuild(guildId);
    if (!guild) return { status: 'no-guild' };

    const { channel, missing, missingForReactions } = await resolvePostChannel(guild, config.channelId);
    if (!channel) return { status: 'channel-missing', channelId: config.channelId };
    if (missing.length > 0) return { status: 'no-permission', channel, missing };

    let sent;

    try {
        sent = await channel.send(buildPost(type, picked));
    } catch (error) {
        return { status: 'post-failed', channel, error };
    }

    // Handled and written before anything else can fail, so this slot cannot post twice.
    const dateKey = todayKey(nowMs);
    store.saveBags(guildId, picked.bags);
    store.setHandled(guildId, type, {
        dateKey,
        result: 'posted',
        messageId: sent?.id || null,
        setId: picked.setId,
        itemId: picked.item.id,
        at: nowMs,
        manual
    });
    store.recordPost(guildId, type, { dateKey, setId: picked.setId, item: picked.item, messageId: sent?.id });
    store.flush();

    const reactionErrors = [];

    if (type === 'wyr') {
        // One at a time, so A always sits before B.
        for (const emoji of [copy.REACTION_A, copy.REACTION_B]) {
            try {
                await sent.react(emoji);
            } catch (error) {
                reactionErrors.push(`${emoji}: ${error.message}`);
            }
        }
    }

    return { status: 'posted', picked, channel, sent, missingForReactions, reactionErrors };
}

// ---------------------------------------------------------------------------
// Staff logging
// ---------------------------------------------------------------------------

async function logProblemThrottled(guildId, kind, options, nowMs = Date.now()) {
    const key = `${guildId}:${kind}`;
    const last = lastProblemLoggedAt.get(key) || 0;

    console.error(`QOTD (${guildLabel(guildId)}): ${options.description}`);
    if (nowMs - last < PROBLEM_LOG_INTERVAL_MS) return;

    lastProblemLoggedAt.set(key, nowMs);
    await sendStaffLog(guildId, options);
}

function itemPreview(type, item) {
    const text = type === 'wyr' ? `🅰️ ${item.a}\n🅱️ ${item.b}` : item.text;
    return text.length > 1000 ? `${text.slice(0, 999)}…` : text;
}

function drawFields(type, picked) {
    return [
        { name: 'Set', value: `${picked.set.name}${picked.seasonal ? ' (seasonal)' : ''}`, inline: true },
        { name: 'Tag', value: picked.item.tag || 'none', inline: true },
        { name: copy.TYPE_LABELS[type], value: itemPreview(type, picked.item) }
    ];
}

// A failure before anything was posted: logged (throttled), not marked handled, retried
// next minute.
async function reportNotPosted(guildId, type, outcome, nowMs) {
    const label = copy.TYPE_LABELS[type];
    const where = guildLabel(guildId);

    const problems = {
        'sets-unreadable': `The question sets file could not be read, so today's ${label} in ${where} was not posted (${outcome.error?.message}). Nothing in it was changed. It will be retried every minute.`,
        'no-guild': `${where} could not be reached, so today's ${label} was not posted. It will be retried every minute.`,
        'channel-missing': `The ${label} channel \`${outcome.channelId}\` in ${where} is missing or not a text channel. It will be retried every minute.`,
        'no-permission': `The bot is missing ${outcome.missing?.join(', ')} in <#${outcome.channel?.id}>, so today's ${label} in ${where} was not posted. It will be retried every minute.`,
        'post-failed': `Posting today's ${label} in ${where} failed. It will be retried every minute.`
    };

    const description = problems[outcome.status];
    if (!description) return;

    await logProblemThrottled(guildId, `${type}:${outcome.status}`, {
        color: LOG_COLORS.error,
        title: `⚠️ ${label} Not Posted`,
        description,
        fields: outcome.error && outcome.status !== 'sets-unreadable' ? [errorField(outcome.error)] : [],
        footer: outcome.status === 'channel-missing' || outcome.status === 'no-permission'
            ? 'Check VG_QOTD_CHANNEL / VC_QOTD_CHANNEL (or the Member of the Week channel) and the bot\'s permissions there.'
            : undefined
    }, nowMs);
}

async function reportPosted(guildId, type, outcome, nowMs) {
    const problems = [];
    if (outcome.missingForReactions?.length > 0) problems.push(`Missing ${outcome.missingForReactions.join(', ')} in <#${outcome.channel.id}>.`);
    for (const error of outcome.reactionErrors || []) problems.push(`Reaction failed: ${error}`);

    if (problems.length > 0) {
        await logProblemThrottled(guildId, `${type}:reactions`, {
            color: LOG_COLORS.error,
            title: '⚠️ Would You Rather Reactions Failed',
            description: `Today's Would You Rather in ${guildLabel(guildId)} was posted, but the 🅰️ and 🅱️ reactions could not all be added.\n${problems.join('\n')}`
        }, nowMs);
    }

    console.log(`QOTD: posted the ${copy.TYPE_LABELS[type]} in ${guildLabel(guildId)} (set ${outcome.picked.setId}, item ${outcome.picked.item.id}).`);
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

async function runRehearsal(guildId, type, nowMs, dateKey) {
    let picked = null;
    let error = null;

    try {
        picked = sampleDraw(guildId, type, nowMs);
    } catch (caught) {
        error = caught;
    }

    store.setHandled(guildId, type, { dateKey, result: 'rehearsal', setId: picked?.setId || null, itemId: picked?.item.id || null, at: nowMs });
    store.flush();

    const label = copy.TYPE_LABELS[type];

    await sendStaffLog(guildId, {
        color: LOG_COLORS.qotd,
        title: `${type === 'wyr' ? '🤔' : '☀️'} ${label} (Rehearsal)`,
        description: error
            ? `Today's ${label} in ${guildLabel(guildId)} would have failed: the question sets file could not be read (${error.message}).`
            : picked
                ? `What **would** have been posted in ${guildLabel(guildId)} at ${slotLabel(type)} today. Nothing was posted and nothing was used up, because QOTD_ENABLED is not true.`
                : `Nothing would have been posted in ${guildLabel(guildId)} today: there is no enabled ${label} set with questions. Upload one with \`/qotd upload\`.`,
        fields: picked ? drawFields(type, picked) : [],
        footer: 'Set QOTD_ENABLED=true and restart to start posting.'
    });

    return 'rehearsal';
}

// One slot in one server. Returns a short status string, mostly for the tests.
async function runSlot(guildId, type, nowMs) {
    if (!qotdConfigFor(guildId)) return 'not-configured';

    const dateKey = todayKey(nowMs);
    const entry = store.guildState(guildId);
    const previous = entry.handled[type];

    if (previous?.dateKey === dateKey) return 'already-handled';

    const slot = SLOTS[type];
    const minutes = localMinutes(nowMs);

    if (minutes < slot.hour * 60 + slot.minute) return 'not-due';

    const label = copy.TYPE_LABELS[type];

    if (minutes >= slot.lateLimit) {
        store.setHandled(guildId, type, { dateKey, result: 'skipped-late', at: nowMs });
        store.flush();

        await sendStaffLog(guildId, {
            color: LOG_COLORS.qotd,
            title: `⏭️ ${label} Skipped`,
            description: `Today's ${label} in ${guildLabel(guildId)} was not posted in time (due ${slotLabel(type)} Eastern), so it was skipped rather than posted late. The next one goes out as normal.`
        });
        return 'skipped-late';
    }

    if (!isQotdEnabled()) return runRehearsal(guildId, type, nowMs, dateKey);

    const outcome = await postDraw(guildId, type, nowMs);

    if (outcome.status === 'posted') {
        await reportPosted(guildId, type, outcome, nowMs);
        return 'posted';
    }

    if (outcome.status === 'no-content') {
        store.setHandled(guildId, type, { dateKey, result: 'no-content', at: nowMs });
        store.flush();

        // Once, when it starts, rather than every day until a set is uploaded.
        if (previous?.result !== 'no-content') {
            await sendStaffLog(guildId, {
                color: LOG_COLORS.qotd,
                title: `📭 No ${label} To Post`,
                description: `There is no enabled ${label} set with questions left in ${guildLabel(guildId)}, so nothing was posted today. Upload one with \`/qotd upload\`. This is logged once, not every day.`
            });
        }
        return 'no-content';
    }

    await reportNotPosted(guildId, type, outcome, nowMs);
    return outcome.status;
}

// Called once a minute and once at boot.
async function runQotdTick(nowMs = Date.now()) {
    for (const guildId of configuredQotdGuildIds()) {
        for (const type of setsLib.TYPES) {
            try {
                await runSlot(guildId, type, nowMs);
            } catch (error) {
                console.error(`QOTD: the ${type} tick failed for ${guildLabel(guildId)}:`, error);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function setsSummary(sets, type, today) {
    const ofType = Object.values(sets).filter(set => set.type === type);
    const enabled = ofType.filter(set => set.enabled !== false);
    const seasonalOpen = enabled.filter(set => set.window && setsLib.windowContains(set.window, today.slice(5)));
    const items = enabled.reduce((sum, set) => sum + set.items.length, 0);

    return `${enabled.length} enabled set(s), ${items} item(s)${seasonalOpen.length > 0 ? `, seasonal open: ${seasonalOpen.map(set => set.name).join(', ')}` : ''}`;
}

async function announceStartup(nowMs = Date.now()) {
    const today = todayKey(nowMs);

    for (const guildId of configuredQotdGuildIds()) {
        try {
            const config = qotdConfigFor(guildId);
            let setsLine;

            try {
                const sets = loadGuildSets(guildId);
                setsLine = setsLib.TYPES.map(type => `**${copy.TYPE_LABELS[type]}:** ${setsSummary(sets, type, today)}`).join('\n');
            } catch (error) {
                setsLine = `⚠️ The question sets file could not be read: ${error.message}`;
            }

            await sendStaffLog(guildId, {
                color: LOG_COLORS.qotd,
                title: '☀️ Question of the Day Started',
                description: [
                    `**Channel:** <#${config.channelId}>`,
                    `**Times (Eastern):** Question of the Day ${slotLabel('qotd')}, Would You Rather ${slotLabel('wyr')}`,
                    `**QOTD_ENABLED:** ${isQotdEnabled() ? '✅ on, posting' : '⏸️ off, a staff-log rehearsal each slot'}`,
                    setsLine
                ].join('\n')
            });
        } catch (error) {
            console.error(`QOTD: could not write the startup summary for ${guildLabel(guildId)}:`, error);
        }
    }
}

module.exports = {
    SLOTS,
    NO_PINGS,
    isQotdEnabled,
    qotdConfigFor,
    configuredQotdGuildIds,
    slotLabel,
    todayKey,
    loadGuildSets,
    sampleDraw,
    buildPost,
    resolvePostChannel,
    postDraw,
    reportPosted,
    drawFields,
    itemPreview,
    runSlot,
    runQotdTick,
    announceStartup,
    startFlushing: store.startFlushing,
    flush: store.flush,
    // Testing seams.
    _setEnabled: value => { enabledOverride = value; },
    _resetThrottles: () => lastProblemLoggedAt.clear(),
};
