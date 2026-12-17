// The staff buttons on application posts, the closing of applications when someone is
// verified another way, and the one-kick rule.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const { createDecisions, isDecisionComponent } = require('../lib/applications/decisions');
const { createWaiver } = require('../lib/applications/waiver');
const { buildPost } = require('../lib/applications/post');

const GUILD = '100000000000000001';
const STAFF = '200000000000000002';
const MEMBER = '300000000000000003';
const APPLICANT = '400000000000000004';
const APPLY_CHANNEL = '500000000000000005';
const CHAT = '500000000000000008';

function application(overrides = {}) {
    return {
        id: 7, community: 'vicegamers', discord_id: APPLICANT, open: true, status: 'in_review',
        thread_id: '600000000000000006', message_id: '600000000000000006', username: 'newbie',
        answers: [], flags: [], questions: [], ...overrides
    };
}

function harness({ app = application(), inServer = true, verified = false, refused = null, slow = false,
    dmFails = false, kickFails = false, roleProblem = null, roleThrows = false, applyChannel = true, roleBlocked = null,
    slowAcknowledge = null, chat = false, chatFails = false, decidedLater = null, answeredMeanwhile = null, outbox = null } = {}) {
    const events = [];
    const known = new Map(app ? [[app.id, app]] : []);
    const dmUser = { send: async payload => {
        if (dmFails) throw new Error('Cannot send messages to this user');
        events.push(['dm', payload.content]);
    } };
    const applicantMember = {
        id: APPLICANT, user: dmUser,
        kick: async reason => {
            if (kickFails) throw new Error('Missing Permissions');
            events.push(['kick', reason]);
        }
    };
    const answer = refused ? { outcome: 'refused', status: 409, code: refused } : { outcome: 'ok' };
    const reportsMade = [];
    const report = kind => (one, body) => {
        reportsMade.push([kind, one.id, body]);
        events.push(['report', kind]);
        if (decidedLater && kind === 'decided') return decidedLater;
        return slow ? new Promise(() => {}) : Promise.resolve(answer);
    };
    const alerts = [];
    const changedTo = [];
    // What the outbox would keep on disk: posted once the decision is accepted.
    const savedForLater = [];

    const decisions = createDecisions({
        communityOf: id => (id === GUILD ? 'vicegamers' : null),
        label: () => 'Vice Gamers',
        settingsFor: () => ({
            applyUrl: 'https://vicegamers.example/apply', applyChannelId: applyChannel ? APPLY_CHANNEL : ''
        }),
        mainChatFor: community => (chat && community === 'vicegamers' ? CHAT : null),
        applicationFor: id => known.get(id) || null,
        // With a real outbox, decisions are queued the way lib/applications/index.js does.
        reports: {
            decided: outbox
                ? (one, body) => {
                    reportsMade.push(['decided', one.id, body]);
                    return outbox.add({
                        kind: 'decide', person: one.discord_id, community: one.community,
                        applicationId: one.id, path: `applications/${one.id}/decide/`, body
                    });
                }
                : report('decided'),
            waived: report('waived'),
            asked: report('asked')
        },
        votesFor: async () => ({ yes: 3, no: 1 }),
        isStaff: member => member.id === STAFF,
        isVerified: () => verified,
        verifyByStaff: async (member, staff, options) => {
            events.push(['role', options.title]);
            if (roleThrows) throw new Error('Missing Permissions');
            return roleProblem;
        },
        verifyProblemReply: problem => `❌ problem ${problem}`,
        cannotGiveRole: () => roleBlocked,
        removeFromServer: (member, reason) => member.kick(reason),
        alertStaff: async (community, alert) => {
            alerts.push(alert);
            return true;
        },
        changed: one => changedTo.push(one),
        fetchUser: async () => dmUser,
        saveForLater: outbox ? outbox.whenAccepted : (decision, saved) => {
            if (answeredMeanwhile) return false;
            savedForLater.push(saved);
            void decision.then(final => (final?.outcome === 'ok' ? decisions.announceSaved(saved) : null));
            return true;
        },
        getGuild: async community => (community === 'vicegamers' ? guild : null),
        apiWaitMs: 20
    });

    const guild = {
        members: {
            fetch: async id => {
                if (id === APPLICANT && inServer) return applicantMember;
                const error = new Error('Unknown Member');
                error.code = 10007;
                throw error;
            }
        },
        channels: {
            fetch: async id => ({
                send: async payload => {
                    if (id === CHAT && chatFails) throw new Error('Missing Access');
                    events.push(['channel', id, payload.content, payload.allowedMentions]);
                }
            })
        }
    };

    function press(customId, { by = STAFF, values = {}, ephemeralMessage = false } = {}) {
        const replies = [];
        const interaction = {
            id: `9000${replies.length}${Math.random()}`.slice(0, 18),
            customId, guildId: GUILD, guild,
            member: { id: by }, user: { id: by, tag: 'staff#0' },
            channel: { send: async payload => events.push(['thread', payload.embeds[0].description, payload.allowedMentions]) },
            message: { flags: { has: flag => ephemeralMessage && flag === MessageFlags.Ephemeral } },
            fields: { getTextInputValue: name => values[name] ?? '' },
            deferred: false, replied: false,
            isButton: () => !customId.includes('-form'),
            reply: async payload => {
                interaction.replied = true;
                replies.push(['reply', payload]);
            },
            update: async payload => {
                if (slowAcknowledge) await slowAcknowledge;
                interaction.replied = true;
                replies.push(['update', payload]);
            },
            editReply: async payload => replies.push(['edit', payload]),
            deferReply: async payload => {
                if (slowAcknowledge) await slowAcknowledge;
                interaction.deferred = true;
                replies.push(['defer', payload]);
            },
            showModal: async form => replies.push(['modal', form])
        };
        return { interaction, replies, run: () => decisions.handleComponent(interaction) };
    }

    const last = replies => replies[replies.length - 1][1].content;
    return { decisions, events, reportsMade, alerts, changedTo, press, last, known, savedForLater };
}

