const os = require('node:os');
const path = require('node:path');

// Set before anything requires lib/config: a guild with an LFG channel (otherwise the
// handler answers with nothing), a throwaway state file, and a free-days file that does
// not exist so only the built-in holidays apply.
const GUILD = '900000000000000001';
process.env.VG_GUILD_ID = GUILD;
process.env.VG_LFG_CHANNEL = '900000000000000002';
process.env.LOBBY_STATE_PATH = path.join(os.tmpdir(), `lobby-when-test-${process.pid}.json`);
process.env.LOBBY_FREE_DAYS_FILE = path.join(os.tmpdir(), `lobby-when-no-such-free-days-${process.pid}.json`);
delete process.env.LOBBY_FREE_DAYS_ENABLED;

const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const commands = require('../lib/lobby/commands');
const state = require('../lib/lobby/state');

const NY = 'America/New_York';
const realNow = Date.now;

afterEach(() => {
    Date.now = realNow;
});

// Runs the `when` autocomplete as New York member at a fixed instant and returns what the
// handler responded with.
async function whenChoices(nowMs, query, tz = NY) {
    Date.now = () => nowMs;
    state.updateProfile(GUILD, 'member-1', { tz });

    let responded = null;
    await commands.handleLobbyAutocomplete({
        guildId: GUILD,
        user: { id: 'member-1' },
        options: { getFocused: () => ({ name: 'when', value: query }) },
        respond: async choices => { responded = choices; }
    });

    return responded;
}

// Wed Dec 9 2026, 3pm EST.
const WEDNESDAY = Date.UTC(2026, 11, 9, 20, 0);
// Tue Nov 24 2026, noon EST, Thanksgiving week.
const THANKSGIVING_WEEK = Date.UTC(2026, 10, 24, 17, 0);

test('an empty query shows evening anchors, then the whole of the weekend', async () => {
    const choices = await whenChoices(WEDNESDAY, '');
    const names = choices.map(choice => choice.name);

    assert.equal(choices.length, 25);
    assert.equal(names[0], 'Today · 5:00 PM');
    assert.ok(names.includes('Tomorrow · 10:00 PM'));
    assert.ok(names.includes('Sat Dec 12 · 10:00 AM'), 'Saturday morning is offered without typing');
    assert.ok(names.includes('Sun Dec 13 · 2:00 PM'));
    assert.ok(!names.some(name => name.includes('Fri Dec 11')), 'Friday waits behind the weekend');

    for (const choice of choices) {
        assert.match(choice.value, /^\d{10}$/, 'values stay epoch seconds');
        assert.ok(choice.name.length <= 100);
    }
});

test('an empty query puts a holiday ahead of the plain days around it', async () => {
    const names = (await whenChoices(THANKSGIVING_WEEK, '')).map(choice => choice.name);

    assert.ok(names.includes('Thu Nov 26 · 10:00 AM'), 'Thanksgiving is offered from the morning');
    assert.ok(!names.some(name => name.startsWith('Fri Nov 27')));
});

test('a typed query is spread over the matching days instead of the first 25', async () => {
    const choices = await whenChoices(WEDNESDAY, 'sat');
    const names = choices.map(choice => choice.name);

    assert.ok(choices.length <= 25);
    assert.ok(names.some(name => name.startsWith('Sat Dec 12')));
    assert.ok(names.some(name => name.startsWith('Sat Dec 19')), 'the second Saturday is reachable');
    assert.ok(names.some(name => name.endsWith('8:00 PM')) || names.some(name => name.endsWith('9:00 PM')),
        'Saturday evening is no longer cut off');
});

test('a narrow query keeps the half hours', async () => {
    const names = (await whenChoices(WEDNESDAY, 'sat 8')).map(choice => choice.name);

    assert.ok(names.includes('Sat Dec 12 · 8:00 PM'));
    assert.ok(names.includes('Sat Dec 12 · 8:30 PM'));
    assert.ok(names.includes('Sat Dec 12 · 8:30 AM'));
});

test('a member with no time zone is sent to set one', async () => {
    Date.now = () => WEDNESDAY;
    state.updateProfile(GUILD, 'no-zone', { tz: null });

    let responded = null;
    await commands.handleLobbyAutocomplete({
        guildId: GUILD,
        user: { id: 'no-zone' },
        options: { getFocused: () => ({ name: 'when', value: '' }) },
        respond: async choices => { responded = choices; }
    });

    assert.equal(responded.length, 1);
    assert.equal(responded[0].value, 'notz');
});
