// The waiting room: reminders, removals, the report and staff reminders, against a small
// stand-in for Discord and the API, with the clock moved by hand.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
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
        channelFails: false, fetchFails: false, kickFails: false, history: [], threads: [], archived: [], onDm: null,
        lookups: 0, laterLookups: undefined
    };
    const members = new Collection();
    // Newest first, 100 at most, older than `before`: as Discord pages a channel's history.
    const messages = id => ({
        fetch: async ({ limit = 50, before } = {}) => {
            let list = h.history.map((one, n) => ({ ...one, id: `m${n}` }))
                .filter(one => one.channelId === id)
                .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
            if (before) list = list.slice(list.findIndex(one => one.id === before) + 1);
            return new Collection(list.slice(0, Math.min(limit, 100)).map(one => [one.id, one]));
        }
    });
    const threadsOf = id => ({
        fetchArchived: async () => ({
            threads: new Collection(h.archived.filter(thread => thread.parentId === id).map(thread => [thread.id, { ...thread, messages: messages(thread.id) }]))
        })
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
                        threads: threadsOf(id),
                        async send(payload) {
                            if (h.channelFails) throw discordError(50013, 'Missing Permissions');
                            h.sent.push(payload);
                        }
                    };
                }
                if (id === ROOM) return { id, messages: messages(id), threads: threadsOf(id) };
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
        memberLists: async () => (h.listsDown ? { lists: null, own: members, failed: 'Vice Creators' } : { lists: new Map([[GUILD, { guild, members }]]), own: members, failed: null }),
        settingsFor: () => h.settings,
        findPeople: async ids => {
            h.lookups++;
            if (h.laterLookups !== undefined && h.lookups >= h.laterLookupsFrom) {
                return h.laterLookups === null ? new Map() : new Map(ids.map(id => [id, h.laterLookups]));
            }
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
    // From the lookup after the next one on, the API answers this (null: does not answer).
    // The next one is the run's own; the ones after it are those just before a removal.
    h.answerLater = (person, skip = 1) => { h.laterLookups = person; h.laterLookupsFrom = h.lookups + 1 + skip; };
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
    // Posted in the waiting room itself, so it says "here", after a blank line; links show no preview.
    assert.match(text, /\n\nAlready applied\?/);
    assert.match(text, /referred by a member\? Say so here and staff can let you in\./);
    assert.doesNotMatch(text, /<#/);
    assert.equal(h.sent[0].flags, MessageFlags.SuppressEmbeds);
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
    assert.match(h.dms.at(-1)[1], /You are being removed from Vice Gamers because you have not applied in time\.\n\n[\s\S]*https:\/\/vicegamers\.example\/apply\//);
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

test('a missed post is found behind many later messages and in archived threads', async () => {
    const chatter = (h, from, count) => {
        for (let n = 0; n < count; n++) h.history.push({ channelId: ROOM, author: { id: B, bot: false }, createdTimestamp: from + n * 1000, system: false });
    };
    {
        const h = harness({ settings: settingsWith({ kicksOn: true }) });
        h.add(A); h.person(A);
        await h.at(0);
        await h.at(8);
        h.history.push({ channelId: ROOM, author: { id: A, bot: false }, createdTimestamp: T0 + 20 * HOUR, system: false });
        chatter(h, T0 + 21 * HOUR, 250);
        await h.at(24);
        assert.deepEqual(h.removed, [], 'behind 250 later messages');
        assert.ok(!h.titles().includes('⚠️ Waiting Room Removals Paused'), 'found, not given up on');
        await h.at(28);
        assert.equal(h.sent.length, 2, 'their clock restarted at the post');
    }
    {
        const h = harness({ settings: settingsWith({ kicksOn: true }) });
        h.add(A); h.person(A);
        await h.at(0);
        await h.at(8);
        h.archived.push({ id: '830000000000000098', parentId: ROOM, archiveTimestamp: T0 + 22 * HOUR });
        h.history.push({ channelId: '830000000000000098', author: { id: A, bot: false }, createdTimestamp: T0 + 20 * HOUR, system: false });
        await h.at(24);
        assert.deepEqual(h.removed, [], 'in a thread archived since');
    }
    {
        const h = harness({ settings: settingsWith({ kicksOn: true }) });
        h.add(A); h.person(A);
        await h.at(0);
        await h.at(8);
        chatter(h, T0 + 9 * HOUR, 2100);
        await h.at(24);
        assert.deepEqual(h.removed, [], 'too much to read back to the warning');
        assert.ok(h.titles().includes('⚠️ Waiting Room Removals Paused'));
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
        ['has applied since the run looked', h => h.answerLater({ ...h.people.get(A), has_open_application: true })],
        ['the API does not answer just before', h => h.answerLater(null)],
        ['applied during the DM', h => h.answerLater({ ...h.people.get(A), has_open_application: true }, 2)],
        ['the API stops answering during the DM', h => h.answerLater(null, 2)],
        ['posted in the waiting room during the DM', h => { h.onDm = () => h.post(A); }],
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

test('the removal DM goes out once, after every check but those that can change while it does', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    h.elsewhere = 'unsure';
    await h.at(24);
    assert.equal(h.dms.length, 1, 'only the reminder: no removal DM when another server could not be checked');
    h.elsewhere = 'clear';
    h.answerLater({ ...h.people.get(A), has_open_application: true }, 2);
    await h.at(24.2);
    assert.match(h.dms.at(-1)[1], /^You are being removed/);
    assert.deepEqual(h.removed, []);
    h.laterLookups = undefined;
    await h.at(24.4);
    assert.equal(h.removed.length, 1);
    assert.equal(h.dms.filter(dm => /being removed/.test(dm[1])).length, 1, 'not told twice');
    assert.match(h.alerts.find(alert => alert.title === '👋 Removed From the Waiting Room').description, /Told by DM on an earlier try/);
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
    assert.equal(h.dms.filter(dm => /You are being removed/.test(dm[1])).length, 1);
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

test('held removals stay held when fewer are due, until staff press the button', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    const ids = Array.from({ length: 11 }, (_, n) => `85000000000000${String(n).padStart(4, '0')}`);
    for (const id of ids) { h.add(id); h.person(id); }
    for (let n = 0; n < 20; n++) h.add(`86000000000000${String(n).padStart(4, '0')}`, { roles: [VERIFIED] });
    await h.at(0);
    await h.at(8);
    await h.at(24);
    assert.equal(h.buttons.length, 1);

    h.people.set(ids[0], { ...h.people.get(ids[0]), has_open_application: true });
    await h.at(24.2);
    await h.at(30.5);
    assert.deepEqual(h.removed, [], 'ten due is not a reason to go ahead without the button');
    assert.equal(h.buttons.length, 1, 'the button already covers them');

    await h.press();
    assert.equal(h.removed.length, 10);
    assert.ok(!h.removed.some(one => one[0] === ids[0]));
});

test('a held list nobody is due from any more is dropped', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    const ids = Array.from({ length: 11 }, (_, n) => `85000000000000${String(n).padStart(4, '0')}`);
    for (const id of ids) { h.add(id); h.person(id); }
    for (let n = 0; n < 20; n++) h.add(`86000000000000${String(n).padStart(4, '0')}`, { roles: [VERIFIED] });
    await h.at(0);
    await h.at(8);
    await h.at(24);
    for (const id of ids) h.people.set(id, { ...h.people.get(id), has_open_application: true });
    await h.at(24.2);
    assert.match((await h.press())[0], /out of date/);
    h.add(A, { joined: T0 + 30 * HOUR }); h.person(A);
    await h.at(30);
    await h.at(38);
    await h.at(54);
    assert.deepEqual(h.removed.map(one => one[0]), [A], 'one due later is removed as usual');
});

test('a long list of removals goes in a file', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    const ids = Array.from({ length: 25 }, (_, n) => `85000000000000${String(n).padStart(4, '0')}`);
    for (const id of ids) { h.add(id); h.person(id); }
    for (let n = 0; n < 30; n++) h.add(`86000000000000${String(n).padStart(4, '0')}`, { roles: [VERIFIED] });
    await h.at(0);
    await h.at(8);
    await h.at(8.2);
    await h.at(24.2);
    await h.press();
    assert.equal(h.removed.length, 25);
    const log = h.alerts.find(alert => alert.title === '👋 Removed From the Waiting Room');
    assert.ok(log.description.length < 4096);
    assert.match(log.description, /…and 5 more, in the attached list\./);
    assert.equal(log.files[0].attachment.toString().trim().split('\n').length, 25);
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

test('closing applications voids warnings: reopening gives everybody their full time again', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true }) });
    h.add(A); h.person(A);
    await h.at(0);
    await h.at(8);
    assert.equal(h.sent.length, 1);
    // Closed by switching off the questions: opened_at does not change.
    h.settings = settingsWith({ accepting: false, remindersOn: false, kicksOn: false });
    await h.at(9);
    await h.at(29);
    h.settings = settingsWith({ kicksOn: true });
    await h.at(30);
    assert.deepEqual(h.removed, []);
    await h.at(37.9);
    assert.equal(h.sent.length, 1);
    await h.at(38);
    assert.equal(h.sent.length, 2, 'reminded and warned again');
    await h.at(53.9);
    assert.deepEqual(h.removed, []);
    await h.at(54);
    assert.equal(h.removed.length, 1);
});

test('reopening restarts the clock in the report too, while reminders are off', async () => {
    const h = harness({ settings: settingsWith({ remindersOn: false }) });
    h.add(A); h.person(A);
    await h.at(0);
    h.settings = settingsWith({ accepting: false, remindersOn: false });
    await h.at(9);
    h.settings = settingsWith({ remindersOn: false });
    await h.at(30);
    const report = h.alerts.at(-1);
    assert.equal(report.title, '📋 Waiting Room Report', 'reopening is a change staff hear about');
    assert.ok(report.fields.find(field => field.name.startsWith('Over the time limit (0)')), 'nobody could apply while closed');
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

test('an incomplete member list pauses the waiting room, and staff are told which', async () => {
    const h = harness({ settings: settingsWith({ kicksOn: true, forumChannelId: '830000000000000010' }) });
    h.add(A); h.person(A);
    await h.at(0);
    h.listsDown = true;
    h.listing = { outcome: 'ok', applications: [{ id: 1, discord_id: A, open: true, status: 'submitted', thread_id: '870000000000000001', posted_at: new Date(T0).toISOString(), post_removed_at: null, stale: false }] };
    await h.at(8);
    await h.at(13.9);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.titles().filter(title => title === '⚠️ Waiting Room Paused'), ['⚠️ Waiting Room Paused'], 'once, not every run');
    assert.match(h.alerts.find(alert => alert.title === '⚠️ Waiting Room Paused').description, /Vice Creators/);
    await h.at(24);
    assert.ok(h.titles().includes('⏳ Applications Waiting for a Decision'), 'staff reminders go on with this server\'s own list');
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

test('with more than 25 waiting, each is named in turn', async () => {
    const h = harness({ settings: settingsWith({ forumChannelId: '830000000000000010' }) });
    const applications = [];
    for (let n = 1; n <= 30; n++) {
        const id = `85000000000000${String(n).padStart(4, '0')}`;
        h.add(id, { roles: [VERIFIED] });
        applications.push({ id: n, discord_id: id, open: true, status: 'submitted', thread_id: `8700000000000${String(n).padStart(5, '0')}`, posted_at: new Date(T0).toISOString(), post_removed_at: null, stale: false });
    }
    h.listing = { outcome: 'ok', applications };
    await h.at(24);
    await h.at(48);
    const named = new Set(h.alerts.filter(alert => alert.title.startsWith('⏳')).flatMap(alert => [...alert.description.matchAll(/#(\d+),/g)].map(match => match[1])));
    assert.equal(named.size, 30);
    assert.match(h.alerts[0].description, /…and 5 more, named in the next reminder/);
});

test('the button is recognised only by its own name', () => {
    assert.ok(isWaitingRoomComponent('waitingroom:remove:vicegamers:123'));
    assert.ok(!isWaitingRoomComponent('app:approve:12'));
    assert.ok(!isWaitingRoomComponent(undefined));
});
