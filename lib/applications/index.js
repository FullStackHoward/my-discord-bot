// ---------------------------------------------------------------------------
// Applications: the link between Discord and the applications in the Vicers API
// ---------------------------------------------------------------------------
//
// People apply on the websites, and the API keeps the applications. The bot reads them,
// shows them to staff, and reports what happened. The rules both sides keep are in the API
// repository, applications/README.md, "For the bot".
//
// Off, and silent, until APPLICATIONS_BOT_SECRET is set.

const path = require('node:path');
const {
    VG_GUILD_ID,
    VC_GUILD_ID,
    SERVER_CONFIGS,
    APPLICATIONS_DATA_DIR,
    LOG_COLORS
} = require('../config');
const { sendStaffLog } = require('../staff-log');
const { guildLabel, resolveGuild, hasStaffPermission, canManageRole } = require('../utils');
const client = require('../client');
const api = require('./api');
const { createSettings } = require('./settings');
const { createOutbox } = require('./outbox');
const { createPosts } = require('./posts');
const { createDecisions } = require('./decisions');
const { removeFromServer } = require('./removal');
const { createWaiver } = require('./waiver');
const { createJoin } = require('./join');
const { verifyByStaff, verifyProblemReply, setVerifiedListener, setJoinListener } = require('../verification');

const GUILDS = { vicegamers: VG_GUILD_ID, vicecreators: VC_GUILD_ID };
const COMMUNITIES = Object.keys(GUILDS).filter(community => GUILDS[community]);
const communityOf = guildId => COMMUNITIES.find(community => GUILDS[community] === guildId) || null;

const COLORS = {
    error: LOG_COLORS.error, recovered: LOG_COLORS.reconciliation, warning: LOG_COLORS.mismatch,
    info: LOG_COLORS.join, denied: LOG_COLORS.kick
};

// What each write was telling the API, for the message when it is refused.
const WRITES = {
    'joined': 'They joined the server',
    'posted': 'Their application was posted',
    'post-removed': 'Their application post was removed',
    'ask': 'Staff asked them a question',
    'relayed': 'Their answer was passed on to staff',
    'decide': 'Staff decided',
    'waive': 'They were verified without a decision'
};

// Posts to the bot's staff log. Both servers' if the problem is not about one community.
// Never throws; resolves to whether it was posted.
async function alertStaff(community, { kind, ...options }) {
    let posted = true;
    for (const one of community ? [community] : COMMUNITIES) {
        posted = await sendStaffLog(GUILDS[one], {
            ...options,
            color: COLORS[kind]
        }) && posted;
    }
    return posted;
}

function tellRefused({ kind, person, community, applicationId, status, detail }) {
    return alertStaff(community, {
        kind: 'error',
        title: '⚠️ Application Update Refused',
        description: `The website did not accept an update about <@${person}>'s application (#${applicationId}), and it will not be sent again.`,
        fields: [
            { name: 'Update', value: WRITES[kind] },
            { name: 'Answer', value: `${detail || 'No reason given.'} (${status})` }
        ],
        footer: 'Check the application in admin.'
    });
}

const settings = createSettings({
    communities: COMMUNITIES,
    file: path.join(APPLICATIONS_DATA_DIR, 'applications-settings.json'),
    fetchSettings: api.fetchSettings,
    alertStaff
});

const outbox = createOutbox({
    file: path.join(APPLICATIONS_DATA_DIR, 'applications-outbox.json'),
    send: api.sendWrite,
    tellRefused,
    alertStaff
});

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// { outcome: 'ok', applications }, or another outcome when that is not known. Each has
// `stale`: something the bot reported about that person may not be in it yet. Leave those
// for the next read, or the same application is posted twice.
async function listApplications(community) {
    const watch = outbox.watch();
    try {
        const answer = await api.listApplications(community);
        if (answer.outcome !== 'ok') return answer;
        return {
            outcome: 'ok',
            applications: answer.body.applications.map(one => ({ ...one, stale: watch.isStale(one.discord_id) }))
        };
    } finally {
        watch.end();
    }
}

// ---------------------------------------------------------------------------
// Reporting what happened
// ---------------------------------------------------------------------------
//
// `application` is one as the API listed it. Each is saved before it is sent, and resolves
// to the API's final answer, { outcome: 'ok' | 'refused', ... }, however long that takes.

function report(kind, application, body = {}, target = `applications/${application.id}`) {
    return outbox.add({
        kind,
        person: application.discord_id,
        community: application.community,
        applicationId: application.id,
        path: `${target}/${kind}/`,
        body
    });
}

const reports = {
    joined: application => report('joined', application),

    // `replaces` is the thread the API has now, when this one takes its place.
    posted: (application, { threadId, messageId, replaces }) =>
        report('posted', application, { thread_id: threadId, message_id: messageId, replaces }),

    postRemoved: (application, threadId) => report('post-removed', application, { thread_id: threadId }),

    // `requestId` names this one question, such as the id of the interaction that asked it.
    asked: (application, { requestId, askedBy, text }) =>
        report('ask', application, { request_id: requestId, asked_by: askedBy, text }),

    answerRelayed: (application, questionId) => report('relayed', application, {}, `questions/${questionId}`),

    // decision: 'approved' or 'denied'. votes: { yes, no }.
    decided: (application, { decision, decidedBy, reason, staffNote, votes }) =>
        report('decide', application, { decision, decided_by: decidedBy, reason, staff_note: staffNote, votes }),

    // `decidedBy` only when a staff member let them in by hand.
    waived: (application, { decidedBy } = {}) => report('waive', application, { decided_by: decidedBy })
};

