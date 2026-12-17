const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert');
const { createOutbox } = require('../lib/applications/outbox');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'applications-outbox-'));
const FILE = path.join(DIR, 'inner', 'outbox.json');
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const ok = { outcome: 'ok', body: { changed: true } };
const down = { outcome: 'unavailable', reason: 'the API answered 503' };
const refused = { outcome: 'refused', status: 409, code: 'already_closed', detail: 'Already denied.', body: {} };

let sent, alerts, refusals, canTell, skew, answer, outbox, followUps;
const boxes = [];

// Settles everything that is ready, without moving the clock.
const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const pass = async ms => { for (let left = ms; left > 0; left -= SECOND) { mock.timers.tick(Math.min(left, SECOND)); await settle(); } };

// Starting another is what a restart is: only the file is kept.
function restart() {
    outbox?.stop();
    outbox = createOutbox({
        file: FILE,
        send: async (path_, body) => { sent.push(path_); return answer(path_, body); },
        tellRefused: async refusal => { if (canTell) refusals.push([refusal.applicationId, refusal.kind, refusal.detail]); return canTell; },
        alertStaff: async (community, options) => { alerts.push(options.title); },
        followUp: async one => { followUps.push(one); },
        now: () => Date.now() + skew
    });
    boxes.push(outbox);
}

const write = (person, name, applicationId = 1) => ({
    kind: name, person, community: 'vicegamers', applicationId, path: `${person}/${name}/`, body: { name }
});
const saved = () => JSON.parse(fs.readFileSync(FILE, 'utf8')).writes.map(one => one.path);

beforeEach(() => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 5, 12) });
    sent = []; alerts = []; refusals = []; followUps = []; canTell = true; skew = 0;
    answer = () => ok;
    fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
    outbox = null;
    restart();
});
afterEach(() => { boxes.splice(0).forEach(box => box.stop()); mock.timers.reset(); });

test('a write is on disk before it is sent, and gone once it is answered', async () => {
    let during;
    answer = () => { during = saved(); return ok; };

    const result = await outbox.add(write('a', 'joined'));

    assert.deepStrictEqual(during, ['a/joined/']);
    assert.deepStrictEqual(result, ok);
    assert.deepStrictEqual(saved(), []);
});

test('only the bot\'s own user can read the file', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined'));
    await settle();
    assert.strictEqual(fs.statSync(FILE).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.dirname(FILE)).mode & 0o777, 0o700);
});

test('one person\'s writes go in order, and a failing one holds up only theirs', async () => {
    answer = target => (target === 'a/ask/' ? down : ok);
    for (const one of [write('a', 'joined'), write('a', 'ask'), write('a', 'decide'), write('b', 'joined'), write('b', 'decide')]) outbox.add(one);
    await settle();

    // a/ask/ gets one early retry when somebody else's goes through, not one after each.
    assert.deepStrictEqual(sent, ['a/joined/', 'a/ask/', 'b/joined/', 'a/ask/', 'b/decide/']);
    assert.deepStrictEqual(saved(), ['a/ask/', 'a/decide/']);

    answer = () => ok;
    await pass(5 * MINUTE);
    assert.deepStrictEqual(sent.slice(-2), ['a/ask/', 'a/decide/']);
    assert.deepStrictEqual(saved(), []);
});

test('a refused write is final, is told to staff, and lets the next one go', async () => {
    answer = target => (target === 'a/decide/' ? refused : ok);
    const decide = outbox.add(write('a', 'decide'));
    outbox.add(write('a', 'post-removed'));
    await settle();

    assert.deepStrictEqual(await decide, refused);
    assert.deepStrictEqual(sent, ['a/decide/', 'a/post-removed/']);
    assert.deepStrictEqual(refusals, [[1, 'decide', 'Already denied.']]);
});

test('retries slow down to one every five minutes', async () => {
    answer = () => down;
    const times = [];
    const start = Date.now();
    outbox.add(write('a', 'joined'));
    await settle();
    let seen = 0;
    for (let second = 0; second <= 1500; second++) {
        if (sent.length > seen) times.push((Date.now() - start) / SECOND);
        seen = sent.length;
        await pass(SECOND);
    }
    assert.deepStrictEqual(times, [0, 5, 15, 35, 75, 155, 315, 615, 915, 1215]);
});

test('once the API answers anybody, everybody else is tried again at once', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined'));
    outbox.add(write('b', 'joined'));
    await pass(10 * MINUTE);
    answer = () => ok;
    sent = [];

    outbox.add(write('c', 'joined'));
    await settle();

    assert.deepStrictEqual(sent, ['c/joined/', 'a/joined/', 'b/joined/']);
});

