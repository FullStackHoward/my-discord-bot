// Drives the real Radar code with the DM game registry in front of it and Discord stubbed
// out: which games DM, when a review card posts, what a press on it does to a live match,
// and that the public callout does not care about any of it.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), `radar-dm-gate-${process.pid}-`));
const GUILD = '900000000000000001';
const RADAR_ROLE = '900000000000000010';
const RADAR_CHANNEL = '900000000000000011';
const OWNER = '900000000000000777';

process.env.RADAR_DM_GAMES_STATE_PATH = path.join(TEMP, 'state.json');
process.env.RADAR_DM_ALLOWED_GAMES = '';
process.env.VG_GUILD_ID = GUILD;
process.env.VG_RADAR_ROLE = RADAR_ROLE;
process.env.VG_RADAR_CHANNEL = RADAR_CHANNEL;
process.env.VG_GAME_FORUMS_CHANNEL = '900000000000000013';
process.env.VICER_ADMIN = OWNER;
delete process.env.VG_LOG_CHANNEL;

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');

function stub(request, exports) {
    const filename = require.resolve(request);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const inboxes = new Map();
const callouts = [];
const cards = [];
let cardsFail = false;

function member(id, { optedIn = true } = {}) {
    const sent = [];
    inboxes.set(id, sent);

    return {
        id,
        displayName: `Player ${id}`,
        user: { id, tag: `${id}#0001`, bot: false },
        roles: {
            cache: new Set(optedIn ? [RADAR_ROLE] : []),
            async add(role) { this.cache.add(role); },
            async remove(role) { this.cache.delete(role); }
        },
        async send(payload) {
            sent.push({ kind: 'sent', payload });
            return { async edit(next) { sent.push({ kind: 'edited', payload: next }); return this; } };
        }
    };
}

let roster = new Map();

const guild = {
    id: GUILD,
    name: 'Vice Gamers',
    members: {
        cache: { get: id => roster.get(id) },
        fetch: async id => roster.get(id) || Promise.reject(new Error('Unknown Member'))
    },
    channels: {
        fetch: async id => (id === RADAR_CHANNEL
            ? { id, isTextBased: () => true, async send(payload) { callouts.push(payload); return {}; } }
            : null)
    }
};

stub('../lib/client', { emojis: { cache: [] }, application: null, users: { fetch: async () => null } });
stub('../lib/utils', {
    resolveGuild: async id => (id === GUILD ? guild : null),
    guildLabel: () => 'Vice Gamers',
    canManageRole: () => true,
    respondWithError: async () => {}
});
stub('../lib/staff-log', {
    sendStaffLog: async () => {},
    sendStaffLogMessage: async (guildId, options) => {
        if (cardsFail) return null;
        cards.push(options);
        return { id: `card-${cards.length}`, channelId: 'log' };
    },
    errorField: () => ({ name: 'e', value: 'e' })
});
stub('../lib/activity', { isActivityOwner: id => id === OWNER });

const radar = require('../lib/radar');
const dmGames = require('../lib/radar/dm-games');
const commands = require('../lib/radar/dm-games/commands');

after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

const GAME = 'Deep Rock Galactic';

async function play(members, game = GAME) {
    roster = new Map([...roster, ...members.map(m => [m.id, m])]);
    const entries = radar.radarGamesFor(GUILD);

    for (const m of members) await radar.applyRadarPresence(GUILD, m, new Set([game]));

    return entries.get(game);
}

const kinds = id => (inboxes.get(id) || []).map(record => record.kind);

function interaction({ customId, user = OWNER, values, message, options = {} } = {}) {
    const replies = [];
    return {
        replies,
        customId,
        values,
        message,
        guildId: GUILD,
        user: { id: user, tag: `${user}#0001` },
        isButton: () => !values,
        isStringSelectMenu: () => Boolean(values),
        options: {
            getSubcommand: () => options.subcommand,
            getString: name => options[name] ?? null,
            getFocused: () => options.focused ?? ''
        },
        reply: async payload => { replies.push({ kind: 'reply', payload }); },
        update: async payload => { replies.push({ kind: 'update', payload }); },
        deferReply: async () => {},
        deferUpdate: async () => {},
        editReply: async payload => { replies.push({ kind: 'edit', payload }); },
        respond: async choices => { replies.push({ kind: 'respond', payload: choices }); }
    };
}

beforeEach(() => {
    inboxes.clear();
    callouts.length = 0;
    cards.length = 0;
    cardsFail = false;
    roster = new Map();

    for (const entry of radar.radarGamesFor(GUILD).values()) {
        clearTimeout(entry.dmResetTimer);
        clearTimeout(entry.dmEditTimer);
        clearTimeout(entry.publicResetTimer);
    }
    radar.radarGamesFor(GUILD).clear();

    try { fs.unlinkSync(process.env.RADAR_DM_GAMES_STATE_PATH); } catch {}
    dmGames._reset({ seeds: [] });
});

// ---------------------------------------------------------------------------

test('an undecided game is held, and posts exactly one card that says so', async () => {
    const entry = await play([member('a'), member('b')]);

    // More roster churn: the card must not repeat.
    await radar.evaluateRadarGame(GUILD, GAME);
    await radar.evaluateRadarGame(GUILD, GAME);

    assert.deepEqual(kinds('a'), []);
    assert.deepEqual(kinds('b'), []);
    assert.equal(entry.dmMessages.size, 0);
    assert.equal(cards.length, 1);
    assert.match(cards[0].description, /DMs are held until you allow this game/);
    assert.ok(!/<@a>|<@b>/.test(cards[0].description), 'no member is named');
});

test('pressing Allow on the card sends the held DMs to the live roster', async () => {
    await play([member('a'), member('b')]);
    const id = dmGames.store.getEntry(GUILD, GAME).id;

    const press = interaction({ customId: `radar:dmgame:allow:${id}` });
    await commands.handleDmGameComponent(press);

    assert.deepEqual(kinds('a'), ['sent']);
    assert.deepEqual(kinds('b'), ['sent']);
    assert.equal(press.replies[0].kind, 'update');
    assert.deepEqual(press.replies[0].payload.components, [], 'the buttons come off the card');
    assert.equal(dmGames.store.getEntry(GUILD, GAME).status, 'allowed');
});

test('somebody other than the owner cannot press the card', async () => {
    await play([member('a'), member('b')]);
    const id = dmGames.store.getEntry(GUILD, GAME).id;

    const press = interaction({ customId: `radar:dmgame:allow:${id}`, user: 'a' });
    await commands.handleDmGameComponent(press);

    assert.match(press.replies[0].payload.content, /owner only/);
    assert.equal(dmGames.store.getEntry(GUILD, GAME).status, 'pending');
    assert.deepEqual(kinds('a'), []);
});

test('a blocked game sends nothing and asks nothing, but the public callout still posts', async () => {
    dmGames.store.decide(GUILD, GAME, 'blocked', OWNER);

    await play([member('a'), member('b'), member('c')]);

    assert.deepEqual(kinds('a'), []);
    assert.equal(cards.length, 0);
    assert.equal(callouts.length, 1, 'three players still earn the callout');
});

test('an allowed or seeded game DMs straight away, with no card', async () => {
    dmGames._reset({ seeds: ['deep rock  GALACTIC'] });

    await play([member('a'), member('b')]);

    assert.deepEqual(kinds('a'), ['sent']);
    assert.equal(cards.length, 0);
});

test('a block mid-streak stops the edits; the DMs already sent stay', async () => {
    dmGames.store.decide(GUILD, GAME, 'allowed', OWNER);
    const entry = await play([member('a'), member('b')]);
    assert.deepEqual(kinds('a'), ['sent']);

    await dmGames.decide(GUILD, GAME, 'blocked', OWNER);

    await play([member('c')]);
    await radar.runDmEdits(GUILD, GAME);

    assert.deepEqual(kinds('a'), ['sent'], 'no edit');
    assert.deepEqual(kinds('c'), [], 'and no new DM');
    clearTimeout(entry.dmEditTimer);
});

test('a hard-blocked game never asks, and an Allow does not open it', async () => {
    await play([member('a'), member('b')], 'Wordle');
    assert.equal(cards.length, 0);

    const { note } = await dmGames.decide(GUILD, 'Wordle', 'allowed', OWNER);
    assert.match(note, /RADAR_DM_IGNORED_GAMES/);
    assert.deepEqual(kinds('a'), [], 'still no DM');
});

test('under the blocklist policy an undecided game DMs and still gets one card', async () => {
    dmGames.store.setPolicy(GUILD, 'blocklist');

    await play([member('a'), member('b')]);
    await radar.evaluateRadarGame(GUILD, GAME);

    assert.deepEqual(kinds('a'), ['sent']);
    assert.equal(cards.length, 1);
    assert.match(cards[0].description, /DMs were sent/);
});

test('the solo layout is held too', async () => {
    await play([member('a'), member('lurker', { optedIn: false })]);

    assert.deepEqual(kinds('a'), []);
});

test('opting in mid-match goes through the same gate', async () => {
    const lurker = member('lurker', { optedIn: false });
    await play([member('a'), lurker]);

    lurker.roles.cache.add(RADAR_ROLE);
    await radar.handleGuildMemberUpdate({ roles: { cache: new Set() } }, lurker);

    assert.deepEqual(kinds('lurker'), []);
});

test('a card that cannot post is not retried on every presence event', async () => {
    cardsFail = true;
    await play([member('a'), member('b')]);
    await radar.evaluateRadarGame(GUILD, GAME);

    assert.equal(cards.length, 0);
    assert.equal(dmGames.store.getEntry(GUILD, GAME).cardRequestedAt, null, 'the claim is released for a later restart');

    cardsFail = false;
    await radar.evaluateRadarGame(GUILD, GAME);
    assert.equal(cards.length, 0, 'but not retried in this process');
});

test('boot warns once for a Radar guild with no log channel', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = message => warnings.push(String(message));

    try {
        await dmGames.start([GUILD]);
    } finally {
        console.warn = original;
    }

    assert.equal(warnings.filter(line => /no bot log channel/.test(line)).length, 1);
});

