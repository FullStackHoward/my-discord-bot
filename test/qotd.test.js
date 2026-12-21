// Question of the Day and Would You Rather, with Discord stubbed out and frozen clocks.
// Covers parsing and validation, windows, the draw, the tick, daylight saving, the post
// builders, /qotd and the state file.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), `qotd-${process.pid}-`));
const GUILD = '930000000000000001';
const CHANNEL = '930000000000000020';
const OWNER = 'vicer-admin';

process.env.VG_GUILD_ID = GUILD;
process.env.VG_MOTW_CHANNEL = CHANNEL;
delete process.env.VG_QOTD_CHANNEL;
delete process.env.VC_GUILD_ID;
process.env.VICER_ADMIN = OWNER;
process.env.LOBBY_TZ = 'America/New_York';
process.env.QOTD_SETS_PATH = path.join(TEMP, 'data', 'qotd-sets.json');
process.env.QOTD_STATE_PATH = path.join(TEMP, 'qotd-state.json');
process.env.MOTW_STATE_PATH = path.join(TEMP, 'motw-state.json');
process.env.INTRO_STATE_PATH = path.join(TEMP, 'introductions-state.json');
for (const name of ['QOTD_ENABLED', 'QOTD_HOUR', 'QOTD_MINUTE', 'WYR_HOUR', 'WYR_MINUTE']) delete process.env[name];

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');

function stub(request, exports) {
    const filename = require.resolve(request);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Monday Dec 21 2026 is EST (UTC-5): 10:00 AM is 15:00 UTC, 6:00 PM is 23:00 UTC.
const DAY = '2026-12-21';
const QOTD_AT = Date.UTC(2026, 11, 21, 15, 0);
const WYR_AT = Date.UTC(2026, 11, 21, 23, 0);

// ---------------------------------------------------------------------------
// A fake guild
// ---------------------------------------------------------------------------

const staffLogs = [];
const posted = [];
const reactions = [];
let channel = null;
let permissionSet = null;
let onReact = null;

const ALL_PERMISSIONS = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AddReactions', 'ReadMessageHistory'];

function textChannel(id, { fail = false } = {}) {
    return {
        id,
        isTextBased: () => true,
        permissionsFor: () => ({
            has: flag => {
                const { PermissionsBitField } = require('discord.js');
                const name = Object.keys(PermissionsBitField.Flags).find(key => PermissionsBitField.Flags[key] === flag);
                return permissionSet.has(name);
            }
        }),
        async send(payload) {
            if (fail) throw new Error('Missing Access');
            posted.push(payload);
            const messageId = `msg-${posted.length}`;
            return {
                id: messageId,
                async react(emoji) {
                    if (onReact) await onReact(emoji, messageId);
                    reactions.push([messageId, emoji]);
                }
            };
        }
    };
}

const guild = {
    id: GUILD,
    name: 'Vice Gamers',
    members: { me: { id: 'bot' } },
    channels: {
        cache: new Map(),
        fetch: async id => (channel && channel.id === id ? channel : null)
    }
};

stub('../lib/client', {
    guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => null },
    user: { id: 'bot' }
});
stub('../lib/staff-log', {
    sendStaffLog: async (guildId, embed) => { staffLogs.push(embed); return true; },
    errorField: error => ({ name: 'Error', value: String(error?.message || error) })
});

const setsLib = require('../lib/qotd/sets');
const store = require('../lib/qotd/store');
const qotd = require('../lib/qotd');
const copy = require('../lib/qotd/copy');
const command = require('../lib/qotd/command');
const motwCopy = require('../lib/motw/copy');

after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

beforeEach(() => {
    staffLogs.length = 0;
    posted.length = 0;
    reactions.length = 0;
    channel = textChannel(CHANNEL);
    permissionSet = new Set(ALL_PERMISSIONS);
    onReact = null;
    qotd._setEnabled(true);
    qotd._resetThrottles();
    store._reset();
    fs.rmSync(path.join(TEMP, 'data'), { recursive: true, force: true });
    for (const file of fs.readdirSync(TEMP)) fs.rmSync(path.join(TEMP, file), { force: true, recursive: true });
});

function qItem(text, tag = null) {
    const item = { text, tag };
    return { id: setsLib.itemId('qotd', item), ...item };
}

function wItem(a, b, tag = null) {
    const item = { a, b, tag };
    return { id: setsLib.itemId('wyr', item), ...item };
}

function writeSets(sets) {
    fs.mkdirSync(path.dirname(store.SETS_PATH), { recursive: true });
    fs.writeFileSync(store.SETS_PATH, JSON.stringify({ version: 1, guilds: { [GUILD]: { sets } } }));
}

function baseSets() {
    return {
        base: { name: 'Base QOTD', type: 'qotd', enabled: true, window: null, items: [qItem('First question?'), qItem('Second question?')] },
        wyr: { name: 'Base WYR', type: 'wyr', enabled: true, window: null, items: [wItem('Fly', 'Swim'), wItem('Sing', 'Dance')] }
    };
}

