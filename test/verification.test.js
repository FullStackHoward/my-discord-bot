// Characterization tests for joins, /verify, !verify and the Application Server exit:
// what the code does today, not what it should do. A title starting "today:" marks
// behavior that looks like a bug and is pinned so a refactor changes it on purpose.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { MessageFlags } = require('discord.js');
const {
    VG, VC, APP, ROLES, STAFF_USERS, OWNER,
    client, guilds, actions, logs,
    reset, addMember, logTitles, discordError, stub
} = require('./support/membership');

// !announce posts to the live site API; nothing here should be able to reach it.
stub('../../lib/announcements', { postAnnouncement: async () => { throw new Error('not in tests'); } });

const { handleGuildMemberAdd, handleVerifyCommand } = require('../lib/verification');
const { handleMessageCreate } = require('../lib/prefix-commands');

const USER = '930000000000000001';
const STAFF = '930000000000000002';

const APP_KICK = {
    kick: USER,
    from: APP,
    reason: 'Verified in a main Vice Community server - application cycle complete'
};

const CROSS_SERVER_DM = {
    dm: USER,
    content: '✅ You\'ve been automatically verified in **Vice Gamers** based on your verification status in another Vice Community server.'
};

beforeEach(reset);

// ---------------------------------------------------------------------------
// Joining
// ---------------------------------------------------------------------------

test('join: somebody verified nowhere gets a join log and nothing else', async () => {
    addMember(VC, USER);
    addMember(APP, USER, { roles: [ROLES.pending] });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
    assert.match(logs[0].description, new RegExp(`<@${USER}>\\) joined Vice Gamers\\.`));
    assert.strictEqual(logs[0].fields.find(f => f.name === 'Member Count').value, '1');
});

test('join: somebody verified on the other main server is verified and DMed', async () => {
    addMember(VC, USER, { roles: [ROLES.vcVerified] });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }, CROSS_SERVER_DM]);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined', 'VG: ✅ Auto-Verified']);
    assert.strictEqual(logs[1].fields[0].value, 'Verified from being verified on the other main server.');
});

test('join: the same works from Vice Gamers into Vice Creators', async () => {
    addMember(VG, USER, { roles: [ROLES.vgVerified] });

    await handleGuildMemberAdd(addMember(VC, USER));

    assert.deepStrictEqual(actions[0], { grant: ROLES.vcVerified, to: USER });
    assert.match(actions[1].content, /automatically verified in \*\*Vice Creators\*\*/);
    assert.deepStrictEqual(logTitles(), ['VC: 📥 Member Joined', 'VC: ✅ Auto-Verified']);
});

test('join: an accepted applicant is verified, removed from the Application Server, then welcomed', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.strictEqual(actions.length, 3);
    assert.deepStrictEqual(actions.slice(0, 2), [{ grant: ROLES.vgVerified, to: USER }, APP_KICK]);
    assert.strictEqual(actions[2].dm, USER);
    assert.match(actions[2].content, /^🎉 \*\*Welcome to The Vice Community!\*\* 🎉/);
    assert.match(actions[2].content, /Your application has been accepted, and you've been automatically verified in \*\*Vice Gamers\*\*/);
    assert.deepStrictEqual(logTitles(), [
        'VG: 📥 Member Joined',
        'VG: ✅ Auto-Verified',
        'APP: 👢 Auto-Kicked from Application Server'
    ]);
    assert.strictEqual(logs[1].fields[0].value, 'Verified from an accepted application on the Application Server.');
});

test('join: accepted and verified on the other server counts as an accepted application', async () => {
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await handleGuildMemberAdd(addMember(VG, USER));

    const dms = actions.filter(action => action.dm);
    assert.strictEqual(dms.length, 1);
    assert.match(dms[0].content, /Your application has been accepted/);
});

test('join: a verified member who is still pending on the Application Server is not kicked from it', async () => {
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    addMember(APP, USER, { roles: [ROLES.pending] });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }, CROSS_SERVER_DM]);
});

