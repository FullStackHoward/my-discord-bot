// Characterization tests for the Application Server sweep: what the code does today, not
// what it should do. A title starting "today:" marks behavior that looks like a bug and
// is pinned so a refactor changes it on purpose.

const fs = require('node:fs');
const { test, beforeEach, after, mock } = require('node:test');
const assert = require('node:assert');
const {
    VG, VC, APP, ROLES, CHAT, SUBMIT, STAFF_USERS, OWNER,
    config, client, guilds, actions, logs,
    reset, addMember, logTitles, discordError
} = require('./support/membership');

const USER = '950000000000000001';
const OTHER = '950000000000000002';

const START = Date.UTC(2026, 0, 5, 12);
const HOUR = 60 * 60 * 1000;
const STATE_PATH = config.APPLICATION_STATE_PATH;
const APP_CONFIG = config.SERVER_CONFIGS[APP];

const APPLY_REMINDER = {
    chat: `👋 <@${USER}>, we noticed you haven't applied yet! Head over to <#${SUBMIT}> to get started, it only takes about 60 seconds.`
};
const JOIN_REMINDER = {
    chat: `🎉 <@${USER}>, congrats on being accepted! Don't forget to check your DMs for the invite link from our application bot and join up. If you haven't joined within 24 hours, you'll be removed from here.`
};
const APPLY_KICK = { kick: USER, from: APP, reason: 'Did not apply within 24 hours of the reminder' };
const JOIN_KICK = {
    kick: USER,
    from: APP,
    reason: 'Accepted but did not join a main server within 24 hours of the reminder'
};
const DENIED_KICK = { kick: USER, from: APP, reason: 'Application denied' };

let sweep;

// A fresh copy of the module with its state read from disk, which is what a restart is.
function restart() {
    delete require.cache[require.resolve('../lib/application-sweep')];
    sweep = require('../lib/application-sweep');
    sweep.loadApplicationState();
}

function savedState() {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

// What the sweep does when run at `time`, and nothing from before it.
async function sweepAt(time) {
    mock.timers.setTime(time);
    actions.length = 0;
    logs.length = 0;
    await sweep.runApplicationSweep();
    return actions.slice();
}

mock.timers.enable({ apis: ['Date'], now: START });

beforeEach(() => {
    mock.timers.setTime(START);
    reset();
    fs.rmSync(STATE_PATH, { recursive: true, force: true });
    APP_CONFIG.pendingRoleId = ROLES.pending;
    APP_CONFIG.deniedRoleId = ROLES.denied;
    restart();
});

after(() => mock.timers.reset());

// ---------------------------------------------------------------------------
// Never applied
// ---------------------------------------------------------------------------

test('never applied: reminded in the application chat 8 hours after joining, not before', async () => {
    addMember(APP, USER, { joinedTimestamp: START });

    assert.deepStrictEqual(await sweepAt(START + 8 * HOUR - 1), []);
    assert.deepStrictEqual(await sweepAt(START + 8 * HOUR), [APPLY_REMINDER]);
    assert.deepStrictEqual(logTitles(), ['APP: 🔄 Apply Reminder Sent']);
    assert.deepStrictEqual(savedState(), { applyNudges: { [USER]: START + 8 * HOUR }, joinNudges: {} });
});

test('never applied: kicked 24 hours after the reminder, not before, with no DM or second reminder', async () => {
    const reminded = START + 10 * HOUR;
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(reminded);

    assert.deepStrictEqual(await sweepAt(reminded + 24 * HOUR - 1), []);
    assert.deepStrictEqual(await sweepAt(reminded + 24 * HOUR), [APPLY_KICK]);
    assert.deepStrictEqual(logTitles(), ['APP: 👢 Inactive Applicant Removed']);
    assert.deepStrictEqual(savedState(), { applyNudges: {}, joinNudges: {} });
});

test('never applied: somebody long overdue is still reminded first', async () => {
    addMember(APP, USER, { joinedTimestamp: START - 90 * 24 * HOUR });

    assert.deepStrictEqual(await sweepAt(START), [APPLY_REMINDER]);
});

test('never applied: starting an application drops the reminder, so there is no kick', async () => {
    const member = addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);
    member.roles.cache.add(ROLES.pending);

    assert.deepStrictEqual(await sweepAt(START + 9 * HOUR), []);
    assert.deepStrictEqual(savedState().applyNudges, {});
    assert.deepStrictEqual(await sweepAt(START + 99 * HOUR), []);
});

test('never applied: without the pending or denied role configured, nobody is reminded or kicked', async () => {
    addMember(APP, USER, { joinedTimestamp: START });

    for (const key of ['pendingRoleId', 'deniedRoleId']) {
        const roleId = APP_CONFIG[key];
        APP_CONFIG[key] = undefined;
        assert.deepStrictEqual(await sweepAt(START + 99 * HOUR), [], key);
        APP_CONFIG[key] = roleId;
    }
});

