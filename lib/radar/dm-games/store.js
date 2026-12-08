// ---------------------------------------------------------------------------
// Vice Radar DM game registry: state
// ---------------------------------------------------------------------------
//
// Same shape as lib/radar/game-digest/store.js: a gitignored JSON file at the repo root,
// written atomically through a temp file and a rename, a dirty flag with a coalescing
// flush, and a corrupt file moved aside rather than thrown away.
//
// One record per game per guild, keyed by the normalized presence name (nameKey from the
// digest's identity module, but deliberately without its alias lookup, so editing the
// digest aliases can never orphan a DM decision). Game names and counts only: no member
// IDs are ever written here.

const fs = require('node:fs');
const path = require('node:path');
const { RADAR_DM_ALLOWED_GAMES } = require('../../config');
const { nameKey } = require('../game-digest/identity');
const { normalizePolicy, DM_POLICY_ALLOWLIST } = require('../dm-plan');

// Read on every load rather than once at require time, so a test can point it elsewhere.
function statePath() {
    return process.env.RADAR_DM_GAMES_STATE_PATH
        || path.join(__dirname, '..', '..', '..', 'radar-dm-games-state.json');
}

const FLUSH_INTERVAL_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// A presence event arrives every time anybody's status changes, so refreshing lastSeenAt
// on each one would mark the file dirty constantly for no gain. Ten minutes is plenty of
// resolution for "when was this last played".
const OBSERVE_THROTTLE_MS = 10 * 60 * 1000;

// Pruning. Only undecided games are ever dropped: a decision Howard made stays forever.
// A game that never had two people on it at once and has not been seen for this long is
// almost certainly noise (a launcher, an editor, a one-off).
const PRUNE_IDLE_MS = 60 * DAY_MS;
const PRUNE_PEAK_BELOW = 2;
// Hard cap per guild, oldest undecided first, so a burst of junk cannot grow the file
// without limit.
const MAX_GAMES_PER_GUILD = 1000;

const STATUS_PENDING = 'pending';
const STATUS_ALLOWED = 'allowed';
const STATUS_BLOCKED = 'blocked';
const STATUSES = [STATUS_PENDING, STATUS_ALLOWED, STATUS_BLOCKED];

const SEED_DECIDER = 'env-seed';

let state = null;
let dirty = false;
let flushTimer = null;
// Set when the last load found an unreadable file, so the boot path can tell staff once.
let quarantinedTo = null;
// Guilds the env seed has already been applied to since the last load.
const seededGuilds = new Set();
// The env seed, held here so a test can swap it through _reset.
let seedNames = RADAR_DM_ALLOWED_GAMES;

function emptyGuild() {
    return { policy: DM_POLICY_ALLOWLIST, nextId: 1, games: {} };
}

function quarantineCorrupt(file, error) {
    const movedTo = `${file}.corrupt-${Date.now()}`;

    try {
        fs.renameSync(file, movedTo);
        quarantinedTo = movedTo;
        console.error(`Radar DM game registry was unreadable (${error.message}); moved it to ${movedTo} and started fresh. Every game is held until it is allowed again.`);
    } catch (moveError) {
        quarantinedTo = file;
        console.error('Radar DM game registry was unreadable and could not be moved aside:', moveError.message);
    }
}

// Synchronous on purpose, and called lazily by everything below, so the very first
// presence event after a restart is judged against the real registry and never against
// an empty one.
function load() {
    if (state) return state;

    const file = statePath();

    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
        state = { version: 1, guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {} };
    } catch (error) {
        // A missing file is the normal first boot and earns no notice.
        if (error.code !== 'ENOENT') quarantineCorrupt(file, error);
        state = { version: 1, guilds: {} };
    }

    for (const guildId of Object.keys(state.guilds)) prune(guildId, Date.now());

    return state;
}