test('what was waiting is sent after a restart, in order and before anything new', async () => {
    answer = () => down;
    outbox.add(write('a', 'ask'));
    outbox.add(write('a', 'decide'));
    await settle();
    sent = [];
    answer = () => ok;

    restart();
    // Before start(): a button can be pressed while the bot is still starting.
    outbox.add(write('a', 'post-removed'));
    outbox.start();
    await settle();

    assert.deepStrictEqual(sent, ['a/ask/', 'a/decide/', 'a/post-removed/']);
    assert.deepStrictEqual(saved(), []);
});

test('a write cut off by a restart is sent again', async () => {
    answer = () => new Promise(() => {});
    outbox.add(write('a', 'decide'));
    await settle();
    answer = () => ok;

    restart();
    outbox.start();
    await settle();

    assert.deepStrictEqual(sent, ['a/decide/', 'a/decide/']);
    assert.deepStrictEqual(saved(), []);
});

test('what was saved with a waiting write is done once it is accepted, even after a restart', async () => {
    answer = () => down;
    const decision = outbox.add(write('a', 'decide'));
    await settle();
    assert.strictEqual(outbox.whenAccepted(decision, { kind: 'announce', content: 'hi' }), true);
    const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8')).writes[0].followUp;
    assert.deepStrictEqual(onDisk, { kind: 'announce', content: 'hi' });

    restart();
    answer = () => ok;
    outbox.start();
    await settle();

    assert.deepStrictEqual(followUps, [{ kind: 'announce', content: 'hi' }]);
    assert.deepStrictEqual(saved(), []);

    // Once, not again on a later restart.
    restart();
    outbox.start();
    await settle();
    assert.strictEqual(followUps.length, 1);
});

test('what was saved with a write is done without a restart too, once', async () => {
    let release;
    answer = () => new Promise(resolve => { release = resolve; });
    const decision = outbox.add(write('a', 'decide'));
    await settle();
    outbox.whenAccepted(decision, { kind: 'announce', content: 'hi' });
    release(ok);
    await settle();
    assert.deepStrictEqual(followUps, [{ kind: 'announce', content: 'hi' }]);
});

test('what was saved with a refused write is dropped', async () => {
    answer = () => down;
    const decision = outbox.add(write('a', 'decide'));
    await settle();
    outbox.whenAccepted(decision, { kind: 'announce', content: 'hi' });
    answer = () => refused;
    restart();
    outbox.start();
    await settle();
    assert.deepStrictEqual(followUps, []);
    assert.deepStrictEqual(saved(), []);
});

test('nothing is saved with a write that has been answered', async () => {
    const decision = outbox.add(write('a', 'decide'));
    await settle();
    assert.strictEqual(outbox.whenAccepted(decision, { kind: 'announce' }), false);
    assert.strictEqual(outbox.whenAccepted(Promise.resolve(ok), { kind: 'announce' }), false);
    assert.deepStrictEqual(followUps, []);
});

test('a follow-up that fails does not stop the queue', async () => {
    outbox.stop();
    outbox = createOutbox({
        file: FILE,
        send: async path_ => { sent.push(path_); return answer(path_); },
        tellRefused: async () => true,
        alertStaff: async () => {},
        followUp: async () => { throw new Error('Missing Access'); }
    });
    boxes.push(outbox);
    answer = () => down;
    const first = outbox.add(write('a', 'decide'));
    await settle();
    outbox.whenAccepted(first, { kind: 'announce' });
    answer = () => ok;
    const errors = mock.method(console, 'error', () => {});
    await pass(5 * SECOND);
    const second = await outbox.add(write('a', 'joined'));
    await settle();
    errors.mock.restore();
    assert.deepStrictEqual(second, ok);
    assert.deepStrictEqual(sent.slice(-2), ['a/decide/', 'a/joined/']);
});

test('the same write queued twice while waiting is sent once and answers both', async () => {
    answer = () => down;
    const first = outbox.add(write('a', 'joined'));
    const second = outbox.add(write('a', 'joined'));
    outbox.add({ ...write('a', 'joined'), body: { name: 'other' } });
    await settle();
    assert.strictEqual(saved().length, 2);

    answer = () => ok;
    await pass(5 * SECOND);
    assert.deepStrictEqual([await first, await second], [ok, ok]);
    assert.strictEqual(sent.length, 3);
});

test('a reading is out of date about anybody with a write waiting before, during or after it', async () => {
    answer = () => down;
    outbox.add(write('before', 'posted'));
    await settle();

    restart();
    const watch = outbox.watch();
    answer = () => ok;
    await outbox.add(write('during', 'posted'));
    await settle();
    assert.deepStrictEqual(saved(), [], 'both are finished before the reading is');
    answer = () => down;
    outbox.add(write('after', 'posted'));

    assert.deepStrictEqual(['before', 'during', 'after', 'nobody'].map(watch.isStale), [true, true, true, false]);
    watch.end();
    const next = outbox.watch();
    assert.deepStrictEqual(['before', 'during', 'after'].map(next.isStale), [false, false, true]);
    next.end();
});