test('join: Application Server staff and owner are verified but never kicked from it', async () => {
    const people = [
        [USER, [ROLES.accepted, ROLES.appStaff]],
        [STAFF_USERS[APP], [ROLES.accepted]],
        [OWNER, [ROLES.accepted]]
    ];

    for (const [id, roles] of people) {
        reset();
        addMember(APP, id, { roles });

        await handleGuildMemberAdd(addMember(VG, id));

        assert.deepStrictEqual(actions[0], { grant: ROLES.vgVerified, to: id });
        assert.deepStrictEqual(actions.filter(action => action.kick), [], id);
    }
});

test('today: joining the Application Server while verified grants the Accepted role and leaves them there, with no DM', async () => {
    addMember(VG, USER, { roles: [ROLES.vgVerified] });

    await handleGuildMemberAdd(addMember(APP, USER));

    assert.deepStrictEqual(actions, [{ grant: ROLES.accepted, to: USER }]);
    assert.deepStrictEqual(logTitles(), ['APP: 📥 Member Joined', 'APP: ✅ Auto-Verified']);
    assert.strictEqual(logs[1].fields[0].value, 'Verified from being verified in another Vice Community server.');
});

test('join: a bot verified nowhere is treated like any other unverified joiner', async () => {
    await handleGuildMemberAdd(addMember(VG, USER, { bot: true }));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
});

test('today: a bot holding the verified role elsewhere is auto-verified and DMed on join', async () => {
    addMember(VC, USER, { bot: true, roles: [ROLES.vcVerified] });

    await handleGuildMemberAdd(addMember(VG, USER, { bot: true }));

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }, CROSS_SERVER_DM]);
});

test('today: staff verified elsewhere are granted the role on join, though reconciliation skips them', async () => {
    addMember(VC, STAFF_USERS[VG], { roles: [ROLES.vcVerified] });

    await handleGuildMemberAdd(addMember(VG, STAFF_USERS[VG]));

    assert.deepStrictEqual(actions[0], { grant: ROLES.vgVerified, to: STAFF_USERS[VG] });
});

for (const [problem, breakRole] of [
    ['the verified role is missing', guild => guild.roles.cache.delete(ROLES.vgVerified)],
    ['the verified role sits level with the bot', guild => { guild.roles.cache.get(ROLES.vgVerified).position = 10; }],
    ['the bot member is not cached', guild => { guild.members.me = null; }]
]) {
    test(`join: when ${problem}, staff are told and nobody is verified, kicked or DMed`, async () => {
        addMember(APP, USER, { roles: [ROLES.accepted] });
        breakRole(guilds[VG]);

        await handleGuildMemberAdd(addMember(VG, USER));

        assert.deepStrictEqual(actions, []);
        assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined', 'VG: ⚠️ Auto-Verify Failed']);
    });
}

test('join: a role problem is not reported when the joiner was not due verification', async () => {
    guilds[VG].roles.cache.delete(ROLES.vgVerified);

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
});

test('today: a fetch error from the other server counts as not verified there, and nobody is told', async () => {
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    guilds[VC].fetchOne = async () => { throw discordError(0, '503 Service Unavailable'); };

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
});

test('today: a server the bot cannot reach counts as not verified there, and nobody is told', async () => {
    addMember(VC, USER, { roles: [ROLES.vcVerified] });
    client.guilds.cache.delete(VC);

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
});

test('join: an error from one server does not hide being verified on another', async () => {
    guilds[VC].fetchOne = async () => { throw discordError(0, '503 Service Unavailable'); };
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions.slice(0, 2), [{ grant: ROLES.vgVerified, to: USER }, APP_KICK]);
});

test('join: closed DMs change nothing else and are not reported to staff', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await handleGuildMemberAdd(addMember(VG, USER, { dmError: discordError(50007, 'Cannot send messages to this user') }));

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }, APP_KICK]);
    assert.deepStrictEqual(logTitles(), [
        'VG: 📥 Member Joined',
        'VG: ✅ Auto-Verified',
        'APP: 👢 Auto-Kicked from Application Server'
    ]);
});

test('join: when granting the role fails, staff are told and there is no kick or DM', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await handleGuildMemberAdd(addMember(VG, USER, { addError: new Error('Missing Permissions') }));

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined', 'VG: ⚠️ Join Handler Failed']);
    assert.strictEqual(logs[1].fields[0].value, 'Missing Permissions');
});

