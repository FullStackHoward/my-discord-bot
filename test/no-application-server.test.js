// The Application Server is gone (deleted Dec 17, 2026), and so is its code. Each check
// loads the real config in a fresh process, since config reads .env once.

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

test('only the two main servers are configured, even with old APP_* values left in .env', () => {
    const leftovers = { APP_GUILD_ID: APP, APP_VERIFIED_ROLE: '930000000000000031', APP_LOG_CHANNEL: '930000000000000043' };

    for (const extra of [{}, leftovers]) {
        const out = JSON.parse(run(CONFIG_SCRIPT, extra).stdout);
        assert.deepStrictEqual(out.servers.sort(), [VG, VC].sort());
        assert.deepStrictEqual(out.all, [VG, VC]);
        assert.deepStrictEqual(out.logs.sort(), [VG, VC].sort());
    }
});

test('startup says nothing about an Application Server', () => {
    const result = run(`
        const u = require("./lib/utils");
        u.warnAboutMissingConfig();
        console.log("LABEL:" + u.guildLabel("${APP}"));
    `, { APP_GUILD_ID: APP });
    const output = result.stdout + result.stderr;

    assert.doesNotMatch(output, /Application Server|APP_/);
    assert.match(output, new RegExp(`LABEL:${APP}`));
});

test('no Application Server code is left in the bot', () => {
    const fs = require('node:fs');
    const root = path.join(__dirname, '..');
    const files = ['index.js', ...fs.readdirSync(path.join(root, 'lib'), { recursive: true })
        .filter(name => name.endsWith('.js')).map(name => path.join('lib', name))];
    const found = files.filter(name => /APP_GUILD_ID|Application Server|application-sweep|maybeKickFromApplicationServer/
        .test(fs.readFileSync(path.join(root, name), 'utf8')));

    assert.deepStrictEqual(found, []);
});
