// The two Application Server switches, each off while the other stays on, and the shared
// verify function. What happens with both on is pinned by verification.test.js,
// reconciliation.test.js and application-sweep.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, beforeEach, after, mock } = require('node:test');
const assert = require('node:assert');
const {
    VG, VC, APP, ROLES,
    config, guilds, actions, logs,
    reset, addMember, logTitles
} = require('./support/membership');

const USER = '960000000000000001';
const STAFF = '960000000000000002';

const START = Date.UTC(2026, 0, 5, 12);
const HOUR = 60 * 60 * 1000;
const STATE_PATH = config.APPLICATION_STATE_PATH;

const MODULES = ['verification', 'reconciliation', 'application-sweep'].map(name => require.resolve(`../lib/${name}`));

let verification, reconciliation, sweep;

// Fresh copies of the modules with the switches set, which is what editing .env and
// restarting does.
function restart({ sweepOn = true, sourceOn = true } = {}) {
    config.APP_SWEEP_ENABLED = sweepOn;
    config.APP_VERIFICATION_SOURCE_ENABLED = sourceOn;
    for (const filename of MODULES) delete require.cache[filename];

    verification = require('../lib/verification');
    reconciliation = require('../lib/reconciliation');
    sweep = require('../lib/application-sweep');
    sweep.loadApplicationState();
}

async function sweepAt(time) {
    mock.timers.setTime(time);
    actions.length = 0;
    logs.length = 0;
    await sweep.runApplicationSweep();
    return actions.map(action => Object.keys(action)[0]);
}

const grants = () => actions.filter(action => action.grant);
const kicks = () => actions.filter(action => action.kick);

mock.timers.enable({ apis: ['Date'], now: START });

beforeEach(() => {
    mock.timers.setTime(START);
    reset();
    fs.rmSync(STATE_PATH, { recursive: true, force: true });
    restart();
});

after(() => mock.timers.reset());

// ---------------------------------------------------------------------------
// Reading the values
// ---------------------------------------------------------------------------

function readSwitches(value) {
    const env = { ...process.env };
    delete env.APP_SWEEP_ENABLED;
    delete env.APP_VERIFICATION_SOURCE_ENABLED;
    if (value !== undefined) env.APP_SWEEP_ENABLED = env.APP_VERIFICATION_SOURCE_ENABLED = value;

    const run = spawnSync(process.execPath, ['-e',
        'const c = require("./lib/config"); console.log(JSON.stringify([c.APP_SWEEP_ENABLED, c.APP_VERIFICATION_SOURCE_ENABLED]))'
    ], { env, cwd: path.join(__dirname, '..'), encoding: 'utf8' });

    return { on: JSON.parse(run.stdout), warnings: run.stderr.trim().split('\n').filter(Boolean) };
}

test('switches: on when unset, blank or anything that means on', () => {
    for (const value of [undefined, '', '  ', 'true', 'TRUE', 'on', '1']) {
        assert.deepStrictEqual(readSwitches(value), { on: [true, true], warnings: [] }, String(value));
    }
});

test('switches: off for anything that clearly means off', () => {
    for (const value of ['false', 'False', ' false ', 'off', 'no', '0']) {
        assert.deepStrictEqual(readSwitches(value), { on: [false, false], warnings: [] }, value);
    }
});

test('switches: a typo leaves them on and is named in the log', () => {
    const { on, warnings } = readSwitches('flase');

    assert.deepStrictEqual(on, [true, true]);
    assert.strictEqual(warnings.length, 2);
    assert.match(warnings[0], /^APP_SWEEP_ENABLED has a value/);
    assert.match(warnings[1], /^APP_VERIFICATION_SOURCE_ENABLED has a value/);
});

