// The Ghost label with GHOST_ROLES_ENABLED on: who is one, how messages are counted, what
// the history scan does, and who /purge may remove.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
    VG, VC, DAY, IGNORED, config, client, activity, guilds, logs, kicks,
    reset, scanDone, addMember, removeMember, makeMessage, post, sitInVoice, addChannel,
    statusOf, reasonOf, labelsOf, makeInteraction
} = require('./support/ghost');
const { runGhostScan } = require('../lib/activity/ghost-scan');
const { runActivityRoleSweep } = require('../lib/activity/role-sweep');
const { handlePurgeCommand, handlePurgeButton, handlePurgeExemptCommand } = require('../lib/activity/purge');

const scanStatus = guildId => activity.guildState(guildId).ghostScan.status;
const engagement = (guildId, userId) => activity.guildState(guildId).engagement[userId];

beforeEach(t => {
    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
    reset();
    scanDone();
});

// ---------------------------------------------------------------------------
// Who is a Ghost
// ---------------------------------------------------------------------------

test('no messages: settling in at day 29, Ghost at day 30', () => {
    const early = addMember(VG, 'early', { days: 29 });
    const late = addMember(VG, 'late', { days: 30 });

    assert.strictEqual(statusOf(early), 'exempt');
    assert.strictEqual(reasonOf(early), 'settlingIn');
    assert.strictEqual(statusOf(late), 'ghost');
});

test('one message on day 20: Active until day 30, then Ghost', async () => {
    const member = addMember(VG, 'one', { days: 20 });
    await post(VG, 'one');
    assert.strictEqual(statusOf(member), 'active');
    assert.deepStrictEqual(labelsOf(member), ['Active']);

    member.joinedTimestamp -= 9 * DAY;
    assert.strictEqual(statusOf(member), 'active');
    member.joinedTimestamp -= 1 * DAY;
    assert.strictEqual(statusOf(member), 'ghost');

    await runActivityRoleSweep();
    assert.deepStrictEqual(labelsOf(member), ['Ghost']);
});

test('two messages: never a Ghost, and Inactive after going quiet', async () => {
    const member = addMember(VG, 'two', { days: 100 });
    await post(VG, 'two', { ago: 61 });
    await post(VG, 'two', { ago: 60 });
    assert.strictEqual(statusOf(member), 'inactive');
});

test('a qualifying voice session with no messages is not a Ghost, a short one is', async t => {
    const stayed = addMember(VG, 'stayed');
    const left = addMember(VG, 'left');
    await sitInVoice(t, VG, 'stayed', 6);
    await sitInVoice(t, VG, 'left', 2);
    assert.strictEqual(statusOf(stayed), 'active');
    assert.strictEqual(statusOf(left), 'ghost');
});

test('one message in each server is two messages, so a Ghost in neither', async () => {
    const vg = addMember(VG, 'both');
    const vc = addMember(VC, 'both');
    await post(VG, 'both', { ago: 50 });
    assert.strictEqual(statusOf(vc), 'ghost');
    await post(VC, 'both', { ago: 50 });

    assert.strictEqual(statusOf(vg), 'inactive');
    assert.strictEqual(statusOf(vc), 'inactive');
    assert.ok(engagement(VG, 'both').engaged && engagement(VC, 'both').engaged);
});

test('every existing exemption still comes first', () => {
    const cases = [
        ['bot', { bot: true }], ['staff', { roles: ['staff'] }], ['subscriber', { roles: ['tier'] }],
        ['booster', { premium: true }], ['exceptionRole', { roles: ['star'] }], ['newMember', { days: 13 }]
    ];
    for (const [reason, options] of cases) assert.strictEqual(reasonOf(addMember(VG, reason, options)), reason);

    const manual = addMember(VG, 'manual');
    activity.addPurgeExempt(VG, 'manual', '');
    assert.strictEqual(reasonOf(manual), 'manual');
    assert.strictEqual(reasonOf(addMember(VG, guilds[VG].ownerId)), 'owner');
});