test('match buttons and registry buttons route apart', () => {
    assert.equal(radar.isRadarButton('radar:group:abcd'), true);
    assert.equal(radar.isRadarButton('radar:dmgame:allow:3'), false);
    assert.equal(commands.isDmGameComponent('radar:dmgame:allow:3'), true);
});

test('/radar-dm-games allow takes a name nobody has played yet, and opens a live match', async () => {
    await play([member('a'), member('b')]);

    const command = interaction({ options: { subcommand: 'allow', game: 'deep rock galactic' } });
    command.commandName = 'radar-dm-games';
    await commands.handleRadarDmGamesCommand(command);

    assert.deepEqual(kinds('a'), ['sent']);
    assert.match(command.replies.at(-1).payload, /is allowed/);

    const ahead = interaction({ options: { subcommand: 'allow', game: 'Some Future Game' } });
    ahead.commandName = 'radar-dm-games';
    await commands.handleRadarDmGamesCommand(ahead);
    assert.equal(dmGames.store.getEntry(GUILD, 'some future game').status, 'allowed');
});

test('/radar-dm-games policy reports how many games change', async () => {
    dmGames.store.observe(GUILD, ['One', 'Two']);

    const command = interaction({ options: { subcommand: 'policy', mode: 'blocklist' } });
    command.commandName = 'radar-dm-games';
    await commands.handleRadarDmGamesCommand(command);

    assert.match(command.replies.at(-1).payload, /2 pending games will start sending DMs/);
});