test('switches: the startup log states both, and warns only about the sweep on with the source off', () => {
    const utils = require.resolve('../lib/utils');
    const startupLog = (sweepOn, sourceOn) => {
        config.APP_SWEEP_ENABLED = sweepOn;
        config.APP_VERIFICATION_SOURCE_ENABLED = sourceOn;
        delete require.cache[utils];

        const lines = [];
        const log = mock.method(console, 'log', line => lines.push(line));
        const warn = mock.method(console, 'warn', line => lines.push(line));
        try {
            require(utils).warnAboutMissingConfig();
        } finally {
            log.mock.restore();
            warn.mock.restore();
        }

        return {
            sweep: lines.find(line => line.startsWith('Application Server sweep is ')).includes(' is ON'),
            source: lines.find(line => line.startsWith('Application Server as a verification source is ')).includes(' is ON'),
            warned: lines.some(line => line.includes('Turn the sweep off as well'))
        };
    };

    for (const [sweep, source] of [[true, true], [false, true], [false, false], [true, false]]) {
        assert.deepStrictEqual(startupLog(sweep, source), { sweep, source, warned: sweep && !source });
    }
});

// ---------------------------------------------------------------------------
// The sweep off
// ---------------------------------------------------------------------------

test('sweep off: nobody is reminded or removed, and the member list is not fetched', async () => {
    restart({ sweepOn: false });
    addMember(APP, USER, { roles: [ROLES.denied] });
    addMember(APP, '960000000000000003', { roles: [ROLES.accepted] });
    addMember(APP, '960000000000000004', { joinedTimestamp: START - 1000 * HOUR });

    assert.deepStrictEqual(await sweepAt(START), []);
    assert.deepStrictEqual(await sweepAt(START + 48 * HOUR), []);
    assert.deepStrictEqual(logs, []);
    assert.strictEqual(guilds[APP].listFetches, 0);
    assert.strictEqual(fs.existsSync(STATE_PATH), false);
});

test('sweep off: an accepted applicant is still verified on join and removed from the Application Server', async () => {
    restart({ sweepOn: false });
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await verification.handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions.map(action => Object.keys(action)[0]), ['grant', 'kick', 'dm']);
});

test('sweep back on: somebody reminded before it went off gets a new reminder and a full 24 hours', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    assert.deepStrictEqual(await sweepAt(START), ['chat']);

    restart({ sweepOn: false });
    assert.deepStrictEqual(await sweepAt(START + HOUR), []);

    restart();
    const back = START + 72 * HOUR;
    assert.deepStrictEqual(await sweepAt(back), ['chat']);
    assert.deepStrictEqual(await sweepAt(back + 24 * HOUR - 1), []);
    assert.deepStrictEqual(await sweepAt(back + 24 * HOUR), ['kick']);
});

test('sweep off: clocks that could not be cleared from disk are tried again on the next pass', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    await sweepAt(START);
    restart({ sweepOn: false });
    fs.rmSync(STATE_PATH);
    fs.mkdirSync(STATE_PATH);

    await sweepAt(START + HOUR);
    assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Application State Not Saved']);
    assert.match(logs[0].description, /^The sweep is off, but the old reminder timestamps could not be cleared/);

    fs.rmdirSync(STATE_PATH);
    await sweepAt(START + 2 * HOUR);
    assert.deepStrictEqual(logs, []);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')), { applyNudges: {}, joinNudges: {} });
});

// ---------------------------------------------------------------------------
// The Application Server off as a verification source
// ---------------------------------------------------------------------------

test('source off: an accepted applicant who joins is not verified, kicked or DMed', async () => {
    restart({ sourceOn: false });
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await verification.handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
});

test('source off: being verified on the other main server still counts, and is what the DM says', async () => {
    restart({ sourceOn: false });
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await verification.handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions.map(action => Object.keys(action)[0]), ['grant', 'kick', 'dm']);
    assert.match(actions[2].content, /based on your verification status in another Vice Community server/);
    assert.strictEqual(logs[1].fields[0].value, 'Verified from being verified on the other main server.');
});

test('source off: reconciliation ignores the Accepted role but still repairs between the main servers', async () => {
    restart({ sourceOn: false });
    const repaired = '960000000000000003';
    addMember(APP, USER, { roles: [ROLES.accepted] });
    addMember(VG, USER);
    addMember(VC, repaired, { roles: [ROLES.vcVerified] });
    addMember(VG, repaired);

    await reconciliation.runReconciliation();

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: repaired }]);
});