test('an unknown join date is never a Ghost', () => {
    const member = addMember(VG, 'unknown');
    member.joinedTimestamp = null;
    assert.strictEqual(statusOf(member), 'inactive');
});

test('while either scan is unfinished, results are what they were before the feature', async () => {
    const quiet = addMember(VG, 'quiet');
    const recent = addMember(VG, 'recent', { days: 20 });
    activity.guildState(VC).ghostScan.status = 'incomplete';

    assert.strictEqual(statusOf(quiet), 'inactive');
    assert.strictEqual(statusOf(recent), 'inactive');
    await post(VG, 'quiet');
    assert.strictEqual(statusOf(quiet), 'active');
});

test('leaving and rejoining starts a fresh count', async () => {
    const member = addMember(VG, 'back');
    await post(VG, 'back');
    await post(VG, 'back');
    assert.strictEqual(statusOf(member), 'active');

    await removeMember(member);
    assert.strictEqual(engagement(VG, 'back'), undefined);

    const again = addMember(VG, 'back', { days: 0 });
    assert.strictEqual(reasonOf(again), 'newMember');
    again.joinedTimestamp -= 30 * DAY;
    assert.strictEqual(statusOf(again), 'ghost');
});

test('leaving one server does not undo what it proved for the other', async () => {
    const vg = addMember(VG, 'mover');
    const vc = addMember(VC, 'mover');
    await post(VG, 'mover', { ago: 50 });
    await post(VG, 'mover', { ago: 50 });
    await removeMember(vg);
    assert.strictEqual(statusOf(vc), 'inactive');
});

test('bots, webhooks, system messages and ignored channels are not counted', async () => {
    addMember(VG, 'x');
    for (const extra of [
        { author: { id: 'x', bot: true } }, { webhookId: '1' }, { system: true }, { channelId: IGNORED },
        { channelId: 'thread', channel: { id: 'thread', parentId: IGNORED, isThread: () => true } }
    ]) await post(VG, 'x', { extra });
    assert.strictEqual(engagement(VG, 'x'), undefined);
});

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

test('a first message leaves a Ghost a Ghost, a second makes them Active', async () => {
    const member = addMember(VG, 'ghost', { roles: ['ghost'] });
    await post(VG, 'ghost');
    assert.deepStrictEqual(labelsOf(member), ['Ghost']);
    await post(VG, 'ghost');
    assert.deepStrictEqual(labelsOf(member), ['Active']);
    assert.ok(logs.some(log => log.fields?.some(field => field.value === 'Ghost → Active')));
});

test('becoming active in one server clears a stale Ghost label in the other', async t => {
    addMember(VG, 'x', { roles: ['ghost'] });
    const other = addMember(VC, 'x', { roles: ['ghost'] });
    await sitInVoice(t, VG, 'x', 6);
    assert.deepStrictEqual(labelsOf(other), []);
});

test('the sweep leaves everyone with at most one label and drops records of people who left', async () => {
    const ghost = addMember(VG, 'g', { roles: ['inactive', 'ghost'] });
    const settling = addMember(VG, 's', { days: 20, roles: ['inactive'] });
    activity.recordMessage(VG, 'gone', '1');
    await runActivityRoleSweep();

    assert.deepStrictEqual(labelsOf(ghost), ['Ghost']);
    assert.deepStrictEqual(labelsOf(settling), []);
    assert.strictEqual(engagement(VG, 'gone'), undefined);
    const report = logs.find(log => log.title === '📊 Daily Activity Sweep' && log.guild === VG);
    assert.strictEqual(report.fields.find(field => field.name === 'Ghost').value, '1');
});

test('removing an exemption relabels to Ghost', async () => {
    const member = addMember(VG, 'x');
    activity.addPurgeExempt(VG, 'x', '');
    await handlePurgeExemptCommand(makeInteraction(VG, { sub: 'remove', user: member }));
    assert.deepStrictEqual(labelsOf(member), ['Ghost']);
});