// ---------------------------------------------------------------------------
// Forum posts and votes
// ---------------------------------------------------------------------------

function hasVerifiedRole(member, community) {
    const roleId = SERVER_CONFIGS[GUILDS[community]]?.verifiedRoleId;
    return Boolean(roleId) && member.roles.cache.has(roleId);
}

// Staff are the bot's own list and the staff roles in admin.
function isStaff(member, community) {
    if (member.user?.bot) return false;
    const serverConfig = SERVER_CONFIGS[GUILDS[community]];
    if (serverConfig && hasStaffPermission(member, member.id, serverConfig)) return true;
    return (settings.get(community)?.staffRoleIds || []).some(roleId => member.roles.cache.has(roleId));
}

// Verified members and staff vote.
function isCounted(member, community) {
    if (member.user?.bot) return false;
    return hasVerifiedRole(member, community) || isStaff(member, community);
}

const posts = createPosts({
    guilds: Object.fromEntries(COMMUNITIES.map(community => [community, GUILDS[community]])),
    file: path.join(APPLICATIONS_DATA_DIR, 'applications-posts.json'),
    getGuild: resolveGuild,
    botUserId: () => client.user?.id,
    settingsFor: settings.get,
    listApplications,
    reports,
    alertStaff,
    isCounted,
    isVerified: hasVerifiedRole
});

// The members' main chat: where Member of the Week and the weekly digest already go.
function mainChatFor(community) {
    const config = SERVER_CONFIGS[GUILDS[community]] || {};
    return config.motw?.channelId || config.radar?.calloutChannelId || null;
}

const decisions = createDecisions({
    communityOf,
    label: community => guildLabel(GUILDS[community]),
    settingsFor: settings.get,
    mainChatFor,
    applicationFor: posts.applicationFor,
    reports,
    votesFor: posts.votesFor,
    isStaff,
    isVerified: hasVerifiedRole,
    verifyByStaff,
    verifyProblemReply,
    // The same checks verifyByStaff makes, before anything is recorded.
    cannotGiveRole: member => {
        const roleId = SERVER_CONFIGS[member.guild.id]?.verifiedRoleId;
        if (!roleId || !member.guild.roles.cache.has(roleId)) return 'role-missing';
        if (!canManageRole(member.guild, roleId)) return 'role-too-high';
        return null;
    },
    removeFromServer,
    alertStaff,
    changed: posts.changed,
    fetchUser: id => client.users.fetch(id)
});

// /verify, automatic verification and the reconciliation give the role through
// grantVerified, which says so here: their open applications close as waived.
const waiver = createWaiver({
    communities: COMMUNITIES,
    listApplications,
    reports,
    isDeciding: decisions.isDeciding,
    wasDecided: decisions.wasDecided,
    sync: posts.sync
});

const join = createJoin({
    communityOf,
    label: community => guildLabel(GUILDS[community]),
    settingsFor: settings.get,
    findPeople: api.findPeople,
    isStaff,
    syncPostsNow: posts.sync
});

// For the reaction events. Only a reaction on a post the bot made does anything.
function handleReaction(reaction, user) {
    try {
        posts.handleReaction(reaction, user);
    } catch (error) {
        console.error('Applications: could not handle a reaction:', error);
    }
}

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

const onOff = value => (value ? 'on' : 'off');

// Says in the PM2 log what was read, and whether both secrets work.
async function describeStart() {
    for (const community of COMMUNITIES) {
        const guildId = GUILDS[community];
        const now = settings.get(community);

        // Why not has already been logged.
        if (!now) continue;
        console.log(`Applications: ${guildLabel(guildId)} is ${now.accepting ? 'accepting applications' : 'closed'}, reminders ${onOff(now.remindersOn)}, removals ${onOff(now.kicksOn)}${now.recent ? '' : ' (from the saved copy)'}.`);

        if (now.verifiedRoleId && now.verifiedRoleId !== SERVER_CONFIGS[guildId].verifiedRoleId) {
            console.warn(`Applications: the verified role in admin for ${guildLabel(guildId)} is not the one this bot gives out. The website would not recognize members the bot verifies.`);
        }
    }

    const answer = await listApplications(COMMUNITIES[0]);
    if (answer.outcome === 'ok') console.log('Applications: the API accepts this bot\'s secret.');
    else console.warn(`Applications: could not read applications: ${answer.reason || answer.detail}`);
}

async function start() {
    if (!(process.env.APPLICATIONS_BOT_SECRET || '').trim()) {
        console.log('Applications: off, because APPLICATIONS_BOT_SECRET is not set.');
        return;
    }
    if (COMMUNITIES.length === 0) return;

    outbox.start();
    setVerifiedListener(waiver.onVerified);
    setJoinListener(join.handleJoin);
    await settings.start();
    await describeStart();

    for (const community of COMMUNITIES) {
        const forumId = settings.get(community)?.forumChannelId;
        console.log(`Applications: ${guildLabel(GUILDS[community])} ${forumId ? 'posts applications in its forum' : 'has no applications forum set, so nothing is posted'}.`);
    }
    posts.start();
}

module.exports = {
    COMMUNITIES,
    start,
    settingsFor: settings.get,
    refreshSettings: settings.refresh,
    listApplications,
    findPeople: api.findPeople,
    reports,
    handleReaction,
    // { yes, no } counted now, or null. For the decision buttons.
    votesFor: posts.votesFor,
    // Checks for posts to make or update now rather than at the next 30-second tick.
    syncPostsNow: posts.sync,
    // Where approvals and denials are announced.
    mainChatFor,
    // The Approve, Deny and Needs info buttons, and their forms.
    handleDecisionComponent: decisions.handleComponent
};
