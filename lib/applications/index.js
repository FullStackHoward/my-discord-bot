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
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const {
    VG_GUILD_ID,
    VC_GUILD_ID,
    SERVER_CONFIGS,
    APPLICATIONS_DATA_DIR,
    LOG_COLORS,
    WAITING_ROOM_CHANNELS
} = require('../config');
const { sendStaffLog, sendStaffLogMessage } = require('../staff-log');
const { guildLabel, resolveGuild, hasStaffPermission, canManageRole, fetchMembersWithRatio } = require('../utils');
const { getMemberTier } = require('../subscriber-tier');
const client = require('../client');
const api = require('./api');
const { createSettings } = require('./settings');
const { createOutbox } = require('./outbox');
const { createPosts } = require('./posts');
const { createDecisions } = require('./decisions');
const { removeFromServer } = require('./removal');
const { createWaiver } = require('./waiver');
const { createJoin } = require('./join');
const { createWaitingRoom } = require('./waiting-room');
const {
    verifyByStaff, verifyProblemReply, setVerifiedListener, setJoinListener, isVerifiedElsewhere, isVerificationSource
} = require('../verification');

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
    alertStaff,
    // Main chat posts that waited for the API to accept a decision.
    followUp: saved => decisions.announceSaved(saved)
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
    fetchUser: id => client.users.fetch(id),
    saveForLater: outbox.whenAccepted,
    getGuild: community => (GUILDS[community] ? resolveGuild(GUILDS[community]) : null)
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

// ---------------------------------------------------------------------------
// The waiting room: reminders and removals for people who have not applied
// ---------------------------------------------------------------------------

const UNKNOWN_MEMBER = 10007;
const HOUR_MS = 60 * 60 * 1000;
// A member list counts as complete when it holds at least this share of the server.
const FULL_LIST_SHARE = 0.95;

// Let in: the role this bot gives, or the one admin names, if that differs.
function isLetIn(member, community) {
    if (hasVerifiedRole(member, community)) return true;
    const adminRole = settings.get(community)?.verifiedRoleId;
    return Boolean(adminRole) && member.roles.cache.has(adminRole);
}

function isOwner(member) {
    if (member.id === member.guild?.ownerId) return true;
    return Boolean(process.env.VICER_ADMIN) && member.id === process.env.VICER_ADMIN;
}

// Why nobody should be judged by the verified role in this server, or null.
function roleProblem(guild, community) {
    const roleId = SERVER_CONFIGS[guild.id]?.verifiedRoleId;
    if (!roleId) return 'the bot has no verified role set for this server';
    if (!guild.roles.cache.has(roleId)) return 'the verified role the bot gives is not in the server any more';
    const adminRole = settings.get(community)?.verifiedRoleId;
    if (adminRole && adminRole !== roleId) return 'the verified role in admin is not the one the bot gives';
    return null;
}

// The other servers whose members are let in here: the other main server, and the
// Application Server while it is still a source.
function sourcesFor(guildId) {
    return Object.keys(SERVER_CONFIGS).filter(id => /^\d{17,20}$/.test(id) && id !== guildId && isVerificationSource(id));
}

// Verified or staff in that server, by that server's own rules.
function acceptedThere(member, serverId) {
    const community = communityOf(serverId);
    if (community) return isLetIn(member, community) || isStaff(member, community);
    const config = SERVER_CONFIGS[serverId];
    return Boolean(config.verifiedRoleId && member.roles.cache.has(config.verifiedRoleId))
        || hasStaffPermission(member, member.id, config);
}

const fullFetchedAt = new Map();

// The cache when it looks complete and was filled in the last hour, else a full fetch.
// Null when no complete list can be had.
async function memberList(guild) {
    const cache = guild.members.cache;
    const looksComplete = Boolean(cache) && guild.memberCount > 0 && cache.size >= guild.memberCount * FULL_LIST_SHARE;
    if (looksComplete && Date.now() - (fullFetchedAt.get(guild.id) || 0) < HOUR_MS) return cache;
    const result = await fetchMembersWithRatio(guild, FULL_LIST_SHARE);
    if (!result.ok) return null;
    fullFetchedAt.set(guild.id, Date.now());
    return result.members;
}

