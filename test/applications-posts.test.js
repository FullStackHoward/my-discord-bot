// The forum posts members vote on, against a small stand-in for Discord.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert');
const { Collection, ChannelType } = require('discord.js');
const { createPosts } = require('../lib/applications/posts');
const { buildPost, answerEmbed } = require('../lib/applications/post');
const { hasOpenApplication } = require('../lib/applications/open-applicants');
const { NO_MENTIONS } = require('../lib/applications/text');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'applications-posts-'));
const FILE = path.join(DIR, 'posts.json');
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const GUILD = '800000000000000001';
const FORUM = '800000000000000002';
const BOT = '800000000000000003';
const VERIFIED = '800000000000000004';
const STAFF_ROLE = '800000000000000005';
const APPLICANT = '810000000000000001';
const MEMBER_A = '810000000000000002';
const MEMBER_B = '810000000000000003';
const OUTSIDER = '810000000000000004';
const STAFF = '810000000000000005';

const discordError = (code, message = `Discord error ${code}`) => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------------------
// The stand-in
// ---------------------------------------------------------------------------

let counter;
const newId = () => String(counter++);
let calls;
let guild;
let forum;
let threads;

function user(id, { bot = false, username = `user${id.slice(-3)}`, globalName = null } = {}) {
    return { id, bot, username, globalName };
}

function member(id, { roles = [], nickname = null, ...options } = {}) {
    const one = { id, user: user(id, options), nickname, roles: { cache: new Collection(roles.map(role => [role, {}])) } };
    one.displayName = nickname || one.user.globalName || one.user.username;
    guild.members.cache.set(id, one);
    return one;
}

function message(id, thread, embeds, components = []) {
    const reactions = new Collection();
    const one = {
        id, embeds, components, deleted: false,
        reactions: { cache: reactions },
        async react(emoji) {
            calls.push(['react', id, emoji]);
            vote(one, emoji, BOT, true);
        },
        async edit({ embeds: next, components: buttons, allowedMentions }) {
            if (thread.archived) throw discordError(50083, 'Thread is archived');
            calls.push(['edit', id]);
            assert.deepStrictEqual(allowedMentions, NO_MENTIONS);
            one.embeds = next;
            if (buttons) one.components = buttons;
        }
    };
    return one;
}

