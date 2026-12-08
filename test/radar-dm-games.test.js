// The pure pieces of the Vice Radar DM game registry: the gate's truth table, the state
// file, the panel builders and the callout copy. The wiring into Radar itself is covered
// in radar-dm-gate.test.js.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), `radar-dm-games-${process.pid}-`));
process.env.RADAR_DM_GAMES_STATE_PATH = path.join(TEMP, 'state.json');

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const plan = require('../lib/radar/dm-plan');
const store = require('../lib/radar/dm-games/store');
const panel = require('../lib/radar/dm-games/panel');
const { radarCta } = require('../lib/radar');

const GUILD = 'g1';
const STATE = process.env.RADAR_DM_GAMES_STATE_PATH;
const DAY = 24 * 60 * 60 * 1000;

after(() => fs.rmSync(TEMP, { recursive: true, force: true }));

beforeEach(() => {
    store._reset({ seeds: [] });
    for (const file of fs.readdirSync(TEMP)) fs.rmSync(path.join(TEMP, file), { force: true });
});

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

test('the gate: full truth table, first match wins', () => {
    const env = new Set(['wordle']);
    const decide = (gameName, status, policy) => plan.dmGameDecision({
        gameName,
        envIgnoredNames: env,
        entry: status ? { status } : null,
        policy
    });

    assert.deepEqual(decide('Wordle', 'allowed', 'blocklist'), { allow: false, reason: 'env' }, 'env beats an Allow');
    assert.deepEqual(decide('Halo', 'blocked', 'blocklist'), { allow: false, reason: 'blocked' });
    assert.deepEqual(decide('Halo', 'allowed', 'allowlist'), { allow: true, reason: 'allowed' });
    assert.deepEqual(decide('Halo', 'pending', 'blocklist'), { allow: true, reason: 'undecided-open' });
    assert.deepEqual(decide('Halo', null, 'blocklist'), { allow: true, reason: 'undecided-open' });
    assert.deepEqual(decide('Halo', 'pending', 'allowlist'), { allow: false, reason: 'undecided-held' });
    assert.deepEqual(decide('Halo', null, undefined), { allow: false, reason: 'undecided-held' }, 'a missing policy holds');
    assert.deepEqual(decide('Halo', null, 'whatever'), { allow: false, reason: 'undecided-held' }, 'an unrecognized policy holds');
});

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

test('a guild with no record, or no file at all, defaults to the allowlist', () => {
    assert.equal(store.policyFor(GUILD), 'allowlist');
    assert.equal(store.getEntry(GUILD, 'Halo'), null);
});

test('a corrupt file is moved aside, the registry starts empty, and a notice is left for boot', () => {
    fs.writeFileSync(STATE, '{ not json');

    assert.equal(store.policyFor(GUILD), 'allowlist');
    const notice = store.takeQuarantineNotice();
    assert.ok(notice && notice.startsWith(`${STATE}.corrupt-`), 'the notice names where it went');
    assert.ok(fs.existsSync(notice), 'and the file is kept for recovery');
    assert.equal(store.takeQuarantineNotice(), null, 'the notice is taken once');
});

test('an unrecognized policy in the file is read as the allowlist', () => {
    fs.writeFileSync(STATE, JSON.stringify({ guilds: { [GUILD]: { policy: 'chaos', games: {} } } }));
    assert.equal(store.policyFor(GUILD), 'allowlist');
});

test('observe learns new games as pending and is idempotent', () => {
    const now = 1_000_000_000_000;
    assert.deepEqual(store.observe(GUILD, ['HELLDIVERS 2'], now), ['name:helldivers 2']);
    assert.deepEqual(store.observe(GUILD, ['helldivers  2'], now), [], 'case and spacing are one game');

    const entry = store.getEntry(GUILD, 'Helldivers 2');
    assert.equal(entry.status, 'pending');
    assert.equal(entry.label, 'HELLDIVERS 2', 'the first name seen is the label');
    assert.equal(entry.id, '1');
});

test('observe refreshes lastSeenAt at most once per ten minutes', () => {
    const now = 1_000_000_000_000;
    store.observe(GUILD, ['Halo'], now);
    store.flush();

    store.observe(GUILD, ['Halo'], now + 5 * 60 * 1000);
    assert.equal(store.getEntry(GUILD, 'Halo').lastSeenAt, now, 'inside the window: untouched');

    store.observe(GUILD, ['Halo'], now + store.OBSERVE_THROTTLE_MS);
    assert.equal(store.getEntry(GUILD, 'Halo').lastSeenAt, now + store.OBSERVE_THROTTLE_MS);
});