test('decision ids are recognised and nothing else is', () => {
    assert.equal(isDecisionComponent('app:approve:12'), true);
    assert.equal(isDecisionComponent('app:deny-form:12'), true);
    assert.equal(isDecisionComponent('app:approve:abc'), false);
    assert.equal(isDecisionComponent('app:ban:12'), false);
    assert.equal(isDecisionComponent('purge:confirm:12'), false);
    assert.equal(isDecisionComponent(undefined), false);
});

test('the post has the three buttons only while the application is open', () => {
    const open = buildPost(application()).components;
    assert.deepEqual(open[0].components.map(one => [one.label, one.custom_id]), [
        ['Approve', 'app:approve:7'], ['Deny', 'app:deny:7'], ['Needs info', 'app:ask:7']
    ]);
    assert.deepEqual(buildPost(application({ open: false, status: 'denied' })).components, []);
    assert.deepEqual(buildPost(application({ erased: true })).components, []);
});

test('only staff can use the buttons', async () => {
    const h = harness();
    for (const id of ['app:approve:7', 'app:deny:7', 'app:ask:7', 'app:approve-yes:7']) {
        const p = h.press(id, { by: MEMBER });
        await p.run();
        assert.match(h.last(p.replies), /Only staff/);
        assert.equal(p.replies[0][1].flags, MessageFlags.Ephemeral);
    }
    assert.deepEqual(h.reportsMade, []);
});

test('an unknown or closed application is refused', async () => {
    const unknown = harness({ app: null });
    let p = unknown.press('app:approve:7');
    await p.run();
    assert.match(unknown.last(p.replies), /not read this application yet/);

    const closed = harness({ app: application({ open: false, status: 'denied' }) });
    p = closed.press('app:deny:7');
    await p.run();
    assert.match(closed.last(p.replies), /already closed/);
    assert.deepEqual(closed.reportsMade, []);
});

test('Approve asks first, and Cancel does nothing', async () => {
    const h = harness();
    let p = h.press('app:approve:7');
    await p.run();
    const [kind, payload] = p.replies[0];
    assert.equal(kind, 'reply');
    assert.equal(payload.flags, MessageFlags.Ephemeral);
    assert.match(payload.content, /✅ 3 · ❌ 1/);
    assert.deepEqual(payload.components[0].components.map(one => one.custom_id), ['app:approve-yes:7', 'app:approve-no:7']);

    p = h.press('app:approve-no:7', { ephemeralMessage: true });
    await p.run();
    assert.equal(p.replies[0][0], 'update');
    assert.deepEqual(h.reportsMade, []);
});