function vote(target, emoji, userId, isMe = false) {
    let reaction = target.reactions.cache.find(one => one.emoji.name === emoji);
    if (!reaction) {
        const voters = new Collection();
        reaction = {
            emoji: { name: emoji }, me: false, voters,
            users: {
                async fetch({ limit, after: from }) {
                    const all = [...voters.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
                    const start = from ? all.findIndex(one => one.id === from) + 1 : 0;
                    return new Collection(all.slice(start, start + limit).map(one => [one.id, one]));
                }
            }
        };
        target.reactions.cache.set(emoji, reaction);
    }
    reaction.voters.set(userId, guild.members.cache.get(userId)?.user || user(userId, { bot: isMe }));
    if (isMe) reaction.me = true;
    return { message: target, emoji: { name: emoji } };
}

function unvote(target, emoji, userId) {
    target.reactions.cache.find(one => one.emoji.name === emoji)?.voters.delete(userId);
    return { message: target };
}

function makeThread({ id = newId(), name, embeds, components, owner = BOT, parent = FORUM } = {}) {
    const thread = {
        id, name, ownerId: owner, parentId: parent, archived: false, locked: false, sent: [],
        messages: {
            async fetch(wanted) {
                if (typeof wanted === 'object') {
                    if (sendFails) throw discordError(0, 'timed out');
                    return new Collection(thread.sent.map((embeds, n) => [`${id}-${n}`, { author: { id: BOT }, embeds }]));
                }
                if (!thread.starter || wanted !== thread.starter.id) throw discordError(10008);
                return thread.starter;
            }
        },
        async send({ embeds: more, allowedMentions }) {
            assert.deepStrictEqual(allowedMentions, NO_MENTIONS);
            if (sendFails) throw discordError(0, 'timed out');
            thread.sent.push(more);
        },
        async setArchived(value) { calls.push([value ? 'archive' : 'unarchive', id]); thread.archived = value; },
        async setLocked(value) { if (lockFails) throw discordError(50013); calls.push(['lock', id]); thread.locked = value; },
        async setName(value) { calls.push(['rename', id, value]); thread.name = value; },
        async fetchStarterMessage() {
            if (starterFails) throw discordError(0, 'timed out');
            if (!thread.starter) throw discordError(10008);
            return thread.starter;
        },
        async delete() { calls.push(['delete', id]); threads.delete(id); }
    };
    thread.starter = message(id, thread, embeds, components);
    threads.set(id, thread);
    return thread;
}

function reset() {
    counter = 900000000000000001n;
    calls = [];
    threads = new Map();

    guild = {
        id: GUILD,
        members: {
            cache: new Collection(),
            async fetch(id) {
                calls.push(['fetch member', id]);
                if (lookupFails) throw discordError(0, 'timed out');
                const found = guild.members.cache.get(id);
                if (!found) throw discordError(10007);
                return found;
            },
            async search({ query }) {
                return guild.members.cache.filter(one => one.user.username.startsWith(query) || one.nickname?.toLowerCase().startsWith(query));
            }
        },
        channels: {
            cache: new Collection(),
            async fetch(id) {
                if (id === FORUM) return forum;
                const thread = threads.get(id);
                if (!thread) throw discordError(10003);
                return thread;
            }
        }
    };

    forum = {
        id: FORUM,
        type: ChannelType.GuildForum,
        threads: {
            async create({ name, message: first, autoArchiveDuration }) {
                assert.deepStrictEqual(first.allowedMentions, NO_MENTIONS);
                assert.strictEqual(autoArchiveDuration, 10080);
                calls.push(['create', name]);
                return makeThread({ id: newId(), name, embeds: first.embeds, components: first.components });
            },
            async fetchActive() {
                return { threads: new Collection([...threads.values()].filter(one => !one.archived).map(one => [one.id, one])) };
            }
        }
    };

    member(STAFF, { roles: [STAFF_ROLE] });
    member(BOT, { bot: true, username: 'vicebot' });
    member(MEMBER_A, { roles: [VERIFIED], username: 'alexplays', nickname: 'Alex' });
    member(MEMBER_B, { roles: [VERIFIED], username: 'bobby' });
    member(OUTSIDER, { username: 'nobody' });
}

// ---------------------------------------------------------------------------
// The API and the rest of the bot
// ---------------------------------------------------------------------------

let listed;
let sendFails;
let lockFails;
let starterFails;
let listFails;
let lookupFails;
let forumId;
let reported;
let alerts;
let alertsWork;
let posts;

function application(changes = {}) {
    return {
        id: 12, community: 'vicegamers', discord_id: APPLICANT, username: 'x_sniper_x',
        status: 'submitted', open: true, stale: false, erased: false,
        answers: [
            { key: 'platforms', label: 'Where do you play?', display: 'Xbox, PC (Steam)', value: ['xbox', 'steam'] },
            { key: 'hoping_for', label: 'What are you hoping to find?', display: 'Friends @everyone <@1> https://x.test', value: '' },
            { key: 'found_us', label: 'How did you find us?', display: 'A member', value: 'member' },
            { key: 'referred_by', label: 'Which member referred you?', display: 'alex', value: 'alex' }
        ],
        flags: [{ key: 'age', severity: 'alert', text: 'Applicant says they are under 25.' }],
        staff_only_flags: [],
        questions: [],
        submitted_at: '2026-12-16T10:00:00Z', joined_at: null, closed_at: null,
        decided_by: '', thread_id: '', message_id: '', posted_at: null, post_removed_at: null,
        post_should_go: false,
        ...changes
    };
}

const report = kind => (app, body = {}) => {
    reported.push([kind, app.id, body]);
    return new Promise(() => {});
};

function make() {
    posts?.stop();
    posts = createPosts({
        guilds: { vicegamers: GUILD },
        file: FILE,
        getGuild: async id => (id === GUILD ? guild : null),
        botUserId: () => BOT,
        settingsFor: community => (community === 'vicegamers' ? { forumChannelId: forumId, staffRoleIds: [] } : null),
        listApplications: async () => {
            calls.push(['list']);
            return listFails ? { outcome: 'unavailable', reason: 'down' } : { outcome: 'ok', applications: listed.map(one => ({ ...one })) };
        },
        reports: {
            joined: report('joined'), posted: report('posted'), postRemoved: report('post-removed'), waived: report('waived'),
            answerRelayed: report('relayed')
        },
        alertStaff: async (community, options) => { alerts.push(options); return alertsWork; },
        isCounted: (one, community) => community === 'vicegamers'
            && (one.roles.cache.has(VERIFIED) || one.roles.cache.has(STAFF_ROLE)),
        isVerified: (one, community) => community === 'vicegamers' && one.roles.cache.has(VERIFIED)
    });
    return posts;
}

const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
const sync = async () => { await posts.sync(); await settle(); };
const created = () => calls.filter(([kind]) => kind === 'create');
const onlyThread = () => [...threads.values()][0];
const text = embeds => JSON.stringify(embeds);
const votesShown = thread => /\*\*Votes:\*\* ✅ (\d+) · ❌ (\d+)/.exec(thread.starter.embeds[0].description)?.slice(1).map(Number);

// After the API takes the report, as the next listing would show it.
function recordPost(thread, changes = {}) {
    listed = listed.map(one => ({ ...one, thread_id: thread.id, message_id: thread.id, joined_at: one.joined_at || '2026-12-16T11:00:00Z', posted_at: '2026-12-16T11:00:00Z', status: 'in_review', ...changes }));
}

beforeEach(() => {
    reset();
    fs.rmSync(FILE, { force: true });
    listed = [application()];
    listFails = false;
    sendFails = false;
    lockFails = false;
    starterFails = false;
    lookupFails = false;
    forumId = FORUM;
    reported = [];
    alerts = [];
    alertsWork = true;
    posts = null;
    make();
});
afterEach(() => { posts?.stop(); mock.timers.reset(); });

// ---------------------------------------------------------------------------

test('nothing at all happens until a forum is set in admin', async () => {
    forumId = '';
    member(APPLICANT, {});
    await sync();
    assert.deepStrictEqual([calls, reported], [[], []]);
});

test('nobody is posted until they are in the server', async () => {
    await sync();
    assert.deepStrictEqual([created(), reported], [[], []]);

    lookupFails = true;
    member(APPLICANT, {});
    guild.members.cache.delete(APPLICANT);
    await sync();
    assert.deepStrictEqual(created(), [], 'a failed lookup is not knowing');
});

test('an applicant in the server is posted once, with votes started and nothing that pings', async () => {
    member(APPLICANT, {});
    await sync();

    // No application number in the title or on the post: members read the forum.
    assert.deepStrictEqual(created(), [['create', 'x_sniper_x · Xbox, PC (Steam)']]);
    const thread = onlyThread();
    assert.deepStrictEqual(reported, [
        ['joined', 12, {}],
        ['posted', 12, { threadId: thread.id, messageId: thread.id, replaces: undefined }]
    ]);
    assert.deepStrictEqual(calls.filter(([kind]) => kind === 'react').map(([, , emoji]) => emoji), ['✅', '❌']);

    const shown = text(thread.starter.embeds);
    assert.match(shown, /Applicant says they are under 25/);
    assert.match(shown, /Referred by <@810000000000000002>/);
    assert.match(shown, /Friends @​everyone \\\\<​@1\\\\> https\\\\:\/\/x.test/);
    assert.deepStrictEqual(votesShown(thread), [0, 0]);

    // The report has not reached the API yet, so the listing still has no post.
    listed = listed.map(one => ({ ...one, stale: true }));
    await sync();
    assert.strictEqual(created().length, 1);
});

test('a post made just before a restart is found, not made again', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();

    make();
    reported = [];
    await sync();

    assert.strictEqual(created().length, 1);
    assert.deepStrictEqual(reported, [['joined', 12, {}], ['posted', 12, { threadId: thread.id, messageId: thread.id, replaces: undefined }]]);

    // Not somebody else's thread with a number at the end.
    threads.clear();
    makeThread({ id: '900000000000000777', name: 'Ask me anything #12', owner: MEMBER_A, embeds: [] });
    make();
    await sync();
    assert.strictEqual(created().length, 2);
});

