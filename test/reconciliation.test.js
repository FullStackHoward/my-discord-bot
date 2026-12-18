// Characterization tests for the hourly reconciliation: what the code does today, not
// what it should do. A title starting "today:" marks behavior that looks like a bug and
// is pinned so a refactor changes it on purpose.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { GatewayRateLimitError } = require('@discordjs/util');
const {
    VG, VC, ROLES, STAFF_USERS, OWNER,
    client, guilds, actions, logs,
    reset, addMember, logTitles, discordError
} = require('./support/membership');
const { runReconciliation } = require('../lib/reconciliation');

const USER = '940000000000000001';
const OTHER = '940000000000000002';

beforeEach(reset);

// ---------------------------------------------------------------------------
// Missing verified roles
// ---------------------------------------------------------------------------

test('a member verified on the other main server is granted the missing role, with no DM', async () => {
    addMember(VG, USER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });

    await runReconciliation();

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
    assert.deepStrictEqual(logTitles(), ['VG: 🔄 Reconciliation: Verified Role Corrected']);
});

test('the same works from Vice Gamers into Vice Creators', async () => {
    addMember(VG, USER, { roles: [ROLES.vgVerified] });
    addMember(VC, USER);

    await runReconciliation();

    assert.deepStrictEqual(actions, [{ grant: ROLES.vcVerified, to: USER }]);
});

test('members verified nowhere else, or already verified here, are left alone', async () => {
    addMember(VG, USER);
    addMember(VC, USER);
    addMember(VG, OTHER, { roles: [ROLES.vgVerified] });
    addMember(VC, OTHER, { roles: [ROLES.vcVerified] });

    await runReconciliation();

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), []);
});

test('staff, bots and the owner are skipped', async () => {
    addMember(VG, USER, { roles: [ROLES.vgStaff] });
    addMember(VG, STAFF_USERS[VG]);
    addMember(VG, OTHER, { bot: true });
    addMember(VG, OWNER);

    for (const id of [USER, STAFF_USERS[VG], OTHER, OWNER]) {
        addMember(VC, id, { roles: [ROLES.vcVerified] });
    }

    await runReconciliation();

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), []);
});

for (const [problem, breakRole] of [
    ['is missing', guild => guild.roles.cache.delete(ROLES.vgVerified)],
    ['sits level with the bot', guild => { guild.roles.cache.get(ROLES.vgVerified).position = 10; }]
]) {
    test(`when the verified role ${problem}, that server is skipped with a log and the other still runs`, async () => {
        addMember(VG, USER);
        addMember(VC, USER, { roles: [ROLES.vcVerified] });
        addMember(VG, OTHER, { roles: [ROLES.vgVerified] });
        addMember(VC, OTHER);
        breakRole(guilds[VG]);

        await runReconciliation();

        assert.deepStrictEqual(actions, [{ grant: ROLES.vcVerified, to: OTHER }]);
        assert.deepStrictEqual(logTitles(), [
            'VG: ⚠️ Reconciliation Skipped',
            'VC: 🔄 Reconciliation: Verified Role Corrected'
        ]);
    });
}

test('a grant that fails is logged and does not stop the next member', async () => {
    addMember(VG, USER, { addError: new Error('Missing Permissions') });
    addMember(VG, OTHER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    addMember(VC, OTHER, { roles: [ROLES.vcVerified] });

    await runReconciliation();

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: OTHER }]);
    assert.deepStrictEqual(logTitles(), [
        'VG: ⚠️ Reconciliation Grant Failed',
        'VG: 🔄 Reconciliation: Verified Role Corrected'
    ]);
    assert.strictEqual(logs[0].fields[0].value, 'Missing Permissions');
});

// ---------------------------------------------------------------------------
// Member lists that fail or come back short
// ---------------------------------------------------------------------------

test('a member fetch is retried once, and a retry that works is not reported', async () => {
    addMember(VG, USER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    guilds[VC].fetchList = () => {
        if (guilds[VC].listFetches === 1) throw new Error('timed out');
        return new Map(guilds[VC].roster);
    };

    await runReconciliation();

    assert.strictEqual(guilds[VC].listFetches, 2);
    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
    assert.deepStrictEqual(logTitles(), ['VG: 🔄 Reconciliation: Verified Role Corrected']);
});

test('a rate-limited member fetch waits as long as Discord asks before its retry', async t => {
    addMember(VG, USER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    guilds[VC].fetchList = () => {
        if (guilds[VC].listFetches === 1) {
            throw new GatewayRateLimitError({ opcode: 8, retry_after: 24.5, meta: { guild_id: VC } }, {});
        }
        return new Map(guilds[VC].roster);
    };

    const delays = [];
    const realSetTimeout = setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
        delays.push(ms);
        return realSetTimeout(fn, 0);
    });

    await runReconciliation();

    assert.strictEqual(guilds[VC].listFetches, 2);
    assert.ok(delays.includes(25500), `waited ${delays.join(', ')}`);
    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
});

test('a server whose member fetch keeps failing is skipped with a log, and nobody is granted on its word', async () => {
    // Only verified on the server that failed, so this pass cannot know.
    addMember(VG, OTHER);
    addMember(VC, OTHER, { roles: [ROLES.vcVerified] });
    guilds[VC].fetchList = () => { throw new Error('timed out'); };

    await runReconciliation();

    assert.strictEqual(guilds[VC].listFetches, 2);
    assert.deepStrictEqual(actions, []);
    assert.strictEqual(logTitles()[0], 'VC: ⚠️ Reconciliation Skipped');
    assert.strictEqual(logs[0].fields[0].value, 'timed out');
});

test('today: a server the bot cannot reach is skipped without telling staff', async () => {
    addMember(VG, USER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    client.guilds.cache.delete(VC);

    await runReconciliation();

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), []);
});

test('today: a member list that came back short is trusted, so anyone missing from it is passed over unreported', async () => {
    for (const id of [USER, OTHER]) {
        addMember(VG, id);
        addMember(VC, id, { roles: [ROLES.vcVerified] });
    }
    guilds[VC].fetchList = () => new Map([[USER, guilds[VC].roster.get(USER)]]);

    await runReconciliation();

    assert.strictEqual(guilds[VC].listFetches, 1);
    assert.strictEqual(guilds[VC].memberCount, 2);
    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
    assert.deepStrictEqual(logTitles(), ['VG: 🔄 Reconciliation: Verified Role Corrected']);
});

// ---------------------------------------------------------------------------
// The pass itself
// ---------------------------------------------------------------------------

test('a second pass started while one is running does nothing', async () => {
    await Promise.all([runReconciliation(), runReconciliation()]);

    assert.deepStrictEqual([VG, VC].map(id => guilds[id].listFetches), [1, 1]);
});

test('a pass that stops early tells every server and does not block the next one', async () => {
    addMember(VG, USER);
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    const { cache } = guilds[VG].roles;
    guilds[VG].roles.cache = null;

    await runReconciliation();

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), [
        'VG: ⚠️ Reconciliation Sweep Failed',
        'VC: ⚠️ Reconciliation Sweep Failed'
    ]);

    guilds[VG].roles.cache = cache;
    await runReconciliation();

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
});