// ---------------------------------------------------------------------------
// History scan
// ---------------------------------------------------------------------------

test('the scan counts since joining, and a message also seen live only once', async () => {
    reset();
    const once = addMember(VG, 'once', { days: 200 });
    const twice = addMember(VG, 'twice', { days: 200 });
    const rejoined = addMember(VG, 'rejoined', { days: 40 });
    const live = await post(VG, 'once');
    addChannel(VG, 'general', [
        live,
        makeMessage(VG, 'twice', { ago: 190 }), makeMessage(VG, 'twice', { ago: 180 }),
        makeMessage(VG, 'rejoined', { ago: 100 }), makeMessage(VG, 'rejoined', { ago: 90 })
    ]);
    await runGhostScan();

    assert.strictEqual(scanStatus(VG), 'complete');
    assert.strictEqual(scanStatus(VC), 'complete');
    assert.strictEqual(engagement(VG, 'once').messageIds.length, 1);
    assert.strictEqual(statusOf(once), 'ghost');
    assert.strictEqual(statusOf(twice), 'inactive');
    assert.strictEqual(statusOf(rejoined), 'ghost');
});

test('a read error leaves the scan incomplete and nobody a Ghost, and the next sweep retries it', async () => {
    reset();
    const member = addMember(VG, 'x');
    const good = addChannel(VG, 'good', [makeMessage(VG, 'x', { ago: 50 })]);
    const bad = addChannel(VG, 'bad', [makeMessage(VG, 'x', { ago: 50 })], { fail: new Error('boom') });
    await runGhostScan();

    assert.strictEqual(scanStatus(VG), 'incomplete');
    assert.strictEqual(statusOf(member), 'inactive');
    assert.ok(logs.some(log => log.title === '⚠️ Ghost Scan Incomplete' && log.fields.some(field => /#bad: boom/.test(field.value))));

    bad.fail = null;
    await runActivityRoleSweep();
    assert.strictEqual(scanStatus(VG), 'complete');
    assert.strictEqual(good.fetches, 1);
    assert.ok(engagement(VG, 'x').engaged);
});

test('a thread listing that fails also leaves the scan incomplete', async () => {
    reset();
    addMember(VG, 'x');
    guilds[VG].channels.fetchActiveThreads = async () => { throw new Error('no threads'); };
    await runGhostScan();
    assert.strictEqual(scanStatus(VG), 'incomplete');
});

test('hitting the per-channel cap is incomplete, and the next pass carries on from there', async () => {
    reset();
    addMember(VG, 'x', { days: 100 });
    addMember(VG, 'chatty', { days: 100 });
    addChannel(VG, 'busy', [
        ...Array.from({ length: 250 }, (_, i) => makeMessage(VG, 'chatty', { ago: 1 + i / 10 })),
        makeMessage(VG, 'x', { ago: 80 }), makeMessage(VG, 'x', { ago: 81 })
    ]);
    await runGhostScan();
    assert.strictEqual(scanStatus(VG), 'incomplete');
    assert.strictEqual(engagement(VG, 'x'), undefined);

    await runGhostScan();
    assert.strictEqual(scanStatus(VG), 'complete');
    assert.ok(engagement(VG, 'x').engaged);
});

test('channels the bot cannot read are listed in the report', async () => {
    reset();
    addMember(VG, 'x');
    addChannel(VG, 'secret', [], { readable: false });
    await runGhostScan();
    const report = logs.find(log => log.title === '✅ Ghost Scan Complete' && log.guild === VG);
    assert.match(report.fields.find(field => field.name === 'Skipped (No Access)').value, /#secret/);
});

test('a restart reads what was missed before anyone is a Ghost again', async () => {
    reset();
    const member = addMember(VG, 'x');
    const general = addChannel(VG, 'general', [makeMessage(VG, 'x', { ago: 20 })]);
    const silent = addChannel(VG, 'silent', [makeMessage(VG, 'someone', { ago: 10 })]);
    await runGhostScan();
    assert.strictEqual(statusOf(member), 'ghost');

    activity.recordGhostHeartbeat(Date.now() - 3 * DAY);
    activity.flushActivityState(true);
    activity.loadActivityState();
    assert.strictEqual(scanStatus(VG), 'catching-up');
    assert.notStrictEqual(statusOf(member), 'ghost');

    // Heartbeats carry on during the catch-up, and must not hide the gap.
    activity.recordGhostHeartbeat();
    activity.flushActivityState(true);
    activity.loadActivityState();

    const missed = makeMessage(VG, 'x', { ago: 2 });
    general.newest.unshift(missed);
    general.lastMessageId = missed.id;
    const before = silent.fetches;
    await runGhostScan();

    assert.strictEqual(scanStatus(VG), 'complete');
    // The missed message also counts as recent activity.
    assert.strictEqual(activity.getMemberActivity(VG, 'x').lastActiveAt, missed.createdTimestamp);
    assert.strictEqual(statusOf(member), 'active');
    assert.strictEqual(silent.fetches, before);
});

test('a catch-up updates last active even when nobody could be a Ghost', async () => {
    reset();
    scanDone();
    const member = addMember(VG, 'x', { days: 200 });
    activity.guildState(VG).engagement.x = { messageIds: [], voice: false, engaged: true };
    activity.markActive(VG, 'x', Date.now() - 100 * DAY, 'message');
    assert.strictEqual(statusOf(member), 'inactive');

    activity.recordGhostHeartbeat(Date.now() - 3 * DAY);
    activity.noteGhostGap();
    const missed = makeMessage(VG, 'x', { ago: 2 });
    // One channel read before, one never read.
    activity.guildState(VG).ghostScan.completedChannels = ['general'];
    addChannel(VG, 'general', [makeMessage(VG, 'x', { ago: 2.5 })]);
    addChannel(VG, 'new', [missed]);
    await runGhostScan();

    assert.strictEqual(scanStatus(VG), 'complete');
    assert.strictEqual(activity.getMemberActivity(VG, 'x').lastActiveAt, missed.createdTimestamp);
    assert.strictEqual(statusOf(member), 'active');
});

test('the heartbeat stops while disconnected', () => {
    const shard = client.ws.shards.first();
    const scan = activity.guildState(VG).ghostScan;
    scan.lastHeartbeatAt = 5;
    shard.status = 1;
    activity.recordGhostHeartbeat();
    shard.status = 0;
    assert.strictEqual(scan.lastHeartbeatAt, 5);
});

test('older state files load, and a last signal of voice counts as voice', () => {
    fs.writeFileSync(config.ACTIVITY_STATE_PATH, JSON.stringify({
        version: 1,
        guilds: { [VG]: { trackingStartedAt: 1, seeding: { status: 'complete' }, members: {
            v: { lastActiveAt: 5, lastSignal: 'event' }, m: { lastActiveAt: 5, lastSignal: 'message' }
        } } }
    }));
    activity.loadActivityState();
    assert.deepStrictEqual(engagement(VG, 'v'), { messageIds: [], voice: true, engaged: true });
    assert.strictEqual(engagement(VG, 'm'), undefined);
    assert.strictEqual(scanStatus(VG), 'pending');
});

// ---------------------------------------------------------------------------
// /purge
// ---------------------------------------------------------------------------

async function preview(target) {
    const interaction = makeInteraction(VG, { target, send_dm: false });
    await handlePurgeCommand(interaction);
    const reply = interaction.replies.at(-1);
    const customId = reply.components?.[0].components[0].data.custom_id;

    return {
        reply,
        async confirm() {
            const press = makeInteraction(VG, {});
            press.customId = customId;
            await handlePurgeButton(press);
            return press.replies.at(-1);
        }
    };
}

async function oneOfEach() {
    const ghost = addMember(VG, 'ghosty', { roles: ['ghost'] });
    const inactive = addMember(VG, 'quieted', { days: 100, roles: ['inactive'] });
    activity.recordMessage(VG, 'quieted', '1');
    activity.recordMessage(VG, 'quieted', '2');
    return { ghost, inactive };
}

for (const [target, removed] of [['ghosts', ['ghosty']], ['inactive', ['quieted']], ['both', ['ghosty', 'quieted']]]) {
    test(`target ${target} removes only ${removed.join(' and ')}`, async () => {
        await oneOfEach();
        const run = await preview(target);
        assert.deepStrictEqual(kicks, []);
        await run.confirm();
        assert.deepStrictEqual(kicks.map(kick => kick.userId).sort(), removed);

        for (const kick of kicks) assert.match(kick.reason, kick.userId === 'ghosty' ? /^Ghost purge/ : /^Inactive purge/);
        const lines = fs.readFileSync(config.PURGE_LOG_PATH, 'utf8').trim().split('\n').map(JSON.parse);
        for (const line of lines) {
            assert.strictEqual(line.target, target);
            assert.strictEqual(line.status, line.userId === 'ghosty' ? 'ghost' : 'inactive');
        }
    });
}

test('the preview shows messages, join date and voice', async () => {
    await oneOfEach();
    const { reply } = await preview('both');
    assert.match(reply.content, /ghosty \| ghosty \| Ghost \| no recorded activity \| joined \d{4}-\d\d-\d\d \| messages: 0 \| voice: no/);
    assert.match(reply.content, /quieted .* messages: 2\+ \| voice: no/);
    assert.match(reply.content, /Voice tracking started/);
});

test('a label that does not match the computed status is never removable', async () => {
    addMember(VG, 'a', { roles: ['inactive'] });               // reads as Ghost
    addMember(VG, 'b', { roles: ['inactive', 'ghost'] });      // ambiguous
    const { reply } = await preview('both');
    assert.match(reply.content, /Nothing to purge/);
    assert.match(reply.content, /2 with a label that does not match/);
});

test('a candidate who sends a second message before Confirm is dropped', async () => {
    addMember(VG, 'x', { roles: ['ghost'] });
    await post(VG, 'x');
    const run = await preview('ghosts');
    await post(VG, 'x');
    await run.confirm();
    assert.deepStrictEqual(kicks, []);
});

test('a candidate who comes back while the purge is running is dropped at their turn', async () => {
    const first = addMember(VG, 'first', { roles: ['ghost'] });
    addMember(VG, 'second', { roles: ['ghost'] });
    const run = await preview('ghosts');

    const kick = first.kick;
    first.kick = async reason => {
        await kick(reason);
        await post(VG, 'second');
        await post(VG, 'second');
    };
    const reply = await run.confirm();
    assert.deepStrictEqual(kicks.map(k => k.userId), ['first']);
    assert.ok(logs.find(log => log.title === '📋 Purge Complete').fields.some(f => f.name === 'Dropped At Execution' && f.value === '1'));
    assert.ok(reply);
});

test('Ghost targets are refused without a complete scan, inactive is not', async () => {
    await oneOfEach();
    activity.guildState(VC).ghostScan.status = 'catching-up';
    for (const target of ['ghosts', 'both']) assert.match((await preview(target)).reply.content, /scan is not complete/);
    assert.match((await preview('inactive')).reply.content, /\*\*1\*\* member/);
    assert.match((await preview(null)).reply.content, /No valid target/);
});

test('a scan that stops being complete after the preview aborts the purge', async () => {
    await oneOfEach();
    const run = await preview('both');
    activity.noteGhostGap();
    await run.confirm();
    assert.deepStrictEqual(kicks, []);
    assert.ok(logs.some(log => log.title === '🛑 Purge Aborted Before Removing Anyone'));
});

test('lib/activity has exactly one member removal call', () => {
    const dir = path.join(__dirname, '..', 'lib', 'activity');
    const source = fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
    assert.strictEqual(source.match(/\.kick\(/g).length, 1);
    assert.doesNotMatch(source, /\.ban\(/);
});