test('join: a server the bot is not configured for is ignored', async () => {
    const member = addMember(VG, USER);
    member.guild = { id: '920000000000000099', name: 'Elsewhere', memberCount: 1 };
    addMember(VC, USER, { roles: [ROLES.vcVerified] });

    await handleGuildMemberAdd(member);

    assert.deepStrictEqual(actions, []);
    assert.deepStrictEqual(logTitles(), []);
});

// ---------------------------------------------------------------------------
// The Application Server exit, when it goes wrong
// ---------------------------------------------------------------------------

test('join: somebody the bot cannot kick stays on the Application Server, staff are told, and the welcome still goes out', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted], kickable: false });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions.map(action => Object.keys(action)[0]), ['grant', 'dm']);
    assert.deepStrictEqual(logTitles().slice(2), ['APP: ⚠️ Auto-Kick Failed']);
});

test('join: a kick that errors is reported and the welcome still goes out', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted], kickError: new Error('Discord is down') });

    await handleGuildMemberAdd(addMember(VG, USER));

    assert.deepStrictEqual(actions.map(action => Object.keys(action)[0]), ['grant', 'dm']);
    assert.deepStrictEqual(logTitles().slice(2), ['APP: ⚠️ Auto-Kick Error']);
    assert.strictEqual(logs[2].fields[0].value, 'Discord is down');
});

// ---------------------------------------------------------------------------
// /verify and !verify
// ---------------------------------------------------------------------------

const replies = [];
beforeEach(() => { replies.length = 0; });

async function slashVerify({ guildId = VG, by, target }) {
    await handleVerifyCommand({
        guildId,
        guild: guilds[guildId],
        member: by,
        user: by.user,
        options: { getMember: () => target },
        reply: async payload => { replies.push(payload); }
    });
}

async function prefixVerify({ guildId = VG, by, target, content = '!verify @user' }) {
    await handleMessageCreate({
        content,
        author: by.user,
        member: by,
        guild: guilds[guildId],
        mentions: { members: { first: () => target } },
        reply: async payload => { replies.push(payload); }
    });
}

function replyText() {
    assert.strictEqual(replies.length, 1);
    return replies[0].content ?? replies[0];
}

function staffIn(guildId, role) {
    return addMember(guildId, STAFF, { roles: [role] });
}