test('Approve records the decision before giving the role, then tells them', async () => {
    const h = harness();
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();

    assert.deepEqual(h.events.map(one => one[0]), ['report', 'role', 'dm']);
    assert.deepEqual(h.reportsMade[0], ['decided', 7, { decision: 'approved', decidedBy: STAFF, votes: { yes: 3, no: 1 } }]);
    assert.equal(h.events[1][1], '✅ Application Approved');
    assert.match(h.last(p.replies), /Approved <@\d+>\. They have the verified role\.$/);
    assert.deepEqual(p.replies[p.replies.length - 1][1].allowedMentions.parse, []);
    assert.equal(h.changedTo[0].status, 'approved');

    // The same post cannot be decided twice while the API catches up.
    const again = h.press('app:deny:7');
    await again.run();
    assert.match(h.last(again.replies), /already closed/);
});

test('Approve is refused for someone who is not in the server', async () => {
    const h = harness({ inServer: false });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(h.last(p.replies), /not in the server/);
    assert.deepEqual(h.reportsMade, []);
});

test('an applicant who is already verified is closed as waived, not decided', async () => {
    for (const action of ['app:approve-yes:7', 'app:deny-form:7']) {
        const h = harness({ verified: true });
        const p = h.press(action, { ephemeralMessage: true });
        await p.run();
        assert.deepEqual(h.reportsMade.map(one => one[0]), ['waived']);
        assert.equal(h.events.some(one => one[0] === 'kick' || one[0] === 'role'), false);
        assert.match(h.last(p.replies), /got in another way/);
    }
});

test('a decision someone else already made is not acted on', async () => {
    const approve = harness({ refused: 'already_closed' });
    let p = approve.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(approve.last(p.replies), /already decided/);
    assert.equal(approve.events.some(one => one[0] === 'role'), false);

    const deny = harness({ refused: 'already_closed' });
    p = deny.press('app:deny-form:7', { values: { reason: 'no' } });
    await p.run();
    assert.match(deny.last(p.replies), /already decided/);
    assert.equal(deny.events.some(one => one[0] === 'kick' || one[0] === 'dm'), false);
    assert.deepEqual(deny.alerts, []);
});

test('a slow API does not hold up the decision', async () => {
    const h = harness({ slow: true });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.ok(h.events.some(one => one[0] === 'role'));
    assert.match(h.last(p.replies), /slow to answer/);
});

test('staff are told when the role could not be given', async () => {
    let h = harness({ roleThrows: true });
    let p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(h.last(p.replies), /did not get the role: Discord refused/);
    assert.equal(h.events.some(one => one[0] === 'dm'), false);

    h = harness({ roleProblem: 'role-missing' });
    p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(h.last(p.replies), /did not get the role: problem role-missing/);
});

test('a role problem the bot can see is refused before anything is recorded', async () => {
    const h = harness({ roleBlocked: 'role-too-high' });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(h.last(p.replies), /problem role-too-high Nothing was done\./);
    assert.deepEqual(h.reportsMade, []);
    assert.deepEqual(h.changedTo, []);
});

test('a second decision during Discord\'s round trip is refused', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = harness({ slow: true, slowAcknowledge: gate });
    const approve = h.press('app:approve-yes:7', { ephemeralMessage: true });
    const running = approve.run();
    const deny = h.press('app:deny-form:7', { values: { reason: 'no' } });
    const denying = deny.run();
    release();
    await Promise.all([running, denying]);
    assert.deepEqual(h.reportsMade.map(one => one[0]), ['decided']);
    assert.equal(h.events.some(one => one[0] === 'kick'), false);
    assert.match(h.last(deny.replies), /deciding this application right now/);
});

test('a question does not stop a verification from closing the application', async () => {
    // While the question waits for the API.
    const h = harness({ slow: true });
    const asking = h.press('app:ask-form:7', { values: { question: 'Why?' } }).run();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.reportsMade.map(one => one[0]), ['asked']);
    assert.equal(h.decisions.isDeciding(APPLICANT), false);
    await asking;
});

test('a second press while one is being carried out is refused', async () => {
    const slowFirst = harness({ slow: true });
    // A press whose API call is pending holds the application.
    const first = slowFirst.press('app:approve-yes:7', { ephemeralMessage: true });
    const running = first.run();
    await new Promise(resolve => setImmediate(resolve));
    const second = slowFirst.press('app:deny:7');
    await second.run();
    assert.match(slowFirst.last(second.replies), /deciding this application right now/);
    assert.equal(slowFirst.decisions.isDeciding(APPLICANT), true);
    await running;
    assert.equal(slowFirst.decisions.isDeciding(APPLICANT), false);
});

