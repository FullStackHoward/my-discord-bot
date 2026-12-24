// ---------------------------------------------------------------------------
// Activity tracking: Active / Inactive / Ghost labels
// ---------------------------------------------------------------------------
//
// Nothing in this folder removes anyone from a server except the execute step of
// /purge in purge.js. Holding the Inactive or Ghost role is a label and nothing more: no
// timer, flag or config value here can turn it into a removal.

const fs = require('fs');
const { ChannelType, Status } = require('discord.js');
const client = require('../client');
const {
    VG_GUILD_ID,
    VC_GUILD_ID,
    SERVER_CONFIGS,
    LOG_COLORS,
    ACTIVITY_STATE_PATH,
    ACTIVITY_THRESHOLD_DAYS,
    ACTIVITY_NEW_MEMBER_GRACE_DAYS,
    ACTIVITY_VOICE_MIN_MINUTES,
    ACTIVITY_ROLES_ENABLED,
    GHOST_ROLES_ENABLED,
    GHOST_THRESHOLD_DAYS,
    GHOST_MAX_MESSAGES,
    ACTIVITY_IGNORED_CHANNELS,
    MS_PER_DAY
} = require('../config');
const { sendStaffLog, errorField } = require('../staff-log');
const {
    canManageRole,
    hasStaffPermission,
    guildLabel,
    isMainServer,
    otherMainServerId,
    fetchAllMembers,
    ghostConfigProblem
} = require('../utils');
const { getMemberTier } = require('../subscriber-tier');
const { hasOpenApplication } = require('../applications/open-applicants');

const STATE_VERSION = 1;

// Only the two main servers are ever eligible.
const ACTIVITY_GUILD_IDS = [VG_GUILD_ID, VC_GUILD_ID];

let activityState = { version: STATE_VERSION, guilds: {} };
let stateDirty = false;

// guildId:userId -> { channelId, joinedAt, credited }
const voiceSessions = new Map();

// guildId:userId currently mid-swap, so a burst of messages produces one role change.
const promotionsInFlight = new Set();

// Per-guild count of instant labelings (re-promotions and first labels) since the
// last sweep summary reported them.
const instantLabelCounts = new Map();

// Throttles the role-hierarchy error embed so a misconfiguration can't flood the log.
const lastRoleErrorLoggedAt = new Map();
const ROLE_ERROR_LOG_INTERVAL_MS = 60 * 60 * 1000;

// Members /purge just removed, so the "labeled member left" embed stays quiet for them.
const recentlyPurged = new Set();

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Activity labeling is on for a server only when both role IDs are configured,
// mirroring radarConfigFor.
function activityConfigFor(guildId) {
    if (!ACTIVITY_GUILD_IDS.includes(guildId)) return null;

    const activity = SERVER_CONFIGS[guildId]?.activity;
    if (!activity || !activity.activeRoleId || !activity.inactiveRoleId) return null;

    return activity;
}

function configuredActivityGuildIds() {
    return ACTIVITY_GUILD_IDS.filter(guildId => activityConfigFor(guildId));
}

// Both Ghost role IDs set. Messages are counted and the history scan runs from here on,
// whether or not GHOST_ROLES_ENABLED lets the label be used.
function ghostConfigured() {
    return ghostConfigProblem() === null;
}

function ghostScanComplete() {
    return ACTIVITY_GUILD_IDS.every(guildId => guildState(guildId).ghostScan.status === 'complete');
}