test('members never see the application number on a post', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    assert.doesNotMatch(thread.name, /#\d/);
    assert.doesNotMatch(JSON.stringify(thread.starter.embeds), /#12|Application #/);
    // The buttons carry it, which nobody sees.
    assert.ok(JSON.stringify(thread.starter.components).includes(':12'));
});

test('a post whose first message cannot be read is not posted again', async () => {
    member(APPLICANT, {});
    await sync();
    make();
    starterFails = true;
    await sync();
    assert.strictEqual(created().length, 1, 'not knowing could mean posting twice');
});

test('an older post whose title ends in its number loses the number, once; a title staff changed is left', async () => {
    member(APPLICANT, {});
    makeThread({ id: '900000000000000555', name: 'x_sniper_x · Xbox, PC (Steam) #12', embeds: [] });
    listed = [application({ thread_id: '900000000000000555', message_id: '900000000000000555', posted_at: '2026-12-16T11:00:00Z', status: 'in_review' })];
    make();
    await sync();
    assert.deepStrictEqual(calls.filter(([kind]) => kind === 'rename'), [['rename', '900000000000000555', 'x_sniper_x · Xbox, PC (Steam)']]);
    assert.strictEqual(created().length, 0, 'kept, not made again');

    await sync();
    assert.strictEqual(calls.filter(([kind]) => kind === 'rename').length, 1, 'once');

    // A title staff changed by hand is not touched.
    threads.clear();
    calls.length = 0;
    makeThread({ id: '900000000000000556', name: 'Ask about their mic', embeds: [] });
    listed = [application({ thread_id: '900000000000000556', message_id: '900000000000000556', posted_at: '2026-12-16T11:00:00Z', status: 'in_review' })];
    make();
    await sync();
    assert.deepStrictEqual(calls.filter(([kind]) => kind === 'rename'), []);
});

test('if the forum\'s posts cannot be read, nothing is posted, in case it is already there', async () => {
    member(APPLICANT, {});
    forum.threads.fetchActive = async () => { throw discordError(0, 'timed out'); };
    await sync();
    assert.deepStrictEqual(created(), []);
});

test('somebody who already has the verified role is waived, not posted', async () => {
    member(APPLICANT, { roles: [VERIFIED] });
    await sync();
    assert.deepStrictEqual([created(), reported], [[], [['waived', 12, {}]]]);
});

test('once posted, the verified role is no reason to waive: staff may have just approved', async () => {
    member(APPLICANT, {});
    await sync();
    recordPost(onlyThread());
    guild.members.cache.get(APPLICANT).roles.cache.set(VERIFIED, {});
    reported = [];
    await sync();
    assert.deepStrictEqual(reported, []);
});

test('answers that did not fit are sent even if sending failed, or the bot restarted', async () => {
    member(APPLICANT, {});
    listed = [application({ answers: Array.from({ length: 6 }, (_, n) => ({ key: `q${n}`, label: `Q${n}`, display: 'x'.repeat(900) + n })) })];
    sendFails = true;
    await sync();
    const thread = onlyThread();
    assert.strictEqual(thread.sent.length, 0);

    sendFails = false;
    recordPost(thread);
    make();
    await sync();
    const expected = buildPost(listed[0]).more.length;
    assert.ok(expected > 0);
    assert.strictEqual(thread.sent.length, expected);
    await sync();
    make();
    await sync();
    assert.strictEqual(thread.sent.length, expected, 'never twice');
});

test('a post whose first message was deleted is locked and posted again', async () => {
    member(APPLICANT, {});
    await sync();
    const first = onlyThread();
    recordPost(first);
    first.starter = null;
    reported = [];
    await sync();

    assert.deepStrictEqual([first.locked, first.archived], [true, true]);
    const second = [...threads.values()].find(one => one !== first);
    assert.deepStrictEqual(reported.at(-1), ['posted', 12, { threadId: second.id, messageId: second.id, replaces: first.id }]);
});

test('a closed post that cannot be locked is not edited again and again', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { open: false, status: 'withdrawn', closed_at: '2026-12-17T10:00:00Z' });
    lockFails = true;
    calls = [];
    for (let n = 0; n < 4; n++) await sync();
    assert.strictEqual(calls.filter(([kind]) => kind === 'edit').length, 1);

    lockFails = false;
    await sync();
    assert.deepStrictEqual([thread.locked, thread.archived], [true, true]);
});