test('Deny opens a form, then tells them, removes them and logs it', async () => {
    const h = harness();
    let p = h.press('app:deny:7');
    await p.run();
    const [kind, form] = p.replies[0];
    assert.equal(kind, 'modal');
    assert.equal(form.custom_id, 'app:deny-form:7');
    assert.ok(form.title.length <= 45);
    assert.deepEqual(form.components.map(row => [row.components[0].custom_id, row.components[0].max_length]), [['reason', 1000], ['note', 1000]]);

    const long = 'x'.repeat(1500);
    p = h.press('app:deny-form:7', { values: { reason: ' Not a fit. ', note: long } });
    await p.run();

    assert.equal(p.replies[0][0], 'defer');
    assert.deepEqual(h.events.map(one => one[0]), ['report', 'dm', 'kick']);
    const [, , body] = h.reportsMade[0];
    assert.equal(body.decision, 'denied');
    assert.equal(body.reason, 'Not a fit.');
    assert.equal(body.staffNote.length, 1000);
    assert.match(h.events[1][1], /\*\*Reason:\*\* Not a fit\.[\s\S]*https:\/\/vicegamers\.example\/apply/);
    assert.equal(h.events[2][1], 'Application #7 denied');

    const alert = h.alerts[0];
    assert.equal(alert.title, '❌ Application Denied');
    assert.deepEqual(alert.fields.map(one => one.name), ['Reason', 'Staff Note', 'Votes', 'Told by DM', 'Removed']);
    assert.match(h.last(p.replies), /Denied .*Removed from the server/);
    assert.equal(h.changedTo[0].status, 'denied');
});

