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

const { VG, VC, APP, OWNER, logs, reset, ROLES, guilds, addMember, discordError } = require('./support/membership');

const APPLICANT = '970000000000000002';
const STAFF = '970000000000000003';
const application = { id: 12, community: 'vicegamers', discord_id: APPLICANT };

const calls = [];
let answer;
// Changes to what the API sends as the settings.
let sent = {};
const section = changes => ({
    accepting: true, reminders_on: false, kicks_on: false, opened_at: null,
    apply_url: '', rules_url: '', discord_url: '',
    waiting_room_channel_id: '', apply_channel_id: '', forum_channel_id: '',
    verified_role_id: ROLES.vgVerified, staff_role_ids: [], reminder_hours: 8, kick_hours: 24,
    staff_reminder_hours: 24, post_removal_days: 7, ...sent, ...changes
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

beforeEach(() => {
    reset();
    calls.length = 0;
    answer = { outcome: 'ok', body: { changed: true } };
    process.env.APPLICATIONS_BOT_SECRET = 'own';
    sent = {};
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

// Before any other report, because the outbox reads its file once, on the first report.
test('a main chat post saved with a decision before a restart is posted once the website accepts it', async () => {
    const { SERVER_CONFIGS } = require('../lib/config');
    const before = SERVER_CONFIGS[VG].motw;
    const CHAT = '980000000000000009';
    const content = `🎉 Please welcome <@${APPLICANT}>, the newest member of Vice Gamers!`;
    fs.writeFileSync(path.join(DIR, 'applications-outbox.json'), JSON.stringify({
        writes: [{
            id: 1, kind: 'decide', person: APPLICANT, community: 'vicegamers', applicationId: 12,
            path: 'applications/12/decide/', body: { decision: 'approved', decided_by: STAFF }, queuedAt: Date.now(),
            followUp: { kind: 'announce', community: 'vicegamers', person: APPLICANT, content }
        }],
        refusals: [],
        lastAlertAt: null
    }));
    const posted = [];
    guilds[VG].channels.fetch = async id => {
        if (id !== CHAT) throw discordError(10003, 'Unknown Channel');
        return { send: async payload => { posted.push(payload); } };
    };
    try {
        SERVER_CONFIGS[VG].motw = { roleId: '', channelId: CHAT };
        // Any report reads the file and sends what was waiting first.
        await applications.reports.joined({ id: 13, community: 'vicegamers', discord_id: '970000000000000004' });
        await settle();
    } finally {
        SERVER_CONFIGS[VG].motw = before;
    }
    assert.deepStrictEqual(calls.map(call => call[0]), ['applications/12/decide/', 'applications/13/joined/']);
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].content, content);
    assert.deepStrictEqual(posted[0].allowedMentions, { parse: [], users: [APPLICANT] });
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

    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0].guild, VG);
    assert.match(logs[0].description, new RegExp(`<@${APPLICANT}>'s application \\(#12\\)`));
    assert.deepStrictEqual(logs[0].fields.map(field => field.value), ['Staff decided', 'This application is already withdrawn. (409)']);
    assert.doesNotMatch(JSON.stringify(logs), /the note|the reason/);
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

test('the main chat is the Member of the Week channel, else the weekly digest channel', () => {
    const { SERVER_CONFIGS } = require('../lib/config');
    const before = [SERVER_CONFIGS[VG].motw, SERVER_CONFIGS[VG].radar];
    try {
        SERVER_CONFIGS[VG].motw = { roleId: '1', channelId: '980000000000000001' };
        SERVER_CONFIGS[VG].radar = { ...before[1], calloutChannelId: '980000000000000002' };
        assert.strictEqual(applications.mainChatFor('vicegamers'), '980000000000000001');
        SERVER_CONFIGS[VG].motw = { roleId: '1', channelId: undefined };
        assert.strictEqual(applications.mainChatFor('vicegamers'), '980000000000000002');
        SERVER_CONFIGS[VG].radar = { ...before[1], calloutChannelId: undefined };
        assert.strictEqual(applications.mainChatFor('vicegamers'), null);
    } finally {
        [SERVER_CONFIGS[VG].motw, SERVER_CONFIGS[VG].radar] = before;
    }
});

// ---- The waiting room's view of Discord ---------------------------------------------------

test('before a removal, every server that lets people in is asked, and only "unknown member" means not there', async () => {
    const { checkElsewhere } = applications.waitingRoomChecks;
    assert.strictEqual(await checkElsewhere(APPLICANT, VG), 'clear');
    assert.ok(guilds[VC].forcedFetches >= 1 && guilds[APP].forcedFetches >= 1, 'asked Discord, not the cache');

    const cases = [
        ['verified in the other main server', () => addMember(VC, APPLICANT, { roles: [ROLES.vcVerified] }), 'accepted'],
        ['staff in the other main server', () => addMember(VC, APPLICANT, { roles: [ROLES.vcStaff] }), 'accepted'],
        ['accepted on the Application Server', () => addMember(APP, APPLICANT, { roles: [ROLES.accepted] }), 'accepted'],
        ['waiting in the other main server too', () => addMember(VC, APPLICANT), 'clear'],
        ['Discord does not answer', () => { guilds[VC].fetchOne = async () => { throw discordError(0, 'timed out'); }; }, 'unsure'],
        ['the other server cannot be reached', () => { require('./support/membership').client.guilds.cache.delete(VC); }, 'unsure']
    ];
    for (const [name, arrange, expected] of cases) {
        reset();
        arrange();
        assert.strictEqual(await checkElsewhere(APPLICANT, VG), expected, name);
    }
    reset();
    assert.strictEqual(await checkElsewhere(OWNER, VG), 'accepted', 'an owner of another server');
});

test('the waiting room reads complete member lists of every server that lets people in, or none', async () => {
    const { memberLists, acceptedElsewhere } = applications.waitingRoomChecks;
    addMember(VG, APPLICANT);
    addMember(VC, STAFF, { roles: [ROLES.vcVerified] });
    const { lists, own, failed } = await memberLists(VG);
    assert.deepStrictEqual([...lists.keys()], [VG, VC, APP]);
    assert.strictEqual(own, lists.get(VG).members);
    assert.strictEqual(failed, null);
    assert.strictEqual(acceptedElsewhere(STAFF, VG, lists), true);
    assert.strictEqual(acceptedElsewhere(APPLICANT, VG, lists), false);
    assert.strictEqual(acceptedElsewhere(OWNER, VG, lists), true);

    reset();
    addMember(VC, STAFF);
    guilds[VC].memberCount = 40;
    const short = await memberLists(VG);
    assert.strictEqual(short.lists, null, 'a short list is no list');
    assert.ok(short.own, 'this server\'s own list is still there, for the staff reminders');
    assert.ok(short.failed, 'and it says which server failed');
});

test('the waiting room trusts the verified role only if it exists and admin agrees', async () => {
    const { roleProblem, roomsFor } = applications.waitingRoomChecks;
    await applications.refreshSettings();
    assert.strictEqual(roleProblem(guilds[VG], 'vicegamers'), null);

    sent = { verified_role_id: '970000000000000099' };
    await applications.refreshSettings();
    assert.match(roleProblem(guilds[VG], 'vicegamers'), /in admin is not the one the bot gives/);

    sent = {};
    await applications.refreshSettings();
    guilds[VG].roles.cache.delete(ROLES.vgVerified);
    assert.match(roleProblem(guilds[VG], 'vicegamers'), /not in the server any more/);

    assert.deepStrictEqual(roomsFor('vicegamers', { waitingRoomChannelId: '1', applyChannelId: '2' }), ['1', '2']);
    assert.deepStrictEqual(roomsFor('vicegamers', { waitingRoomChannelId: '', applyChannelId: '2' }), ['2']);
});