function diskState() {
    return JSON.parse(fs.readFileSync(store.STATE_PATH, 'utf8'));
}

// ---------------------------------------------------------------------------
// 1. Parsing
// ---------------------------------------------------------------------------

test('csv: quotes, embedded commas, newlines, doubled quotes, BOM and CRLF', () => {
    const text = '\uFEFFtext,tag\r\n"Hello, world?",music\r\n"Line one\nline two?",art\r\n"She said ""hi"" first?",\r\n';
    const parsed = setsLib.parseUpload({ filename: 'x.csv', text, type: 'qotd' });

    assert.deepEqual(parsed.items.map(item => item.text), ['Hello, world?', 'Line one line two?', 'She said "hi" first?']);
    assert.deepEqual(parsed.items.map(item => item.tag), ['music', 'art', null]);
    assert.equal(parsed.rejected.length, 0);
});

test('csv: the starter packs parse cleanly', () => {
    const packs = [
        ['qotd', 'text,tag\n"What was your first song?",music\n"Tabs or spaces, and why are you right?",development\n'],
        ['wyr', 'a,b,tag\n"Have every song sound like a ringtone","Have every song sound like an elevator",music\n']
    ];

    for (const [type, text] of packs) {
        const parsed = setsLib.parseUpload({ filename: 'pack.csv', text, type });
        assert.equal(parsed.rejected.length, 0);
        assert.ok(parsed.items.length > 0);
    }
});

test('csv: option_a and option_b headers, case-insensitive, tag optional', () => {
    const parsed = setsLib.parseUpload({ filename: 'w.CSV', text: 'Option_A,Option_B\nFly,Swim\n', type: 'wyr' });
    assert.deepEqual(parsed.items.map(item => [item.a, item.b, item.tag]), [['Fly', 'Swim', null]]);
});

test('csv: a missing header column or an unclosed quote fails the whole file', () => {
    assert.throws(() => setsLib.parseUpload({ filename: 'x.csv', text: 'question_text\nHi?\n', type: 'qotd' }), /text/);
    assert.throws(() => setsLib.parseUpload({ filename: 'x.csv', text: 'a,tag\nHi,x\n', type: 'wyr' }), /`a` and `b`/);
    assert.throws(() => setsLib.parseUpload({ filename: 'x.csv', text: 'text\n"never closed\n', type: 'qotd' }), /never closed/);
    assert.throws(() => setsLib.parseUpload({ filename: 'x.txt', text: 'text\nHi\n', type: 'qotd' }), /\.csv and \.json/);
});

test('json: an array, or the object /qotd export writes', () => {
    const array = setsLib.parseUpload({ filename: 'x.json', text: JSON.stringify([{ text: 'One?', tag: 'life' }, 'Two?']), type: 'qotd' });
    assert.deepEqual(array.items.map(item => item.text), ['One?', 'Two?']);

    const object = setsLib.parseUpload({ filename: 'x.json', text: JSON.stringify({ name: 'X', type: 'wyr', items: [{ a: 'A', b: 'B' }] }), type: 'wyr' });
    assert.deepEqual(object.items.map(item => [item.a, item.b]), [['A', 'B']]);

    assert.throws(() => setsLib.parseUpload({ filename: 'x.json', text: '{nope', type: 'qotd' }), /could not be read/);
    assert.throws(() => setsLib.parseUpload({ filename: 'x.json', text: '{"a":1}', type: 'qotd' }), /array/);
});

test('validation: every rejection reason, with the line it came from', () => {
    const long = 'x'.repeat(401);
    const text = [
        'text,tag',
        '"",x',
        `${long},x`,
        '"Hi {member1}, what do you think?",x',
        '"@everyone look",x',
        '"Ping <@123> now?",x',
        '"Role <@&456>?",x',
        '"Channel <#789>?",x',
        '"Fine question here?",x'
    ].join('\n');

    const parsed = setsLib.parseUpload({ filename: 'x.csv', text, type: 'qotd' });

    assert.equal(parsed.items.length, 1);
    assert.deepEqual(parsed.rejected.map(entry => entry.label), ['line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8']);
    assert.match(parsed.rejected[0].reason, /empty/);
    assert.match(parsed.rejected[1].reason, /401 characters/);
    assert.match(parsed.rejected[2].reason, /curly-brace/);
    assert.match(parsed.rejected[3].reason, /mention/);

    const wyr = setsLib.parseUpload({ filename: 'x.csv', text: `a,b\nOnly A,\n${'y'.repeat(201)},B\n,\n`, type: 'wyr' });
    assert.equal(wyr.items.length, 0);
    assert.match(wyr.rejected[0].reason, /option B is empty/);
    assert.match(wyr.rejected[1].reason, /option A is 201 characters/);
    assert.match(wyr.rejected[2].reason, /both options/);
});

