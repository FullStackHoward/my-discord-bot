// How the parts are wired together: what is sent for each report, what staff are told, and
// that nothing happens without the secret.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'applications-'));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
Object.assign(process.env, { APPLICATIONS_DATA_DIR: DIR, BOT_API_SECRET: 'shared', APPLICATIONS_BOT_SECRET: 'own' });

const { VG, VC, guilds, logs, reset, ROLES } = require('./support/membership');

const CHOSEN = '970000000000000001';
const APPLICANT = '970000000000000002';
const STAFF = '970000000000000003';
const application = { id: 12, community: 'vicegamers', discord_id: APPLICANT };

const calls = [];
let answer;
const section = changes => ({
    accepting: true, reminders_on: false, kicks_on: false, opened_at: null,
    apply_url: '', rules_url: '', discord_url: '',
    waiting_room_channel_id: '', apply_channel_id: '', forum_channel_id: '', staff_log_channel_id: CHOSEN,
    verified_role_id: ROLES.vgVerified, staff_role_ids: [], reminder_hours: 8, kick_hours: 24,
    staff_reminder_hours: 24, post_removal_days: 7, ...changes
});

const api = require('../lib/applications/api');
Object.assign(api, {
    fetchSettings: async community => { calls.push(`settings ${community}`); return { outcome: 'ok', body: { community, applications: section() } }; },
    listApplications: async () => { calls.push('list'); return { outcome: 'ok', body: { applications: [] } }; },
    sendWrite: async (target, body) => { calls.push([target, body]); return answer; }
});

// The minute-by-minute refresh would keep the tests running.
const interval = global.setInterval;
global.setInterval = (...args) => interval(...args).unref();

const applications = require('../lib/applications');
const posted = [];

beforeEach(() => {
    reset();
    calls.length = 0;
    posted.length = 0;
    answer = { outcome: 'ok', body: { changed: true } };
    process.env.APPLICATIONS_BOT_SECRET = 'own';
    for (const guild of [VG, VC]) {
        guilds[guild].channels.cache.set(CHOSEN, {
            isTextBased: () => true,
            async send({ embeds }) { posted.push({ guild, ...embeds[0].toJSON() }); }
        });
    }
});

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('without the secret nothing is read, sent or started', async () => {
    for (const value of [undefined, '', ' ']) {
        if (value === undefined) delete process.env.APPLICATIONS_BOT_SECRET;
        else process.env.APPLICATIONS_BOT_SECRET = value;
        await applications.start();
    }
    assert.deepStrictEqual([calls, fs.readdirSync(DIR)], [[], []]);
});

test('each report goes to its own address with what the API expects', async () => {
    const { reports } = applications;
    await reports.joined(application);
    await reports.posted(application, { threadId: '1', messageId: '2' });
    await reports.posted(application, { threadId: '3', messageId: '4', replaces: '1' });
    await reports.postRemoved(application, '3');
    await reports.asked(application, { requestId: 'r', askedBy: STAFF, text: 'Which?' });
    await reports.answerRelayed(application, 5);
    await reports.decided(application, { decision: 'denied', decidedBy: STAFF, reason: 'No.', staffNote: 'n', votes: { yes: 1, no: 2 } });
    await reports.decided(application, { decision: 'approved', decidedBy: STAFF });
    await reports.waived(application);
    await reports.waived(application, { decidedBy: STAFF });

    assert.deepStrictEqual(calls, [
        ['applications/12/joined/', {}],
        ['applications/12/posted/', { thread_id: '1', message_id: '2' }],
        ['applications/12/posted/', { thread_id: '3', message_id: '4', replaces: '1' }],
        ['applications/12/post-removed/', { thread_id: '3' }],
        ['applications/12/ask/', { request_id: 'r', asked_by: STAFF, text: 'Which?' }],
        ['questions/5/relayed/', {}],
        ['applications/12/decide/', { decision: 'denied', decided_by: STAFF, reason: 'No.', staff_note: 'n', votes: { yes: 1, no: 2 } }],
        ['applications/12/decide/', { decision: 'approved', decided_by: STAFF }],
        ['applications/12/waive/', {}],
        ['applications/12/waive/', { decided_by: STAFF }]
    ]);
});

test('starting reads both communities and checks the secret', async () => {
    await applications.start();
    assert.deepStrictEqual(calls, ['settings vicegamers', 'settings vicecreators', 'list']);
    assert.strictEqual(applications.settingsFor('vicegamers').accepting, true);
});

test('a refused update is told to that community\'s staff, without the private note', async () => {
    answer = { outcome: 'refused', status: 409, code: 'already_closed', detail: 'This application is already withdrawn.', body: {} };
    await applications.reports.decided(application, { decision: 'denied', decidedBy: STAFF, reason: 'the reason', staffNote: 'the note' });
    await settle();

    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].guild, VG);
    assert.match(posted[0].description, new RegExp(`<@${APPLICANT}>'s application \\(#12\\)`));
    assert.deepStrictEqual(posted[0].fields.map(field => field.value), ['Staff decided', 'This application is already withdrawn. (409)']);
    assert.doesNotMatch(JSON.stringify(posted), /the note|the reason/);
    assert.deepStrictEqual(logs, []);
});

test('if the staff log chosen in admin does not work, the usual one is used', async () => {
    guilds[VG].channels.cache.delete(CHOSEN);
    answer = { outcome: 'refused', status: 404, code: 'not_found', detail: '', body: {} };
    await applications.reports.joined(application);
    await settle();

    assert.deepStrictEqual(posted, []);
    assert.deepStrictEqual(logs.map(log => [log.guild, log.title]), [[VG, '⚠️ Application Update Refused']]);
    assert.strictEqual(logs[0].fields[1].value, 'No reason given. (404)');
});

test('if the bot may not post in the chosen staff log, the usual one is used', async () => {
    guilds[VG].channels.cache.set(CHOSEN, { isTextBased: () => true, async send() { throw new Error('Missing Permissions'); } });
    answer = { outcome: 'refused', status: 409, code: 'x', detail: 'No.', body: {} };
    await applications.reports.joined({ ...application, id: 13 });
    await settle();
    assert.deepStrictEqual(logs.map(log => log.title), ['⚠️ Application Update Refused']);
});

test('an application something was just reported about is marked, so it is not posted twice', async () => {
    const listed = [{ id: 12, discord_id: APPLICANT, thread_id: '' }, { id: 14, discord_id: STAFF, thread_id: '' }];
    const real = api.listApplications;
    api.listApplications = async () => {
        await applications.reports.posted(application, { threadId: '1', messageId: '2' });
        return { outcome: 'ok', body: { applications: listed } };
    };
    const during = await applications.listApplications('vicegamers');
    api.listApplications = async () => ({ outcome: 'ok', body: { applications: listed } });
    const later = await applications.listApplications('vicegamers');
    api.listApplications = async () => ({ outcome: 'unavailable', reason: 'down' });
    const down = await applications.listApplications('vicegamers');
    api.listApplications = real;

    assert.deepStrictEqual(during.applications.map(one => one.stale), [true, false]);
    assert.deepStrictEqual(later.applications.map(one => one.stale), [false, false]);
    assert.deepStrictEqual(down, { outcome: 'unavailable', reason: 'down' });
});