test('a forum Discord will not post in, such as one that requires tags, is reported', async () => {
    member(APPLICANT, {});
    forum.threads.create = async () => { throw discordError(40067, 'A tag is required to create a forum post in this channel'); };
    await sync();
    await sync();
    assert.deepStrictEqual(alerts.map(alert => alert.title), ['⚠️ Application Not Posted']);
    assert.match(alerts[0].description, /requires tags/);
});

test('super reactions count like any other', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    const reaction = thread.starter.reactions.cache.get('✅');
    const normal = reaction.users.fetch;
    reaction.users.fetch = async options => (options.type === 1
        ? new Collection([[MEMBER_A, guild.members.cache.get(MEMBER_A).user]])
        : normal(options));
    assert.deepStrictEqual(await posts.votesFor(12), { yes: 1, no: 0 });
});

test('votes count verified members and staff, once each, and not anyone with both', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);

    const add = (emoji, who) => posts.handleReaction(vote(thread.starter, emoji, who), { id: who, bot: false });
    add('✅', MEMBER_A);
    add('✅', STAFF);
    add('❌', MEMBER_B);
    add('✅', MEMBER_B);
    add('❌', OUTSIDER);
    add('✅', APPLICANT);

    mock.timers.tick(3999);
    await settle();
    assert.deepStrictEqual(votesShown(thread), [0, 0], 'waits for a pause');
    mock.timers.tick(1);
    await settle();
    assert.deepStrictEqual(votesShown(thread), [2, 0]);

    posts.handleReaction(unvote(thread.starter, '✅', MEMBER_B), { id: MEMBER_B, bot: false });
    mock.timers.tick(4000);
    await settle();
    assert.deepStrictEqual(votesShown(thread), [2, 1]);
    assert.deepStrictEqual(await posts.votesFor(12), { yes: 2, no: 1 });

    // Counted again from the reactions after a restart.
    make();
    thread.starter.embeds[0].description = 'old';
    await sync();
    assert.deepStrictEqual(votesShown(thread), [2, 1]);
    assert.strictEqual(await posts.votesFor(99), null);
});