test('validation: a link is accepted with a warning, zero-width characters are stripped', () => {
    const parsed = setsLib.parseUpload({ filename: 'x.csv', text: 'text\n"See http://x.example ?"\n"Zero\u200Bwidth   spaced?"\n', type: 'qotd' });
    assert.equal(parsed.items.length, 2);
    assert.deepEqual(parsed.warnings, ['line 2']);
    assert.equal(parsed.items[1].text, 'Zerowidth spaced?');
});

test('dedupe: case, spacing and punctuation, and WYR options swapped', () => {
    const qotdParsed = setsLib.parseUpload({ filename: 'x.csv', text: 'text\nWhat is up?\n"what   is UP"\n', type: 'qotd' });
    assert.equal(qotdParsed.items.length, 1);
    assert.deepEqual(qotdParsed.duplicates, ['line 3']);

    const wyrParsed = setsLib.parseUpload({ filename: 'x.csv', text: 'a,b\nFly,Swim\nswim,FLY!\n', type: 'wyr' });
    assert.equal(wyrParsed.items.length, 1);

    const merged = setsLib.mergeItems('wyr', wyrParsed.items, [wItem('Swim', 'Fly'), wItem('Run', 'Walk')]);
    assert.equal(merged.added, 1);
    assert.equal(merged.duplicates, 1);
});

test('ids are stable across re-uploads and differ by type', () => {
    const first = setsLib.parseUpload({ filename: 'x.csv', text: 'text,tag\nSame question?,a\n', type: 'qotd' });
    const again = setsLib.parseUpload({ filename: 'x.json', text: JSON.stringify([{ text: '  same QUESTION ', tag: 'b' }]), type: 'qotd' });

    assert.equal(first.items[0].id, again.items[0].id);
    assert.match(first.items[0].id, /^[0-9a-f]{10}$/);
    assert.notEqual(setsLib.itemId('wyr', { a: 'Same question?', b: '' }), first.items[0].id);
});

// ---------------------------------------------------------------------------
// 2. Windows
// ---------------------------------------------------------------------------

test('windows: inside and outside, wrapping the new year, a single day', () => {
    const christmas = setsLib.parseWindow('12-1', '12/26');
    assert.deepEqual(christmas, { start: '12-01', end: '12-26' });
    assert.ok(setsLib.windowContains(christmas, '12-01'));
    assert.ok(setsLib.windowContains(christmas, '12-26'));
    assert.ok(!setsLib.windowContains(christmas, '12-27'));
    assert.ok(!setsLib.windowContains(christmas, '11-30'));

    const newYear = { start: '12-20', end: '01-03' };
    assert.ok(setsLib.windowContains(newYear, '12-31'));
    assert.ok(setsLib.windowContains(newYear, '01-03'));
    assert.ok(!setsLib.windowContains(newYear, '01-04'));
    assert.ok(!setsLib.windowContains(newYear, '12-19'));

    const oneDay = { start: '10-31', end: '10-31' };
    assert.ok(setsLib.windowContains(oneDay, '10-31'));
    assert.ok(!setsLib.windowContains(oneDay, '11-01'));
    assert.ok(!setsLib.windowContains(null, '10-31'));
});

test('windows: bad dates, half a window and 02-29 are refused', () => {
    assert.throws(() => setsLib.parseMonthDay('02-29'), /02-29/);
    assert.throws(() => setsLib.parseMonthDay('13-01'), /month/);
    assert.throws(() => setsLib.parseMonthDay('04-31'), /day 31/);
    assert.throws(() => setsLib.parseMonthDay('Dec 1'), /not a date/);
    assert.throws(() => setsLib.parseWindow('12-01', ''), /both/);
    assert.equal(setsLib.parseWindow('', null), null);
});

test('windows: the start year that keys a seasonal cycle', () => {
    const newYear = { start: '12-20', end: '01-03' };
    assert.equal(setsLib.windowStartYear(newYear, '2026-12-25'), 2026);
    assert.equal(setsLib.windowStartYear(newYear, '2027-01-02'), 2026);
    assert.equal(setsLib.windowStartYear({ start: '10-01', end: '10-31' }, '2027-10-15'), 2027);
});

// ---------------------------------------------------------------------------
// 3. The draw
// ---------------------------------------------------------------------------

function drawAll(sets, type, today, times, { lastTag = null, random = Math.random } = {}) {
    let bags = {};
    const drawn = [];

    for (let i = 0; i < times; i += 1) {
        const result = setsLib.draw({ sets, bags, type, today, lastTag, random });
        if (!result) {
            drawn.push(null);
            continue;
        }
        bags = { ...bags, ...result.bags };
        drawn.push(result);
    }

    return { drawn, bags };
}

test('draw: no repeats until the bag is empty, then a base bag refills', () => {
    const items = ['a', 'b', 'c', 'd', 'e'].map(text => qItem(text));
    const sets = { base: { name: 'Base', type: 'qotd', window: null, items } };
    const { drawn } = drawAll(sets, 'qotd', DAY, 10);

    const firstRound = drawn.slice(0, 5).map(result => result.item.id).sort();
    const secondRound = drawn.slice(5).map(result => result.item.id).sort();
    assert.deepEqual(firstRound, items.map(item => item.id).sort());
    assert.deepEqual(secondRound, items.map(item => item.id).sort());
});