test('source off: reconciliation still removes verified members from the Application Server', async () => {
    restart({ sourceOn: false });
    addMember(APP, USER, { roles: [ROLES.accepted] });
    addMember(VG, USER, { roles: [ROLES.vgVerified] });

    await reconciliation.runReconciliation();

    assert.deepStrictEqual(kicks().map(action => action.from), [APP]);
});

test('source off: verifying on the Application Server goes no further, and on a main server still reaches the other', async () => {
    restart({ sourceOn: false });
    const staff = { id: STAFF, tag: 'staff' };
    addMember(VG, USER);
    addMember(VC, USER);

    assert.strictEqual(await verification.verifyByStaff(addMember(APP, USER), staff), null);
    assert.deepStrictEqual(grants(), [{ grant: ROLES.accepted, to: USER }]);

    actions.length = 0;
    assert.strictEqual(await verification.verifyByStaff(guilds[VG].roster.get(USER), staff), null);
    assert.deepStrictEqual(grants(), [{ grant: ROLES.vgVerified, to: USER }, { grant: ROLES.vcVerified, to: USER }]);
    assert.deepStrictEqual(kicks().map(action => action.from), [APP]);
});

test('source off: the sweep still runs', async () => {
    restart({ sourceOn: false });
    addMember(APP, USER, { roles: [ROLES.denied] });

    assert.deepStrictEqual(await sweepAt(START), ['kick']);
});

// ---------------------------------------------------------------------------
// The shared function, called without a command behind it
// ---------------------------------------------------------------------------

test('verifyByStaff: says what stopped it, and does nothing', async () => {
    const staff = { id: STAFF, tag: 'staff' };
    const blocked = async member => {
        assert.deepStrictEqual([actions, logs], [[], []]);
        return verification.verifyByStaff(member, staff, { onGranted: () => assert.fail('nothing was granted') });
    };

    assert.strictEqual(await blocked(addMember(VG, USER, { roles: [ROLES.vgVerified] })), 'already-verified');
    guilds[VG].roles.cache.get(ROLES.vgVerified).position = 10;
    assert.strictEqual(await blocked(addMember(VG, USER)), 'role-too-high');
    guilds[VG].roles.cache.delete(ROLES.vgVerified);
    assert.strictEqual(await blocked(addMember(VG, USER)), 'role-missing');
    assert.deepStrictEqual([actions, logs], [[], []]);
});

test('verifyByStaff: onGranted runs once the role is on, before the log and the kick', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    let seen;

    await verification.verifyByStaff(addMember(VG, USER), { id: STAFF, tag: 'staff' }, {
        onGranted: () => { seen = [actions.length, logs.length]; }
    });

    assert.deepStrictEqual(seen, [1, 0]);
    assert.strictEqual(logs[0].fields[0].value, `**staff** (<@${STAFF}>)`);
    assert.deepStrictEqual(kicks().map(action => action.from), [APP]);
});

test('verifyByStaff: a refusal from Discord reaches the caller, with nothing logged or passed on', async () => {
    addMember(VC, USER);
    const member = addMember(VG, USER, { addError: new Error('Missing Permissions') });

    await assert.rejects(verification.verifyByStaff(member, { id: STAFF, tag: 'staff' }), /Missing Permissions/);
    assert.deepStrictEqual([actions, logs], [[], []]);
});

test('the verified role is granted in one place only', () => {
    const lib = path.join(__dirname, '..', 'lib');
    const granting = fs.readdirSync(lib, { recursive: true })
        .filter(name => name.endsWith('.js'))
        .flatMap(name => fs.readFileSync(path.join(lib, name), 'utf8').split('\n')
            .filter(line => /roles\.(add|set)\(/.test(line) && /verified/i.test(line))
            .map(() => name));

    assert.deepStrictEqual(granting, ['verification.js']);
});
