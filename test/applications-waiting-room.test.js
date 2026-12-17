// The waiting room: reminders, removals, the report and staff reminders, against a small
// stand-in for Discord and the API, with the clock moved by hand.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const { createWaitingRoom, isWaitingRoomComponent } = require('../lib/applications/waiting-room');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'applications-waiting-room-'));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const GUILD = '830000000000000001';
const APPLY = '830000000000000002';
const ROOM = '830000000000000003';
const VERIFIED = '830000000000000004';
const STAFF_ROLE = '830000000000000005';
const OWNER = '830000000000000006';
const A = '840000000000000001';
const B = '840000000000000002';
const C = '840000000000000003';
const D = '840000000000000004';
const STAFF = '840000000000000009';

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2027-01-10T12:00:00Z');
const discordError = (code, message = `Discord error ${code}`) => Object.assign(new Error(message), { code });

function settingsWith(changes = {}) {
    return {
        recent: true, accepting: true, remindersOn: true, kicksOn: false, openedAt: null,
        applyUrl: 'https://vicegamers.example/apply/', rulesUrl: '', waitingRoomChannelId: ROOM, applyChannelId: APPLY,
        forumChannelId: '', verifiedRoleId: VERIFIED, reminderHours: 8, kickHours: 24, staffReminderHours: 24,
        ...changes
    };
}

let files = 0;