test('draw: an open seasonal set takes every post until used up, then base fills in', () => {
    const sets = {
        base: { name: 'Base', type: 'qotd', window: null, items: [qItem('base one'), qItem('base two')] },
        xmas: { name: 'Christmas', type: 'qotd', window: { start: '12-01', end: '12-26' }, items: [qItem('xmas one'), qItem('xmas two')] }
    };

    const { drawn } = drawAll(sets, 'qotd', DAY, 4);
    assert.deepEqual(drawn.slice(0, 2).map(result => result.setId), ['xmas', 'xmas']);
    assert.ok(drawn.slice(0, 2).every(result => result.seasonal));
    assert.deepEqual(drawn.slice(2).map(result => result.setId), ['base', 'base']);
    assert.ok(!drawn[2].seasonal);

    // Outside the window, the seasonal set is never used.
    const summer = drawAll(sets, 'qotd', '2026-07-01', 3).drawn;
    assert.ok(summer.every(result => result.setId === 'base'));
});

test('draw: a seasonal bag refills once per window year, not when it runs dry', () => {
    const sets = { ny: { name: 'New Year', type: 'wyr', window: { start: '12-20', end: '01-03' }, items: [wItem('A', 'B')] } };

    const first = setsLib.draw({ sets, bags: {}, type: 'wyr', today: '2026-12-31' });
    assert.equal(first.bags.ny.cycle, 2026);

    // Same season, across the new year: already used, nothing left, no base to fall to.
    assert.equal(setsLib.draw({ sets, bags: first.bags, type: 'wyr', today: '2027-01-02' }), null);

    // Next season: full again.
    const next = setsLib.draw({ sets, bags: first.bags, type: 'wyr', today: '2027-12-20' });
    assert.equal(next.item.id, sets.ny.items[0].id);
    assert.equal(next.bags.ny.cycle, 2027);
});

test('draw: sets are weighted by what they have left', () => {
    const sets = {
        small: { name: 'Small', type: 'qotd', window: null, items: [qItem('s1')] },
        big: { name: 'Big', type: 'qotd', window: null, items: [qItem('b1'), qItem('b2'), qItem('b3')] }
    };
    // Four items in all, small first: a roll under 0.25 lands in small.
    assert.equal(setsLib.draw({ sets, bags: {}, type: 'qotd', today: DAY, random: () => 0.2 }).setId, 'small');
    assert.equal(setsLib.draw({ sets, bags: {}, type: 'qotd', today: DAY, random: () => 0.3 }).setId, 'big');
});

test('draw: avoids the last tag when it can, never restricts untagged items', () => {
    const sets = { base: { name: 'Base', type: 'qotd', window: null, items: [qItem('m1', 'music'), qItem('m2', 'music'), qItem('art one', 'art')] } };

    for (let i = 0; i < 20; i += 1) {
        const result = setsLib.draw({ sets, bags: {}, type: 'qotd', today: DAY, lastTag: 'music' });
        assert.equal(result.item.tag, 'art');
    }

    // Only music left: music it is.
    const onlyMusic = { base: { ...sets.base, items: sets.base.items.slice(0, 2) } };
    assert.equal(setsLib.draw({ sets: onlyMusic, bags: {}, type: 'qotd', today: DAY, lastTag: 'music' }).item.tag, 'music');

    const untagged = { base: { name: 'Base', type: 'qotd', window: null, items: [qItem('plain')] } };
    assert.equal(setsLib.draw({ sets: untagged, bags: {}, type: 'qotd', today: DAY, lastTag: 'music' }).item.text, 'plain');
});

test('draw: removed items drop out of the bag and added items join it', () => {
    const a = qItem('a');
    const b = qItem('b');
    const c = qItem('c');
    const bags = { base: { cycle: null, used: [a.id, 'gone-id'] } };
    const sets = { base: { name: 'Base', type: 'qotd', window: null, items: [a, b, c] } };

    const bag = setsLib.currentBag(sets.base, bags.base, DAY);
    assert.deepEqual(bag.used, [a.id]);
    assert.deepEqual(setsLib.remainingItems(sets.base, bag).map(item => item.text), ['b', 'c']);
});

test('draw: nothing to draw returns null', () => {
    assert.equal(setsLib.draw({ sets: {}, bags: {}, type: 'qotd', today: DAY }), null);

    const disabled = { base: { name: 'Base', type: 'qotd', enabled: false, window: null, items: [qItem('x')] } };
    assert.equal(setsLib.draw({ sets: disabled, bags: {}, type: 'qotd', today: DAY }), null);

    const wrongType = { base: { name: 'Base', type: 'wyr', window: null, items: [wItem('x', 'y')] } };
    assert.equal(setsLib.draw({ sets: wrongType, bags: {}, type: 'qotd', today: DAY }), null);
});

// ---------------------------------------------------------------------------
// 4. The tick
// ---------------------------------------------------------------------------