test('a panel select applies the decision and re-renders', async () => {
    dmGames.store.observe(GUILD, ['One', 'Two']);
    const ids = dmGames.store.listEntries(GUILD).map(entry => entry.id);

    const select = interaction({ customId: 'radar:dmgame:panel-block:pending:0', values: ids });
    await commands.handleDmGameComponent(select);

    assert.equal(dmGames.store.getEntry(GUILD, 'One').status, 'blocked');
    assert.equal(dmGames.store.getEntry(GUILD, 'Two').status, 'blocked');
    assert.match(select.replies.at(-1).payload.content, /Blocked: /);
});

test('autocomplete offers registry games and is empty for anyone else', async () => {
    dmGames.store.observe(GUILD, ['Halo Infinite', 'Hades']);

    const owner = interaction({ options: { focused: 'hal' } });
    await commands.handleRadarDmGamesAutocomplete(owner);
    assert.deepEqual(owner.replies[0].payload.map(choice => choice.name), ['Halo Infinite']);

    const stranger = interaction({ user: 'a', options: { focused: '' } });
    await commands.handleRadarDmGamesAutocomplete(stranger);
    assert.deepEqual(stranger.replies[0].payload, []);
});

test('autocomplete leaves out games already in the state the subcommand sets', async () => {
    dmGames.store.observe(GUILD, ['Halo Infinite', 'Hades', 'Hollow Knight']);
    dmGames.store.notePeak(GUILD, 'Halo Infinite', 5);
    dmGames.store.decide(GUILD, 'Halo Infinite', 'allowed', OWNER);
    dmGames.store.decide(GUILD, 'Hollow Knight', 'blocked', OWNER);

    const suggest = async subcommand => {
        const typing = interaction({ options: { subcommand, focused: 'h' } });
        await commands.handleRadarDmGamesAutocomplete(typing);
        return typing.replies[0].payload.map(choice => choice.name);
    };

    // Pending games come first even when a decided one has a higher peak.
    assert.deepEqual(await suggest('allow'), ['Hades', 'Hollow Knight']);
    assert.deepEqual(await suggest('block'), ['Hades', 'Halo Infinite']);
    assert.deepEqual((await suggest('reset')).sort(), ['Halo Infinite', 'Hollow Knight']);
});

test('the callout carries the new two-line subtext', async () => {
    dmGames.store.decide(GUILD, GAME, 'blocked', OWNER);
    await play([member('a'), member('b'), member('c')]);

    const description = callouts[0].embeds[0].toJSON().description;
    const [heading, ...rest] = description.split('\n');

    assert.match(heading, /^## /);
    assert.equal(rest.length, 2);
    assert.match(rest[1], /<#900000000000000013>/);
    assert.ok(description.length < 4096);
    assert.deepEqual(callouts[0].allowedMentions, { parse: [] });
});

test('the /vice-radar join reply says DMs are for multiplayer games', async () => {
    const joiner = member('joiner', { optedIn: false });
    const replies = [];

    await radar.handleViceRadarCommand({
        guildId: GUILD,
        guild: { name: 'Vice Gamers' },
        member: joiner,
        user: joiner.user,
        options: { getString: () => 'join' },
        reply: async payload => { replies.push(payload); }
    });

    assert.match(replies[0].content, /For multiplayer games/);
});