test('reactions that were taken away by staff are put back', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    thread.starter.reactions.cache.clear();
    make();
    await sync();
    assert.deepStrictEqual([...thread.starter.reactions.cache.keys()], ['✅', '❌']);
});

test('the post says when the applicant is not in the server', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    guild.members.cache.delete(APPLICANT);
    await sync();
    assert.match(thread.starter.embeds[0].description, /not in the server right now/);
});

test('a post deleted in Discord is posted again, naming the old one', async () => {
    member(APPLICANT, {});
    await sync();
    const first = onlyThread();
    recordPost(first);
    threads.delete(first.id);
    reported = [];
    await sync();

    const second = onlyThread();
    assert.notStrictEqual(second.id, first.id);
    assert.deepStrictEqual(reported.at(-1), ['posted', 12, { threadId: second.id, messageId: second.id, replaces: first.id }]);
});

test('an unarchived post stays unarchived while the application is open', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    thread.archived = true;
    await sync();
    assert.strictEqual(thread.archived, false);
});

test('a closed application\'s post says how, and is locked once, even after a restart', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { open: false, status: 'denied', decided_by: STAFF, closed_at: '2026-12-17T10:00:00Z', reason: 'the reason', staff_note: 'the note' });

    await sync();
    assert.match(thread.starter.embeds[0].description, /\*\*Status:\*\* Denied by <@810000000000000005>\./);
    assert.doesNotMatch(text(thread.starter.embeds), /the reason|the note|Verified members and staff vote/);
    assert.deepStrictEqual([thread.locked, thread.archived], [true, true]);

    calls = [];
    await sync();
    make();
    await sync();
    assert.deepStrictEqual(calls.filter(([kind]) => ['edit', 'unarchive', 'lock', 'archive'].includes(kind)), []);
});

test('a post is deleted when the API says it should go, and reported', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { open: false, status: 'approved', post_should_go: true });
    reported = [];

    await sync();
    assert.deepStrictEqual(calls.filter(([kind]) => kind === 'delete'), [['delete', thread.id]]);
    assert.deepStrictEqual(reported, [['post-removed', 12, thread.id]]);
    assert.strictEqual(threads.size, 0);
});

test('a closed application whose post is already gone is reported as removed', async () => {
    listed = [application({ open: false, status: 'withdrawn', thread_id: '900000000000000555', message_id: '900000000000000555' })];
    await sync();
    assert.deepStrictEqual(reported.map(([kind]) => kind), ['post-removed']);
});

test('a post that cannot be read for now is left alone', async () => {
    listed = [application({ open: false, status: 'withdrawn', thread_id: '900000000000000555', post_should_go: true })];
    guild.channels.fetch = async () => { throw discordError(0, 'timed out'); };
    await sync();
    assert.deepStrictEqual([reported, created()], [[], []]);
});