test('a denial names the person in plain text, since a mention of someone removed may not show', async () => {
    // They already left: the name comes from the application, with formatting made harmless.
    const h = harness({ chat: true, inServer: false, app: application({ username: 'big_*boss*' }) });
    await h.press('app:deny-form:7').run();
    const post = h.events.find(one => one[0] === 'channel' && one[1] === CHAT)[2];
    assert.match(post, /^\*\*big\\_\\\*boss\\\*\*\* \(<@\d+>\)'s application to Vice Gamers was not accepted\.$/);
});

test('Deny still works when they left, or their DMs are closed, or the kick fails', async () => {
    let h = harness({ inServer: false });
    let p = h.press('app:deny-form:7');
    await p.run();
    assert.deepEqual(h.events.map(one => one[0]), ['report', 'dm']);
    assert.match(h.alerts[0].fields.find(one => one.name === 'Removed').value, /not in the server/);
    assert.equal(h.alerts[0].fields[0].value, 'None given.');

    h = harness({ dmFails: true });
    p = h.press('app:deny-form:7');
    await p.run();
    assert.deepEqual(h.events.map(one => one[0]), ['report', 'kick']);
    assert.match(h.last(p.replies), /DMs are closed/);

    h = harness({ kickFails: true });
    p = h.press('app:deny-form:7');
    await p.run();
    assert.match(h.last(p.replies), /Could not remove them: Missing Permissions/);
});

test('Needs info asks through the API, notes it on the post and pings them', async () => {
    const h = harness();
    let p = h.press('app:ask:7');
    await p.run();
    assert.equal(p.replies[0][1].custom_id, 'app:ask-form:7');
    assert.equal(p.replies[0][1].components[0].components[0].required, true);

    p = h.press('app:ask-form:7', { values: { question: 'Which games do you play? @everyone' } });
    await p.run();
    const [, , body] = h.reportsMade[0];
    assert.deepEqual(body, { requestId: p.interaction.id, askedBy: STAFF, text: 'Which games do you play? @everyone' });

    const thread = h.events.find(one => one[0] === 'thread');
    assert.deepEqual(thread[2].parse, []);
    const ping = h.events.find(one => one[0] === 'channel');
    assert.equal(ping[1], APPLY_CHANNEL);
    assert.match(ping[2], /^<@\d+>, staff have a question[\s\S]*https:\/\/vicegamers\.example\/apply$/);
    assert.doesNotMatch(ping[2], /Which games/);
    assert.deepEqual(ping[3], { parse: [], users: [APPLICANT] });
    assert.match(h.last(p.replies), /pinged in <#\d+>/);
    assert.equal(h.changedTo[0].status, 'needs_info');
});

test('Needs info falls back to a DM without an apply channel', async () => {
    const h = harness({ applyChannel: false });
    const p = h.press('app:ask-form:7', { values: { question: 'Why?' } });
    await p.run();
    assert.ok(h.events.some(one => one[0] === 'dm'));
    assert.match(h.last(p.replies), /told by DM/);
});

test('an empty question is refused', async () => {
    const h = harness();
    const p = h.press('app:ask-form:7', { values: { question: '   ' } });
    await p.run();
    assert.match(h.last(p.replies), /Type a question/);
    assert.deepEqual(h.reportsMade, []);
});

// ---- The main chat ---------------------------------------------------------------

test('an approval is announced in the main chat, mentioning them', async () => {
    const h = harness({ chat: true });
    let p = h.press('app:approve:7');
    await p.run();
    assert.match(p.replies[0][1].content, /welcomed in the main chat/);

    p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    const post = h.events.find(one => one[0] === 'channel' && one[1] === CHAT);
    assert.equal(post[2], `🎉 Please welcome <@${APPLICANT}>, the newest member of Vice Gamers!`);
    assert.deepEqual(post[3], { parse: [], users: [APPLICANT] });
    assert.deepEqual(h.events.map(one => one[0]), ['report', 'role', 'dm', 'channel']);
});

test('a denial is announced in the main chat, with the reason if there is one', async () => {
    let h = harness({ chat: true });
    let p = h.press('app:deny:7');
    await p.run();
    assert.equal(p.replies[0][1].components[0].components[0].label, 'Reason, shown to them and in main chat');
    assert.ok(p.replies[0][1].components[0].components[0].label.length <= 45);

    p = h.press('app:deny-form:7', { values: { reason: 'Under 18 @everyone', note: 'private words' } });
    await p.run();
    const post = h.events.find(one => one[0] === 'channel' && one[1] === CHAT);
    assert.equal(post[2], `**newbie** (<@${APPLICANT}>)'s application to Vice Gamers was not accepted.\n**Reason:** Under 18 @everyone`);
    assert.deepEqual(post[3], { parse: [], users: [APPLICANT] });
    assert.doesNotMatch(JSON.stringify(h.events), /private words/);

    h = harness({ chat: true });
    p = h.press('app:deny-form:7');
    await p.run();
    assert.equal(h.events.find(one => one[1] === CHAT)[2], `**newbie** (<@${APPLICANT}>)'s application to Vice Gamers was not accepted.`);
});

test('nothing goes to the main chat when it is not set, or for a refused decision', async () => {
    let h = harness();
    let p = h.press('app:deny:7');
    await p.run();
    assert.equal(p.replies[0][1].components[0].components[0].label, 'Reason, shown to the applicant');
    p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.equal(h.events.some(one => one[0] === 'channel'), false);

    h = harness({ chat: true, refused: 'already_closed' });
    p = h.press('app:deny-form:7', { values: { reason: 'no' } });
    await p.run();
    assert.equal(h.events.some(one => one[0] === 'channel'), false);

    h = harness({ chat: true, roleThrows: true });
    p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.equal(h.events.some(one => one[0] === 'channel'), false, 'no welcome without the role');
});

test('the main chat waits for the website to accept the decision', async () => {
    const slow = harness({ chat: true, slow: true });
    const p = slow.press('app:deny-form:7', { values: { reason: 'no' } });
    await p.run();
    assert.equal(slow.events.some(one => one[1] === CHAT), false);
    assert.match(slow.last(p.replies), /It will be posted in the main chat once the website confirms\./);
});

test('a decision the website refuses after a slow answer is never announced', async () => {
    let answer;
    const h = harness({ chat: true, decidedLater: new Promise(resolve => { answer = resolve; }) });
    const p = h.press('app:deny-form:7', { values: { reason: 'no' } });
    await p.run();
    answer({ outcome: 'refused', status: 409, code: 'already_closed' });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(h.events.some(one => one[1] === CHAT), false);

    let accept;
    const ok = harness({ chat: true, decidedLater: new Promise(resolve => { accept = resolve; }) });
    const q = ok.press('app:approve-yes:7', { ephemeralMessage: true });
    await q.run();
    assert.equal(ok.events.some(one => one[1] === CHAT), false);
    accept({ outcome: 'ok' });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(ok.events.some(one => one[1] === CHAT), 'posted once the website accepted it');
});

test('a main chat post waiting for the website is saved with the decision', async () => {
    const h = harness({ chat: true, slow: true });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.deepStrictEqual(h.savedForLater, [{
        kind: 'announce', community: 'vicegamers', person: APPLICANT,
        content: `🎉 Please welcome <@${APPLICANT}>, the newest member of Vice Gamers!`
    }]);
    assert.equal(h.events.some(one => one[1] === CHAT), false);

    // As the outbox hands it back after a restart: posted, mentioning only them.
    assert.equal(await h.decisions.announceSaved(h.savedForLater[0]), true);
    const posted = h.events.find(one => one[1] === CHAT);
    assert.equal(posted[2], `🎉 Please welcome <@${APPLICANT}>, the newest member of Vice Gamers!`);
    assert.deepStrictEqual(posted[3], { parse: [], users: [APPLICANT] });
});

test('a saved main chat post that does not make sense is not posted', async () => {
    const h = harness({ chat: true });
    const warn = console.warn;
    console.warn = () => {};
    try {
        assert.equal(await h.decisions.announceSaved(null), null);
        assert.equal(await h.decisions.announceSaved({ kind: 'other', community: 'vicegamers', person: APPLICANT, content: 'x' }), null);
        assert.equal(await h.decisions.announceSaved({ kind: 'announce', community: 'vicegamers', person: 'everyone', content: 'x' }), null);
        assert.equal(await h.decisions.announceSaved({ kind: 'announce', community: 'vicecreators', person: APPLICANT, content: 'x' }), null, 'no main chat there');
    } finally {
        console.warn = warn;
    }
    assert.equal(h.events.some(one => one[0] === 'channel'), false);
});

test('a website answer that comes while the role is given is used at once', async () => {
    let accept;
    const h = harness({ chat: true, answeredMeanwhile: true, decidedLater: new Promise(resolve => { accept = resolve; }) });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    setTimeout(() => accept({ outcome: 'ok' }), 40);
    await p.run();
    assert.ok(h.events.some(one => one[1] === CHAT), 'posted');
    assert.doesNotMatch(h.last(p.replies), /once the website confirms/);
});

test('with the real outbox, a post waiting for the website survives a restart, for approve and deny', async () => {
    const { createOutbox } = require('../lib/applications/outbox');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'decisions-outbox-'));
    const file = path.join(dir, 'outbox.json');
    const quiet = { warn: console.warn, error: console.error };
    console.warn = () => {};
    try {
        for (const [action, values, expected] of [
            ['app:approve-yes:7', {}, `🎉 Please welcome <@${APPLICANT}>, the newest member of Vice Gamers!`],
            ['app:deny-form:7', { reason: 'Too new <@&1> @everyone' }, `**newbie** (<@${APPLICANT}>)'s application to Vice Gamers was not accepted.\n**Reason:** Too new <@&1> @everyone`]
        ]) {
            fs.rmSync(file, { force: true });
            // The API is down: nothing it is sent gets through.
            const down = createOutbox({
                file, send: async () => ({ outcome: 'unavailable', reason: 'down' }),
                tellRefused: async () => true, alertStaff: async () => {}, followUp: () => assert.fail('not before the restart')
            });
            const h = harness({ chat: true, outbox: down });
            const p = h.press(action, { values, ephemeralMessage: true });
            await p.run();
            down.stop();
            assert.match(h.last(p.replies), /It will be posted in the main chat once the website confirms\./, action);
            assert.equal(h.events.some(one => one[1] === CHAT), false, action);
            assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).writes[0].followUp.content, expected, action);

            // The restart: a new bot reads the file, and the API is back.
            const back = createOutbox({
                file, send: async () => ({ outcome: 'ok' }),
                tellRefused: async () => true, alertStaff: async () => {}, followUp: saved => h.decisions.announceSaved(saved)
            });
            back.start();
            await new Promise(resolve => setTimeout(resolve, 20));
            back.stop();
            const posted = h.events.filter(one => one[1] === CHAT);
            assert.equal(posted.length, 1, action);
            assert.equal(posted[0][2], expected, action);
            assert.deepStrictEqual(posted[0][3], { parse: [], users: [APPLICANT] }, action);
        }
    } finally {
        Object.assign(console, quiet);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a press never waits on the website for the main chat post', async () => {
    const h = harness({ chat: true, slow: true, answeredMeanwhile: true });
    const errors = console.error;
    console.error = () => {};
    const started = Date.now();
    try {
        const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
        await p.run();
        assert.match(h.last(p.replies), /It could not be posted in the main chat\./);
    } finally {
        console.error = errors;
    }
    assert.ok(Date.now() - started < 3000);
    assert.equal(h.events.some(one => one[1] === CHAT), false);
});