function harness({ settings = settingsWith(), file = path.join(DIR, `state-${files++}.json`) } = {}) {
    const h = {
        now: T0, settings, file, sent: [], dms: [], removed: [], alerts: [], buttons: [], replies: [], edits: [],
        people: new Map(), single: null, peopleDown: false, listing: { outcome: 'ok', applications: [] },
        deciding: new Set(), elsewhere: 'clear', acceptedElsewhere: new Set(), roleProblem: null, listsDown: false,
        channelFails: false, fetchFails: false, kickFails: false, history: [], threads: [], onDm: null
    };
    const members = new Collection();
    const messages = id => ({
        fetch: async () => new Collection(h.history.filter(one => one.channelId === id).map((one, n) => [`${id}-${n}`, one]))
    });
    const guild = {
        id: GUILD,
        ownerId: OWNER,
        members: {
            async fetch({ user, force }) {
                assert.equal(force, true, 'a removal asks Discord, not the cache');
                if (h.fetchFails) throw discordError(0, 'timed out');
                if (!members.has(user)) throw discordError(10007, 'Unknown Member');
                return members.get(user);
            }
        },
        channels: {
            async fetch(id) {
                if (id === APPLY) {
                    return {
                        id,
                        messages: messages(id),
                        async send(payload) {
                            if (h.channelFails) throw discordError(50013, 'Missing Permissions');
                            h.sent.push(payload);
                        }
                    };
                }
                if (id === ROOM) return { id, messages: messages(id) };
                throw discordError(10003, 'Unknown Channel');
            },
            fetchActiveThreads: async () => ({
                threads: new Collection(h.threads.map(thread => [thread.id, { ...thread, messages: messages(thread.id) }]))
            })
        }
    };

    h.guild = guild;
    h.members = members;
    h.add = (id, { joined = T0, roles = [], bot = false, kickable = true, dmFails = false, perk = null } = {}) => {
        const member = {
            id, guild, joinedTimestamp: joined, kickable, perk,
            user: { id, bot, username: `user${id.slice(-3)}` },
            roles: { cache: new Collection(roles.map(role => [role, {}])) },
            async send({ content }) {
                if (h.onDm) await h.onDm(member);
                if (dmFails) throw new Error('Cannot send messages to this user');
                h.dms.push([id, content]);
            }
        };
        members.set(id, member);
        return member;
    };
    h.person = (id, { open = false, lastClosedAt = null, lastClosed = null } = {}) => {
        h.people.set(id, {
            discord_id: id, has_open_application: open, last_closed_at: lastClosedAt,
            communities: {
                vicegamers: { open: open ? { id: 1 } : null, last_closed: lastClosed },
                vicecreators: { open: null, last_closed: null }
            }
        });
    };
    h.post = (id, { channelId = ROOM, parentId = null, system = false, bot = false, webhookId = null, at = h.now } = {}) => {
        h.room.handleMessage({
            guild, author: { id, bot }, member: members.get(id), channelId, channel: { parentId },
            system, webhookId, createdTimestamp: at
        });
    };
    h.room = createWaitingRoom({
        communities: ['vicegamers'],
        guildOf: () => GUILD,
        label: () => 'Vice Gamers',
        getGuild: async () => guild,
        memberLists: async () => (h.listsDown ? null : new Map([[GUILD, { guild, members }]])),
        settingsFor: () => h.settings,
        findPeople: async ids => {
            if (h.peopleDown) return new Map();
            if (ids.length === 1 && h.single) return new Map([[ids[0], h.single]]);
            return new Map(ids.filter(id => h.people.has(id)).map(id => [id, h.people.get(id)]));
        },
        listApplications: async () => h.listing,
        isStaff: member => member.roles.cache.has(STAFF_ROLE),
        isVerified: member => member.roles.cache.has(VERIFIED),
        isOwner: member => member.id === OWNER,
        acceptedElsewhere: id => h.acceptedElsewhere.has(id),
        checkElsewhere: async () => h.elsewhere,
        roleProblem: () => h.roleProblem,
        isDeciding: id => h.deciding.has(id),
        perk: member => member.perk,
        roomsFor: () => [ROOM, APPLY],
        removeFromServer: async (member, reason) => {
            if (h.kickFails) throw discordError(50013, 'Missing Permissions');
            h.removed.push([member.id, reason]);
            members.delete(member.id);
        },
        alertStaff: async (community, options) => { h.alerts.push(options); return true; },
        postWithButton: async (community, options) => { h.buttons.push(options); return { id: 'held' }; },
        file,
        now: () => h.now
    });
    h.at = async hours => {
        h.now = T0 + hours * HOUR;
        await h.room.run();
    };
    h.titles = () => h.alerts.map(alert => alert.title);
    h.mentioned = () => h.sent.flatMap(payload => payload.allowedMentions.users);
    h.press = async ({ customId, staff = true } = {}) => {
        const presser = h.add(STAFF, { roles: staff ? [STAFF_ROLE, VERIFIED] : [VERIFIED] });
        const replies = [];
        await h.room.handleComponent({
            customId: customId ?? h.buttons.at(-1).button.customId,
            guildId: GUILD, member: presser, user: { id: STAFF },
            reply: async payload => replies.push(payload.content),
            deferReply: async () => {},
            editReply: async payload => replies.push(payload.content),
            message: { edit: async payload => h.edits.push(payload) }
        });
        members.delete(STAFF);
        return replies;
    };
    return h;
}

// ---- Report only ---------------------------------------------------------------------

test('with reminders and removals off, nobody is told anything, and staff get the report', async () => {
    const h = harness({ settings: settingsWith({ remindersOn: false }) });
    h.add(A); h.person(A);
    h.add(B); h.person(B, { open: true });
    h.add(C, { perk: 'subscriber' }); h.person(C);
    h.add(D);

    await h.at(0);
    assert.deepEqual(h.titles(), ['📋 Waiting Room Report'], 'the first run reports at once');
    await h.at(25);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.dms, []);
    assert.deepEqual(h.removed, []);

    const report = h.alerts.at(-1);
    assert.equal(report.title, '📋 Waiting Room Report');
    assert.match(report.description, /only shows what would happen/);
    const field = name => report.fields.find(one => one.name.startsWith(name));
    assert.match(field('Over the time limit (1)').value, new RegExp(`<@${A}>`));
    assert.doesNotMatch(field('Over the time limit').value, new RegExp(`<@${C}>`), 'subscribers are listed apart');
    assert.match(field('Subscribers and boosters without an application (1)').value, new RegExp(`<@${C}>.*subscriber`));
    assert.equal(field('With an application').value, '1');
    assert.equal(field('Not known').value, '1');
    assert.match(report.files[0].attachment.toString(), new RegExp(`user001 \\(${A}\\)`));
});