test('staff-only flags go to the staff log once, never on the post', async () => {
    member(APPLICANT, {});
    listed = [application({ staff_only_flags: [{ key: 'denied_in_vicecreators', severity: 'warn', text: 'Denied in Vice Creators once.' }] })];
    alertsWork = false;
    await sync();
    const thread = onlyThread();
    assert.doesNotMatch(text(thread.starter.embeds), /Vice Creators/);
    assert.strictEqual(alerts.length, 1, 'tried');

    alertsWork = true;
    recordPost(thread);
    await sync();
    await sync();
    make();
    await sync();
    assert.strictEqual(alerts.length, 2, 'told once it worked, and not again after a restart');
    assert.match(alerts[1].description, new RegExp(`https://discord.com/channels/${GUILD}/${thread.id}`));
    assert.strictEqual(alerts[1].fields[0].value, 'Denied in Vice Creators once.');

    // The API keeps the key and rewrites the text when they are denied there again.
    listed = listed.map(one => ({ ...one, staff_only_flags: [{ key: 'denied_in_vicecreators', severity: 'warn', text: 'Denied in Vice Creators 2 times.' }] }));
    await sync();
    await sync();
    assert.strictEqual(alerts.length, 3);
    assert.deepStrictEqual(alerts.at(-1).fields.map(field => field.value), ['Denied in Vice Creators 2 times.']);
});

test('a forum that is not a forum is reported once, and nothing is posted', async () => {
    member(APPLICANT, {});
    forum.type = ChannelType.GuildText;
    await sync();
    await sync();
    assert.deepStrictEqual([created(), alerts.map(alert => alert.title)], [[], ['⚠️ Applications Forum Not Usable']]);
    assert.deepStrictEqual(new Set(reported.map(([kind]) => kind)), new Set(['joined']));
});

test('a listing that fails does nothing', async () => {
    member(APPLICANT, {});
    listFails = true;
    await sync();
    assert.deepStrictEqual([created(), reported], [[], []]);
});

test('the referrer check', async () => {
    const flagsFor = async typed => {
        reset();
        fs.rmSync(FILE, { force: true });
        make();
        member(APPLICANT, { username: 'x_sniper_x' });
        listed = [application({ answers: [{ key: 'referred_by', label: 'Referrer', display: typed, value: typed }] })];
        await sync();
        return onlyThread().starter.embeds.find(embed => embed.title === 'Flags').description;
    };

    assert.match(await flagsFor('@Alex'), /🔵 Referred by <@810000000000000002>/);
    assert.match(await flagsFor('alexplays'), /Referred by <@810000000000000002>/);
    assert.match(await flagsFor(`<@${MEMBER_B}>`), /Referred by <@810000000000000003>/);
    assert.match(await flagsFor('somebody'), /🟠 No verified member found named "somebody"\./);
    // Only somebody already in can vouch: never the applicant, a bot or someone waiting.
    assert.match(await flagsFor('nobody'), /No verified member found/);
    assert.match(await flagsFor('x_sniper_x'), /No verified member found/);
    assert.match(await flagsFor(`<@${APPLICANT}>`), /No verified member found/);
    assert.match(await flagsFor(`<@${BOT}>`), /No verified member found/);
    assert.match(await flagsFor(`<@${STAFF}>`), /Referred by <@810000000000000005>/);
    const both = await (async () => {
        reset(); fs.rmSync(FILE, { force: true }); make();
        member(MEMBER_B, { roles: [VERIFIED], username: 'bobby', nickname: 'alex' });
        member(APPLICANT, {});
        listed = [application({ answers: [{ key: 'referred_by', label: 'Referrer', display: 'alex', value: 'alex' }] })];
        await sync();
        return onlyThread().starter.embeds.find(embed => embed.title === 'Flags').description;
    })();
    assert.match(both, /2 members match the referrer "alex"/);
});