for (const [name, verify] of [['/verify', slashVerify], ['!verify', prefixVerify]]) {
    test(`${name}: a staff role verifies the member, with no DM to them`, async () => {
        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.strictEqual(replyText(), `✅ user-${USER} has been verified!`);
        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified']);
        assert.strictEqual(logs[0].fields[0].value, `**user-${STAFF}** (<@${STAFF}>)`);
    });

    test(`${name}: a listed staff user ID is enough without the role`, async () => {
        await verify({ by: addMember(VG, STAFF_USERS[VG]), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
    });

    test(`${name}: everybody else is refused, including staff of the other server and the owner`, async () => {
        const target = addMember(VG, USER);

        for (const [id, roles] of [
            ['930000000000000003', [ROLES.vgVerified]],
            ['930000000000000004', [ROLES.vcStaff]],
            [STAFF_USERS[VC], []],
            [OWNER, []]
        ]) {
            replies.length = 0;
            await verify({ by: addMember(VG, id, { roles }), target });
            assert.strictEqual(replyText(), '❌ You don\'t have permission to verify users.');
        }

        assert.deepStrictEqual(actions, []);
        assert.deepStrictEqual(logTitles(), []);
    });

    test(`today: ${name} on somebody already verified is refused, so it cannot repair the other servers`, async () => {
        const target = addMember(VG, USER, { roles: [ROLES.vgVerified] });
        addMember(VC, USER);
        addMember(APP, USER, { roles: [ROLES.accepted] });

        await verify({ by: staffIn(VG, ROLES.vgStaff), target });

        assert.strictEqual(replyText(), `❌ user-${USER} is already verified.`);
        assert.deepStrictEqual(actions, []);
        assert.deepStrictEqual(logTitles(), []);
    });

    test(`${name}: a missing verified role or a role above the bot is refused`, async () => {
        const by = staffIn(VG, ROLES.vgStaff);
        const target = addMember(VG, USER);

        guilds[VG].roles.cache.get(ROLES.vgVerified).position = 11;
        await verify({ by, target });
        assert.match(replyText(), /^❌ I cannot assign this role\./);

        replies.length = 0;
        guilds[VG].roles.cache.delete(ROLES.vgVerified);
        await verify({ by, target });
        assert.match(replyText(), /^❌ Verified role not found\./);

        assert.deepStrictEqual(actions, []);
    });

    test(`${name}: verifying also verifies them on the other main server, with its own log`, async () => {
        addMember(VC, USER);

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [
            { grant: ROLES.vgVerified, to: USER },
            { grant: ROLES.vcVerified, to: USER }
        ]);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified', 'VC: ✅ Auto-Verified']);
        assert.strictEqual(logs[1].fields[0].value, 'Manually verified on Vice Gamers.');
    });

    test(`${name}: an accepted applicant is removed from the Application Server, once`, async () => {
        addMember(VC, USER);
        addMember(APP, USER, { roles: [ROLES.accepted] });

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [
            { grant: ROLES.vgVerified, to: USER },
            APP_KICK,
            { grant: ROLES.vcVerified, to: USER }
        ]);
        assert.deepStrictEqual(logTitles(), [
            'VG: ✅ Manually Verified',
            'APP: 👢 Auto-Kicked from Application Server',
            'VC: ✅ Auto-Verified'
        ]);
    });

    test(`today: ${name} gives somebody who was never accepted the Accepted role and leaves them on the Application Server`, async () => {
        addMember(APP, USER, { roles: [ROLES.pending] });

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [
            { grant: ROLES.vgVerified, to: USER },
            { grant: ROLES.accepted, to: USER }
        ]);
        assert.ok(guilds[APP].roster.has(USER));
    });

    test(`${name}: Application Server staff are verified but not kicked from it`, async () => {
        addMember(APP, USER, { roles: [ROLES.accepted, ROLES.appStaff] });

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
    });

    test(`${name}: verifying on the Application Server reaches a main server they are in, and that kicks them`, async () => {
        addMember(VG, USER);

        await verify({ guildId: APP, by: staffIn(APP, ROLES.appStaff), target: addMember(APP, USER) });

        assert.deepStrictEqual(actions, [
            { grant: ROLES.accepted, to: USER },
            { grant: ROLES.vgVerified, to: USER },
            APP_KICK
        ]);
    });

    test(`today: ${name} drops a failure on the other server without telling anybody`, async () => {
        addMember(VC, USER, { addError: new Error('Missing Permissions') });

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.strictEqual(replyText(), `✅ user-${USER} has been verified!`);
        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified']);
    });

    test(`today: ${name} drops a role problem on the other server without telling anybody`, async () => {
        addMember(VC, USER);
        guilds[VC].roles.cache.get(ROLES.vcVerified).position = 10;

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified']);
    });

    test(`today: ${name} takes an Application Server fetch error as "already gone" and skips the kick unreported`, async () => {
        addMember(APP, USER, { roles: [ROLES.accepted] });
        guilds[APP].fetchOne = async () => { throw discordError(0, '503 Service Unavailable'); };

        await verify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });

        assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified']);
    });

    test(`${name}: when granting the role fails, the caller is told and nothing is passed on`, async () => {
        addMember(VC, USER);

        await verify({
            by: staffIn(VG, ROLES.vgStaff),
            target: addMember(VG, USER, { addError: new Error('Missing Permissions') })
        });

        assert.strictEqual(replyText(), '❌ An error occurred while verifying the user. Please check bot permissions.');
        assert.deepStrictEqual(actions, []);
        assert.deepStrictEqual(logTitles(), []);
    });
}

test('/verify: refusals are private and the success reply is public', async () => {
    const target = addMember(VG, USER);

    await slashVerify({ by: addMember(VG, '930000000000000003'), target });
    await slashVerify({ by: staffIn(VG, ROLES.vgStaff), target });

    assert.strictEqual(replies[0].flags, MessageFlags.Ephemeral);
    assert.strictEqual(typeof replies[1], 'string');
});