test('the report comes once a day', async () => {
    const h = harness({ settings: settingsWith({ remindersOn: false }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(10);
    await h.at(23.9);
    assert.equal(h.titles().length, 1);
    await h.at(24);
    assert.equal(h.titles().length, 2);
});

// ---- Reminders ------------------------------------------------------------------------

test('a reminder goes out 8 hours after joining, in the apply channel and by DM, once', async () => {
    const h = harness();
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(7.9);
    assert.deepEqual(h.sent, []);

    await h.at(8);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.sent[0].allowedMentions, { parse: [], users: [A] });
    const text = h.sent[0].content;
    assert.match(text, new RegExp(`<@${A}>: you have not applied to Vice Gamers yet`));
    assert.match(text, /https:\/\/vicegamers\.example\/apply\//);
    assert.match(text, /signed in with the Discord account/);
    assert.match(text, new RegExp(`referred by a member\\? Say so in <#${ROOM}>`));
    assert.doesNotMatch(text, /removed/, 'no removal is threatened while removals are off');
    assert.equal(h.dms.length, 1);
    assert.equal(h.dms[0][0], A);

    await h.at(9);
    await h.at(20);
    assert.equal(h.sent.length, 1, 'reminded once');
});

test('reminders are paced: at most 20 a run, 10 mentions a message', async () => {
    const h = harness();
    const ids = Array.from({ length: 25 }, (_, n) => `85000000000000${String(n).padStart(4, '0')}`);
    for (const id of ids) { h.add(id); h.person(id); }
    // Enough let in that 25 waiting is a normal share of the server.
    for (let n = 0; n < 30; n++) h.add(`86000000000000${String(n).padStart(4, '0')}`, { roles: [VERIFIED] });

    await h.at(0);
    await h.at(8);
    assert.equal(h.mentioned().length, 20);
    assert.ok(h.sent.every(payload => payload.allowedMentions.users.length <= 10));
    assert.ok(h.sent.every(payload => payload.content.length <= 2000));
    await h.at(8.2);
    assert.equal(h.mentioned().length, 25);
    assert.equal(new Set(h.mentioned()).size, 25);
});

test('a reminder the channel refused does not count, and staff are told once', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    h.channelFails = true;
    await h.at(8);
    await h.at(8.2);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.dms, [], 'no DM without the channel reminder');
    assert.equal(h.titles().filter(title => title === '⚠️ Waiting Room Reminders Not Posted').length, 1);

    await h.at(24);
    assert.deepEqual(h.removed, [], 'never removed without a reminder they could see');

    h.channelFails = false;
    await h.at(25);
    assert.equal(h.sent.length, 1);
    await h.at(40.9);
    assert.deepEqual(h.removed, []);
    await h.at(41);
    assert.deepEqual(h.removed.map(one => one[0]), [A], 'removed 16 hours after the reminder that went out');
});

// ---- Removals ---------------------------------------------------------------------------

test('with removals on, the reminder gives the time, and they are removed then', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    const deadline = Math.floor((T0 + 24 * HOUR) / 1000);
    assert.match(h.sent[0].content, new RegExp(`by <t:${deadline}:f>.*you will be removed`));

    await h.at(23.9);
    assert.deepEqual(h.removed, []);
    await h.at(24);
    assert.deepEqual(h.removed.map(one => one[0]), [A]);
    assert.match(h.removed[0][1], /No application within 24 hours/);
    assert.match(h.dms.at(-1)[1], /You were removed from Vice Gamers because you had not applied in time.*https:\/\/vicegamers\.example\/apply\//);
    assert.ok(h.titles().includes('👋 Removed From the Waiting Room'));
});

test('a reminder from while removals were off does not count as a warning', async () => {
    const h = harness();
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    assert.doesNotMatch(h.sent[0].content, /removed/);

    h.settings = settingsWith({ kicksOn: true });
    await h.at(30);
    assert.equal(h.sent.length, 2, 'warned now');
    assert.match(h.sent[1].content, /you will be removed/);
    await h.at(45.9);
    assert.deepEqual(h.removed, []);
    await h.at(46);
    assert.deepEqual(h.removed.map(one => one[0]), [A]);
});

test('turning removals off and on again needs a new warning', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    h.settings = settingsWith({ kicksOn: false });
    await h.at(10);
    h.settings = settingsWith({ kicksOn: true });
    await h.at(12);
    assert.equal(h.sent.length, 2);
    await h.at(24);
    assert.deepEqual(h.removed, [], 'the first warning was given before removals were last switched on');
    await h.at(28);
    assert.deepEqual(h.removed.map(one => one[0]), [A]);
});