test('never applied: somebody with no known join time is left alone', async () => {
    addMember(APP, USER, { joinedTimestamp: null });

    assert.deepStrictEqual(await sweepAt(START + 99 * HOUR), []);
});

// ---------------------------------------------------------------------------
// Accepted
// ---------------------------------------------------------------------------

test('accepted: reminded on the first sweep, then kicked 24 hours later and not before', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted], joinedTimestamp: START });

    assert.deepStrictEqual(await sweepAt(START), [JOIN_REMINDER]);
    assert.deepStrictEqual(logTitles(), ['APP: 🔄 Join Reminder Sent']);
    assert.deepStrictEqual(savedState(), { applyNudges: {}, joinNudges: { [USER]: START } });

    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR - 1), []);
    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR), [JOIN_KICK]);
    assert.deepStrictEqual(logTitles(), ['APP: 👢 Accepted Applicant Removed']);
    assert.deepStrictEqual(savedState().joinNudges, {});
});

for (const [name, guildId] of [['Vice Gamers', VG], ['Vice Creators', VC]]) {
    test(`accepted: joining ${name} ends it, even without the verified role there`, async () => {
        addMember(APP, USER, { roles: [ROLES.accepted] });
        await sweepAt(START);
        addMember(guildId, USER);

        assert.deepStrictEqual(await sweepAt(START + 25 * HOUR), []);
        assert.deepStrictEqual(savedState().joinNudges, {});
    });
}

test('today: an error looking them up on a main server counts as not joined, so a member who did join is kicked', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    addMember(VG, USER, { roles: [ROLES.vgVerified] });
    guilds[VG].fetchOne = async () => { throw discordError(0, '503 Service Unavailable'); };

    assert.deepStrictEqual(await sweepAt(START), [JOIN_REMINDER]);
    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR), [JOIN_KICK]);
});

test('today: a main server the bot cannot reach counts as not joined', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    addMember(VG, USER, { roles: [ROLES.vgVerified] });
    client.guilds.cache.delete(VG);

    assert.deepStrictEqual(await sweepAt(START), [JOIN_REMINDER]);
});

test('today: going back to pending keeps the old join clock, so being accepted again can mean a kick with no new reminder', async () => {
    const member = addMember(APP, USER, { roles: [ROLES.accepted] });
    await sweepAt(START);

    member.roles.cache = new Set([ROLES.pending]);
    assert.deepStrictEqual(await sweepAt(START + HOUR), []);

    member.roles.cache = new Set([ROLES.accepted]);
    assert.deepStrictEqual(await sweepAt(START + 48 * HOUR), [JOIN_KICK]);
});

// ---------------------------------------------------------------------------
// Denied
// ---------------------------------------------------------------------------

test('denied: kicked on the next sweep with no reminder, grace period or DM', async () => {
    addMember(APP, USER, { roles: [ROLES.denied], joinedTimestamp: START });

    assert.deepStrictEqual(await sweepAt(START), [DENIED_KICK]);
    assert.deepStrictEqual(logTitles(), ['APP: 👢 Denied Applicant Removed']);
});

test('denied: wins over accepted and pending, and clears the join clock', async () => {
    const member = addMember(APP, USER, { roles: [ROLES.accepted, ROLES.pending] });
    await sweepAt(START);
    assert.deepStrictEqual(savedState().joinNudges, { [USER]: START });
    member.roles.cache.add(ROLES.denied);

    assert.deepStrictEqual(await sweepAt(START + HOUR), [DENIED_KICK]);
    assert.deepStrictEqual(savedState().joinNudges, {});
});

// ---------------------------------------------------------------------------
// Who is skipped
// ---------------------------------------------------------------------------

test('staff, bots and the owner are skipped on every track', async () => {
    for (const roles of [[], [ROLES.accepted], [ROLES.denied]]) {
        reset();
        addMember(APP, USER, { roles: [...roles, ROLES.appStaff], joinedTimestamp: START });
        addMember(APP, STAFF_USERS[APP], { roles, joinedTimestamp: START });
        addMember(APP, OTHER, { roles, bot: true, joinedTimestamp: START });
        addMember(APP, OWNER, { roles, joinedTimestamp: START });

        assert.deepStrictEqual(await sweepAt(START + 99 * HOUR), []);
        assert.deepStrictEqual(logTitles(), []);
    }
});

// ---------------------------------------------------------------------------
// Reminders that do not go out
// ---------------------------------------------------------------------------