test('a post is never too big for Discord, however much was typed', () => {
    const hostile = '*@everyone <@1>_ '.repeat(200);
    const big = application({
        username: 'a'.repeat(40),
        answers: Array.from({ length: 30 }, (_, n) => ({ key: `q${n}`, label: `Question ${n} ${'?'.repeat(250)}`, display: hostile.slice(0, 1000 + n) })),
        flags: Array.from({ length: 40 }, (_, n) => ({ key: `f${n}`, severity: ['info', 'warn', 'alert'][n % 3], text: `Flag ${n} ${'!'.repeat(200)}` }))
    });

    const post = buildPost(big, { votes: { yes: 999, no: 999 }, inServer: false });
    const size = embeds => embeds.reduce((sum, embed) => sum + (embed.title || '').length + (embed.description || '').length + (embed.footer?.text || '').length, 0);

    assert.ok(post.name.length <= 100);
    for (const embeds of [post.embeds, ...post.more]) {
        assert.ok(embeds.length <= 10, `${embeds.length} embeds`);
        assert.ok(size(embeds) <= 6000, `${size(embeds)} characters`);
        for (const embed of embeds) assert.ok((embed.description || '').length <= 4096);
    }
    assert.ok(post.more.length > 0);
    // Every answer is shown somewhere.
    const all = text([post.embeds, post.more]);
    for (let n = 0; n < 30; n++) assert.ok(all.includes(`Question ${n} `), `answer ${n}`);

    // The split depends on the answers alone, so an edit never moves an answer.
    const later = buildPost({ ...big, open: false, status: 'denied', decided_by: STAFF, closed_at: '2026-12-17T10:00:00Z' }, { votes: { yes: 1, no: 0 } });
    assert.strictEqual(later.embeds.length, post.embeds.length);
    assert.deepStrictEqual(later.more, post.more);
});

// ---------------------------------------------------------------------------
// Step 7: decisions, answers and the open-applicant list
// ---------------------------------------------------------------------------

const answered = (changes = {}) => ({
    id: 5, text: 'Which games?', asked_by: STAFF, asked_at: '2026-12-17T09:00:00Z',
    answer: 'Halo <@&1> @everyone', answered_at: '2026-12-17T10:00:00Z', relayed_at: null, ...changes
});

test('an answer to a staff question goes on the post and to the staff log, once', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { status: 'in_review', questions: [answered()] });
    await sync();

    const relayed = thread.sent.filter(embeds => embeds[0].title === 'The applicant answered a question');
    assert.strictEqual(relayed.length, 1);
    assert.match(relayed[0][0].description, /Which games\?[\s\S]*Halo/);
    const alert = alerts.find(one => one.title === '💬 Applicant Answered');
    assert.ok(alert);
    assert.match(alert.description, /<@810000000000000001>.*#12/);
    assert.deepStrictEqual(reported.filter(([kind]) => kind === 'relayed'), [['relayed', 12, 5]]);

    make();
    await sync();
    assert.strictEqual(thread.sent.filter(embeds => embeds[0].title === 'The applicant answered a question').length, 1, 'not twice after a restart');
    assert.strictEqual(alerts.filter(one => one.title === '💬 Applicant Answered').length, 1);

    // Once the API has it as passed on, nothing more is done.
    recordPost(thread, { questions: [answered({ relayed_at: '2026-12-17T10:01:00Z' })] });
    reported = [];
    await sync();
    assert.deepStrictEqual(reported.filter(([kind]) => kind === 'relayed'), []);
});

test('an answer is reported as passed on only once staff were told', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { questions: [answered()] });
    alertsWork = false;
    await sync();
    assert.deepStrictEqual(reported.filter(([kind]) => kind === 'relayed'), []);

    alertsWork = true;
    await sync();
    assert.deepStrictEqual(reported.filter(([kind]) => kind === 'relayed'), [['relayed', 12, 5]]);
    assert.strictEqual(thread.sent.filter(embeds => embeds[0].title === 'The applicant answered a question').length, 1);
});

test('questions and answers in the thread are not taken for answers that did not fit', async () => {
    member(APPLICANT, {});
    listed = [application({ answers: Array.from({ length: 6 }, (_, n) => ({ key: `q${n}`, label: `Q${n}`, display: 'x'.repeat(900) + n })) })];
    sendFails = true;
    await sync();
    const thread = onlyThread();
    sendFails = false;
    thread.sent.push([{ title: '❓ Staff asked the applicant', description: 'Why?' }], [answerEmbed(answered())]);

    recordPost(thread);
    make();
    await sync();
    const expected = buildPost(listed[0]).more.length;
    assert.strictEqual(thread.sent.length, 2 + expected);
});

test('the buttons are taken off as soon as a decision is made', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    await sync();
    assert.strictEqual(posts.applicationFor(12).open, true);

    // The decision is still on its way to the API, so the listing is marked stale.
    listed = listed.map(one => ({ ...one, stale: true }));
    posts.changed({ ...posts.applicationFor(12), open: false, status: 'denied', decided_by: STAFF });
    await settle();
    assert.match(thread.starter.embeds[0].description, /Denied by <@810000000000000005>/);
    assert.strictEqual(posts.applicationFor(12).status, 'denied');
    await sync();
    assert.match(thread.starter.embeds[0].description, /Denied by <@810000000000000005>/);

    // Once the API has it, the post is shown closed and locked.
    recordPost(thread, { stale: false, open: false, status: 'denied', decided_by: STAFF, closed_at: '2026-12-17T10:00:00Z' });
    await sync();
    assert.strictEqual(thread.locked, true);
});