test('the warning lasts at least 16 hours even if admin shortens the time', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true, kickHours: 10 }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    assert.match(h.sent[0].content, new RegExp(`<t:${Math.floor((T0 + 24 * HOUR) / 1000)}:f>`));
    await h.at(10);
    await h.at(23.9);
    assert.deepEqual(h.removed, []);
    await h.at(24);
    assert.deepEqual(h.removed.map(one => one[0]), [A]);
});

test('an open application in either community, or no answer, means nobody is reminded or removed', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A, { open: true });
    h.add(B);
    await h.at(0);
    await h.at(8);
    await h.at(100);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.removed, []);

    const down = harness({ settings: settingsWith({ kicksOn: true }) });
    down.add(A); down.person(A);
    down.peopleDown = true;
    await down.at(0);
    await down.at(8);
    await down.at(100);
    assert.deepEqual(down.sent, []);
    assert.deepEqual(down.removed, []);
});

test('the clock restarts when their last application closed', async () => {
    const h = harness();
    h.add(A); h.person(A, { lastClosedAt: new Date(T0 + 10 * HOUR).toISOString() });
    await h.at(0);
    await h.at(17.9);
    assert.deepEqual(h.sent, []);
    await h.at(18);
    assert.equal(h.sent.length, 1);
});

test('the clock starts when applications opened, for people already waiting', async () => {
    const h = harness({ settings: settingsWith({ openedAt: new Date(T0 + 100 * HOUR).toISOString() }) });
    h.add(A, { joined: T0 - 500 * HOUR }); h.person(A);
    await h.at(100);
    await h.at(107.9);
    assert.deepEqual(h.sent, []);
    await h.at(108);
    assert.equal(h.sent.length, 1);
});

test('someone approved, or let in, since they joined, who has no role, is left alone and listed', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A);
    h.person(A, { lastClosed: { id: 3, status: 'approved', closed_at: new Date(T0 + HOUR).toISOString() } });
    h.add(B, { joined: T0 + 2 * HOUR });
    h.person(B, { lastClosed: { id: 4, status: 'denied', closed_at: new Date(T0 + HOUR).toISOString() } });
    await h.at(0);
    await h.at(2);
    await h.at(30);
    assert.deepEqual(h.mentioned(), [B], 'a denial still counts as not applied');
    const report = h.alerts.find(alert => alert.title === '📋 Waiting Room Report' && alert.fields.some(field => field.name.startsWith('Accepted')));
    assert.match(report.fields.find(field => field.name.startsWith('Accepted')).value, new RegExp(`<@${A}>.*/verify`));
});

test('staff, owners, bots, the let in, people let in elsewhere and people being decided on are left alone', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A, { roles: [STAFF_ROLE] });
    h.add(OWNER);
    h.add(B, { bot: true });
    h.add(C, { roles: [VERIFIED] });
    h.add(D); h.acceptedElsewhere.add(D);
    const E = '840000000000000005';
    h.add(E); h.deciding.add(E);
    for (const id of [A, OWNER, B, C, D, E]) h.person(id);
    await h.at(0);
    await h.at(8);
    await h.at(40);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.removed, []);
});