test('a refusal staff could not be told about is told later, even after a restart', async () => {
    answer = () => refused;
    canTell = false;
    await outbox.add(write('a', 'decide', 7));
    await settle();

    restart();
    outbox.start();
    await pass(6 * MINUTE);
    assert.deepStrictEqual(refusals, []);

    canTell = true;
    await pass(5 * MINUTE);
    assert.deepStrictEqual(refusals, [[7, 'decide', 'Already denied.']]);
    restart();
    outbox.start();
    await pass(10 * MINUTE);
    assert.strictEqual(refusals.length, 1);
});

test('a disk that works again gets what was waiting', async () => {
    answer = () => down;
    fs.mkdirSync(`${FILE}.tmp`, { recursive: true });
    outbox.add(write('a', 'decide'));
    await settle();
    assert.strictEqual(fs.existsSync(FILE), false);

    fs.rmdirSync(`${FILE}.tmp`);
    await pass(10 * SECOND);
    assert.deepStrictEqual(saved(), ['a/decide/']);
});

test('something new getting stuck is told within the hour, though another has been stuck for long', async () => {
    answer = target => (target.startsWith('bad/') ? down : ok);
    outbox.add(write('bad', 'joined', 1));
    await pass(25 * MINUTE);
    assert.strictEqual(alerts.length, 1);

    answer = () => down;
    outbox.add(write('b', 'decide', 2));
    await pass(65 * MINUTE);
    assert.strictEqual(alerts.length, 2);
    await pass(120 * MINUTE);
    assert.strictEqual(alerts.length, 2);
});

test('a restart neither repeats the alert nor forgets to say it is over', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined'));
    await pass(25 * MINUTE);
    restart();
    outbox.start();
    await pass(10 * MINUTE);
    assert.deepStrictEqual(alerts, ['⚠️ Application Updates Waiting']);

    answer = () => ok;
    restart();
    outbox.start();
    await settle();
    assert.deepStrictEqual(alerts.slice(1), ['✅ Application Updates Caught Up']);
});

test('a clock that is set back does not stop the queue', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined'));
    await pass(10 * MINUTE);
    skew = -6 * 60 * MINUTE;
    answer = () => ok;
    await pass(6 * MINUTE);
    assert.deepStrictEqual(saved(), []);
});

test('staff hear about a long wait once, again after six hours, and when it is over', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined', 7));
    await pass(14 * MINUTE);
    assert.deepStrictEqual(alerts, []);

    await pass(60 * MINUTE);
    assert.deepStrictEqual(alerts, ['⚠️ Application Updates Waiting']);
    await pass(6 * 60 * MINUTE);
    assert.strictEqual(alerts.length, 2);

    answer = () => ok;
    await pass(5 * MINUTE);
    assert.strictEqual(alerts.at(-1), '✅ Application Updates Caught Up');
    assert.strictEqual(alerts.length, 3);
});

test('a short wait is nobody\'s business', async () => {
    answer = () => down;
    outbox.add(write('a', 'joined'));
    await pass(10 * MINUTE);
    answer = () => ok;
    await pass(5 * MINUTE);
    assert.deepStrictEqual([saved(), alerts], [[], []]);
});

test('an unreadable file is set aside, not written over, and staff are told', async () => {
    for (const content of ['{ "writes": [', '[]', 'null', '{ "writes": [{ "id": 1 }] }']) {
        fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        fs.writeFileSync(FILE, content);
        alerts = [];

        restart();
        outbox.start();
        await outbox.add(write('a', 'joined'));

        assert.deepStrictEqual(alerts, ['⚠️ Application Queue Unreadable'], content);
        const aside = fs.readdirSync(path.dirname(FILE)).find(name => name.includes('.corrupt-'));
        assert.strictEqual(fs.readFileSync(path.join(path.dirname(FILE), aside), 'utf8'), content);
    }
});

test('a disk that cannot be written to is reported once, and sending goes on', async () => {
    fs.mkdirSync(`${FILE}.tmp`, { recursive: true });

    assert.deepStrictEqual(await outbox.add(write('a', 'joined')), ok);
    assert.deepStrictEqual(await outbox.add(write('a', 'decide')), ok);
    await settle();

    assert.deepStrictEqual(alerts, ['⚠️ Application Queue Not Saved']);
});

test('a problem telling staff does not stop the queue', async () => {
    outbox.stop();
    outbox = createOutbox({
        file: FILE,
        send: async target => { sent.push(target); return refused; },
        tellRefused: () => { throw new Error('Discord is down'); },
        alertStaff: () => new Promise(() => {})
    });
    outbox.add(write('a', 'joined'));
    outbox.add(write('a', 'decide'));
    await settle();
    assert.deepStrictEqual(sent, ['a/joined/', 'a/decide/']);
});
