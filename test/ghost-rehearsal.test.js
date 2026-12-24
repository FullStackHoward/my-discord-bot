// The Ghost role IDs are set but GHOST_ROLES_ENABLED is off: count, scan and report, and
// change nothing.

process.env.GHOST_ROLES_ENABLED = 'false';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

const {
    VG, activity, logs, kicks, config,
    reset, scanDone, addMember, post, addChannel, makeMessage, statusOf, labelsOf, makeInteraction
} = require('./support/ghost');
const { runGhostScan } = require('../lib/activity/ghost-scan');
const { runActivityRoleSweep } = require('../lib/activity/role-sweep');
const { handlePurgeCommand } = require('../lib/activity/purge');
const { handleActivityCommand } = require('../lib/activity/report');

beforeEach(t => {
    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
    reset();
    scanDone();
});

test('classification matches the behavior before the feature', async () => {
    const old = addMember(VG, 'old');
    const settling = addMember(VG, 'settling', { days: 20 });
    assert.strictEqual(statusOf(old), 'inactive');
    assert.strictEqual(statusOf(settling), 'inactive');
    assert.strictEqual(statusOf(old, { rehearseGhost: true }), 'ghost');

    await post(VG, 'old');
    assert.strictEqual(statusOf(old), 'active');
    assert.deepStrictEqual(labelsOf(old), ['Active']);
});

test('the sweep lists who would be a Ghost and labels them Inactive as before', async () => {
    const member = addMember(VG, 'old');
    await runActivityRoleSweep();
    assert.deepStrictEqual(labelsOf(member), ['Inactive']);

    const report = logs.find(log => log.title === '👻 Would Be Ghost' && log.guild === VG);
    assert.match(report.description, /\*\*1\*\*/);
    assert.match(report.files[0], /old \| old \| joined .* \| messages: 0 \| voice: no/);
});

test('the list is posted as soon as the first scan completes', async () => {
    reset();
    addMember(VG, 'old', { days: 90 });
    addChannel(VG, 'general', [makeMessage(VG, 'old', { ago: 80 })]);
    await runGhostScan();
    assert.match(logs.find(log => log.title === '👻 Would Be Ghost' && log.guild === VG).files[0], /messages: 1/);
});

test('a wrong Ghost role ID does not stop Active and Inactive', () => {
    const guild = addMember(VG, 'x').guild;
    guild.roles.cache.delete(config.SERVER_CONFIGS[VG].activity.ghostRoleId);
    assert.ok(activity.canManageActivityRoles(guild).ok);
});

test('Ghost targets are refused and inactive works', async () => {
    addMember(VG, 'old', { roles: ['inactive'] });
    for (const [target, expected] of [['ghosts', /GHOST_ROLES_ENABLED is not true/], ['both', /GHOST_ROLES_ENABLED is not true/], ['inactive', /\*\*1\*\* member/]]) {
        const interaction = makeInteraction(VG, { target, send_dm: false });
        await handlePurgeCommand(interaction);
        assert.match(interaction.replies.at(-1).content, expected);
    }
    assert.deepStrictEqual(kicks, []);
});

test('/activity shows the rehearsed count and one member\'s engagement', async () => {
    const member = addMember(VG, 'old');
    const summary = makeInteraction(VG, { sub: 'summary' });
    await handleActivityCommand(summary);
    assert.match(summary.replies.at(-1).content, /\*\*Would be Ghost:\*\* 1/);

    const user = makeInteraction(VG, { sub: 'user', member });
    await handleActivityCommand(user);
    assert.match(user.replies.at(-1).content, /Messages since joining \(both servers\):\*\* 0\n\*\*Voice session:\*\* no\n\*\*Would be Ghost:\*\* yes/);
});