// ---- Posting in the waiting room ---------------------------------------------------------

test('posting in the waiting room restarts the clock', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    h.now = T0 + 20 * HOUR;
    h.post(A);
    await h.at(24);
    assert.deepEqual(h.removed, []);
    await h.at(27.9);
    assert.equal(h.sent.length, 1);
    await h.at(28);
    assert.equal(h.sent.length, 2, 'reminded again 8 hours after the post');
    await h.at(43.9);
    assert.deepEqual(h.removed, []);
    await h.at(44);
    assert.deepEqual(h.removed.map(one => one[0]), [A]);
});

test('posts in the apply channel and in a thread in the waiting room count; others do not', async () => {
    const h = harness();
    h.add(A); h.person(A);
    h.add(B); h.person(B);
    h.add(C); h.person(C);
    h.add(D, { roles: [VERIFIED] });
    await h.at(0);
    h.now = T0 + 5 * HOUR;
    h.post(A, { channelId: APPLY });
    h.post(B, { channelId: '830000000000000099', parentId: ROOM });
    h.post(C, { channelId: '830000000000000098' });
    h.post(C, { system: true });
    h.post(C, { webhookId: '1' });
    await h.at(8);
    assert.deepEqual(h.mentioned(), [C]);
    await h.at(13);
    assert.deepEqual(h.mentioned().sort(), [A, B, C].sort());
});

test('a post made while the bot was not listening is found before anyone is removed', async () => {
    for (const where of [{ channelId: ROOM }, { channelId: '830000000000000097', thread: true }]) {
        const h = harness({ settings: settingsWith({ kicksOn: true }) });
        h.add(A); h.person(A);
        await h.at(0);
        await h.at(8);
        if (where.thread) h.threads.push({ id: where.channelId, parentId: ROOM });
        h.history.push({ channelId: where.channelId, author: { id: A, bot: false }, createdTimestamp: T0 + 20 * HOUR, system: false });
        await h.at(24);
        assert.deepEqual(h.removed, [], where.thread ? 'in a thread' : 'in the room');
        await h.at(28);
        assert.equal(h.sent.length, 2, 'their clock restarted at the post');
    }
});

test('if the waiting room cannot be read, nobody is removed', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    h.guild.channels.fetchActiveThreads = async () => { throw discordError(50001, 'Missing Access'); };
    await h.at(24);
    assert.deepEqual(h.removed, []);
    assert.ok(h.titles().includes('⚠️ Waiting Room Removals Paused'));
});

// ---- Checks just before a removal ---------------------------------------------------------

test('just before a removal, the API, the other servers and Discord are asked again', async () => {
    const cases = [
        ['has applied since', h => { h.single = { ...h.people.get(A), has_open_application: true }; }],
        ['the API does not answer', h => { h.single = undefined; h.peopleDown = true; }],
        ['let in elsewhere', h => { h.elsewhere = 'accepted'; }],
        ['another server cannot be checked', h => { h.elsewhere = 'unsure'; }],
        ['Discord will not say whether they are here', h => { h.fetchFails = true; }],
        ['given the role during the DM', h => { h.onDm = member => member.roles.cache.set(VERIFIED, {}); }],
        ['a decision started during the DM', h => { h.onDm = () => h.deciding.add(A); }],
        ['removals turned off during the DM', h => { h.onDm = () => { h.settings = settingsWith({ kicksOn: false }); }; }]
    ];
    for (const [name, change] of cases) {
        const h = harness({ settings: settingsWith({ kicksOn: true }) });
        h.add(A); h.person(A);
        await h.at(0);
        await h.at(8);
        change(h);
        await h.at(24);
        assert.deepEqual(h.removed, [], name);
    }
});