test('a reminder that fails to post starts no clock, so nobody is kicked until one lands', async () => {
    const channel = guilds[APP].channels.cache.get(CHAT);
    const { send } = channel;
    channel.send = async () => { throw new Error('Missing Permissions'); };
    addMember(APP, USER, { joinedTimestamp: START });
    addMember(APP, OTHER, { roles: [ROLES.accepted] });

    for (const time of [START + 8 * HOUR, START + 80 * HOUR]) {
        assert.deepStrictEqual(await sweepAt(time), []);
        // One per person it could not remind.
        assert.deepStrictEqual(logTitles(), [
            'APP: ⚠️ Application Reminder Failed',
            'APP: ⚠️ Application Reminder Failed'
        ]);
    }
    assert.ok(!fs.existsSync(STATE_PATH));

    channel.send = send;
    assert.strictEqual((await sweepAt(START + 81 * HOUR)).filter(action => action.chat).length, 2);
    assert.deepStrictEqual(await sweepAt(START + 104 * HOUR), []);
    assert.strictEqual((await sweepAt(START + 105 * HOUR)).filter(action => action.kick).length, 2);
});

for (const [problem, breakChannel] of [
    ['missing', channels => channels.delete(CHAT)],
    ['not a text channel', channels => channels.set(CHAT, { isTextBased: () => false })]
]) {
    test(`an application chat that is ${problem} is reported once per pass and starts no clock`, async () => {
        addMember(APP, USER, { joinedTimestamp: START });
        addMember(APP, OTHER, { joinedTimestamp: START });
        breakChannel(guilds[APP].channels.cache);

        for (const time of [START + 8 * HOUR, START + 80 * HOUR]) {
            assert.deepStrictEqual(await sweepAt(time), []);
            assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Application Chat Misconfigured']);
        }
        assert.ok(!fs.existsSync(STATE_PATH));
    });
}

test('a broken application chat is not reported when no reminder is due', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    guilds[APP].channels.cache.delete(CHAT);

    await sweepAt(START + HOUR);

    assert.deepStrictEqual(logTitles(), []);
});

test('an application chat that is not cached is fetched', async () => {
    const { channels } = guilds[APP];
    const channel = channels.cache.get(CHAT);
    channels.cache.delete(CHAT);
    channels.fetch = async id => (id === CHAT ? channel : null);
    addMember(APP, USER, { joinedTimestamp: START });

    assert.deepStrictEqual(await sweepAt(START + 8 * HOUR), [APPLY_REMINDER]);
});

test('today: with the chat broken, people already reminded are still kicked while the staff log says nobody is', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);
    addMember(APP, OTHER, { joinedTimestamp: START });
    guilds[APP].channels.cache.delete(CHAT);

    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), [APPLY_KICK]);

    const report = logs.find(log => log.title === '⚠️ Application Chat Misconfigured');
    assert.strictEqual(report.footer.text, 'Nobody is being removed for not applying or not joining until this is fixed.');
});

// ---------------------------------------------------------------------------
// Kicks: how many per run, and what happens when one fails
// ---------------------------------------------------------------------------

test('today: there is no limit on kicks per run', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => String(960000000000000000n + BigInt(i)));
    ids.forEach((id, i) => addMember(APP, id, {
        roles: [[], [ROLES.accepted], [ROLES.denied, ROLES.pending]][i % 3],
        joinedTimestamp: START
    }));

    // Denied people go on the first pass; the rest are reminded, then go together.
    assert.strictEqual((await sweepAt(START + 8 * HOUR)).filter(action => action.kick).length, 20);
    assert.strictEqual((await sweepAt(START + 32 * HOUR)).filter(action => action.kick).length, 40);
    assert.strictEqual(guilds[APP].roster.size, 0);
});

test('a kick that errors keeps the clock, does not stop the others, and is retried next sweep', async () => {
    const stuck = addMember(APP, OTHER, { joinedTimestamp: START, kickError: new Error('Discord is down') });
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);

    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), [APPLY_KICK]);
    assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Applicant Removal Failed', 'APP: 👢 Inactive Applicant Removed']);
    assert.deepStrictEqual(savedState().applyNudges, { [OTHER]: START + 8 * HOUR });

    stuck.kick = async reason => { actions.push({ kick: OTHER, from: APP, reason }); };
    assert.deepStrictEqual(await sweepAt(START + 33 * HOUR), [{ ...APPLY_KICK, kick: OTHER }]);
});

test('somebody the bot cannot kick is reported on every sweep and keeps their clock', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted], kickable: false });
    await sweepAt(START);

    for (const time of [START + 24 * HOUR, START + 25 * HOUR]) {
        assert.deepStrictEqual(await sweepAt(time), []);
        assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Applicant Removal Blocked']);
    }
    assert.deepStrictEqual(savedState().joinNudges, { [USER]: START });
});

// ---------------------------------------------------------------------------
// State on disk
// ---------------------------------------------------------------------------

