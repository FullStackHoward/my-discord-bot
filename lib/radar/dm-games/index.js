// ---------------------------------------------------------------------------
// Vice Radar DM game registry
// ---------------------------------------------------------------------------
//
// Decides, per game, whether Vice Radar may DM about it. The bot learns games from
// presence as members play them; Howard decides with one tap on a review card the first
// time an undecided game reaches the DM threshold, or in bulk with /radar-dm-games.
//
// The default is allowed games only: an undecided game is held, so a single-player game
// two members happen to be playing at once no longer DMs them. Only DMs are gated. The
// public callout and the board headcount still count every game.
//
// The gate itself reads in-memory state only, never the network: it runs on every
// presence event.

const {
    RADAR_DM_IGNORED_GAMES,
    RADAR_DM_REVIEW_CARDS,
    LOG_CHANNELS,
    LOG_COLORS
} = require('../../config');
const { sendStaffLog, sendStaffLogMessage } = require('../../staff-log');
const { resolveGuild, guildLabel } = require('../../utils');
const { dmGameDecision, isDmExcludedGame } = require('../dm-plan');
const store = require('./store');
const panel = require('./panel');

const CARD_COLOR = 0xFFB570;

// Review cards that failed to post this process (no log channel, a missing channel).
// Released from the persistent claim so a later restart can try again, but not retried on
// every presence event in between.
const cardFailedThisProcess = new Set();

function isEnvBlocked(gameName) {
    return isDmExcludedGame(gameName, RADAR_DM_IGNORED_GAMES);
}

// The gate. Pure apart from reading the in-memory registry.
function decisionFor(guildId, gameName) {
    return dmGameDecision({
        gameName,
        envIgnoredNames: RADAR_DM_IGNORED_GAMES,
        entry: store.getEntry(guildId, gameName),
        policy: store.policyFor(guildId)
    });
}

// Learns what one member is playing. Hard-blocked games are skipped: no decision can
// change them, so they would only sit in the review panel forever.
function observe(guildId, gameNames, now = Date.now()) {
    const names = [...gameNames].filter(name => !isEnvBlocked(name));
    if (names.length === 0) return [];

    return store.observe(guildId, names, now);
}

function notePeak(guildId, gameName, count, now = Date.now()) {
    if (isEnvBlocked(gameName)) return null;
    return store.notePeak(guildId, gameName, count, now);
}

// Posts the one review card a pending game ever gets. Called every time the game is at or
// above the DM threshold; everything after the first call is a no-op. The claim is taken
// before the first await, the same way syncRadarDms claims a DM, so a burst of presence
// events cannot post two cards.
async function requestReview(guildId, gameName, count, decision, now = Date.now()) {
    if (!RADAR_DM_REVIEW_CARDS) return null;
    if (decision?.reason === 'env' || isEnvBlocked(gameName)) return null;

    const key = store.keyFor(gameName);
    const entry = store.getEntry(guildId, gameName);
    if (!entry || entry.status !== store.STATUS_PENDING) return null;
    if (entry.cardRequestedAt || entry.cardMessageId) return null;

    const failedKey = `${guildId}:${key}`;
    if (cardFailedThisProcess.has(failedKey)) return null;

    store.updateEntry(guildId, key, { cardRequestedAt: now });

    const message = await sendStaffLogMessage(guildId, panel.reviewCardOptions({
        entry,
        count,
        decision,
        color: CARD_COLOR
    }));

    if (!message) {
        cardFailedThisProcess.add(failedKey);
        store.updateEntry(guildId, key, { cardRequestedAt: null });
        return null;
    }

    store.updateEntry(guildId, key, { cardChannelId: message.channelId, cardMessageId: message.id });
    console.log(`Vice Radar: posted a DM review card for ${entry.label} in ${guildLabel(guildId)}`);

    return message;
}

// Re-runs Radar for every live match of this game, so an Allow sends the held DMs to the
// people playing it right now. Required lazily: radar requires this module.
async function reevaluateLive(guildId, key) {
    const radar = require('../index');

    for (const [gameName, entry] of [...radar.radarGamesFor(guildId)]) {
        if (store.keyFor(gameName) !== key) continue;
        if (entry.activeMembers.size === 0) continue;

        await radar.evaluateRadarGame(guildId, gameName);
    }
}

async function reevaluateAllLive(guildId) {
    const radar = require('../index');

    for (const [gameName, entry] of [...radar.radarGamesFor(guildId)]) {
        if (entry.activeMembers.size === 0) continue;
        await radar.evaluateRadarGame(guildId, gameName);
    }
}

