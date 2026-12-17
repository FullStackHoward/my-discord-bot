// The message for someone who joins without being let in.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { createJoin } = require('../lib/applications/join');

const GUILD = '100000000000000001';
const APPLY = '100000000000000002';
const PERSON = '300000000000000003';
const ROOM = '100000000000000004';

const SETTINGS = {
    accepting: true, applyChannelId: APPLY, waitingRoomChannelId: ROOM, applyUrl: 'https://vicegamers.example/apply',
    kicksOn: false, kickHours: 24
};

function person(communities, hasOpen = false) {
    return { discord_id: PERSON, has_open_application: hasOpen, last_closed_at: null, communities };
}

function harness({ settings = SETTINGS, found = 'not-applied', staff = false, bot = false,
    channelFails = false, dmFails = false } = {}) {
    const sent = [];
    const synced = [];
    const people = {
        applied: new Map([[PERSON, person({ vicegamers: { open: { id: 1 }, last_closed: null }, vicecreators: { open: null, last_closed: null } }, true)]]),
        elsewhere: new Map([[PERSON, person({ vicegamers: { open: null, last_closed: null }, vicecreators: { open: { id: 2 }, last_closed: null } }, true)]]),
        'not-applied': new Map([[PERSON, person({ vicegamers: { open: null, last_closed: { status: 'denied' } }, vicecreators: { open: null, last_closed: null } })]]),
        unknown: new Map(),
        'old-api-open': new Map([[PERSON, { discord_id: PERSON, has_open_application: true, last_closed_at: null }]]),
        'open-unknown': new Map([[PERSON, person({ vicegamers: { open: null, last_closed: null } }, true)]]),
        'old-api-none': new Map([[PERSON, { discord_id: PERSON, has_open_application: false, last_closed_at: null }]]),
        throws: null
    };
    const join = createJoin({
        communityOf: id => (id === GUILD ? 'vicegamers' : null),
        label: community => ({ vicegamers: 'Vice Gamers', vicecreators: 'Vice Creators' })[community],
        settingsFor: () => settings,
        findPeople: async () => {
            if (found === 'throws') throw new Error('down');
            return people[found];
        },
        isStaff: () => staff,
        syncPostsNow: async () => synced.push(true)
    });
    const member = {
        id: PERSON,
        user: { id: PERSON, bot, username: 'newbie' },
        guild: {
            id: GUILD,
            channels: {
                fetch: async id => ({
                    send: async payload => {
                        if (channelFails) throw new Error('Missing Access');
                        sent.push(['channel', id, payload.content, payload.allowedMentions, payload.flags]);
                    }
                })
            }
        },
        send: async payload => {
            if (dmFails) throw new Error('Cannot send messages to this user');
            sent.push(['dm', payload.content, payload.allowedMentions, payload.flags]);
        }
    };
    return { join, member, sent, synced };
}

test('someone who applied is told to wait, and their application is posted now', async () => {
    const h = harness({ found: 'applied' });
    await h.join.handleJoin(h.member);
    const [channel, dm] = h.sent;
    assert.equal(channel[1], APPLY);
    // A blank line after the greeting; the waiting room is not named, since this is in it.
    assert.equal(channel[2], '👋 Welcome to Vice Gamers, <@300000000000000003>!\n\n'
        + 'We have your application. Hold tight while staff look at it: the rest of the server opens up once it is approved.\n\n'
        + 'You can check on it here: https://vicegamers.example/apply');
    assert.deepEqual(channel[3], { parse: [], users: [PERSON] });
    assert.match(dm[1], /^👋 Welcome to Vice Gamers!\n\nWe have your application/);
    assert.deepEqual(dm[2], { parse: [] });
    // Links stay clickable but show no preview.
    assert.equal(channel[4], MessageFlags.SuppressEmbeds);
    assert.equal(dm[3], MessageFlags.SuppressEmbeds);
    assert.equal(h.synced.length, 1);
});