// Whether anyone may be classified as a Ghost right now, and if not, why. A partial count
// could make a Ghost of someone who has posted plenty, so it needs a complete scan of both
// servers. Read on every classification: a lost connection takes it back to not ready until
// the missed messages have been read.
function ghostReadiness() {
    const problem = ghostConfigProblem();
    if (problem) return { ok: false, reason: problem };

    if (!GHOST_ROLES_ENABLED) {
        return { ok: false, reason: 'GHOST_ROLES_ENABLED is not true, so the Ghost label is only being rehearsed.' };
    }

    if (!ghostScanComplete()) {
        const statuses = ACTIVITY_GUILD_IDS.map(guildId => `${guildLabel(guildId)}: ${guildState(guildId).ghostScan.status}`).join(', ');
        return { ok: false, reason: `The Ghost history scan is not complete in both servers (${statuses}).` };
    }

    return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function blankGuildState() {
    return {
        trackingStartedAt: 0,
        lastMode: null,
        seeding: {
            status: 'pending',
            startedAt: 0,
            completedAt: 0,
            cutoffTimestamp: 0,
            completedChannels: [],
            summary: {}
        },
        members: {},
        // Kept apart from members because markActive replaces that whole record.
        // userId -> { messageIds, voice, engaged }
        engagement: {},
        ghostScan: {
            // pending, running, catching-up, incomplete or complete
            status: 'pending',
            startedAt: 0,
            completedAt: 0,
            // Voice sessions are only reliably known from here on.
            recordingStartedAt: 0,
            completedChannels: [],
            failedChannels: [],     // { id, name, error }
            cappedChannels: {},     // id -> { name, before }, where the next pass carries on
            skippedChannels: [],
            lastHeartbeatAt: 0,
            // Messages since this moment may have been missed. 0 when there is no gap.
            catchUpFrom: 0
        },
        purgeExempt: {}
    };
}

function guildState(guildId) {
    if (!activityState.guilds[guildId]) {
        activityState.guilds[guildId] = blankGuildState();
    }

    // Older files predate fields added later; fill them in rather than crashing on undefined.
    const state = activityState.guilds[guildId];
    const blank = blankGuildState();

    for (const key of Object.keys(blank)) {
        if (state[key] === undefined) state[key] = blank[key];
    }
    for (const key of Object.keys(blank.seeding)) {
        if (state.seeding[key] === undefined) state.seeding[key] = blank.seeding[key];
    }
    for (const key of Object.keys(blank.ghostScan)) {
        if (state.ghostScan[key] === undefined) state.ghostScan[key] = blank.ghostScan[key];
    }

    return state;
}

function loadActivityState() {
    try {
        const parsed = JSON.parse(fs.readFileSync(ACTIVITY_STATE_PATH, 'utf8'));

        activityState = {
            version: parsed.version || STATE_VERSION,
            guilds: parsed.guilds || {}
        };

        const memberCount = Object.values(activityState.guilds)
            .reduce((total, g) => total + Object.keys(g.members || {}).length, 0);

        console.log(`Loaded activity state: ${Object.keys(activityState.guilds).length} guild(s), ${memberCount} tracked member(s)`);
    } catch (error) {
        if (error.code === 'ENOENT') {
            // Normal first run.
            activityState = { version: STATE_VERSION, guilds: {} };
        } else {
            // Anything else means the file exists but is unusable. Keep it: losing weeks
            // of timestamps silently is worse than a stray file on disk.
            console.error('Could not read activity state:', error);
            preserveCorruptState(error);
            activityState = { version: STATE_VERSION, guilds: {} };
        }
    }

    const now = Date.now();

    for (const guildId of configuredActivityGuildIds()) {
        const state = guildState(guildId);
        if (!state.trackingStartedAt) state.trackingStartedAt = now;
    }

    startGhostRecording(now);

    stateDirty = true;
}

function preserveCorruptState(error) {
    const movedTo = `${ACTIVITY_STATE_PATH}.corrupt-${Date.now()}`;

    try {
        fs.renameSync(ACTIVITY_STATE_PATH, movedTo);
        console.error(`Renamed unreadable activity state to ${movedTo}`);

        void sendStaffLogToConfiguredGuilds({
            color: LOG_COLORS.error,
            title: '⚠️ Activity State Unreadable',
            description: 'The activity state file could not be read, so it was set aside and tracking restarted from empty. Previously recorded activity timestamps are in the renamed file.',
            fields: [
                errorField(error),
                { name: 'Renamed To', value: movedTo }
            ],
            footer: 'Seeding will re-run on the next boot to rebuild message history.'
        });
    } catch (renameError) {
        console.error('Could not set aside the unreadable activity state file:', renameError);
    }
}

async function sendStaffLogToConfiguredGuilds(options) {
    for (const guildId of configuredActivityGuildIds()) {
        await sendStaffLog(guildId, options);
    }
}

// Atomic: this file is written every minute, so a crash mid-write must not be able to
// leave a half-JSON file behind.
function flushActivityState(force = false) {
    if (!stateDirty && !force) return;

    const temp = `${ACTIVITY_STATE_PATH}.tmp`;

    try {
        fs.writeFileSync(temp, JSON.stringify(activityState, null, 2));
        fs.renameSync(temp, ACTIVITY_STATE_PATH);
        stateDirty = false;
    } catch (error) {
        console.error('Failed to flush activity state:', error);
        throttledStateError(error);
    }
}

let lastStateErrorLoggedAt = 0;

function throttledStateError(error) {
    const now = Date.now();
    if (now - lastStateErrorLoggedAt < ROLE_ERROR_LOG_INTERVAL_MS) return;
    lastStateErrorLoggedAt = now;

    void sendStaffLogToConfiguredGuilds({
        color: LOG_COLORS.error,
        title: '⚠️ Activity State Not Saved',
        description: 'Activity timestamps could not be written to disk. Recent activity will be lost if the bot restarts before the next successful save.',
        fields: [errorField(error)],
        footer: `Check file permissions on ${ACTIVITY_STATE_PATH}.`
    });
}

function markStateDirty() {
    stateDirty = true;
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

// Monotonic by design: live signals and the seeding scan race constantly, and only the
// most recent timestamp matters, so write order is irrelevant.
function markActive(guildId, userId, timestamp, signal) {
    if (!activityConfigFor(guildId)) return false;
    if (!timestamp || !Number.isFinite(timestamp)) return false;

    const members = guildState(guildId).members;
    const existing = members[userId];

    if (existing && existing.lastActiveAt >= timestamp) return false;

    members[userId] = { lastActiveAt: timestamp, lastSignal: signal };
    stateDirty = true;
    return true;
}

function getMemberActivity(guildId, userId) {
    return guildState(guildId).members[userId] || null;
}

function forgetMember(guildId, userId) {
    const { members, engagement } = guildState(guildId);
    if (members[userId] === undefined && engagement[userId] === undefined) return false;

    // What they did here still counts in the other server if they are staying there.
    if (engagement[userId]?.engaged && ghostConfigured()) {
        markEngagedIfMember(otherMainServerId(guildId), userId);
    }

    delete members[userId];
    delete engagement[userId];
    stateDirty = true;
    return true;
}

// Everyone with any stored record, so pruning covers both kinds.
function trackedUserIds(guildId) {
    const { members, engagement } = guildState(guildId);
    return [...new Set([...Object.keys(members), ...Object.keys(engagement)])];
}

// ---------------------------------------------------------------------------
// Engagement - how much a member has ever done here, for the Ghost label
// ---------------------------------------------------------------------------

function engagementRecord(guildId, userId) {
    const { engagement } = guildState(guildId);
    if (!engagement[userId]) engagement[userId] = { messageIds: [], voice: false, engaged: false };
    return engagement[userId];
}

// Both servers together: one message in each is two messages.
function memberEngagement(userId) {
    const records = ACTIVITY_GUILD_IDS.map(guildId => guildState(guildId).engagement[userId]).filter(Boolean);
    const messages = new Set(records.flatMap(record => record.messageIds)).size;
    const voice = records.some(record => record.voice);

    return {
        messages,
        voice,
        engaged: voice || messages > GHOST_MAX_MESSAGES || records.some(record => record.engaged)
    };
}

// The count as shown to people. Only enough messages to settle the question are ever
// stored, so anything past the limit reads as "2+", and someone settled by voice may have
// posted more than was counted.
function describeEngagement(userId) {
    const { messages, voice, engaged } = memberEngagement(userId);
    const limit = GHOST_MAX_MESSAGES + 1;

    let count = `${messages}`;
    if (messages >= limit || (engaged && !voice)) count = `${limit}+`;
    else if (voice) count = `${messages} or more`;

    return { messages: count, voice: voice ? 'yes' : 'no' };
}

function markEngagedIfMember(guildId, userId) {
    // Cache only. If they are not cached there, the count itself still reads both servers.
    if (!client.guilds.cache.get(guildId)?.members?.cache?.has(userId)) return;

    const record = engagementRecord(guildId, userId);
    if (record.engaged) return;

    record.engaged = true;
    stateDirty = true;
}

// Stored in both servers, so leaving one does not undo it in the other.
function settleEngagement(guildId, userId) {
    if (!memberEngagement(userId).engaged) return;

    engagementRecord(guildId, userId).engaged = true;
    markEngagedIfMember(otherMainServerId(guildId), userId);
    stateDirty = true;
}

// By message ID, so the scan and live tracking can both see a message and count it once.
function recordMessage(guildId, userId, messageId) {
    if (!ghostConfigured()) return;

    const record = engagementRecord(guildId, userId);
    if (record.messageIds.length > GHOST_MAX_MESSAGES || record.messageIds.includes(messageId)) return;

    record.messageIds.push(messageId);
    stateDirty = true;
    settleEngagement(guildId, userId);
}

function recordVoice(guildId, userId) {
    if (!ghostConfigured()) return;

    engagementRecord(guildId, userId).voice = true;
    stateDirty = true;
    settleEngagement(guildId, userId);
}

// On boot, and again after a connection that could not be resumed: everything since the
// last heartbeat has to be read before the count can be trusted.
function noteGhostGap() {
    if (!ghostConfigured()) return;

    for (const guildId of ACTIVITY_GUILD_IDS) {
        const scan = guildState(guildId).ghostScan;
        if (!scan.startedAt) continue; // the first scan reads everything anyway

        if (scan.lastHeartbeatAt) {
            scan.catchUpFrom = Math.min(scan.catchUpFrom || Infinity, scan.lastHeartbeatAt);
        } else {
            // No idea how long the gap is, so read everything again.
            scan.completedChannels = [];
            scan.cappedChannels = {};
        }

        if (scan.status === 'complete') scan.status = 'catching-up';
    }

    stateDirty = true;
}

function startGhostRecording(now) {
    if (!ghostConfigured()) return;

    noteGhostGap();

    for (const guildId of ACTIVITY_GUILD_IDS) {
        const state = guildState(guildId);
        if (!state.ghostScan.recordingStartedAt) state.ghostScan.recordingStartedAt = now;

        for (const [userId, record] of Object.entries(state.members)) {
            if (record.lastSignal === 'voice' || record.lastSignal === 'event') recordVoice(guildId, userId);
        }
    }
}

// Saved each minute, and only while events are arriving, so a restart knows how far back
// messages may have been missed.
function recordGhostHeartbeat(now = Date.now()) {
    if (!ghostConfigured() || !gatewayConnected()) return;

    for (const guildId of ACTIVITY_GUILD_IDS) guildState(guildId).ghostScan.lastHeartbeatAt = now;
    stateDirty = true;
}

function gatewayConnected() {
    const shards = client.ws?.shards;
    return Boolean(shards?.size) && shards.every(shard => shard.status === Status.Ready);
}

// ---------------------------------------------------------------------------
// Classification - the single source of truth for the sweep, /purge and /activity
// ---------------------------------------------------------------------------

// Pure apart from reading module state, so the sweep, the purge preview and the report
// can never disagree about someone's status.
//
// options.ignoreManual skips only the /purge-exempt check, so /purge-exempt clear can
// project what a member would become once their entry is gone. Every other caller leaves
// it off and gets exactly today's behavior.
//
// options.rehearseGhost skips only the GHOST_ROLES_ENABLED check, for reporting who would be
// a Ghost before the label is switched on. The scan must still be complete.
function classifyMember(member, guildId, now = Date.now(), options = {}) {
    const record = getMemberActivity(guildId, member.id);
    const lastActiveAt = record ? record.lastActiveAt : 0;
    const lastSignal = record ? record.lastSignal : null;
    const base = { lastActiveAt, lastSignal };

    const exempt = exemptReasonFor(member, guildId, now, options);
    if (exempt) return { status: 'exempt', exemptReason: exempt, ...base };

    const useGhost = options.rehearseGhost
        ? ghostConfigured() && ghostScanComplete()
        : ghostReadiness().ok;
    const quiet = useGhost && !memberEngagement(member.id).engaged;
    const joinedFor = member.joinedTimestamp ? now - member.joinedTimestamp : null;

    // Before their own activity: a single message last week does not make someone who
    // joined months ago Active. An unknown join date is never a Ghost.
    if (quiet && joinedFor !== null && joinedFor >= GHOST_THRESHOLD_DAYS * MS_PER_DAY) {
        return { status: 'ghost', exemptReason: null, ...base };
    }

    if (lastActiveAt && now - lastActiveAt <= ACTIVITY_THRESHOLD_DAYS * MS_PER_DAY) {
        return { status: 'active', exemptReason: null, ...base };
    }

    // Deliberately checked AFTER their own activity, not inside exemptReasonFor: a member
    // active in both servers must keep Active in both, and an exempt verdict would strip
    // the label they earned here.
    if (activeInOtherServer(member, guildId, now)) {
        return { status: 'exempt', exemptReason: 'activeElsewhere', ...base };
    }

    // Not yet here long enough to be a Ghost, so not Inactive either.
    if (quiet && joinedFor !== null && joinedFor < GHOST_THRESHOLD_DAYS * MS_PER_DAY) {
        return { status: 'exempt', exemptReason: 'settlingIn', ...base };
    }

    return { status: 'inactive', exemptReason: null, ...base };
}

const STATUS_LABELS = { active: 'Active', inactive: 'Inactive', ghost: 'Ghost' };

// The label a status calls for. Exempt members, and anything unrecognized, carry none.
function statusLabel(status) {
    return STATUS_LABELS[status] || 'None';
}

// label -> role ID for this server. Ghost is listed while its role IDs are set, even with
// GHOST_ROLES_ENABLED off, so a label left over from when it was on is still cleaned up.
function labelRoles(guildId) {
    const config = activityConfigFor(guildId);
    if (!config) return {};

    return {
        Active: config.activeRoleId,
        Inactive: config.inactiveRoleId,
        ...(ghostConfigured() ? { Ghost: config.ghostRoleId } : {})
    };
}

// Every activity label this member is carrying. Normally one or none.
function heldLabels(member, guildId) {
    return Object.entries(labelRoles(guildId))
        .filter(([, roleId]) => member.roles?.cache?.has(roleId))
        .map(([label]) => label);
}

function describeHeldLabels(member, guildId) {
    return heldLabels(member, guildId).join(' + ') || 'None';
}

// True when the member is active in the OTHER main server. Reads that server's raw
// activity record rather than its classification, so the two servers can never end up
// asking each other in a loop. Synchronous and cache-only: no REST calls, because this
// runs once per member in every sweep.
function activeInOtherServer(member, guildId, now = Date.now()) {
    if (!isMainServer(guildId)) return false;

    const otherId = otherMainServerId(guildId);
    if (!activityConfigFor(otherId)) return false;

    const otherGuild = client.guilds.cache.get(otherId);
    if (!otherGuild) return false;

    // Not a member there, so there is nothing to be active in.
    if (!otherGuild.members.cache.has(member.id)) return false;

    const record = getMemberActivity(otherId, member.id);
    if (!record || !record.lastActiveAt) return false;

    return now - record.lastActiveAt <= ACTIVITY_THRESHOLD_DAYS * MS_PER_DAY;
}

// The cross-server check above reads the other server's member cache, so that cache has
// to be warm before the sweep or a purge leans on it. Returns { ok, reason } so callers
// can decide: the sweep warns and carries on (which can only keep or add an Inactive
// label, never remove anyone), while /purge refuses outright.
async function ensureOtherServerReady(guildId) {
    if (!isMainServer(guildId)) return { ok: true, reason: null, otherId: null };

    const otherId = otherMainServerId(guildId);

    if (!activityConfigFor(otherId)) {
        return { ok: false, otherId, reason: `Activity roles are not configured for ${guildLabel(otherId)}, so cross-server activity cannot be checked.` };
    }

    const otherGuild = client.guilds.cache.get(otherId)
        || await client.guilds.fetch(otherId).catch(() => null);

    if (!otherGuild) {
        return { ok: false, otherId, reason: `${guildLabel(otherId)} could not be reached, so cross-server activity cannot be checked.` };
    }

    try {
        await fetchAllMembers(otherGuild);
    } catch (error) {
        return { ok: false, otherId, reason: `The member list for ${guildLabel(otherId)} could not be fetched (${error.message}), so cross-server activity cannot be checked.` };
    }

    return { ok: true, otherId, reason: null };
}

// Display-only detail for /activity and the purge preview: where the member was last
// active in the other server, and when.
function otherServerActivityDetail(member, guildId) {
    if (!isMainServer(guildId)) return null;

    const otherId = otherMainServerId(guildId);
    const record = getMemberActivity(otherId, member.id);
    if (!record || !record.lastActiveAt) return null;

    return { guildId: otherId, guildName: guildLabel(otherId), lastActiveAt: record.lastActiveAt, lastSignal: record.lastSignal };
}

// The first configured exception role this member holds in this guild, or null. Returns
// the entry rather than a boolean so callers can name the role; exemptReasonFor only needs
// the truthiness, but /activity shows which role did it.
function exceptionRoleFor(member, guildId) {
    const roles = SERVER_CONFIGS[guildId]?.activityExceptionRoles;
    if (!roles || roles.length === 0) return null;

    return roles.find(entry => member.roles.cache.has(entry.roleId)) || null;
}

// Display-only: the role's name in this guild, falling back to the env var name when the
// role has gone missing. Never used for classification, so it cannot change what the sweep
// or /purge decide.
function exceptionRoleNameFor(member, guildId) {
    const entry = exceptionRoleFor(member, guildId);
    if (!entry) return null;

    return member.guild?.roles?.cache?.get(entry.roleId)?.name || entry.envName;
}

// Server boosters. premiumSince is the real signal; the guild's managed booster role is
// a fallback for a member object that arrived without premium data. Read live off the
// member every time, so someone who stops boosting is classified normally from their
// next evaluation - no state to persist and nothing to clean up.
function isBooster(member) {
    if (member.premiumSince) return true;

    const boosterRole = member.guild?.roles?.premiumSubscriberRole;
    return Boolean(boosterRole) && member.roles.cache.has(boosterRole.id);
}

// First match wins, in the order the spec fixes.
function exemptReasonFor(member, guildId, now, options = {}) {
    if (member.user?.bot) return 'bot';

    const guild = member.guild;
    if (guild && member.id === guild.ownerId) return 'owner';
    if (process.env.VICER_ADMIN && member.id === process.env.VICER_ADMIN) return 'owner';

    const serverConfig = SERVER_CONFIGS[guildId];
    if (serverConfig && hasStaffPermission(member, member.id, serverConfig)) return 'staff';

    if (serverConfig && getMemberTier(member, serverConfig.tierRoleIds)) return 'subscriber';

    if (isBooster(member)) return 'booster';

    if (exceptionRoleFor(member, guildId)) return 'exceptionRole';

    // Skipped only when a caller is projecting life without the manual entry.
    if (!options.ignoreManual && isPurgeExempt(guildId, member.id)) return 'manual';

    // Waiting for staff to decide. Known only where the applications forum is set.
    if (hasOpenApplication(guildId, member.id)) return 'applicant';

    if (member.joinedTimestamp && now - member.joinedTimestamp < ACTIVITY_NEW_MEMBER_GRACE_DAYS * MS_PER_DAY) {
        return 'newMember';
    }

    return null;
}

const EXEMPT_REASON_LABELS = {
    bot: 'Bot',
    owner: 'Owner',
    staff: 'Staff',
    subscriber: 'Subscriber',
    booster: 'Booster',
    exceptionRole: 'Exempt role',
    activeElsewhere: 'Active in the other server',
    manual: 'Manually exempted',
    applicant: 'Open application',
    newMember: `New member (under ${ACTIVITY_NEW_MEMBER_GRACE_DAYS} days)`,
    settlingIn: `Settling in (under ${GHOST_THRESHOLD_DAYS} days)`
};

function exemptReasonLabel(reason) {
    return EXEMPT_REASON_LABELS[reason] || reason || 'Unknown';
}

// ---------------------------------------------------------------------------
// Manual exemptions
// ---------------------------------------------------------------------------

function isPurgeExempt(guildId, userId) {
    return Boolean(guildState(guildId).purgeExempt[userId]);
}

function listPurgeExempt(guildId) {
    const exempt = guildState(guildId).purgeExempt;
    return Object.entries(exempt).map(([userId, entry]) => ({ userId, ...entry }));
}

// Flushed immediately rather than on the interval: these are rare and load-bearing for
// whether someone shows up in a purge preview.
function addPurgeExempt(guildId, userId, note) {
    guildState(guildId).purgeExempt[userId] = { addedAt: Date.now(), note: note || '' };
    stateDirty = true;
    flushActivityState(true);
}

// Bulk counterpart to removePurgeExempt, flushing once rather than once per entry.
// Returns the IDs that actually had an entry, so the caller can report the difference.
function removePurgeExemptMany(guildId, userIds) {
    const exempt = guildState(guildId).purgeExempt;
    const removed = [];

    for (const userId of userIds) {
        if (exempt[userId] === undefined) continue;

        delete exempt[userId];
        removed.push(userId);
    }

    if (removed.length > 0) {
        stateDirty = true;
        flushActivityState(true);
    }

    return removed;
}

function removePurgeExempt(guildId, userId) {
    const exempt = guildState(guildId).purgeExempt;
    if (exempt[userId] === undefined) return false;

    delete exempt[userId];
    stateDirty = true;
    flushActivityState(true);
    return true;
}

// ---------------------------------------------------------------------------
// Role application - shared by the daily sweep and the instant path so the two
// cannot drift apart
// ---------------------------------------------------------------------------

// Adds the target role before removing the others, so a member is never briefly left
// with neither during a swap. Returns what actually changed, or an error.
async function applyActivityRoles(member, status, reason) {
    const config = activityConfigFor(member.guild.id);
    if (!config) return { changed: false, added: null, removed: [] };

    const roles = labelRoles(member.guild.id);
    const wanted = roles[statusLabel(status)] || null;
    const unwanted = Object.values(roles).filter(roleId => roleId !== wanted);

    const needsAdd = wanted && !member.roles.cache.has(wanted);
    const needsRemove = unwanted.filter(roleId => member.roles.cache.has(roleId));

    if (!needsAdd && needsRemove.length === 0) {
        return { changed: false, added: null, removed: [] };
    }

    try {
        if (needsAdd) {
            await member.roles.add(wanted, reason);
        }

        if (needsRemove.length > 0) {
            await member.roles.remove(needsRemove, reason);
        }
    } catch (error) {
        return { changed: false, added: null, removed: [], error };
    }

    return {
        changed: true,
        added: needsAdd ? wanted : null,
        removed: needsRemove
    };
}

// True when every label's role exists and sits below the bot's top role. The Ghost role only
// matters once it is switched on: a wrong ID must not stop Active and Inactive before then.
function canManageActivityRoles(guild) {
    const config = activityConfigFor(guild.id);
    if (!config) return { ok: false, problem: 'Activity roles are not configured for this server.' };

    const { Ghost: ghostRoleId, ...others } = labelRoles(guild.id);
    const roleIds = [...Object.values(others), ...(GHOST_ROLES_ENABLED && ghostRoleId ? [ghostRoleId] : [])];

    const missing = roleIds.filter(roleId => !guild.roles.cache.get(roleId));

    if (missing.length > 0) {
        return { ok: false, problem: `Configured role ID(s) do not exist in this server: ${missing.join(', ')}.` };
    }

    const unmanageable = roleIds.filter(roleId => !canManageRole(guild, roleId));

    if (unmanageable.length > 0) {
        return { ok: false, problem: `The bot\'s highest role sits below the ${roleIds.length > 2 ? 'Active, Inactive and/or Ghost' : 'Active and/or Inactive'} role.` };
    }

    return { ok: true, problem: null };
}

// For the startup log, so a wrong Ghost role ID shows up while it is still only rehearsing.
function ghostRoleProblem(guild) {
    const roleId = activityConfigFor(guild.id)?.ghostRoleId;
    if (!guild.roles.cache.get(roleId)) return `The Ghost role ID ${roleId} is not a role in this server.`;
    if (!canManageRole(guild, roleId)) return 'The Ghost role sits above the bot\'s highest role.';
    return null;
}

// ---------------------------------------------------------------------------
// Instant labeling (6.7)
// ---------------------------------------------------------------------------

// Labels a member the moment they do something that counts, rather than making them wait
// for the next daily sweep. Covers two cases:
//
//   - someone carrying Inactive, who is moved back to Active ("reactivated")
//   - someone carrying neither role, who is labeled for the first time
//
// Deliberately cheap on the common path: anyone already carrying Active costs one cache
// lookup and returns, so ordinary chatter from labeled members adds no API traffic. The
// remaining in-memory work (classification) touches only the role cache, never REST.
async function labelActiveFromSignal(member, signal, context = {}) {
    if (!ACTIVITY_ROLES_ENABLED) return;
    if (!member || !member.guild) return;

    const guildId = member.guild.id;
    const config = activityConfigFor(guildId);
    if (!config) return;

    // Before the early return below: activity here can also clear a stale Inactive label
    // in the OTHER main server, and that has to happen even when this server already has
    // them labeled Active. Cache-only, so ordinary chatter still costs no API calls.
    await clearInactiveInOtherServer(member, guildId, signal);

    // Already labeled correctly: nothing to do, and this is the overwhelmingly common
    // case for an active member.
    if (member.roles.cache.has(config.activeRoleId)) return;

    const key = `${guildId}:${member.id}`;
    if (promotionsInFlight.has(key)) return;
    promotionsInFlight.add(key);

    try {
        // Exempt members carry neither role, so staff, subscribers and anyone inside the
        // new-member grace are left alone here; the daily sweep strips anything stale.
        const verdict = classifyMember(member, guildId);
        if (verdict.status === 'exempt') return;

        const permission = canManageActivityRoles(member.guild);
        if (!permission.ok) {
            throttledRoleError(guildId, permission.problem);
            return;
        }

        const from = describeHeldLabels(member, guildId);
        const hadLabel = from !== 'None';

        // Applies whatever classification says rather than hardcoding Active, so this
        // path can never disagree with the sweep. A member who just produced a qualifying
        // signal is active, unless it was the first message of someone who has been here
        // long enough to be a Ghost.
        const result = await applyActivityRoles(
            member,
            verdict.status,
            hadLabel ? 'Activity resumed' : 'Activity recorded'
        );

        if (result.error) {
            console.error(`Instant labeling failed for ${member.user.tag} in ${member.guild.name}:`, result.error);
            throttledRoleError(guildId, result.error.message);
            return;
        }

        if (!result.changed) return;

        instantLabelCounts.set(guildId, (instantLabelCounts.get(guildId) || 0) + 1);

        const becameActive = result.added === config.activeRoleId;
        const to = statusLabel(verdict.status);

        console.log(`Activity: ${hadLabel ? 'moved' : 'labeled'} ${member.user.tag} ${hadLabel ? `from ${from} to` : 'as'} ${to} in ${member.guild.name} (${signal})`);

        await sendStaffLog(guildId, {
            color: becameActive ? LOG_COLORS.activityPromote : LOG_COLORS.activityDemote,
            title: becameActive
                ? (from === 'Inactive' ? '⬆️ Reactivated' : '⬆️ Labeled Active')
                : `${to === 'Ghost' ? '👻' : '⬇️'} Marked ${to}`,
            description: from === 'Inactive' && becameActive
                ? `**${member.user.tag}** (<@${member.id}>) was inactive and is now Active again.`
                : `**${member.user.tag}** (<@${member.id}>) was carrying ${hadLabel ? `the ${from} label` : 'no activity label'} and is now **${to}**.`,
            fields: [
                { name: 'User ID', value: member.id, inline: true },
                { name: 'Signal', value: signal, inline: true },
                ...(context.channelId ? [{ name: 'Channel', value: `<#${context.channelId}>`, inline: true }] : []),
                { name: 'Change', value: `${from} → ${to}`, inline: true },
                {
                    name: hadLabel ? 'Previously Active' : 'Previous Activity',
                    value: context.previousLastActiveAt
                        ? `<t:${Math.floor(context.previousLastActiveAt / 1000)}:R>`
                        : 'No previously recorded activity'
                }
            ],
            footer: hadLabel ? 'Instant re-promotion' : 'Instant labeling'
        });
    } finally {
        promotionsInFlight.delete(key);
    }
}

// Purge safety does not rest on this: /purge recomputes at confirm time, so a member
// active here is dropped there regardless. This only stops the member list showing a
// stale Inactive or Ghost label in the other server for up to 24 hours.
async function clearInactiveInOtherServer(member, guildId, signal) {
    if (!isMainServer(guildId)) return;

    const otherId = otherMainServerId(guildId);
    const otherConfig = activityConfigFor(otherId);
    if (!otherConfig) return;

    const otherGuild = client.guilds.cache.get(otherId);
    if (!otherGuild) return;

    // Cache-only by design. A member who isn't warm there simply waits for the sweep.
    const otherMember = otherGuild.members.cache.get(member.id);
    if (!otherMember) return;

    // Only a stale Inactive or Ghost label is worth clearing.
    const stale = heldLabels(otherMember, otherId).filter(label => label !== 'Active').join(' + ');
    if (!stale) return;

    const key = `${otherId}:${member.id}`;
    if (promotionsInFlight.has(key)) return;
    promotionsInFlight.add(key);

    try {
        const verdict = classifyMember(otherMember, otherId);
        // Genuinely one of the two there as well: one message here leaves a Ghost a Ghost.
        if (verdict.status === 'inactive' || verdict.status === 'ghost') return;

        const permission = canManageActivityRoles(otherGuild);
        if (!permission.ok) {
            throttledRoleError(otherId, permission.problem);
            return;
        }

        const result = await applyActivityRoles(otherMember, verdict.status, 'Active in the other server');

        if (result.error) {
            console.error(`Cross-server clear failed for ${otherMember.user.tag} in ${otherGuild.name}:`, result.error);
            throttledRoleError(otherId, result.error.message);
            return;
        }

        if (!result.changed) return;

        instantLabelCounts.set(otherId, (instantLabelCounts.get(otherId) || 0) + 1);

        console.log(`Activity: cleared ${stale} from ${otherMember.user.tag} in ${otherGuild.name} (active in ${guildLabel(guildId)})`);

        await sendStaffLog(otherId, {
            color: LOG_COLORS.activityPromote,
            title: `🛡️ ${stale} Cleared (Active in Other Server)`,
            description: `**${otherMember.user.tag}** (<@${otherMember.id}>) was active in ${guildLabel(guildId)}, so their ${stale} label here was removed.`,
            fields: [
                { name: 'User ID', value: otherMember.id, inline: true },
                { name: 'Signal', value: signal, inline: true },
                { name: 'Active In', value: guildLabel(guildId), inline: true },
                { name: 'Change', value: `${stale} → ${verdict.status === 'exempt' ? 'None (exempt)' : 'Active'}` },
                {
                    name: 'Why',
                    value: `A member active in either main server is treated as active in both, so they carry no label here rather than ${stale}.`
                }
            ],
            footer: 'Cross-server activity'
        });
    } finally {
        promotionsInFlight.delete(key);
    }
}

function throttledRoleError(guildId, problem) {
    const now = Date.now();
    const last = lastRoleErrorLoggedAt.get(guildId) || 0;
    if (now - last < ROLE_ERROR_LOG_INTERVAL_MS) return;
    lastRoleErrorLoggedAt.set(guildId, now);

    void sendStaffLog(guildId, {
        color: LOG_COLORS.error,
        title: '⚠️ Activity Role Change Blocked',
        description: `An activity role change could not be applied in ${guildLabel(guildId)}.`,
        fields: [{ name: 'Reason', value: problem }],
        footer: 'Move the bot\'s role above the activity roles in server settings.'
    });
}

function takeInstantLabelCount(guildId) {
    const count = instantLabelCounts.get(guildId) || 0;
    instantLabelCounts.set(guildId, 0);
    return count;
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

// Shared with the Ghost history scan, so both count the same messages.
function isMemberMessage(message) {
    return Boolean(message.author) && !message.author.bot && !message.webhookId && !message.system;
}

// A thread's parent being ignored should ignore the thread too, otherwise an ignored channel
// leaks activity through its own threads.
function isIgnoredChannel(channel) {
    if (!channel) return false;
    if (ACTIVITY_IGNORED_CHANNELS.includes(channel.id)) return true;
    return Boolean(channel.isThread?.()) && ACTIVITY_IGNORED_CHANNELS.includes(channel.parentId);
}

// A separate messageCreate listener from the prefix-command one, so neither can break
// the other.
async function handleMessageCreate(message) {
    try {
        if (!message.guild) return;                 // DMs never count
        if (!activityConfigFor(message.guild.id)) return;
        if (!isMemberMessage(message)) return;
        if (ACTIVITY_IGNORED_CHANNELS.includes(message.channelId)) return;
        if (isIgnoredChannel(message.channel)) return;

        const guildId = message.guild.id;
        const previous = getMemberActivity(guildId, message.author.id);
        const previousLastActiveAt = previous ? previous.lastActiveAt : 0;

        markActive(guildId, message.author.id, message.createdTimestamp, 'message');
        // Before labeling below, which needs this message in the count.
        recordMessage(guildId, message.author.id, message.id);

        const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!member) return;

        await labelActiveFromSignal(member, 'message', {
            channelId: message.channelId,
            previousLastActiveAt
        });
    } catch (error) {
        console.error('Error in activity messageCreate handler:', error);
    }
}

function voiceKey(guildId, userId) {
    return `${guildId}:${userId}`;
}

// A voice or stage channel that isn't the AFK channel. Stage audience members have a
// voice state too, so listeners count as attendance, not just speakers.
function isCountableVoiceChannel(guild, channelId) {
    if (!channelId) return false;
    if (guild.afkChannelId && channelId === guild.afkChannelId) return false;
    if (ACTIVITY_IGNORED_CHANNELS.includes(channelId)) return false;

    const channel = guild.channels.cache.get(channelId);
    if (!channel) return true; // not cached; assume countable rather than losing the session

    return channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice;
}

async function handleVoiceStateUpdate(oldState, newState) {
    try {
        const guild = newState.guild || oldState.guild;
        if (!guild || !activityConfigFor(guild.id)) return;

        const userId = newState.id || oldState.id;
        const member = newState.member || oldState.member;
        if (member?.user?.bot) return;

        const key = voiceKey(guild.id, userId);
        const wasCountable = isCountableVoiceChannel(guild, oldState.channelId);
        const isCountable = isCountableVoiceChannel(guild, newState.channelId);

        // Moving between two countable channels continues the same session.
        if (isCountable) {
            if (!voiceSessions.has(key)) {
                voiceSessions.set(key, { channelId: newState.channelId, joinedAt: Date.now(), credited: false });
            } else {
                voiceSessions.get(key).channelId = newState.channelId;
            }
            return;
        }

        if (!wasCountable) return;

        const session = voiceSessions.get(key);
        voiceSessions.delete(key);
        if (!session) return;

        await creditVoiceSession(guild, member, userId, session, Date.now());
    } catch (error) {
        console.error('Error in activity voiceStateUpdate handler:', error);
    }
}

// Credits a session that has met the minimum length. Called when a session ends and
// from the minute tick, so a long sitting counts without waiting for them to leave.
async function creditVoiceSession(guild, member, userId, session, endTimestamp) {
    const minutes = (endTimestamp - session.joinedAt) / 60000;
    if (minutes < ACTIVITY_VOICE_MIN_MINUTES) return false;
    if (session.credited) return false;

    session.credited = true;

    const signal = isEventChannel(guild, session.channelId) ? 'event' : 'voice';
    const previous = getMemberActivity(guild.id, userId);
    const previousLastActiveAt = previous ? previous.lastActiveAt : 0;

    markActive(guild.id, userId, endTimestamp, signal);
    recordVoice(guild.id, userId);

    const resolved = member || await guild.members.fetch(userId).catch(() => null);
    if (resolved) {
        await labelActiveFromSignal(resolved, signal, {
            channelId: session.channelId,
            previousLastActiveAt
        });
    }

    return true;
}

// True when this channel is hosting a scheduled event that is currently running, so the
// session is recorded as event attendance rather than plain voice.
function isEventChannel(guild, channelId) {
    if (!channelId) return false;

    for (const event of guild.scheduledEvents.cache.values()) {
        if (event.channelId !== channelId) continue;
        // 2 === Active. Compared numerically so this doesn't depend on the enum import.
        if (event.status === 2) return true;
    }

    return false;
}

// Credits anyone who has now been in voice past the minimum, so hours-long sessions
// register without waiting for them to disconnect.
async function runVoiceTick() {
    const now = Date.now();

    for (const [key, session] of [...voiceSessions.entries()]) {
        if (session.credited) continue;

        const [guildId, userId] = key.split(':');
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        try {
            await creditVoiceSession(guild, guild.members.cache.get(userId), userId, session, now);
        } catch (error) {
            console.error(`Voice tick failed for ${key}:`, error);
        }
    }
}

// Time already spent in voice before a restart can't be recovered, so open sessions
// start their clock now. A known, accepted undercount.
function initVoiceSessions() {
    const now = Date.now();
    let opened = 0;

    for (const guildId of configuredActivityGuildIds()) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        for (const [userId, state] of guild.voiceStates.cache.entries()) {
            if (!isCountableVoiceChannel(guild, state.channelId)) continue;
            if (state.member?.user?.bot) continue;

            voiceSessions.set(voiceKey(guildId, userId), { channelId: state.channelId, joinedAt: now, credited: false });
            opened++;
        }
    }

    if (opened > 0) {
        console.log(`Activity: started tracking ${opened} in-progress voice session(s)`);
    }
}

// Drops a member's record when they leave, and logs it when they were carrying a label.
async function handleGuildMemberRemove(member) {
    try {
        const guildId = member.guild?.id;
        if (!guildId || !activityConfigFor(guildId)) return;

        voiceSessions.delete(voiceKey(guildId, member.id));

        const record = getMemberActivity(guildId, member.id);

        // member.roles is unavailable on a partial, so the label is best-effort here.
        const held = describeHeldLabels(member, guildId);

        forgetMember(guildId, member.id);

        // /purge already logged everyone it removed; don't log them twice.
        if (recentlyPurged.has(`${guildId}:${member.id}`)) return;
        if (held === 'None') return;

        await sendStaffLog(guildId, {
            color: LOG_COLORS.activity,
            title: '🚪 Labeled Member Left',
            // Without View Audit Log the bot can't tell leaving from being kicked.
            description: `**${member.user?.tag || member.id}** (<@${member.id}>) left or was removed from ${guildLabel(guildId)} while carrying an activity label.`,
            fields: [
                { name: 'User ID', value: member.id, inline: true },
                { name: 'Label', value: held, inline: true },
                {
                    name: 'Last Active',
                    value: record?.lastActiveAt
                        ? `<t:${Math.floor(record.lastActiveAt / 1000)}:R> (${record.lastSignal})`
                        : 'No recorded activity'
                }
            ]
        });
    } catch (error) {
        console.error('Error in activity guildMemberRemove handler:', error);
    }
}

function markRecentlyPurged(guildId, userId) {
    const key = `${guildId}:${userId}`;
    recentlyPurged.add(key);
    // Long enough for the gateway's own member-remove event to arrive and be suppressed.
    setTimeout(() => recentlyPurged.delete(key), 5 * 60 * 1000).unref?.();
}

// ---------------------------------------------------------------------------
// Owner gate, shared by /purge, /purge-exempt and /activity
// ---------------------------------------------------------------------------

// VICER_ADMIN is the real gate. default_member_permissions only hides the commands from
// the picker, and an Administrator can still see them, so the ID check is what matters.
function isActivityOwner(userId) {
    return Boolean(process.env.VICER_ADMIN) && userId === process.env.VICER_ADMIN;
}

async function logUnauthorizedAttempt(interaction) {
    const guildId = interaction.guildId;

    console.warn(`Unauthorized ${interaction.commandName} attempt by ${interaction.user.tag} (${interaction.user.id}) in ${guildId}`);

    if (!guildId || !activityConfigFor(guildId)) return;

    const options = interaction.options?.data
        ?.map(option => `${option.name}: ${option.value ?? '(subcommand)'}`)
        .join(', ') || 'None';

    await sendStaffLog(guildId, {
        color: LOG_COLORS.error,
        title: '🚫 Unauthorized Command Attempt',
        description: `**${interaction.user.tag}** (<@${interaction.user.id}>) tried to use \`/${interaction.commandName}\` in ${guildLabel(guildId)} and was denied.`,
        fields: [
            { name: 'User ID', value: interaction.user.id, inline: true },
            { name: 'Channel', value: interaction.channelId ? `<#${interaction.channelId}>` : 'Unknown', inline: true },
            { name: 'Options', value: options }
        ]
    });
}

// ---------------------------------------------------------------------------
// Boot logging
// ---------------------------------------------------------------------------

async function announceActivityStartup() {
    for (const guildId of configuredActivityGuildIds()) {
        const state = guildState(guildId);
        const mode = ACTIVITY_ROLES_ENABLED ? 'live' : 'tracking-only';

        await sendStaffLog(guildId, {
            color: LOG_COLORS.activity,
            title: '📊 Activity Tracking Started',
            description: `Activity tracking is running for ${guildLabel(guildId)}.`,
            fields: [
                { name: 'Mode', value: mode === 'live' ? 'Live (roles are applied)' : 'Tracking-only (no roles changed)', inline: true },
                { name: 'Label Window', value: `${ACTIVITY_THRESHOLD_DAYS} days`, inline: true },
                { name: 'New Member Grace', value: `${ACTIVITY_NEW_MEMBER_GRACE_DAYS} days`, inline: true },
                { name: 'Voice Minimum', value: `${ACTIVITY_VOICE_MIN_MINUTES} minutes`, inline: true },
                { name: 'Seeding', value: state.seeding.status, inline: true },
                {
                    name: 'Exempt Roles',
                    value: `${(SERVER_CONFIGS[guildId]?.activityExceptionRoles || []).length} configured`,
                    inline: true
                },
                {
                    name: 'Tracking Since',
                    value: state.trackingStartedAt ? `<t:${Math.floor(state.trackingStartedAt / 1000)}:R>` : 'Just now',
                    inline: true
                },
                ...ghostStartupFields(guildId)
            ]
        });

        if (state.lastMode && state.lastMode !== mode) {
            await sendStaffLog(guildId, {
                color: mode === 'live' ? LOG_COLORS.activityPromote : LOG_COLORS.activityDemote,
                title: mode === 'live' ? '🟢 Activity Roles Now Live' : '⏸️ Activity Roles Switched to Tracking-Only',
                description: mode === 'live'
                    ? 'Activity roles will now be added and removed for real.'
                    : 'Activity roles will no longer be changed. Signals are still recorded.',
                fields: [
                    { name: 'Previous Mode', value: state.lastMode, inline: true },
                    { name: 'New Mode', value: mode, inline: true }
                ]
            });
        }

        state.lastMode = mode;
        stateDirty = true;
    }

    flushActivityState(true);

    await validateActivityExceptionRoles();
}

function ghostStartupFields(guildId) {
    if (!SERVER_CONFIGS[guildId]?.activity?.ghostRoleId && !GHOST_ROLES_ENABLED) return [];

    const problem = ghostConfigProblem();
    if (problem) return [{ name: 'Ghost Label', value: `Off. ${problem}` }];

    const guild = client.guilds.cache.get(guildId);
    const roleProblem = guild ? ghostRoleProblem(guild) : null;

    return [{
        name: 'Ghost Label',
        value: [
            GHOST_ROLES_ENABLED ? 'Live once the history scan is complete.' : 'Rehearsing: recording and reporting only, no Ghost role is applied.',
            `Scan: ${guildState(guildId).ghostScan.status}.`,
            ...(roleProblem ? [`⚠️ ${roleProblem}`] : [])
        ].join(' ')
    }];
}

// Ten exception-role IDs are typed in by hand, and a wrong one fails silently in the worst
// possible direction: a protected member looks ordinary and shows up as purgeable. So each
// configured ID is checked at boot and anything suspect is named by its env var.
async function validateActivityExceptionRoles() {
    for (const guildId of configuredActivityGuildIds()) {
        const entries = SERVER_CONFIGS[guildId]?.activityExceptionRoles || [];
        if (entries.length === 0) continue;

        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        // Roles arrive with GUILD_CREATE so the cache is normally warm by ready, but a
        // fetch costs one request at boot and removes the doubt.
        if (guild.roles.cache.size <= 1) {
            await guild.roles.fetch().catch(() => null);
        }

        const malformed = [];
        const notFound = [];

        for (const entry of entries) {
            if (!/^\d{17,20}$/.test(entry.roleId)) {
                malformed.push(entry);
                continue;
            }

            if (!guild.roles.cache.get(entry.roleId)) notFound.push(entry);
        }

        if (malformed.length === 0 && notFound.length === 0) {
            console.log(`Activity exception roles for ${guildLabel(guildId)}: ${entries.length} configured, all resolved.`);
            continue;
        }

        const fields = [];

        if (malformed.length > 0) {
            const text = malformed.map(e => `\`${e.envName}\` = \`${e.roleId}\``).join('\n');
            console.warn(`Activity exception roles for ${guildLabel(guildId)}: not valid role IDs - ${malformed.map(e => e.envName).join(', ')}`);
            fields.push({ name: 'Not a valid role ID', value: text });
        }

        if (notFound.length > 0) {
            // The likeliest mistake with two servers is pasting one guild's role into the
            // other's variable, so each miss is checked against the other main server.
            const annotated = notFound.map(entry => {
                const elsewhere = ACTIVITY_GUILD_IDS
                    .filter(id => id !== guildId)
                    .find(id => client.guilds.cache.get(id)?.roles?.cache?.get(entry.roleId));

                return elsewhere
                    ? `\`${entry.envName}\` - not in this server, but it IS a role in ${guildLabel(elsewhere)} (wrong server?)`
                    : `\`${entry.envName}\` = \`${entry.roleId}\` - no such role in this server`;
            });

            console.warn(`Activity exception roles for ${guildLabel(guildId)}: not found in the server - ${notFound.map(e => e.envName).join(', ')}`);
            fields.push({ name: 'Role not found in this server', value: annotated.join('\n') });
        }

        fields.push({
            name: 'Effect',
            value: 'Members who should be exempt through these roles are **not** exempt, so they can be labeled and would appear as purge candidates.'
        });

        await sendStaffLog(guildId, {
            color: LOG_COLORS.mismatch,
            title: '⚠️ Activity Exception Roles Misconfigured',
            description: `${malformed.length + notFound.length} of ${entries.length} configured exception role(s) for ${guildLabel(guildId)} could not be used.`,
            fields,
            footer: 'Fix the named variables in .env on the server and restart.'
        });
    }
}

module.exports = {
    // config
    activityConfigFor,
    configuredActivityGuildIds,
    ghostConfigured,
    ghostScanComplete,
    ghostReadiness,
    // state
    loadActivityState,
    flushActivityState,
    markStateDirty,
    guildState,
    // signals
    markActive,
    getMemberActivity,
    forgetMember,
    trackedUserIds,
    // engagement
    memberEngagement,
    describeEngagement,
    recordMessage,
    recordVoice,
    noteGhostGap,
    recordGhostHeartbeat,
    isMemberMessage,
    isIgnoredChannel,
    // classification
    classifyMember,
    statusLabel,
    labelRoles,
    heldLabels,
    describeHeldLabels,
    exemptReasonLabel,
    isBooster,
    exceptionRoleFor,
    exceptionRoleNameFor,
    validateActivityExceptionRoles,
    // exemptions
    isPurgeExempt,
    listPurgeExempt,
    addPurgeExempt,
    removePurgeExempt,
    removePurgeExemptMany,
    // cross-server
    activeInOtherServer,
    ensureOtherServerReady,
    otherServerActivityDetail,
    // roles
    applyActivityRoles,
    canManageActivityRoles,
    labelActiveFromSignal,
    takeInstantLabelCount,
    // listeners
    handleMessageCreate,
    handleVoiceStateUpdate,
    handleGuildMemberRemove,
    initVoiceSessions,
    runVoiceTick,
    markRecentlyPurged,
    // commands
    isActivityOwner,
    logUnauthorizedAttempt,
    // boot
    announceActivityStartup,
    sendStaffLogToConfiguredGuilds,
};