// This server's list, and the lists of the servers whose verified role also lets people
// in. `lists` is null if any of them could not be read in full: `failed` names which.
// `own` is this server's list, when that one could be read.
async function memberLists(guildId) {
    const lists = new Map();
    let own = null;
    for (const id of [guildId, ...sourcesFor(guildId)]) {
        const guild = await resolveGuild(id);
        const members = guild ? await memberList(guild) : null;
        if (!members) return { lists: null, own, failed: guild?.name || `server ${id}` };
        if (id === guildId) own = members;
        lists.set(id, { guild, members });
    }
    return { lists, own, failed: null };
}

function acceptedElsewhere(userId, guildId, lists) {
    if (isVerifiedElsewhere(userId, guildId, lists)) return true;
    for (const [id, { guild, members }] of lists) {
        if (id === guildId) continue;
        if (guild.ownerId === userId) return true;
        const member = members.get(userId);
        if (member && acceptedThere(member, id)) return true;
    }
    return false;
}

// Asked of Discord now, just before a removal. Only "unknown member" counts as not there.
async function checkElsewhere(userId, guildId) {
    for (const id of sourcesFor(guildId)) {
        const guild = await resolveGuild(id);
        if (!guild) return 'unsure';
        if (guild.ownerId === userId) return 'accepted';
        let member;
        try {
            member = await guild.members.fetch({ user: userId, force: true });
        } catch (error) {
            if (error?.code === UNKNOWN_MEMBER) continue;
            return 'unsure';
        }
        if (acceptedThere(member, id)) return 'accepted';
    }
    return 'clear';
}

// Subscribers and boosters are reminded and removed like anyone else, but listed apart.
function perk(member) {
    const config = SERVER_CONFIGS[member.guild?.id];
    if (config && getMemberTier(member, config.tierRoleIds)) return 'subscriber';
    if (member.premiumSince) return 'booster';
    const boosterRole = member.guild?.roles?.premiumSubscriberRole;
    return boosterRole && member.roles.cache.has(boosterRole.id) ? 'booster' : null;
}

// Where a post restarts the clock: the waiting room in admin, the one in the bot's own
// settings, and the apply channel, where the reminders are.
function roomsFor(community, current) {
    return [...new Set([current.waitingRoomChannelId, WAITING_ROOM_CHANNELS[GUILDS[community]], current.applyChannelId].filter(Boolean))];
}

async function postWithButton(community, { button, ...options }) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(button.customId).setLabel(button.label).setStyle(ButtonStyle.Danger)
    );
    return sendStaffLogMessage(GUILDS[community], { ...options, color: COLORS.warning, components: [row] });
}

const waitingRoom = createWaitingRoom({
    communities: COMMUNITIES,
    guildOf: community => GUILDS[community],
    label: community => guildLabel(GUILDS[community]),
    getGuild: resolveGuild,
    memberLists,
    settingsFor: settings.get,
    findPeople: api.findPeople,
    listApplications,
    isStaff,
    isVerified: isLetIn,
    isOwner,
    acceptedElsewhere,
    checkElsewhere,
    roleProblem,
    isDeciding: decisions.isDeciding,
    perk,
    roomsFor,
    removeFromServer,
    alertStaff,
    postWithButton,
    file: path.join(APPLICATIONS_DATA_DIR, 'applications-waiting-room.json')
});

// Nothing is noted before the feature starts: without the secret it never does.
let started = false;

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
    waitingRoom.start();
    started = true;
    console.log('Applications: the waiting room checks every 10 minutes. Reminders and removals follow the switches above.');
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
    handleDecisionComponent: decisions.handleComponent,
    // A post in the waiting room restarts that person's clock.
    handleWaitingRoomMessage: message => { if (started) waitingRoom.handleMessage(message); },
    handleWaitingRoomMemberRemove: member => { if (started) waitingRoom.handleMemberRemove(member); },
    // The button that lets held removals go ahead.
    handleWaitingRoomComponent: async interaction => {
        try {
            await waitingRoom.handleComponent(interaction);
        } catch (error) {
            console.error('Applications: the waiting room button failed:', error);
        }
    },
    // For the tests: how the waiting room sees Discord.
    waitingRoomChecks: { roleProblem, checkElsewhere, acceptedElsewhere, memberLists, roomsFor, isLetIn }
};