// The note an Allow on a hard-blocked game earns: recorded, but no effect until the env
// entry goes.
function envNoteFor(gameName, status) {
    if (status !== store.STATUS_ALLOWED || !isEnvBlocked(gameName)) return null;
    return 'It is also listed in RADAR_DM_IGNORED_GAMES, which wins: no DMs until it is removed from there.';
}

// Brings an existing review card in line with a decision made anywhere (the card itself,
// the panel or the command), so a card never offers buttons for a game already decided.
async function syncCard(guildId, entry, note, actor) {
    if (!entry?.cardChannelId || !entry?.cardMessageId) return;

    try {
        const guild = await resolveGuild(guildId);
        const channel = guild && await guild.channels.fetch(entry.cardChannelId).catch(() => null);
        const message = channel?.messages && await channel.messages.fetch(entry.cardMessageId).catch(() => null);
        if (!message) return;

        await message.edit(panel.decidedCardPayload({
            embed: message.embeds?.[0],
            id: entry.id,
            status: entry.status,
            decidedBy: actor || entry.decidedBy || 'someone',
            decidedAt: entry.decidedAt || Date.now(),
            note
        }));
    } catch (error) {
        console.log(`Vice Radar: could not update the review card for ${entry.label}: ${error.message}`);
    }
}

// One decision, from any surface. `gameName` may be a registry label or a free-typed
// name for a game nobody has played yet. Allow runs the live re-evaluation; Block needs
// none, because the gate stops further DMs and edits on its own.
async function decide(guildId, gameName, status, decidedBy, { skipCardSync = false } = {}) {
    const result = store.decide(guildId, gameName, status, decidedBy);
    const note = envNoteFor(gameName, status);

    console.log(`Vice Radar: ${result.entry.label} set to ${status} by ${decidedBy} in ${guildLabel(guildId)}`);

    if (!skipCardSync) await syncCard(guildId, result.entry, note, decidedBy);
    if (status === store.STATUS_ALLOWED) await reevaluateLive(guildId, result.key);

    return { ...result, note };
}

async function decideById(guildId, id, status, decidedBy, options) {
    const found = store.getEntryById(guildId, id);
    if (!found) return null;

    return decide(guildId, found.entry.label, status, decidedBy, options);
}

async function setPolicy(guildId, policy) {
    const before = store.policyFor(guildId);
    const after = store.setPolicy(guildId, policy);
    const pending = store.listEntries(guildId, store.STATUS_PENDING).length;

    // Switching to the blocklist opens every undecided game, so live matches of those
    // get their DMs now rather than at the next roster change.
    if (before !== after && after === 'blocklist') await reevaluateAllLive(guildId);

    return { before, after, pending };
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// Loads the registry (synchronously), starts the flush, and tells staff about the two
// things that would otherwise fail silently: a quarantined file, which silences DMs for
// every game, and a Radar guild with no log channel, where review cards cannot post.
async function start(guildIds) {
    store.load();
    store.startFlushing();

    for (const guildId of guildIds) {
        // Touching the guild applies the env seed now rather than at the first presence.
        store.policyFor(guildId);

        if (RADAR_DM_REVIEW_CARDS && !LOG_CHANNELS[guildId]) {
            console.warn(`Vice Radar: ${guildLabel(guildId)} has no bot log channel, so DM review cards cannot post there. Undecided games stay held; use /radar-dm-games review.`);
        }
    }

    const quarantined = store.takeQuarantineNotice();
    if (!quarantined) return;

    for (const guildId of guildIds) {
        await sendStaffLog(guildId, {
            color: LOG_COLORS.error,
            title: '⚠️ Vice Radar DM Game List Was Unreadable',
            description: 'The saved list of which games may send Vice Radar DMs could not be read, so it was set aside and started fresh. '
                + 'Until games are allowed again, only the games in RADAR_DM_ALLOWED_GAMES send DMs.',
            fields: [{ name: 'Moved to', value: `\`${quarantined}\`` }],
            footer: 'Restore it by stopping the bot and moving the file back, or re-allow games with /radar-dm-games.'
        });
    }
}

module.exports = {
    decisionFor,
    isEnvBlocked,
    observe,
    notePeak,
    requestReview,
    decide,
    decideById,
    setPolicy,
    syncCard,
    start,
    flush: store.flush,
    store,
    panel,
    // Testing seam.
    _reset: options => {
        cardFailedThisProcess.clear();
        store._reset(options);
    }
};