test('tick: not due before the slot, posts at the slot, then already handled', async () => {
    writeSets(baseSets());

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT - MINUTE), 'not-due');
    assert.equal(posted.length, 0);

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'posted');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].embeds[0].data.title, copy.QOTD_TITLE);

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + MINUTE), 'already-handled');
    assert.equal(posted.length, 1);

    const handled = diskState().guilds[GUILD].handled.qotd;
    assert.equal(handled.dateKey, DAY);
    assert.equal(handled.result, 'posted');
    assert.equal(handled.messageId, 'msg-1');
});

test('tick: a restart inside the grace window posts once', async () => {
    writeSets(baseSets());

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + 3 * HOUR), 'posted');

    // Restart: memory gone, file kept.
    store._reset();
    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + 3 * HOUR + MINUTE), 'already-handled');
    assert.equal(posted.length, 1);
});

test('tick: past the grace limit records skipped-late and posts nothing', async () => {
    writeSets(baseSets());

    // QOTD after 6:00 PM.
    assert.equal(await qotd.runSlot(GUILD, 'qotd', WYR_AT), 'skipped-late');
    assert.equal(posted.length, 0);
    assert.equal(diskState().guilds[GUILD].handled.qotd.result, 'skipped-late');
    assert.match(staffLogs[0].title, /Skipped/);

    // WYR still posts at 11:59 PM.
    assert.equal(await qotd.runSlot(GUILD, 'wyr', WYR_AT + 5 * HOUR + 59 * MINUTE), 'posted');
});

test('tick: handled is on disk before the reactions are added, A before B', async () => {
    writeSets(baseSets());
    const seenAtReaction = [];
    onReact = async () => {
        seenAtReaction.push(diskState().guilds[GUILD].handled.wyr?.result);
    };

    assert.equal(await qotd.runSlot(GUILD, 'wyr', WYR_AT), 'posted');
    assert.deepEqual(seenAtReaction, ['posted', 'posted']);
    assert.deepEqual(reactions.map(([, emoji]) => emoji), [copy.REACTION_A, copy.REACTION_B]);
});

test('tick: a failure before the send is retried and not marked handled', async () => {
    writeSets(baseSets());
    channel = textChannel(CHANNEL, { fail: true });

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'post-failed');
    assert.equal(store.guildState(GUILD).handled.qotd, null);
    assert.deepEqual(store.guildState(GUILD).bags, {});

    // Throttled: a second failure a minute later writes no second log.
    await qotd.runSlot(GUILD, 'qotd', QOTD_AT + MINUTE);
    assert.equal(staffLogs.length, 1);

    channel = textChannel(CHANNEL);
    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + 2 * MINUTE), 'posted');
});

test('tick: missing permissions block the post; missing AddReactions does not', async () => {
    writeSets(baseSets());

    permissionSet.delete('EmbedLinks');
    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'no-permission');
    assert.equal(posted.length, 0);
    assert.match(staffLogs[0].description, /EmbedLinks/);

    permissionSet = new Set(ALL_PERMISSIONS);
    permissionSet.delete('AddReactions');
    assert.equal(await qotd.runSlot(GUILD, 'wyr', WYR_AT), 'posted');
    assert.ok(staffLogs.some(log => /Reactions Failed/.test(log.title) && /AddReactions/.test(log.description)));
});

test('tick: no content records it, logs once across days, posts nothing', async () => {
    writeSets({});

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'no-content');
    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + 24 * HOUR), 'no-content');
    assert.equal(staffLogs.filter(log => /No Question of the Day/.test(log.title)).length, 1);
    assert.equal(posted.length, 0);
});

test('tick: an unreadable sets file is left alone and retried', async () => {
    fs.mkdirSync(path.dirname(store.SETS_PATH), { recursive: true });
    fs.writeFileSync(store.SETS_PATH, '{ broken');

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'sets-unreadable');
    assert.equal(fs.readFileSync(store.SETS_PATH, 'utf8'), '{ broken');
    assert.equal(store.guildState(GUILD).handled.qotd, null);
});

test('tick: a rehearsal logs a sample once a day and uses nothing up', async () => {
    writeSets(baseSets());
    qotd._setEnabled(false);

    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT), 'rehearsal');
    assert.equal(await qotd.runSlot(GUILD, 'qotd', QOTD_AT + MINUTE), 'already-handled');
    assert.equal(posted.length, 0);
    assert.equal(staffLogs.length, 1);
    assert.match(staffLogs[0].title, /Rehearsal/);
    assert.deepEqual(store.guildState(GUILD).bags, {});
    assert.equal(store.guildState(GUILD).recent.length, 0);
});

test('tick: posts record the last tag and the recent list', async () => {
    writeSets({ base: { name: 'Base', type: 'qotd', window: null, items: [qItem('tagged?', 'music')] } });

    await qotd.runSlot(GUILD, 'qotd', QOTD_AT);
    const entry = store.guildState(GUILD);
    assert.equal(entry.lastTag.qotd, 'music');
    assert.equal(entry.recent.length, 1);
    assert.equal(entry.recent[0].type, 'qotd');
});