test('notePeak keeps the highest headcount', () => {
    store.notePeak(GUILD, 'Halo', 3);
    store.notePeak(GUILD, 'Halo', 2);
    assert.equal(store.getEntry(GUILD, 'Halo').peakConcurrent, 3);
});

test('pruning drops only quiet, low-peak, undecided games', () => {
    const now = 1_000_000_000_000;
    const old = now - store.PRUNE_IDLE_MS - DAY;

    store.observe(GUILD, ['Junk', 'Popular', 'Decided', 'Recent'], old);
    store.notePeak(GUILD, 'Popular', 4, old);
    store.decide(GUILD, 'Decided', 'blocked', 'howard', old);
    store.observe(GUILD, ['Recent'], now);

    const dropped = store.prune(GUILD, now);

    assert.equal(dropped, 1);
    assert.equal(store.getEntry(GUILD, 'Junk'), null);
    assert.ok(store.getEntry(GUILD, 'Popular'), 'reached two players, so kept');
    assert.ok(store.getEntry(GUILD, 'Decided'), 'decided entries are never pruned');
    assert.ok(store.getEntry(GUILD, 'Recent'));
});

test('the cap drops the oldest undecided games first and never a decided one', () => {
    const base = 1_000_000_000_000;
    store.decide(GUILD, 'Keeper', 'allowed', 'howard', base - 10 * DAY);

    const names = Array.from({ length: store.MAX_GAMES_PER_GUILD + 5 }, (_, i) => `Game ${i}`);
    names.forEach((name, i) => store.observe(GUILD, [name], base + i));

    const all = store.listEntries(GUILD);
    assert.equal(all.length, store.MAX_GAMES_PER_GUILD);
    assert.ok(store.getEntry(GUILD, 'Keeper'));
    assert.equal(store.getEntry(GUILD, 'Game 0'), null, 'oldest pending went first');
    assert.ok(store.getEntry(GUILD, `Game ${names.length - 1}`));
});

test('decisions survive a flush and a reload', () => {
    store.decide(GUILD, 'Halo', 'allowed', 'howard');
    store.setPolicy(GUILD, 'blocklist');
    store.flush();
    store._reset({ seeds: [] });

    assert.equal(store.getEntry(GUILD, 'Halo').status, 'allowed');
    assert.equal(store.policyFor(GUILD), 'blocklist');
});

test('reset returns a game to pending and clears who decided it', () => {
    store.decide(GUILD, 'Halo', 'blocked', 'howard');
    const { previous, entry } = store.decide(GUILD, 'Halo', 'pending', 'howard');

    assert.equal(previous, 'blocked');
    assert.equal(entry.status, 'pending');
    assert.equal(entry.decidedBy, null);
});

// ---------------------------------------------------------------------------
// The seed
// ---------------------------------------------------------------------------

test('the seed matches through nameKey, so case and spacing do not matter', () => {
    store._reset({ seeds: ['FORTNITE', 'Battlefield  6'] });

    assert.equal(store.getEntry(GUILD, 'Fortnite').status, 'allowed');
    assert.equal(store.getEntry(GUILD, 'battlefield 6').status, 'allowed');
    assert.equal(store.getEntry(GUILD, 'Fortnite').decidedBy, store.SEED_DECIDER);
});

test('the seed fills missing and pending games and never overrides a decision', () => {
    store.observe(GUILD, ['Minecraft']);
    store.decide(GUILD, 'Fortnite', 'blocked', 'howard');
    store.flush();

    store._reset({ seeds: ['Fortnite', 'Minecraft', 'Halo'] });

    assert.equal(store.getEntry(GUILD, 'Minecraft').status, 'allowed', 'pending became allowed');
    assert.equal(store.getEntry(GUILD, 'Halo').status, 'allowed', 'missing became allowed');
    assert.equal(store.getEntry(GUILD, 'Fortnite').status, 'blocked', 'a Block is never overridden');
    assert.equal(store.getEntry(GUILD, 'Fortnite').decidedBy, 'howard');
});

test('a reset on a seeded game is undone at the next load', () => {
    store._reset({ seeds: ['Fortnite'] });
    store.decide(GUILD, 'Fortnite', 'pending', 'howard');
    assert.ok(store.isSeeded('fortnite'));
    store.flush();

    store._reset({ seeds: ['Fortnite'] });
    assert.equal(store.getEntry(GUILD, 'Fortnite').status, 'allowed');
});

test('an empty seed does nothing', () => {
    store._reset({ seeds: [] });
    assert.deepEqual(store.listEntries(GUILD), []);
});

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

function entries(count, overrides = {}) {
    return Array.from({ length: count }, (_, i) => ({
        id: String(i + 1),
        label: `Game ${i + 1}`,
        status: 'pending',
        peakConcurrent: 2,
        lastSeenAt: Date.now(),
        ...overrides
    }));
}