test('someone who has not applied is told how, and where to say they were referred', async () => {
    for (const found of ['not-applied', 'old-api-none']) {
        const h = harness({ found });
        await h.join.handleJoin(h.member);
        assert.match(h.sent[0][2], /^👋 Welcome to Vice Gamers, <@300000000000000003>!\n\nTo join in, apply here: https:\/\/vicegamers\.example\/apply\n\n/, found);
        assert.match(h.sent[0][2], /referred by a member\? Say so here and staff can let you in\./);
        assert.match(h.sent[1][1], /referred by a member\? Say so in <#100000000000000004>/, 'a DM names the channel');
        assert.doesNotMatch(h.sent[0][2], /removed/);
        assert.equal(h.synced.length, 0);
    }
});

// Spec check 28: an application made with another Discord account does not count here.
test('someone who has not applied is asked whether they applied with another account', async () => {
    const h = harness({ found: 'not-applied' });
    await h.join.handleJoin(h.member);
    assert.equal(h.sent.length, 2, 'in the channel and by DM');
    for (const entry of h.sent) {
        const text = entry.find(part => typeof part === 'string' && part.includes('Welcome'));
        assert.match(text, /Already applied\? Check that you signed in on the application page with this same Discord account\./);
    }
    for (const found of ['applied', 'elsewhere', 'unknown']) {
        const other = harness({ found });
        await other.join.handleJoin(other.member);
        assert.doesNotMatch(other.sent[0][2], /same Discord account/, found);
    }
});

test('the waiting room post never names the waiting room, and a DM never says "here" about it', async () => {
    for (const found of ['applied', 'elsewhere', 'not-applied', 'unknown']) {
        const h = harness({ found });
        await h.join.handleJoin(h.member);
        const channel = h.sent.find(one => one[0] === 'channel')[2];
        const dm = h.sent.find(one => one[0] === 'dm')[1];
        assert.doesNotMatch(channel, /<#|waiting room/i, found);
        assert.doesNotMatch(dm, /(wait|say so) here/i, found);
        assert.match(channel, /hold tight/i, found);
    }
    // Without a waiting room, a DM names the apply channel.
    const h = harness({ settings: { ...SETTINGS, waitingRoomChannelId: '' } });
    await h.join.handleJoin(h.member);
    assert.match(h.sent[1][1], /Say so in <#100000000000000002>/);
});

test('an application in the other community counts: no apply link, no removal warning', async () => {
    const h = harness({ found: 'elsewhere', settings: { ...SETTINGS, kicksOn: true, accepting: false } });
    await h.join.handleJoin(h.member);
    assert.match(h.sent[0][2], /\n\nWe have your application to Vice Creators\. Once it is approved you get in here too, so hold tight while staff look at it\.$/);
    assert.doesNotMatch(h.sent[0][2], /apply here|removed/);
    assert.equal(h.synced.length, 0, 'nothing to post in this community');

    const open = harness({ found: 'open-unknown', settings: { ...SETTINGS, kicksOn: true } });
    await open.join.handleJoin(open.member);
    assert.doesNotMatch(open.sent[0][2], /removed/);
    assert.match(open.sent[0][2], /If you have already applied/);
});

test('the removal deadline is mentioned only while removals are on, and no rules link is sent', async () => {
    const h = harness({ settings: { ...SETTINGS, kicksOn: true, kickHours: 24, rulesUrl: 'https://vicegamers.example/rules' } });
    await h.join.handleJoin(h.member);
    assert.match(h.sent[0][2], /apply within 24 hours of joining, or you will be removed \(you can always rejoin\)/);
    // Discord's own rules screen replaces the rules page.
    assert.doesNotMatch(h.sent[0][2], /rules/i);
});

test('when the API cannot say, the message is true either way', async () => {
    for (const found of ['unknown', 'throws', 'old-api-open']) {
        const h = harness({ found });
        await h.join.handleJoin(h.member);
        assert.match(h.sent[0][2], /\n\nIf you have already applied, hold tight while staff look at your application\. If not, apply here: https/, found);
    }
});

test('nothing is sent without an apply channel, or to bots and staff', async () => {
    for (const options of [{ settings: { ...SETTINGS, applyChannelId: '' } }, { settings: null }, { bot: true }, { staff: true }]) {
        const h = harness({ found: 'applied', ...options });
        await h.join.handleJoin(h.member);
        assert.deepEqual(h.sent, []);
    }
});

test('while applications are closed, only people who applied hear anything', async () => {
    const closed = { ...SETTINGS, accepting: false };
    let h = harness({ settings: closed, found: 'not-applied' });
    await h.join.handleJoin(h.member);
    assert.deepEqual(h.sent, []);

    h = harness({ settings: closed, found: 'unknown' });
    await h.join.handleJoin(h.member);
    assert.deepEqual(h.sent, []);

    h = harness({ settings: closed, found: 'applied' });
    await h.join.handleJoin(h.member);
    assert.equal(h.sent.length, 2);

    h = harness({ settings: { ...SETTINGS, applyUrl: '' }, found: 'not-applied' });
    await h.join.handleJoin(h.member);
    assert.deepEqual(h.sent, [], 'no page to send them to');
});

test('a channel or DM that fails does not stop the other', async () => {
    let h = harness({ channelFails: true });
    await h.join.handleJoin(h.member);
    assert.deepEqual(h.sent.map(one => one[0]), ['dm']);

    h = harness({ dmFails: true });
    await h.join.handleJoin(h.member);
    assert.deepEqual(h.sent.map(one => one[0]), ['channel']);
});
