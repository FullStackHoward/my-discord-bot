// Running with no Application Server: APP_GUILD_ID unset, as after the server is deleted.
// Each check loads the real config in a fresh process, since config reads .env once.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert');

const VG = '930000000000000001';
const VC = '930000000000000002';
const APP = '930000000000000003';

function run(script, extraEnv = {}) {
    const env = { ...process.env, VG_GUILD_ID: VG, VC_GUILD_ID: VC, ...extraEnv };
    for (const name of Object.keys(env)) {
        if (name.startsWith('APP_') && !(name in extraEnv)) delete env[name];
    }

    const result = spawnSync(process.execPath, ['-e', script], {
        env, cwd: path.join(__dirname, '..'), encoding: 'utf8'
    });
    assert.strictEqual(result.status, 0, result.stderr);
    return result;
}

const CONFIG_SCRIPT = `
    const c = require("./lib/config");
    console.log(JSON.stringify({
        servers: Object.keys(c.SERVER_CONFIGS),
        all: c.ALL_GUILD_IDS,
        logs: Object.keys(c.LOG_CHANNELS)
    }));
`;

test('no Application Server: only the two main servers are configured', () => {
    const out = JSON.parse(run(CONFIG_SCRIPT).stdout);

    assert.deepStrictEqual(out.servers.sort(), [VG, VC].sort());
    assert.deepStrictEqual(out.all, [VG, VC]);
    assert.deepStrictEqual(out.logs.sort(), [VG, VC].sort());
});

test('with an Application Server: all three servers are configured', () => {
    const out = JSON.parse(run(CONFIG_SCRIPT, { APP_GUILD_ID: APP }).stdout);

    assert.deepStrictEqual(out.servers.sort(), [VG, VC, APP].sort());
    assert.deepStrictEqual(out.all, [VG, VC, APP]);
});

test('no Application Server: startup says so once, with no APP_* warnings', () => {
    const result = run(`
        const u = require("./lib/utils");
        u.warnAboutMissingConfig();
        console.log("LABEL:" + u.guildLabel(undefined));
    `);
    const output = result.stdout + result.stderr;

    assert.match(output, /No Application Server configured \(APP_GUILD_ID is unset\)/);
    assert.doesNotMatch(output, /No APP_(PENDING_ROLE|DENIED_ROLE|CHAT|SUBMIT_CHANNEL) configured/);
    assert.doesNotMatch(output, /Application Server sweep is/);
    assert.doesNotMatch(output, /log channel configured for (undefined|the Application Server)/);
    assert.doesNotMatch(output, /LABEL:the Application Server/);
});