test('the panel caps each select at 25 and pages the rest', () => {
    const view = panel.reviewPanel({ entries: entries(30), status: 'pending', page: 0 });
    const rows = view.components.map(row => row.toJSON());

    assert.equal(rows.length, 3, 'allow select, block select, navigation');
    assert.equal(rows[0].components[0].options.length, 25);
    assert.equal(rows[0].components[0].max_values, 25);
    assert.match(view.content, /page 1 of 2/);

    const second = panel.reviewPanel({ entries: entries(30), status: 'pending', page: 1 });
    assert.equal(second.components[0].toJSON().components[0].options.length, 5);
});

test('every custom id on the panel is unique and parses back', () => {
    const view = panel.reviewPanel({ entries: entries(30), status: 'pending', page: 1 });
    const ids = view.components.flatMap(row => row.toJSON().components.map(c => c.custom_id));

    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) {
        assert.ok(id.length <= 100);
        assert.ok(panel.parseCustomId(id), `${id} parses`);
    }
});

test('hostile labels are escaped in text and clipped in options', () => {
    const hostile = `*__~~${'x'.repeat(300)}`;
    const view = panel.reviewPanel({ entries: entries(1, { label: hostile }), status: 'pending' });

    assert.ok(view.content.includes('\\*\\_\\_\\~\\~'), 'markdown is escaped in the list');
    assert.ok(view.content.length <= 2000);

    const option = view.components[0].toJSON().components[0].options[0];
    assert.ok(option.label.length <= 100);
    assert.ok(option.description.length <= 100);
});

test('the allowed view offers only Block, the blocked view only Allow', () => {
    const allowed = panel.reviewPanel({ entries: entries(2, { status: 'allowed' }), status: 'allowed' });
    const allowedIds = allowed.components.flatMap(row => row.toJSON().components.map(c => c.custom_id));
    assert.ok(allowedIds.some(id => id.includes('panel-block')));
    assert.ok(!allowedIds.some(id => id.includes('panel-allow')));

    const empty = panel.reviewPanel({ entries: [], status: 'pending' });
    assert.equal(empty.components.length, 1, 'no selects when there is nothing to pick');
    assert.match(empty.content, /Nothing here/);
});

test('the review card names no member and carries both buttons', () => {
    const options = panel.reviewCardOptions({
        entry: { id: '7', label: 'Dead_Space*', firstSeenAt: Date.now() },
        count: 2,
        decision: { allow: false, reason: 'undecided-held' },
        color: 0
    });

    assert.match(options.description, /Dead\\_Space\\\*/);
    assert.match(options.description, /DMs are held until you allow this game/);
    assert.ok(!/<@/.test(options.description));

    const ids = options.components[0].toJSON().components.map(c => c.custom_id);
    assert.deepEqual(ids, ['radar:dmgame:allow:7', 'radar:dmgame:block:7']);
});

test('a decided card loses its buttons; a reset one gets them back', () => {
    const decided = panel.decidedCardPayload({ id: '7', status: 'allowed', decidedBy: '123', decidedAt: 0 });
    assert.deepEqual(decided.components, []);
    assert.match(decided.embeds[0].toJSON().fields.at(-1).value, /allowed by <@123>/);

    const reset = panel.decidedCardPayload({ id: '7', status: 'pending', decidedBy: '123', decidedAt: 0 });
    assert.equal(reset.components.length, 1);
});

// ---------------------------------------------------------------------------
// Callout copy
// ---------------------------------------------------------------------------

test('the callout subtext links both channels when they are set', () => {
    const text = radarCta({ optInChannelId: '111', gameForumsChannelId: '222' });

    assert.match(text, /<#111>/);
    assert.match(text, /<#222>/);
    assert.match(text, /\/vice-radar join/);
    assert.match(text, /multiplayer/);
    assert.match(text, /single-player/);
});

test('the callout subtext falls back to plain channel names', () => {
    const text = radarCta({});

    assert.match(text, /#opt-in/);
    assert.match(text, /#games/);
    assert.ok(!text.includes('<#'));
});

test('each line of the subtext resolves on its own', () => {
    const [first, second] = radarCta({ gameForumsChannelId: '222' }).split('\n');

    assert.match(first, /#opt-in/);
    assert.match(second, /<#222>/);
});

test('the subtext is exactly two lines, with no blank line between them', () => {
    const text = radarCta({ optInChannelId: '111' });

    assert.equal(text.split('\n').length, 2);
    assert.ok(!text.includes('\n\n'));
    assert.ok(!/anytime someone/.test(text), 'the old promise is gone');
});