// Fills in the env seed for one guild: a name with no entry, or one still pending, becomes
// allowed. Anything already decided is left alone, so a seed never overrides Howard.
function applySeed(guildId, guild, now) {
    for (const name of seedNames) {
        const key = nameKey(name);
        if (key === nameKey('')) continue;

        const existing = guild.games[key];
        if (existing && existing.status !== STATUS_PENDING) continue;

        const entry = existing || newEntry(guild, name, now);
        entry.status = STATUS_ALLOWED;
        entry.decidedAt = now;
        entry.decidedBy = SEED_DECIDER;
        guild.games[key] = entry;
        dirty = true;
    }
}

function guildState(guildId) {
    const all = load();
    if (!all.guilds[guildId]) all.guilds[guildId] = emptyGuild();

    // Older records, and anything a half-written file left behind.
    const guild = all.guilds[guildId];
    if (!guild.games || typeof guild.games !== 'object') guild.games = {};
    if (!Number.isInteger(guild.nextId) || guild.nextId < 1) {
        guild.nextId = 1 + Math.max(0, ...Object.values(guild.games).map(entry => Number(entry.id) || 0));
    }
    guild.policy = normalizePolicy(guild.policy);

    if (!seededGuilds.has(guildId)) {
        seededGuilds.add(guildId);
        applySeed(guildId, guild, Date.now());
    }

    return guild;
}

function newEntry(guild, label, now) {
    const id = String(guild.nextId);
    guild.nextId += 1;

    return {
        id,
        label: String(label).trim(),
        status: STATUS_PENDING,
        firstSeenAt: now,
        lastSeenAt: now,
        peakConcurrent: 0,
        decidedAt: null,
        decidedBy: null,
        cardRequestedAt: null,
        cardChannelId: null,
        cardMessageId: null
    };
}

function markDirty() {
    dirty = true;
}

function flush() {
    if (!dirty || !state) return;

    const file = statePath();
    const temp = `${file}.tmp`;

    try {
        fs.writeFileSync(temp, JSON.stringify(state));
        fs.renameSync(temp, file);
        dirty = false;
    } catch (error) {
        console.error('Could not write the Radar DM game registry:', error.message);
    }
}