test('someone the bot cannot remove is reported once and tried again a day later', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A, { kickable: false }); h.person(A);
    await h.at(0);
    await h.at(8);
    await h.at(24);
    await h.at(24.2);
    await h.at(30);
    assert.deepEqual(h.removed, []);
    assert.equal(h.titles().filter(title => title === '⚠️ Could Not Remove From the Waiting Room').length, 1);
    assert.equal(h.dms.length, 1, 'no "you were removed" DM when they cannot be');
    await h.at(48.1);
    assert.equal(h.titles().filter(title => title === '⚠️ Could Not Remove From the Waiting Room').length, 2);
});

test('a kick that fails is not tried again every run', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    h.kickFails = true;
    await h.at(24);
    await h.at(24.2);
    await h.at(30);
    assert.equal(h.dms.filter(dm => /You were removed/.test(dm[1])).length, 1);
});

// ---- The cap -------------------------------------------------------------------------------

test('more than 10 due at once: nobody is removed until staff press the button', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    const ids = Array.from({ length: 11 }, (_, n) => `85000000000000${String(n).padStart(4, '0')}`);
    for (const id of ids) { h.add(id); h.person(id); }
    for (let n = 0; n < 20; n++) h.add(`86000000000000${String(n).padStart(4, '0')}`, { roles: [VERIFIED] });

    await h.at(0);
    await h.at(8);
    await h.at(24);
    assert.deepEqual(h.removed, []);
    assert.equal(h.buttons.length, 1);
    const held = h.buttons[0];
    assert.equal(held.title, '🛑 Waiting Room Removals Held');
    assert.match(held.button.customId, /^waitingroom:remove:vicegamers:\d+$/);
    assert.ok(isWaitingRoomComponent(held.button.customId));
    assert.equal(held.files[0].attachment.toString().trim().split('\n').length, 11);

    await h.at(24.2);
    assert.equal(h.buttons.length, 1, 'not raised again every run');

    assert.deepEqual(await h.press({ staff: false }), ['❌ Only staff can do this.']);
    assert.deepEqual(h.removed, []);
    assert.match((await h.press({ customId: 'waitingroom:remove:vicegamers:1' }))[0], /out of date/);

    h.people.set(ids[0], { ...h.people.get(ids[0]), has_open_application: true });
    const replies = await h.press();
    assert.equal(h.removed.length, 10);
    assert.ok(!h.removed.some(one => one[0] === ids[0]), 'someone who applied meanwhile stays');
    assert.match(replies.at(-1), /Removed 10\. Skipped 1/);
    assert.deepEqual(h.edits, [{ components: [] }]);
    assert.match(h.alerts.find(alert => alert.title === '👋 Removed From the Waiting Room').description, new RegExp(`Staff approval: <@${STAFF}>`));
    assert.match((await h.press({ customId: held.button.customId }))[0], /out of date/, 'one press only');
});

// ---- Pauses -------------------------------------------------------------------------------

test('while the settings are old, nothing happens; a long outage restarts the clock', async () => {
    const h = harness();
    h.add(A); h.person(A);
    await h.at(0);
    h.settings = settingsWith({ recent: false, remindersOn: false, kicksOn: false });
    await h.at(5);
    await h.at(8);
    assert.deepEqual(h.sent, []);
    h.settings = settingsWith();
    await h.at(9);
    assert.deepEqual(h.sent, [], 'nobody could apply during the outage');
    await h.at(16.9);
    assert.deepEqual(h.sent, []);
    await h.at(17);
    assert.equal(h.sent.length, 1);
});

test('while applications are closed, nobody is reminded or removed', async () => {
    const h = harness({ settings: settingsWith({ accepting: false, remindersOn: false, kicksOn: false }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(50);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.titles(), []);
});

test('a verified role that cannot be trusted pauses everything, and staff are told', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    h.roleProblem = 'the verified role the bot gives is not in the server any more';
    await h.at(0);
    await h.at(5.9);
    assert.deepEqual(h.titles(), ['⚠️ Waiting Room Paused'], 'not repeated every run');
    await h.at(8);
    await h.at(30);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.removed, []);
    assert.deepEqual(h.titles(), ['⚠️ Waiting Room Paused', '⚠️ Waiting Room Paused', '⚠️ Waiting Room Paused'], 'repeated every 6 hours while it lasts');
    assert.match(h.alerts[0].description, /not in the server any more/);
});