test('the open applicants are known to activity labels and purges', async () => {
    member(APPLICANT, {});
    listed = [application(), application({ id: 13, discord_id: MEMBER_B, open: false, status: 'denied', thread_id: '1', post_should_go: false })];
    await sync();
    assert.strictEqual(hasOpenApplication(GUILD, APPLICANT), true);
    assert.strictEqual(hasOpenApplication(GUILD, MEMBER_B), false);

    listed = [];
    await sync();
    assert.strictEqual(hasOpenApplication(GUILD, APPLICANT), false);
});

test('staff are told once when an approved applicant has no verified role', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    const minutesAgo = minutes => new Date(Date.now() - minutes * 60 * 1000).toISOString();

    recordPost(thread, { open: false, status: 'approved', decided_by: STAFF, closed_at: minutesAgo(1) });
    await sync();
    assert.strictEqual(alerts.filter(one => one.title === '⚠️ Approved Without the Role').length, 0, 'the button gets time first');

    recordPost(thread, { open: false, status: 'approved', decided_by: STAFF, closed_at: minutesAgo(10) });
    await sync();
    make();
    await sync();
    assert.strictEqual(alerts.filter(one => one.title === '⚠️ Approved Without the Role').length, 1);

    alerts = [];
    member(APPLICANT, { roles: [VERIFIED] });
    fs.rmSync(FILE, { force: true });
    make();
    await sync();
    assert.strictEqual(alerts.filter(one => one.title === '⚠️ Approved Without the Role').length, 0);
});

test('a listing read before a decision reached the API does not bring the buttons back', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread);
    await sync();

    // Not stale: the listing was read before the decision was queued.
    posts.changed({ ...posts.applicationFor(12), open: false, status: 'approved', decided_by: STAFF });
    await sync();
    assert.match(thread.starter.embeds[0].description, /Approved by <@810000000000000005>/);
    assert.strictEqual(posts.applicationFor(12).open, false);

    // A different outcome from the API wins as soon as it shows.
    recordPost(thread, { open: false, status: 'withdrawn', closed_at: '2026-12-17T10:00:00Z' });
    await sync();
    assert.strictEqual(posts.applicationFor(12).status, 'withdrawn');
});

test('an answer that came in just before the decision is still passed on to staff', async () => {
    member(APPLICANT, {});
    await sync();
    const thread = onlyThread();
    recordPost(thread, { open: false, status: 'denied', decided_by: STAFF, closed_at: '2026-12-17T10:00:00Z', questions: [answered()] });
    await sync();

    const alert = alerts.find(one => one.title === '💬 Applicant Answered');
    assert.ok(alert);
    assert.match(alert.description, /which has closed since\. https:\/\/discord\.com\/channels\//);
    assert.deepStrictEqual(reported.filter(([kind]) => kind === 'relayed'), [['relayed', 12, 5]]);
    assert.strictEqual(thread.sent.filter(embeds => embeds[0].title === 'The applicant answered a question').length, 0);

    make();
    await sync();
    assert.strictEqual(alerts.filter(one => one.title === '💬 Applicant Answered').length, 1, 'once, through a restart');
});

test('the status line says who decided, and reads as one sentence', () => {
    const status = overrides => /\*\*Status:\*\* (.*)/.exec(buildPost({ ...application(), open: false, ...overrides }).embeds[0].description)[1];
    assert.strictEqual(status({ status: 'approved', decided_by: STAFF }), `Approved by <@${STAFF}>.`);
    assert.strictEqual(status({ status: 'denied', decided_by: '' }), 'Denied.');
    assert.strictEqual(status({ status: 'waived', decided_by: STAFF }), `Closed: they got in another way, let in by <@${STAFF}>.`);
    assert.strictEqual(status({ status: 'waived', decided_by: '' }), 'Closed: they got in another way.');
    assert.strictEqual(status({ status: 'waived', decided_by: 'someone' }), 'Closed: they got in another way.');
    assert.strictEqual(status({ status: 'withdrawn' }), 'Withdrawn by the applicant.');
});