// ---------------------------------------------------------------------------
// 5. Daylight saving
// ---------------------------------------------------------------------------

async function simulateDay(startUtc) {
    const times = { qotd: [], wyr: [] };

    for (let t = startUtc; t < startUtc + 24 * HOUR; t += MINUTE) {
        const before = posted.length;
        await qotd.runQotdTick(t);
        if (posted.length > before) {
            for (const payload of posted.slice(before)) {
                times[payload.embeds[0].data.title === copy.WYR_TITLE ? 'wyr' : 'qotd'].push(t);
            }
        }
    }

    return times;
}

test('DST: the March changeover day posts once per slot at the clock time', async () => {
    writeSets(baseSets());

    // Sunday March 8 2026 starts at 05:00 UTC (EST); clocks jump at 2:00 AM to EDT.
    const times = await simulateDay(Date.UTC(2026, 2, 8, 5, 0));
    assert.deepEqual(times.qotd, [Date.UTC(2026, 2, 8, 14, 0)]);
    assert.deepEqual(times.wyr, [Date.UTC(2026, 2, 8, 22, 0)]);
});

test('DST: the November changeover day posts once per slot at the clock time', async () => {
    writeSets(baseSets());

    // Sunday Nov 1 2026 starts at 04:00 UTC (EDT); clocks fall back at 2:00 AM to EST.
    const times = await simulateDay(Date.UTC(2026, 10, 1, 4, 0));
    assert.deepEqual(times.qotd, [Date.UTC(2026, 10, 1, 15, 0)]);
    assert.deepEqual(times.wyr, [Date.UTC(2026, 10, 1, 23, 0)]);
});

// ---------------------------------------------------------------------------
// 6. The posts
// ---------------------------------------------------------------------------

test('posts: QOTD and WYR embeds, footers and no pings', () => {
    const base = { set: { name: 'Base' }, seasonal: false };

    const question = qotd.buildPost('qotd', { ...base, item: qItem('What is up?') });
    assert.equal(question.embeds[0].data.title, '☀️ Question of the Day');
    assert.equal(question.embeds[0].data.description, 'What is up?');
    assert.equal(question.embeds[0].data.footer.text, 'Answer right here in chat');
    assert.equal(question.embeds[0].data.color, motwCopy.COLOR);
    assert.deepEqual(question.allowedMentions, { parse: [] });

    const seasonal = qotd.buildPost('qotd', { set: { name: 'Christmas' }, seasonal: true, item: qItem('Gifts?') });
    assert.equal(seasonal.embeds[0].data.footer.text, 'Christmas · Answer right here in chat');

    const wyr = qotd.buildPost('wyr', { ...base, item: wItem('Fly', 'Swim') });
    assert.equal(wyr.embeds[0].data.title, '🤔 Would You Rather');
    assert.equal(wyr.embeds[0].data.description, '🅰️ **Fly**\n\n**or**\n\n🅱️ **Swim**');
    assert.equal(wyr.embeds[0].data.footer.text, 'Vote with 🅰️ or 🅱️');
    assert.deepEqual(wyr.allowedMentions, { parse: [] });
});