test('/verify: somebody who is not in the server is refused', async () => {
    await slashVerify({ by: staffIn(VG, ROLES.vgStaff), target: null });

    assert.strictEqual(replyText(), '❌ That user is not a member of this server.');
    assert.deepStrictEqual(actions, []);
});

test('!verify: no mention is refused with the usage', async () => {
    await prefixVerify({ by: staffIn(VG, ROLES.vgStaff), target: undefined });

    assert.match(replyText(), /^❌ Please mention a user to verify\./);
    assert.deepStrictEqual(actions, []);
});

test('!verify: bots are ignored, even with the staff role', async () => {
    const by = addMember(VG, STAFF, { bot: true, roles: [ROLES.vgStaff] });

    await prefixVerify({ by, target: addMember(VG, USER) });

    assert.deepStrictEqual(replies, []);
    assert.deepStrictEqual(actions, []);
});

test('today: !verify matches any message that starts with it, such as !verifyfoo', async () => {
    await prefixVerify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER), content: '!verifyfoo @user' });

    assert.deepStrictEqual(actions, [{ grant: ROLES.vgVerified, to: USER }]);
});

// ---------------------------------------------------------------------------
// Telling the applications feature
// ---------------------------------------------------------------------------

test('every verification is reported, with the staff member only when one did it by hand', async () => {
    const { setVerifiedListener } = require('../lib/verification');
    const heard = [];
    setVerifiedListener((member, { byStaffId }) => heard.push([member.guild.id, member.id, byStaffId]));
    try {
        addMember(VC, USER);
        await slashVerify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });
        assert.deepStrictEqual(heard, [[VG, USER, STAFF], [VC, USER, undefined]]);
    } finally {
        setVerifiedListener(null);
    }
});

test('a listener that throws does not stop the verification', async () => {
    const { setVerifiedListener } = require('../lib/verification');
    setVerifiedListener(() => { throw new Error('boom'); });
    try {
        await slashVerify({ by: staffIn(VG, ROLES.vgStaff), target: addMember(VG, USER) });
        assert.strictEqual(replyText(), `✅ user-${USER} has been verified!`);
        assert.deepStrictEqual(logTitles(), ['VG: ✅ Manually Verified']);
    } finally {
        setVerifiedListener(null);
    }
});

test('somebody with an open application is exempt from activity labels and purges', () => {
    const activity = require('../lib/activity');
    const { setOpenApplicants } = require('../lib/applications/open-applicants');
    const old = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const member = addMember(VG, USER, { joinedTimestamp: old });
    try {
        assert.notStrictEqual(activity.classifyMember(member, VG).exemptReason, 'applicant');
        setOpenApplicants(VG, [USER]);
        const verdict = activity.classifyMember(member, VG);
        assert.deepStrictEqual([verdict.status, verdict.exemptReason], ['exempt', 'applicant']);
        assert.strictEqual(activity.exemptReasonLabel('applicant'), 'Open application');
        // Only in the server where the application is open.
        assert.notStrictEqual(activity.classifyMember(addMember(VC, USER, { joinedTimestamp: old }), VC).exemptReason, 'applicant');
    } finally {
        setOpenApplicants(VG, []);
    }
});

test('somebody who joins a main server unverified is passed on for the join message', async () => {
    const { setJoinListener } = require('../lib/verification');
    const joined = [];
    setJoinListener(member => joined.push([member.guild.id, member.id]));
    try {
        await handleGuildMemberAdd(addMember(VG, USER));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(joined, [[VG, USER]]);

        // Not when they are verified on joining, nor in the Application Server.
        joined.length = 0;
        addMember(VC, '930000000000000009', { roles: [ROLES.vcVerified] });
        await handleGuildMemberAdd(addMember(VG, '930000000000000009'));
        await handleGuildMemberAdd(addMember(APP, '930000000000000010'));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(joined, []);
    } finally {
        setJoinListener(null);
    }
});

test('a join message that fails does not affect the join', async () => {
    const { setJoinListener } = require('../lib/verification');
    setJoinListener(async () => { throw new Error('boom'); });
    try {
        await handleGuildMemberAdd(addMember(VG, USER));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(logTitles(), ['VG: 📥 Member Joined']);
    } finally {
        setJoinListener(null);
    }
});
