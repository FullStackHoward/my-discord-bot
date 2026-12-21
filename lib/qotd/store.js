// ---------------------------------------------------------------------------
// Question of the Day and Would You Rather: files on disk
// ---------------------------------------------------------------------------
//
// Two gitignored JSON files:
//
// - The sets file (data/qotd-sets.json): the questions themselves. Read fresh on every
//   draw, like data/radar-phrases.json, so an upload or a hand edit takes effect with no
//   restart. Written atomically by /qotd. An unreadable sets file is never overwritten:
//   it is Howard's content, so the tick and the command stop and say so instead.
//
// - The state file (qotd-state.json): bags, the last tag, which slots were handled today
//   and the recent posts. Same pattern as lib/motw/store.js: atomic write through a temp
//   file and a rename, a dirty flag with a coalescing flush, and an unreadable file moved
//   aside to .corrupt-<timestamp>. Holds ids only, never member data.

const fs = require('node:fs');
const path = require('node:path');
const { QOTD_SETS_PATH, QOTD_STATE_PATH, QOTD_STATE_FLUSH_INTERVAL_MS } = require('../config');

const RECENT_KEPT = 60;

class SetsFileError extends Error {}

// ---------------------------------------------------------------------------
// Sets file
// ---------------------------------------------------------------------------

function emptySets() {
    return { version: 1, guilds: {} };
}

// The whole sets file. A missing file is an empty library; an unreadable one throws
// SetsFileError.
function readSets() {
    let raw;

    try {
        raw = fs.readFileSync(QOTD_SETS_PATH, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return emptySets();
        throw new SetsFileError(`could not read ${path.basename(QOTD_SETS_PATH)}: ${error.message}`);
    }

    let parsed;

    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new SetsFileError(`${path.basename(QOTD_SETS_PATH)} is not valid JSON: ${error.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || (parsed.guilds && typeof parsed.guilds !== 'object')) {
        throw new SetsFileError(`${path.basename(QOTD_SETS_PATH)} does not have the expected shape`);
    }

    return { version: 1, guilds: parsed.guilds || {} };
}

function guildSets(library, guildId) {
    const guild = library.guilds[guildId] || (library.guilds[guildId] = { sets: {} });
    if (!guild.sets || typeof guild.sets !== 'object') guild.sets = {};
    return guild.sets;
}

// Read, change and write in one step. `mutate(sets)` gets this server's sets and may
// change them in place; its return value is passed back. Throws SetsFileError when the
// file cannot be read, and writes nothing in that case.
function updateSets(guildId, mutate) {
    const library = readSets();
    const result = mutate(guildSets(library, guildId));

    const temp = `${QOTD_SETS_PATH}.tmp`;
    fs.mkdirSync(path.dirname(QOTD_SETS_PATH), { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(library, null, 2)}\n`);
    fs.renameSync(temp, QOTD_SETS_PATH);

    return result;
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

let state = null;
let dirty = false;
let flushTimer = null;

function emptyGuild() {
    return {
        // setId -> { cycle, used: [itemId] }
        bags: {},
        lastTag: { qotd: null, wyr: null },
        // type -> { dateKey, result, messageId, setId, itemId, at }
        handled: { qotd: null, wyr: null },
        recent: []
    };
}

function quarantineCorrupt(error) {
    const movedTo = `${QOTD_STATE_PATH}.corrupt-${Date.now()}`;

    try {
        fs.renameSync(QOTD_STATE_PATH, movedTo);
        console.error(`QOTD state was unreadable (${error.message}); moved it to ${movedTo} and started fresh.`);
    } catch (moveError) {
        console.error('QOTD state was unreadable and could not be moved aside:', moveError.message);
    }
}

function load() {
    if (state) return state;

    try {
        const parsed = JSON.parse(fs.readFileSync(QOTD_STATE_PATH, 'utf8'));
        if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
        state = { version: 1, guilds: parsed.guilds || {} };
    } catch (error) {
        if (error.code !== 'ENOENT') quarantineCorrupt(error);
        state = { version: 1, guilds: {} };
    }

    return state;
}

function guildState(guildId) {
    const all = load();

    if (!all.guilds[guildId]) {
        all.guilds[guildId] = emptyGuild();
        dirty = true;
    }

    const guild = all.guilds[guildId];
    const blank = emptyGuild();
    for (const key of Object.keys(blank)) {
        if (!guild[key] || typeof guild[key] !== 'object') guild[key] = blank[key];
    }

    return guild;
}

function markDirty() {
    dirty = true;
}

function flush() {
    if (!dirty || !state) return;

    const temp = `${QOTD_STATE_PATH}.tmp`;

    try {
        fs.writeFileSync(temp, JSON.stringify(state));
        fs.renameSync(temp, QOTD_STATE_PATH);
        dirty = false;
    } catch (error) {
        console.error('Could not write the QOTD state:', error.message);
    }
}

function startFlushing() {
    if (flushTimer) return;

    flushTimer = setInterval(flush, QOTD_STATE_FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
}

function saveBags(guildId, bags) {
    Object.assign(guildState(guildId).bags, bags);
    dirty = true;
}

// Marks today's slot for one type. Written straight away by the caller when a post went
// out, so a restart cannot post it again.
function setHandled(guildId, type, entry) {
    guildState(guildId).handled[type] = entry;
    dirty = true;
}

function recordPost(guildId, type, { dateKey, setId, item, messageId }) {
    const guild = guildState(guildId);

    guild.lastTag[type] = item.tag || null;
    guild.recent.push({ dateKey, type, setId, itemId: item.id, messageId: messageId || null });
    if (guild.recent.length > RECENT_KEPT) guild.recent.splice(0, guild.recent.length - RECENT_KEPT);

    dirty = true;
}

// After a set is deleted or replaced, its bag goes too.
function forgetBag(guildId, setId) {
    const guild = guildState(guildId);
    if (guild.bags[setId]) {
        delete guild.bags[setId];
        dirty = true;
    }
}

module.exports = {
    SETS_PATH: QOTD_SETS_PATH,
    STATE_PATH: QOTD_STATE_PATH,
    SetsFileError,
    readSets,
    guildSets,
    updateSets,
    load,
    guildState,
    markDirty,
    flush,
    startFlushing,
    saveBags,
    setHandled,
    recordPost,
    forgetBag,
    // Testing seams.
    _reset: () => { state = null; dirty = false; },
    _isDirty: () => dirty,
};