test('the decisions cannot be set up without a way to keep main chat posts', () => {
    const { createDecisions: make } = require('../lib/applications/decisions');
    assert.throws(() => make({}), /saveForLater and getGuild/);
});

test('staff are told when the main chat post fails', async () => {
    const h = harness({ chat: true, chatFails: true });
    const p = h.press('app:approve-yes:7', { ephemeralMessage: true });
    await p.run();
    assert.match(h.last(p.replies), /They have the verified role\. It could not be posted in the main chat\./);
});

// ---- Verified another way --------------------------------------------------------

function waiverHarness({ listings, deciding = new Set(), decided = new Set() }) {
    const waived = [];
    const synced = [];
    const queue = [...listings];
    const waiver = createWaiver({
        communities: ['vicegamers', 'vicecreators'],
        listApplications: async community => {
            const next = queue.length ? queue.shift() : { outcome: 'ok', applications: [] };
            return typeof next === 'function' ? next(community) : next;
        },
        reports: { waived: async (one, body) => waived.push([one.id, body]) },
        isDeciding: id => deciding.has(id),
        wasDecided: id => decided.has(id),
        sync: () => synced.push(true),
        afterMs: 1, retryMs: 1, tries: 3
    });
    return { waiver, waived, synced };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('someone verified another way has their open applications closed in both communities', async () => {
    const h = waiverHarness({
        listings: [
            { outcome: 'ok', applications: [application({ id: 1 }), application({ id: 2, discord_id: MEMBER })] },
            { outcome: 'ok', applications: [application({ id: 3, community: 'vicecreators' }), application({ id: 4, open: false })] }
        ]
    });
    h.waiver.onVerified({ id: APPLICANT }, { byStaffId: STAFF });
    h.waiver.onVerified({ id: APPLICANT });
    await settle();
    assert.deepEqual(h.waived, [[1, { decidedBy: STAFF }], [3, { decidedBy: STAFF }]]);
    assert.equal(h.synced.length, 1);
    h.waiver.stop();
});

test('an application being decided, or decided here, is left alone', async () => {
    const h = waiverHarness({
        listings: [{ outcome: 'ok', applications: [application({ id: 1 }), application({ id: 2 })] }],
        decided: new Set([2])
    });
    h.waiver.onVerified({ id: APPLICANT });
    await settle();
    assert.deepEqual(h.waived, [[1, {}]]);

    const busy = waiverHarness({ listings: [], deciding: new Set([APPLICANT]) });
    busy.waiver.onVerified({ id: APPLICANT });
    await settle();
    assert.deepEqual(busy.waived, []);
    h.waiver.stop();
    busy.waiver.stop();
});

test('when the API cannot be read it tries again, then gives up', async () => {
    const down = { outcome: 'unavailable', reason: 'timeout' };
    const h = waiverHarness({
        listings: [down, down, { outcome: 'ok', applications: [application({ id: 1 })] }, { outcome: 'ok', applications: [] }]
    });
    h.waiver.onVerified({ id: APPLICANT });
    await settle();
    assert.deepEqual(h.waived, [[1, {}]]);

    const never = waiverHarness({ listings: Array(20).fill(down) });
    never.waiver.onVerified({ id: APPLICANT });
    await settle();
    assert.deepEqual(never.waived, []);
    h.waiver.stop();
    never.waiver.stop();
});

// ---- The one-kick rule -------------------------------------------------------------

test('the applications feature removes people in one place, and never bans', () => {
    const dir = path.join(__dirname, '..', 'lib', 'applications');
    const kicks = [];
    for (const name of fs.readdirSync(dir)) {
        const source = fs.readFileSync(path.join(dir, name), 'utf8');
        for (const match of source.matchAll(/\.kick\(/g)) kicks.push([name, match.index]);
        assert.doesNotMatch(source, /\.ban\(|bans\.create\(/, `${name} must not ban`);
    }
    assert.deepEqual(kicks.map(one => one[0]), ['removal.js']);
});