function startFlushing() {
    if (flushTimer) return;

    flushTimer = setInterval(() => {
        // Age-based pruning rides along with the flush: it is cheap at a thousand entries,
        // and it means a long-running process ages games out without a restart.
        if (state) for (const guildId of Object.keys(state.guilds)) prune(guildId, Date.now());
        flush();
    }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function keyFor(gameName) {
    return nameKey(gameName);
}

function getEntry(guildId, gameName) {
    return guildState(guildId).games[keyFor(gameName)] || null;
}

function getEntryById(guildId, id) {
    const target = String(id);
    for (const [key, entry] of Object.entries(guildState(guildId).games)) {
        if (entry.id === target) return { key, entry };
    }
    return null;
}

function policyFor(guildId) {
    return guildState(guildId).policy;
}

// Sorted the way the panel and autocomplete want them: the games most people have played
// together first, then the most recently seen.
function listEntries(guildId, status = null) {
    return Object.entries(guildState(guildId).games)
        .filter(([, entry]) => !status || entry.status === status)
        .map(([key, entry]) => ({ key, ...entry }))
        .sort((a, b) => (b.peakConcurrent - a.peakConcurrent) || (b.lastSeenAt - a.lastSeenAt));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

// Learns the games one member is showing as Playing. New names arrive as pending; known
// ones have their last sighting refreshed, at most once per throttle window. Returns the
// keys that were new, mostly for the tests.
function observe(guildId, gameNames, now = Date.now()) {
    const guild = guildState(guildId);
    const added = [];

    for (const name of gameNames) {
        const key = keyFor(name);
        if (key === keyFor('')) continue;

        const existing = guild.games[key];

        if (!existing) {
            guild.games[key] = newEntry(guild, name, now);
            added.push(key);
            markDirty();
            continue;
        }

        if (now - (existing.lastSeenAt || 0) >= OBSERVE_THROTTLE_MS) {
            existing.lastSeenAt = now;
            markDirty();
        }
    }

    if (added.length > 0 && Object.keys(guild.games).length > MAX_GAMES_PER_GUILD) prune(guildId, now);

    return added;
}

// Records the highest headcount a game has reached, opted in or not. That number is what
// the panel sorts by, because a game nobody plays together is not worth deciding on.
function notePeak(guildId, gameName, count, now = Date.now()) {
    const guild = guildState(guildId);
    const key = keyFor(gameName);

    let entry = guild.games[key];
    if (!entry) {
        entry = guild.games[key] = newEntry(guild, gameName, now);
        markDirty();
    }

    if (count > (entry.peakConcurrent || 0)) {
        entry.peakConcurrent = count;
        markDirty();
    }

    return entry;
}

// Sets one game's status, creating the record when the game has never been seen so a
// title can be allowed before anybody plays it. `decidedBy` is a user id, or a marker
// like the env seed. Reset returns a game to pending and clears who decided it.
function decide(guildId, gameName, status, decidedBy, now = Date.now()) {
    if (!STATUSES.includes(status)) throw new Error(`Unknown DM game status: ${status}`);

    const guild = guildState(guildId);
    const key = keyFor(gameName);

    const entry = guild.games[key] || (guild.games[key] = newEntry(guild, gameName, now));
    const previous = entry.status;

    entry.status = status;
    entry.decidedAt = status === STATUS_PENDING ? null : now;
    entry.decidedBy = status === STATUS_PENDING ? null : String(decidedBy ?? '');
    markDirty();

    return { key, entry, previous };
}

function setPolicy(guildId, policy) {
    const guild = guildState(guildId);
    guild.policy = normalizePolicy(policy);
    markDirty();
    return guild.policy;
}

function updateEntry(guildId, key, changes) {
    const entry = guildState(guildId).games[key];
    if (!entry) return null;

    Object.assign(entry, changes);
    markDirty();

    return entry;
}

// Drops undecided games that never mattered and have gone quiet, then enforces the cap,
// oldest undecided first. Returns how many went.
function prune(guildId, now = Date.now()) {
    const guild = state?.guilds?.[guildId];
    if (!guild?.games) return 0;

    let dropped = 0;

    for (const [key, entry] of Object.entries(guild.games)) {
        if (entry.status !== STATUS_PENDING) continue;
        if ((entry.peakConcurrent || 0) >= PRUNE_PEAK_BELOW) continue;
        if (now - (entry.lastSeenAt || 0) < PRUNE_IDLE_MS) continue;

        delete guild.games[key];
        dropped += 1;
    }

    const over = Object.keys(guild.games).length - MAX_GAMES_PER_GUILD;

    if (over > 0) {
        const oldestPending = Object.entries(guild.games)
            .filter(([, entry]) => entry.status === STATUS_PENDING)
            .sort(([, a], [, b]) => (a.lastSeenAt || 0) - (b.lastSeenAt || 0))
            .slice(0, over);

        for (const [key] of oldestPending) {
            delete guild.games[key];
            dropped += 1;
        }
    }

    if (dropped > 0) markDirty();

    return dropped;
}

// Whether a name is in the env seed, so a reset can warn that the next load undoes it.
function isSeeded(gameName) {
    const key = keyFor(gameName);
    return seedNames.some(name => keyFor(name) === key);
}

function takeQuarantineNotice() {
    const notice = quarantinedTo;
    quarantinedTo = null;
    return notice;
}

module.exports = {
    statePath,
    load,
    flush,
    startFlushing,
    keyFor,
    getEntry,
    getEntryById,
    policyFor,
    listEntries,
    observe,
    notePeak,
    decide,
    setPolicy,
    updateEntry,
    prune,
    isSeeded,
    takeQuarantineNotice,
    STATUS_PENDING,
    STATUS_ALLOWED,
    STATUS_BLOCKED,
    STATUSES,
    SEED_DECIDER,
    OBSERVE_THROTTLE_MS,
    PRUNE_IDLE_MS,
    MAX_GAMES_PER_GUILD,
    // Testing seam: drops the in-memory copy so a test can point at another file.
    _reset: ({ seeds } = {}) => {
        seedNames = seeds || RADAR_DM_ALLOWED_GAMES;
        state = null;
        dirty = false;
        quarantinedTo = null;
        seededGuilds.clear();
    }
};
