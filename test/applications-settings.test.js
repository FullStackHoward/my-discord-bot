const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const { createSettings, parseSettings } = require('../lib/applications/settings');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'applications-settings-'));
const FILE = path.join(DIR, 'inner', 'settings.json');
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const MINUTE = 60 * 1000;
const ID = '100000000000000001';

const section = changes => ({
    accepting: true, reminders_on: true, kicks_on: true, opened_at: '2026-01-05T12:00:00Z',
    apply_url: 'https://x.test/apply/', rules_url: '', discord_url: 'https://d.test',
    waiting_room_channel_id: ID, apply_channel_id: ID, forum_channel_id: '',
    verified_role_id: ID, staff_role_ids: [ID], reminder_hours: 8, kick_hours: 24,
    staff_reminder_hours: 24, post_removal_days: 7, updated_at: '2026-01-05T12:00:00Z', ...changes
});
const ok = applications => ({ outcome: 'ok', body: { community: 'vicegamers', applications } });
const down = { outcome: 'unavailable', reason: 'the API answered 503' };

let clock, answer, alerts;

function make() {
    const settings = createSettings({
        communities: ['vicegamers'],
        file: FILE,
        fetchSettings: async () => answer,
        alertStaff: async (community, options) => { alerts.push(`${community}: ${options.title}`); },
        now: () => clock
    });
    return settings;
}

async function started() {
    const settings = make();
    await settings.start();
    settings.stop();
    return settings;
}

beforeEach(() => {
    clock = Date.UTC(2026, 0, 5, 12);
    answer = ok(section());
    alerts = [];
    fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
});

test('settings without a rules link are fine: Discord\'s own rules screen replaced it', async () => {
    const { rules_url: _gone, ...withoutRules } = section();
    answer = ok(withoutRules);
    const now = (await started()).get('vicegamers');
    assert.strictEqual(now.accepting, true);
    assert.strictEqual('rulesUrl' in now, false);
});

test('reads the settings, ignoring what it does not know', async () => {
    answer = ok(section({ something_new: 1, rules_url: 'HTTPS://x.test' }));
    const now = (await started()).get('vicegamers');

    assert.strictEqual(now.accepting, true);
    assert.strictEqual(now.forumChannelId, '');
    assert.deepStrictEqual(now.staffRoleIds, [ID]);
    assert.deepStrictEqual([now.recent, now.remindersOn, now.kicksOn], [true, true, true]);
    assert.strictEqual('something_new' in now, false);
});

test('through an outage the settings stay, but reminders and kicks count as off after 10 minutes', async () => {
    const settings = await started();
    answer = down;

    clock += 10 * MINUTE - 1;
    await settings.refresh();
    assert.strictEqual(settings.get('vicegamers').kicksOn, true);

    clock += 1;
    const now = settings.get('vicegamers');
    assert.deepStrictEqual([now.recent, now.remindersOn, now.kicksOn], [false, false, false]);
    assert.deepStrictEqual([now.accepting, now.applyChannelId], [true, ID]);

    answer = ok(section());
    await settings.refresh();
    assert.strictEqual(settings.get('vicegamers').kicksOn, true);
});

test('a restart during an outage uses the saved copy, with reminders and kicks off', async () => {
    await started();
    answer = down;

    const now = (await started()).get('vicegamers');
    assert.strictEqual(now.verifiedRoleId, ID);
    assert.deepStrictEqual([now.recent, now.remindersOn, now.kicksOn], [false, false, false]);
});

test('nothing read yet, or none in the API, is null', async () => {
    assert.strictEqual(make().get('vicegamers'), null);
    answer = down;
    assert.strictEqual((await started()).get('vicegamers'), null);

    answer = ok(section());
    const settings = await started();
    answer = ok(null);
    await settings.refresh();
    assert.strictEqual(settings.get('vicegamers'), null);
    assert.strictEqual((await started()).get('vicegamers'), null);
    assert.strictEqual(settings.get('elsewhere'), null);
});

test('settings that cannot be right are not used', async () => {
    const settings = await started();

    for (const wrong of [
        { kicks_on: 'false' }, { accepting: undefined }, { kick_hours: 0 }, { kick_hours: '24' }, { kick_hours: null },
        { verified_role_id: 100000000000000001 }, { forum_channel_id: 'general' }, { forum_channel_id: null },
        { staff_role_ids: '1' }, { staff_role_ids: [1] }, { opened_at: 'now' }, { apply_url: 'http://x.test' }
    ]) {
        const name = Object.keys(wrong)[0];
        assert.deepStrictEqual(parseSettings(section(wrong)), { problem: `the API sent an unusable ${name}` });
        answer = ok(section({ kick_hours: 48, ...wrong }));
        await settings.refresh();
        assert.strictEqual(settings.get('vicegamers').kickHours, 24);
    }
});

test('a saved copy that is damaged is set aside', async () => {
    await started();
    answer = down;
    for (const content of ['{ "vicegam', 'null', '3', JSON.stringify({ vicegamers: { accepting: 1 } })]) {
        fs.writeFileSync(FILE, content);
        assert.strictEqual((await started()).get('vicegamers'), null, content);
    }
    assert.ok(fs.readdirSync(path.dirname(FILE)).some(name => name.includes('.corrupt-')));
});

test('staff hear once about an hour-long outage, and when it is over', async () => {
    const settings = await started();
    answer = down;

    for (let minute = 0; minute <= 180; minute++) {
        await settings.refresh();
        if (minute === 59) assert.deepStrictEqual(alerts, []);
        clock += MINUTE;
    }
    assert.deepStrictEqual(alerts, ['vicegamers: ⚠️ Application Settings Not Reachable']);

    answer = ok(section());
    await settings.refresh();
    await settings.refresh();
    assert.deepStrictEqual(alerts.slice(1), ['vicegamers: ✅ Application Settings Reachable Again']);
});

test('staff are told even if the copy says closed, or there never was one: applications may be open', async () => {
    answer = ok(section({ accepting: false }));
    const settings = await started();
    answer = down;
    await settings.refresh();
    clock += 120 * MINUTE;
    await settings.refresh();
    assert.strictEqual(alerts.length, 1);

    fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
    const never = await started();
    clock += 120 * MINUTE;
    await never.refresh();
    assert.strictEqual(alerts.length, 2);
});

test('channels the bot already has are ignored if an older API still sends them', () => {
    const { settings } = parseSettings(section({ staff_log_channel_id: ID, chat_channel_id: 'anything' }));
    assert.ok(settings);
    assert.strictEqual('staffLogChannelId' in settings || 'chatChannelId' in settings, false);
});