test('more than half the server looking unverified pauses everything', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    for (let n = 0; n < 6; n++) { const id = `85000000000000${n}000`; h.add(id); h.person(id); }
    for (let n = 0; n < 4; n++) h.add(`86000000000000${n}000`, { roles: [VERIFIED] });
    await h.at(0);
    await h.at(8);
    assert.deepEqual(h.sent, []);
    assert.equal(h.titles()[0], '⚠️ Waiting Room Paused');
    assert.match(h.alerts[0].description, /6 of the 10/);
});

test('an incomplete member list means the run is skipped', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    h.listsDown = true;
    await h.at(8);
    assert.deepEqual(h.sent, []);
});

// ---- Restarts --------------------------------------------------------------------------------

test('reminders, warnings and posts survive a restart', async () => {
    const file = path.join(DIR, 'restart.json');
    const first = harness({ settings: settingsWith({ kicksOn: true }), file });
    first.add(A); first.person(A);
    first.add(B); first.person(B);
    await first.at(0);
    await first.at(8);
    first.now = T0 + 20 * HOUR;
    first.post(B);

    const second = harness({ settings: settingsWith({ kicksOn: true }), file });
    second.add(A); second.person(A);
    second.add(B); second.person(B);
    await second.at(24);
    assert.deepEqual(second.sent, [], 'not reminded again');
    assert.deepEqual(second.removed.map(one => one[0]), [A], 'B posted, so only A');
});

test('somebody who leaves is forgotten', async () => {
    const h = harness();
    h.add(A); h.person(A);
    await h.at(0);
    h.room.handleMemberRemove({ id: A, guild: { id: GUILD } });
    const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
    assert.equal(saved.members[GUILD][A], undefined);
});

// ---- Staff reminders --------------------------------------------------------------------------

test('staff are reminded about applications waiting a day, then daily, even while closed', async () => {
    const h = harness({ settings: settingsWith({ accepting: false, remindersOn: false, forumChannelId: '830000000000000010' }) });
    h.add(A); h.add(B);
    const application = (id, discordId, changes = {}) => ({
        id, discord_id: discordId, open: true, status: 'submitted', thread_id: `87000000000000000${id}`,
        posted_at: new Date(T0).toISOString(), post_removed_at: null, stale: false, ...changes
    });
    h.listing = {
        outcome: 'ok',
        applications: [
            application(1, A),
            application(2, B, { status: 'needs_info' }),
            application(3, C),
            application(4, A, { open: false, status: 'approved' })
        ]
    };
    await h.at(23.9);
    assert.deepEqual(h.titles(), []);
    await h.at(24);
    assert.deepEqual(h.titles(), ['⏳ Applications Waiting for a Decision']);
    const text = h.alerts[0].description;
    assert.match(text, new RegExp(`<@${A}>, #1, .*https://discord\\.com/channels/${GUILD}/870000000000000001`));
    assert.doesNotMatch(text, /#2|#3|#4/, 'not those waiting on the applicant, not in the server, or decided');

    await h.at(30);
    assert.equal(h.titles().length, 1);
    h.listing = { outcome: 'unavailable', reason: 'down' };
    await h.at(40);
    h.listing = { outcome: 'ok', applications: [application(1, A)] };
    await h.at(47.9);
    assert.equal(h.titles().length, 1, 'an outage does not make it repeat early');
    await h.at(48);
    assert.equal(h.titles().length, 2);
});

test('the button is recognised only by its own name', () => {
    assert.ok(isWaitingRoomComponent('waitingroom:remove:vicegamers:123'));
    assert.ok(!isWaitingRoomComponent('app:approve:12'));
    assert.ok(!isWaitingRoomComponent(undefined));
});