test('both clocks survive a restart', async () => {
    addMember(APP, USER, { joinedTimestamp: START - 8 * HOUR });
    addMember(APP, OTHER, { roles: [ROLES.accepted] });
    await sweepAt(START);

    restart();

    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR - 1), []);
    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR), [APPLY_KICK, { ...JOIN_KICK, kick: OTHER }]);
});

test('today: an unreadable state file is treated as empty and overwritten, so every clock starts again', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });
    await sweepAt(START);
    fs.writeFileSync(STATE_PATH, '{ "joinNudges": {');

    restart();

    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR), [JOIN_REMINDER]);
    assert.deepStrictEqual(savedState().joinNudges, { [USER]: START + 24 * HOUR });
});

test('a state file that cannot be written is reported, and the clock still runs until a restart', async () => {
    fs.mkdirSync(STATE_PATH);
    addMember(APP, USER, { roles: [ROLES.accepted] });

    assert.deepStrictEqual(await sweepAt(START), [JOIN_REMINDER]);
    assert.deepStrictEqual(logTitles(), ['APP: 🔄 Join Reminder Sent', 'APP: ⚠️ Application State Not Saved']);
    assert.deepStrictEqual(await sweepAt(START + 24 * HOUR), [JOIN_KICK]);
});

test('somebody seen to have left loses their clock and starts again if they come back', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);

    guilds[APP].roster.delete(USER);
    await sweepAt(START + 9 * HOUR);
    assert.deepStrictEqual(savedState().applyNudges, {});

    addMember(APP, USER, { joinedTimestamp: START + 10 * HOUR });
    assert.deepStrictEqual(await sweepAt(START + 40 * HOUR), [APPLY_REMINDER]);
});

test('today: somebody who leaves and rejoins between sweeps keeps the old clock and is kicked without a new reminder', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);

    addMember(APP, USER, { joinedTimestamp: START + 24 * HOUR });

    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), [APPLY_KICK]);
});

test('today: a member list that came back short wipes the clocks of everybody missing from it', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    addMember(APP, OTHER, { roles: [ROLES.pending] });
    await sweepAt(START + 8 * HOUR);

    guilds[APP].fetchList = () => new Map([[OTHER, guilds[APP].roster.get(OTHER)]]);
    await sweepAt(START + 9 * HOUR);
    assert.deepStrictEqual(logTitles(), []);
    assert.deepStrictEqual(savedState().applyNudges, {});

    guilds[APP].fetchList = null;
    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), [APPLY_REMINDER]);
});

// ---------------------------------------------------------------------------
// The sweep itself
// ---------------------------------------------------------------------------

test('a failed member fetch skips the sweep, tells staff and keeps every clock', async () => {
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);
    guilds[APP].fetchList = () => { throw new Error('timed out'); };

    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), []);
    assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Application Sweep Skipped']);
    assert.deepStrictEqual(savedState().applyNudges, { [USER]: START + 8 * HOUR });
});

test('an unreachable Application Server is skipped quietly', async () => {
    addMember(APP, USER, { roles: [ROLES.denied] });
    client.guilds.cache.delete(APP);

    assert.deepStrictEqual(await sweepAt(START), []);
    assert.deepStrictEqual(logTitles(), []);
});

test('a second sweep started while one is running does nothing', async () => {
    addMember(APP, USER, { roles: [ROLES.accepted] });

    await Promise.all([sweep.runApplicationSweep(), sweep.runApplicationSweep()]);

    assert.strictEqual(guilds[APP].listFetches, 1);
    assert.deepStrictEqual(actions, [JOIN_REMINDER]);
});

test('today: an unexpected error on one person does not stop the others, but staff are not told', async () => {
    const broken = addMember(APP, OTHER, { joinedTimestamp: START });
    addMember(APP, USER, { joinedTimestamp: START });
    await sweepAt(START + 8 * HOUR);
    // discord.js does this when the bot's own member is not cached.
    Object.defineProperty(broken, 'kickable', { get() { throw new Error('Guild uncached me'); } });

    assert.deepStrictEqual(await sweepAt(START + 32 * HOUR), [APPLY_KICK]);
    assert.deepStrictEqual(logTitles(), ['APP: 👢 Inactive Applicant Removed']);
    assert.deepStrictEqual(savedState().applyNudges, { [OTHER]: START + 8 * HOUR });
});

test('an error in the sweep itself stops it and tells staff, and the next sweep still runs', async () => {
    const broken = addMember(APP, OTHER);
    const { user } = broken;
    broken.user = null;
    addMember(APP, USER, { joinedTimestamp: START });

    assert.deepStrictEqual(await sweepAt(START + 8 * HOUR), []);
    assert.deepStrictEqual(logTitles(), ['APP: ⚠️ Application Sweep Failed']);

    broken.user = user;
    assert.deepStrictEqual(await sweepAt(START + 9 * HOUR), [APPLY_REMINDER]);
});