test('posts: every send, reply, editReply, update and followUp in lib/qotd passes no pings', () => {
    const dir = path.join(__dirname, '..', 'lib', 'qotd');
    // Not chained off a call, which skips crypto's createHash(...).update(.
    const calls = /(?<!\))\.(send|reply|editReply|update|followUp)\(/g;

    for (const file of fs.readdirSync(dir)) {
        const source = fs.readFileSync(path.join(dir, file), 'utf8');
        let match;
        while ((match = calls.exec(source))) {
            const argument = source.slice(match.index, match.index + 200);
            // Either built inline with allowedMentions, through a helper that adds it
            // (ephemeral, edit), or a buildPost payload.
            assert.ok(
                /allowedMentions|\((ephemeral|edit)\(|buildPost\(/.test(argument),
                `${file}: ${argument.split('\n')[0]}`
            );
        }
    }
});

// ---------------------------------------------------------------------------
// 7. /qotd
// ---------------------------------------------------------------------------

function fakeInteraction({ userId = OWNER, sub, strings = {}, attachment = null, focused = '' } = {}) {
    const record = { replies: [], edits: [], updates: [], followUps: [], responded: null };

    const interaction = {
        guildId: GUILD,
        commandName: 'qotd',
        user: { id: userId, tag: `${userId}#0001` },
        options: {
            data: [],
            getSubcommand: () => sub,
            getString: (name, required) => {
                if (strings[name] === undefined && required) throw new Error(`missing ${name}`);
                return strings[name] ?? null;
            },
            getAttachment: () => attachment,
            getFocused: () => focused
        },
        async reply(payload) { record.replies.push(payload); },
        async deferReply() {},
        async editReply(payload) { record.edits.push(payload); },
        async update(payload) { record.updates.push(payload); },
        async followUp(payload) { record.followUps.push(payload); },
        async respond(choices) { record.responded = choices; }
    };

    return { interaction, record };
}

function serveFile(text) {
    global.fetch = async () => ({ ok: true, status: 200, text: async () => text });
}

test('command: anyone but the owner is refused', async () => {
    const { interaction, record } = fakeInteraction({ userId: 'someone', sub: 'sets' });
    await command.handleQotdCommand(interaction);

    assert.match(record.replies[0].content, /permission/);
    assert.deepEqual(record.replies[0].allowedMentions, { parse: [] });
    assert.equal(record.edits.length, 0);
});

test('command: upload creates a set, a second upload merges and skips duplicates', async () => {
    serveFile('text,tag\nOne?,a\nTwo?,b\n"",c\n');
    const upload = name => fakeInteraction({
        sub: 'upload',
        strings: { name, type: 'qotd' },
        attachment: { name: 'pack.csv', url: 'https://cdn.example/pack.csv', size: 100 }
    });

    const first = upload('Gamers Base');
    await command.handleQotdCommand(first.interaction);
    assert.match(first.record.edits[0].content, /Created .*Gamers Base.* with 2 items/);
    assert.match(first.record.edits[0].content, /line 4: the question is empty/);

    serveFile('text\nTwo?\nThree?\n');
    const second = upload('gamers base');
    await command.handleQotdCommand(second.interaction);
    assert.match(second.record.edits[0].content, /Added 1 item to .*Gamers Base.*, which now has 3/);

    const sets = qotd.loadGuildSets(GUILD);
    assert.deepEqual(Object.keys(sets), ['gamers-base']);
    assert.equal(sets['gamers-base'].items.length, 3);
    assert.ok(staffLogs.some(log => /Uploaded/.test(log.title)));
});

test('command: upload refuses a name that belongs to the other type', async () => {
    writeSets(baseSets());
    serveFile('a,b\nX,Y\n');
    const { interaction, record } = fakeInteraction({
        sub: 'upload',
        strings: { name: 'Base QOTD', type: 'wyr' },
        attachment: { name: 'w.csv', url: 'https://cdn.example/w.csv', size: 10 }
    });

    await command.handleQotdCommand(interaction);
    assert.match(record.edits[0].content, /is a Question of the Day set/);
});

test('command: replace needs Confirm, and Cancel changes nothing', async () => {
    writeSets(baseSets());
    serveFile('text\nReplacement?\n');
    const run = () => {
        const made = fakeInteraction({
            sub: 'upload',
            strings: { name: 'Base QOTD', type: 'qotd', mode: 'replace' },
            attachment: { name: 'r.csv', url: 'https://cdn.example/r.csv', size: 10 }
        });
        return made;
    };

    const asked = run();
    await command.handleQotdCommand(asked.interaction);
    assert.match(asked.record.edits[0].content, /Replace every item/);
    assert.equal(qotd.loadGuildSets(GUILD).base.items.length, 2);

    const row = asked.record.edits[0].components[0].toJSON();
    const confirmId = row.components[0].custom_id;
    const cancelId = row.components[1].custom_id;

    // Someone else pressing it is refused.
    const intruder = fakeInteraction({ userId: 'someone' });
    intruder.interaction.customId = confirmId;
    await command.handleQotdButton(intruder.interaction);
    assert.match(intruder.record.replies[0].content, /Only the person/);

    const cancel = fakeInteraction();
    cancel.interaction.customId = cancelId;
    await command.handleQotdButton(cancel.interaction);
    assert.match(cancel.record.updates[0].content, /Cancelled/);
    assert.equal(qotd.loadGuildSets(GUILD).base.items.length, 2);

    const again = run();
    await command.handleQotdCommand(again.interaction);
    const confirm = fakeInteraction();
    confirm.interaction.customId = again.record.edits[0].components[0].toJSON().components[0].custom_id;
    await command.handleQotdButton(confirm.interaction);
    assert.match(confirm.record.updates[0].content, /now has 1 item/);
    assert.deepEqual(qotd.loadGuildSets(GUILD).base.items.map(item => item.text), ['Replacement?']);

    // A second press is no longer valid.
    const twice = fakeInteraction();
    twice.interaction.customId = confirm.interaction.customId;
    await command.handleQotdButton(twice.interaction);
    assert.match(twice.record.replies[0].content, /no longer valid/);
});

test('command: toggle, window and delete', async () => {
    writeSets(baseSets());

    const toggle = fakeInteraction({ sub: 'toggle', strings: { name: 'base qotd' } });
    await command.handleQotdCommand(toggle.interaction);
    assert.equal(qotd.loadGuildSets(GUILD).base.enabled, false);

    const window = fakeInteraction({ sub: 'window', strings: { name: 'Base QOTD', window_start: '12-20', window_end: '01-03' } });
    await command.handleQotdCommand(window.interaction);
    assert.deepEqual(qotd.loadGuildSets(GUILD).base.window, { start: '12-20', end: '01-03' });

    const badWindow = fakeInteraction({ sub: 'window', strings: { name: 'Base QOTD', window_start: '02-29', window_end: '03-01' } });
    await command.handleQotdCommand(badWindow.interaction);
    assert.match(badWindow.record.edits[0].content, /02-29/);

    const del = fakeInteraction({ sub: 'delete', strings: { name: 'Base WYR' } });
    await command.handleQotdCommand(del.interaction);
    const confirm = fakeInteraction();
    confirm.interaction.customId = del.record.edits[0].components[0].toJSON().components[0].custom_id;
    await command.handleQotdButton(confirm.interaction);
    assert.equal(qotd.loadGuildSets(GUILD).wyr, undefined);
});

test('command: preview uses nothing up; post-now posts and marks the slot handled', async () => {
    writeSets(baseSets());

    const preview = fakeInteraction({ sub: 'preview', strings: { type: 'wyr' } });
    await command.handleQotdCommand(preview.interaction);
    assert.equal(preview.record.edits[0].embeds[0].data.title, copy.WYR_TITLE);
    assert.deepEqual(store.guildState(GUILD).bags, {});
    assert.equal(posted.length, 0);

    const now = fakeInteraction({ sub: 'post-now', strings: { type: 'qotd' } });
    await command.handleQotdCommand(now.interaction);
    assert.match(now.record.edits[0].content, /Posted the Question of the Day/);
    assert.equal(posted.length, 1);
    assert.equal(store.guildState(GUILD).handled.qotd.dateKey, qotd.todayKey(Date.now()));
});

test('command: export round-trips through upload with the same ids', async () => {
    writeSets(baseSets());

    const exported = fakeInteraction({ sub: 'export', strings: {} });
    await command.handleQotdCommand(exported.interaction);

    const files = exported.record.edits[0].files;
    assert.equal(files.length, 2);

    const qotdFile = files.find(file => file.name === 'base.qotd.json');
    const parsed = setsLib.parseUpload({ filename: qotdFile.name, text: qotdFile.attachment.toString('utf8'), type: 'qotd' });
    assert.deepEqual(parsed.items.map(item => item.id), baseSets().base.items.map(item => item.id));
});

test('command: autocomplete lists sets for the owner, filtered by what is typed and the type', async () => {
    writeSets(baseSets());

    const owner = fakeInteraction({ focused: 'wyr' });
    await command.handleQotdAutocomplete(owner.interaction);
    assert.deepEqual(owner.record.responded.map(choice => choice.value), ['Base WYR']);

    const typed = fakeInteraction({ focused: '', strings: { type: 'qotd' } });
    await command.handleQotdAutocomplete(typed.interaction);
    assert.deepEqual(typed.record.responded.map(choice => choice.value), ['Base QOTD']);

    const other = fakeInteraction({ userId: 'someone' });
    await command.handleQotdAutocomplete(other.interaction);
    assert.deepEqual(other.record.responded, []);

    // Routed ahead of the lobby fallthrough.
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'slash-commands.js'), 'utf8');
    const autocomplete = source.slice(source.indexOf('interaction.isAutocomplete()'), source.indexOf('handleLobbyAutocomplete'));
    assert.match(autocomplete, /commandName === 'qotd'/);
});

// ---------------------------------------------------------------------------
// 8. The state file
// ---------------------------------------------------------------------------

test('store: writes through a temp file and leaves no temp behind', () => {
    store.setHandled(GUILD, 'qotd', { dateKey: DAY, result: 'posted' });
    store.flush();

    assert.equal(diskState().guilds[GUILD].handled.qotd.result, 'posted');
    assert.ok(!fs.existsSync(`${store.STATE_PATH}.tmp`));
    assert.equal(store._isDirty(), false);
});

test('store: an unreadable state file is moved aside, not thrown away', () => {
    fs.writeFileSync(store.STATE_PATH, 'not json');
    store._reset();

    const entry = store.guildState(GUILD);
    assert.equal(entry.handled.qotd, null);
    assert.ok(fs.readdirSync(TEMP).some(file => file.startsWith('qotd-state.json.corrupt-')));
});

test('store: the sets file is written atomically and never over a corrupt one', () => {
    store.updateSets(GUILD, sets => { sets.x = { name: 'X', type: 'qotd', items: [] }; });
    assert.ok(qotd.loadGuildSets(GUILD).x);
    assert.ok(!fs.existsSync(`${store.SETS_PATH}.tmp`));

    fs.writeFileSync(store.SETS_PATH, '{ broken');
    assert.throws(() => store.updateSets(GUILD, () => {}), store.SetsFileError);
    assert.equal(fs.readFileSync(store.SETS_PATH, 'utf8'), '{ broken');
});

test('config: the channel falls back to the Member of the Week channel', () => {
    assert.equal(qotd.qotdConfigFor(GUILD).channelId, CHANNEL);
    assert.equal(qotd.qotdConfigFor('elsewhere'), null);
    assert.deepEqual(qotd.configuredQotdGuildIds(), [GUILD]);
});
