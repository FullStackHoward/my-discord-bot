// ---------------------------------------------------------------------------
// Applications: the waiting room, for people who joined without applying
// ---------------------------------------------------------------------------
//
// Every 10 minutes, for each community, the people in its server who are not let in yet
// (no verified role) are checked against the API:
//
// - Somebody with an open application, in either community, is left alone.
// - Somebody without one is reminded in the apply channel, with a mention, and by DM,
//   `reminder_hours` after their clock started. While removals are on, the reminder says
//   when they will be removed.
// - Somebody who still has none `kick_hours` after their clock started, and at least 16
//   hours after a reminder that told them so, is removed: a kick, never a ban, so they can
//   rejoin. Never more than 10 in one run without a staff member pressing a button.
// - Staff get a report every day, also while reminders and removals are off, so they can
//   see who would be reminded and removed before turning either on.
// - Staff are reminded about applications that have waited too long for a decision.
//
// The clock starts at the latest of: joining, applications opening (`opened_at`), their
// last application closing, losing the verified role (first seen without it), posting in
// the waiting room, reminders being switched on, and the end of an API outage.
//
// What counts as "no application" is only the API's explicit answer. Anything it did not
// answer is unknown, and nobody is reminded or removed over unknown. Before a removal,
// everything is checked again, one person at a time.
//
// Off unless the API says reminders or removals are on, which it only does while the
// community accepts applications. The rules are in the build plan, "Kick safety rules".

const { readJson, writeJson } = require('./storage');
const { MessageFlags } = require('discord.js');
const { plainLine } = require('./text');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const RUN_EVERY_MS = 10 * MINUTE_MS;
// After the boot jobs that fetch every member list.
const FIRST_RUN_AFTER_MS = 3 * MINUTE_MS;

// A reminder that warned about removal has to have been up this long first (rule 4).
const MIN_WARNING_MS = 16 * HOUR_MS;
const MAX_REMOVALS_PER_RUN = 10;
// The rest wait for the next run, so the channel is not flooded and DMs stay few.
const MAX_REMINDERS_PER_RUN = 20;
const MENTIONS_PER_MESSAGE = 10;
const MESSAGE_MAX = 1900;
const DM_WAIT_MS = 5 * 1000;
// A channel that refused a reminder is tried again after this.
const CHANNEL_RETRY_MS = 30 * MINUTE_MS;
// Someone who could not be removed is tried again after this.
const REMOVAL_RETRY_MS = DAY_MS;
// An outage longer than this restarts everybody's clock: nobody could apply during it.
const OUTAGE_RESTARTS_CLOCK_MS = 30 * MINUTE_MS;
const REPORT_EVERY_MS = DAY_MS;
const STAFF_REMINDER_REPEAT_MS = DAY_MS;
const BATCH_LIVES_MS = DAY_MS;
// A held set of removals is only raised again after this, and only if it grew.
const BATCH_REALERT_MS = 6 * HOUR_MS;
const PROBLEM_REPEAT_MS = 6 * HOUR_MS;
// More than this share of the people in a server without the verified role means the
// role is wrong, not that they all failed to apply.
const MAX_UNVERIFIED_SHARE = 0.5;
// Entries for people who are not in a full member list this many times in a row go.
const ABSENT_RUNS_TO_FORGET = 2;

const UNKNOWN_MEMBER = 10007;
const BUTTON = /^waitingroom:remove:([a-z]+):(\d+)$/;

const isComponent = customId => BUTTON.test(customId || '');

// A time from the API or a member, or null.
function toMs(value) {
    if (value === null || value === undefined) return null;
    const ms = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

const unix = ms => Math.floor(ms / 1000);
const when = ms => `<t:${unix(ms)}:R>`;
const iso = ms => (ms ? new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z') : 'unknown');

function within(promise, ms) {
    let timer;
    return Promise.race([
        promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); })
    ]).finally(() => clearTimeout(timer));
}

// Accepted after they last joined: approved, or let in another way. Someone like that with
// no role is the bot's problem to fix, not someone who has not applied.
function acceptedSinceJoining(person, member) {
    const joined = toMs(member.joinedTimestamp) || 0;
    return Object.values(person.communities || {}).some(one => {
        const last = one?.last_closed;
        return last && ['approved', 'waived'].includes(last.status) && (toMs(last.closed_at) || 0) >= joined;
    });
}

// communities: ['vicegamers', ...]. guildOf(community) -> guild id. label(community) -> name.
// memberLists(guildId) -> Map of guild id -> { members } for that server and every server
// whose verified role lets people in, each complete, or null if any is not.
// acceptedElsewhere(userId, guildId, lists) -> verified, staff or owner in another server,
// from those lists. checkElsewhere(userId, guildId) -> 'clear', 'accepted' or 'unsure',
// asking Discord now. roleProblem(guild, community) -> why the verified role cannot be
// trusted, or null. perk(member) -> 'subscriber', 'booster' or null. roomsFor(community,
// settings) -> channel ids where a post counts. postWithButton(community, options) ->
// the message, or null. alertStaff never throws.
function createWaitingRoom({
    communities, guildOf, label, getGuild, memberLists, settingsFor, findPeople, listApplications,
    isStaff, isVerified, isOwner, acceptedElsewhere, checkElsewhere, roleProblem, isDeciding, perk,
    roomsFor, removeFromServer, alertStaff, postWithButton, file, now = Date.now
}) {
    // members: guild id -> user id -> { seenAt, postedAt, remindedAt, warnedAt, deadlineAt,
    //   removalFailedAt, absent }. switches: community -> { reminders, kicks,
    //   remindersOnSince, kicksOnSince, pausedSince, resumedAt }. reports: community -> time.
    // batches: community -> { id, ids, at }. staffReminders: "community:id" -> time.
    // problems: key -> time last told.
    let state = emptyState();
    let loaded = false;
    let saveFailed = false;
    let running = false;
    let timer = null;
    let firstTimer = null;
    const locks = new Set();
    const busyBatches = new Set();
    // community -> time the apply channel last refused a reminder.
    const channelFailedAt = new Map();

    function emptyState() {
        return { members: {}, switches: {}, reports: {}, batches: {}, staffReminders: {}, problems: {} };
    }

    function load() {
        if (loaded) return;
        loaded = true;
        const { value, error } = readJson(file, data => Boolean(data) && typeof data === 'object' && typeof data.members === 'object');
        if (value) state = { ...emptyState(), ...value };
        // Starting afresh gives everybody a new clock, which only gives them longer.
        if (error) console.error('Applications: the saved waiting room state could not be read, starting afresh:', error.message);
    }

    function save() {
        try {
            writeJson(file, state);
            if (saveFailed) console.log('Applications: the waiting room state is being saved again.');
            saveFailed = false;
        } catch (error) {
            console.error('Applications: could not save the waiting room state:', error.message);
            if (!saveFailed) {
                saveFailed = true;
                void alertStaff(null, {
                    kind: 'error',
                    title: '⚠️ Waiting Room State Not Saved',
                    description: 'The bot could not save when it reminded people and when they posted in the waiting room. After a restart they would be reminded again, and a post made before it might not count.',
                    fields: [{ name: 'Error', value: error.message }]
                });
            }
        }
    }

    // Says so once in a while rather than every run.
    async function problem(community, key, options) {
        const id = `${community}:${key}`;
        if (now() - (state.problems[id] || 0) < PROBLEM_REPEAT_MS) return;
        state.problems[id] = now();
        save();
        await alertStaff(community, { kind: 'error', ...options });
    }

    function solved(community, key) {
        const id = `${community}:${key}`;
        if (state.problems[id] === undefined) return;
        delete state.problems[id];
        save();
    }

    function membersOf(guildId) {
        state.members[guildId] ??= {};
        return state.members[guildId];
    }

    // ---- Switches and outages ---------------------------------------------------------

    // Only called with settings the API sent in the last few minutes. Resolves to whether
    // a switch changed.
    function noteSwitches(community, settings) {
        const switches = state.switches[community] ??= {};
        let changed = false;
        // Reopened (or the first look): nobody could apply while closed.
        if (settings.accepting && switches.accepting !== true) {
            switches.resumedAt = now();
            changed = true;
        }
        if (switches.accepting !== settings.accepting) changed = true;
        switches.accepting = settings.accepting;
        if (settings.remindersOn && switches.reminders !== true) {
            switches.remindersOnSince = now();
            changed = true;
        }
        if (settings.kicksOn && switches.kicks !== true) {
            switches.kicksOnSince = now();
            changed = true;
        }
        if (switches.reminders !== settings.remindersOn || switches.kicks !== settings.kicksOn) changed = true;
        switches.reminders = settings.remindersOn;
        switches.kicks = settings.kicksOn;
        return changed;
    }

    // While the settings cannot be read, the website may not be taking applications either.
    function noteOutage(community, settings) {
        const switches = state.switches[community] ??= {};
        if (!settings.recent) {
            if (!switches.pausedSince) {
                switches.pausedSince = now();
                save();
            }
            return;
        }
        if (switches.pausedSince) {
            if (now() - switches.pausedSince > OUTAGE_RESTARTS_CLOCK_MS) switches.resumedAt = now();
            delete switches.pausedSince;
            save();
        }
    }

    // ---- Where each person stands -----------------------------------------------------

    function windowFor(settings) {
        return Math.max(MIN_WARNING_MS, (settings.kickHours - settings.reminderHours) * HOUR_MS);
    }

    // stage: 'waiting' (not time for a reminder), 'remind', 'reminded', 'remove'.
    function standing({ member, entry, person, settings, community }) {
        const switches = state.switches[community] || {};
        const times = [
            member.joinedTimestamp, settings.openedAt, person.last_closed_at, entry.seenAt, entry.postedAt,
            switches.remindersOnSince, switches.resumedAt
        ].map(toMs).filter(Boolean);
        if (times.length === 0) return null;

        const clock = Math.max(...times);
        const remindAt = clock + settings.reminderHours * HOUR_MS;
        const limitAt = clock + settings.kickHours * HOUR_MS;
        const reminded = (entry.remindedAt || 0) >= clock;
        const warnedSince = Math.max(clock, switches.kicksOnSince || Infinity);
        const warned = settings.kicksOn && (entry.warnedAt || 0) >= warnedSince && Boolean(entry.deadlineAt);
        const removeAt = warned ? Math.max(limitAt, entry.deadlineAt) : null;
        const retryLater = entry.removalFailedAt && now() - entry.removalFailedAt < REMOVAL_RETRY_MS;

        let stage = 'waiting';
        if (warned && now() >= removeAt) stage = retryLater ? 'reminded' : 'remove';
        else if (now() >= remindAt && settings.remindersOn && (!reminded || (settings.kicksOn && !warned))) stage = 'remind';
        else if (reminded) stage = 'reminded';
        return { stage, clock, remindAt, limitAt, removeAt, remindedAt: reminded ? entry.remindedAt : null };
    }

    // Everybody in the server not let in yet, as rows for reminders, removals and the
    // report. Null when the member lists or the verified role cannot be trusted.
    async function assess(community, guild, settings, lists) {
        const members = lists.get(guild.id).members;
        const tracked = membersOf(guild.id);
        const humans = [...members.values()].filter(member => !member.user?.bot);

        const waiting = humans.filter(member => !isVerified(member, community) && !isStaff(member, community)
            && !isOwner(member) && !acceptedElsewhere(member.id, guild.id, lists));

        if (humans.length >= 10 && waiting.length > humans.length * MAX_UNVERIFIED_SHARE) {
            await problem(community, 'share', {
                title: '⚠️ Waiting Room Paused',
                description: `${waiting.length} of the ${humans.length} people in ${label(community)} look as if they have not been let in, which is more than half. The verified role is probably wrong, so nobody is reminded or removed until this is fixed.`
            });
            return null;
        }
        solved(community, 'share');

        // Who is tracked follows the full list: gone twice in a row, or let in, and they go.
        const waitingIds = new Set(waiting.map(member => member.id));
        let changed = false;
        for (const [userId, entry] of Object.entries(tracked)) {
            if (waitingIds.has(userId)) {
                if (entry.absent) { delete entry.absent; changed = true; }
                continue;
            }
            if (members.has(userId)) {
                delete tracked[userId];
                changed = true;
                continue;
            }
            entry.absent = (entry.absent || 0) + 1;
            if (entry.absent >= ABSENT_RUNS_TO_FORGET) delete tracked[userId];
            changed = true;
        }
        for (const member of waiting) {
            if (!tracked[member.id]) {
                tracked[member.id] = { seenAt: now() };
                changed = true;
            }
        }
        if (changed) save();

        const people = waiting.length ? await findPeople(waiting.map(member => member.id)) : new Map();
        return waiting.map(member => {
            const row = { member, entry: tracked[member.id], perk: perk(member) };
            if (isDeciding(member.id)) return { ...row, kind: 'deciding' };
            const person = people.get(member.id);
            if (!person) return { ...row, kind: 'unknown' };
            if (person.has_open_application !== false) return { ...row, kind: 'applied' };
            if (acceptedSinceJoining(person, member)) return { ...row, kind: 'accepted' };
            return place({ ...row, person }, settings, community);
        });
    }

    // Where a row stands now, from what is saved about them.
    function place(row, settings, community) {
        const where = standing({ member: row.member, entry: row.entry, person: row.person, settings, community });
        if (!where) return { ...row, kind: 'unknown' };
        return { ...row, kind: 'none', ...where };
    }

    // ---- Posts in the waiting room ------------------------------------------------------

    function isPost(message) {
        return Boolean(message?.guild) && !message.author?.bot && !message.webhookId && !message.system;
    }

    function inRooms(message, rooms) {
        return rooms.includes(message.channelId) || rooms.includes(message.channel?.parentId);
    }

    // Live, from messageCreate. Discord's own "joined" message is a system message, so
    // joining is not a post.
    function handleMessage(message) {
        try {
            if (!isPost(message)) return;
            const community = communities.find(one => guildOf(one) === message.guild.id);
            if (!community) return;
            const settings = settingsFor(community);
            if (!settings || !inRooms(message, roomsFor(community, settings))) return;
            const member = message.member;
            if (!member || isVerified(member, community) || isStaff(member, community)) return;

            load();
            const tracked = membersOf(message.guild.id);
            tracked[member.id] ??= { seenAt: now() };
            tracked[member.id].postedAt = Math.max(tracked[member.id].postedAt || 0, message.createdTimestamp || now());
            save();
        } catch (error) {
            console.error('Applications: could not note a post in the waiting room:', error);
        }
    }

    function handleMemberRemove(member) {
        try {
            load();
            const tracked = state.members[member.guild?.id];
            if (!tracked?.[member.id]) return;
            delete tracked[member.id];
            save();
        } catch (error) {
            console.error('Applications: could not forget someone who left:', error);
        }
    }

    // Posts made while the bot was not listening, from the rooms' messages since `since`
    // and their threads, open or archived since. Resolves to false if that could not all be
    // read: then nobody is removed, since their post might be in it.
    const PAGES_MAX = 20;

    async function postsSince(channel, since, tracked) {
        let before;
        for (let page = 0; page < PAGES_MAX; page++) {
            const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
            let oldest = Infinity;
            for (const message of messages.values()) {
                oldest = Math.min(oldest, message.createdTimestamp || 0);
                if (message.author?.bot || message.webhookId || message.system) continue;
                const entry = tracked[message.author?.id];
                if (entry && (message.createdTimestamp || 0) > (entry.postedAt || 0)) entry.postedAt = message.createdTimestamp;
            }
            if (messages.size < 100 || oldest <= since) return true;
            before = [...messages.values()].reduce((a, b) => ((a.createdTimestamp || 0) <= (b.createdTimestamp || 0) ? a : b)).id;
        }
        return false;
    }

    async function catchUpPosts(community, guild, settings, since = 0) {
        const tracked = membersOf(guild.id);
        const rooms = roomsFor(community, settings);
        const before = JSON.stringify(tracked);
        let complete = true;

        const channels = [];
        for (const id of rooms) {
            try {
                const channel = await guild.channels.fetch(id);
                if (!channel) continue;
                channels.push(channel);
                for (const type of ['public', 'private']) {
                    const archived = await channel.threads?.fetchArchived?.({ type, fetchAll: true });
                    for (const thread of archived?.threads?.values() || []) {
                        if ((thread.archiveTimestamp || Infinity) >= since) channels.push(thread);
                    }
                }
            } catch (error) {
                console.warn(`Applications: could not read waiting room channel ${id} or its threads: ${error.message}`);
                complete = false;
            }
        }
        try {
            const active = await guild.channels.fetchActiveThreads();
            for (const thread of active.threads.values()) {
                if (rooms.includes(thread.parentId)) channels.push(thread);
            }
        } catch (error) {
            console.warn(`Applications: could not list the waiting room's threads: ${error.message}`);
            complete = false;
        }

        for (const channel of channels) {
            try {
                if (!await postsSince(channel, since, tracked)) {
                    console.warn(`Applications: ${channel.id} has too many messages to read back to the earliest warning.`);
                    complete = false;
                }
            } catch (error) {
                console.warn(`Applications: could not read the messages in ${channel.id}: ${error.message}`);
                complete = false;
            }
        }
        if (JSON.stringify(tracked) !== before) save();
        return complete;
    }

    // ---- Reminders --------------------------------------------------------------------

    function reminderText({ community, settings, who, deadline }) {
        const room = `<#${settings.waitingRoomChannelId || settings.applyChannelId}>`;
        // The channel post is in the waiting room itself, so it says "here"; a DM names it.
        const lines = [
            `⏰ ${who ? `${who}: you have` : 'You have'} not applied to ${label(community)} yet. Apply here: ${settings.applyUrl}`,
            '',
            'Already applied? Check that you signed in with the Discord account you are using here.',
            `Were you referred by a member? Say so ${who ? 'here' : `in ${room}`} and staff can let you in.`
        ];
        if (deadline) {
            lines.push(`If you have not applied by <t:${unix(deadline)}:f> (<t:${unix(deadline)}:R>), you will be removed from the server. You can rejoin once you have applied.`);
        }
        return lines.join('\n');
    }

    // Groups of people whose message fits.
    function chunks(rows, community, settings, deadline) {
        const groups = [];
        let group = [];
        for (const row of rows) {
            const next = [...group, row];
            const text = reminderText({ community, settings, who: next.map(one => `<@${one.member.id}>`).join(' '), deadline });
            if (group.length && (next.length > MENTIONS_PER_MESSAGE || text.length > MESSAGE_MAX)) {
                groups.push(group);
                group = [row];
            } else {
                group = next;
            }
        }
        if (group.length) groups.push(group);
        return groups;
    }

    async function remind(community, guild, settings, rows) {
        const due = rows.filter(row => row.kind === 'none' && row.stage === 'remind')
            .sort((a, b) => a.remindAt - b.remindAt)
            .slice(0, MAX_REMINDERS_PER_RUN);
        if (!due.length || !settings.applyChannelId || !settings.applyUrl) return 0;
        if (now() - (channelFailedAt.get(community) || 0) < CHANNEL_RETRY_MS) return 0;

        const deadline = settings.kicksOn ? now() + windowFor(settings) : null;
        let channel;
        try {
            channel = await guild.channels.fetch(settings.applyChannelId);
        } catch (error) {
            channel = null;
            console.warn(`Applications: could not find the apply channel: ${error.message}`);
        }

        const told = [];
        for (const group of channel ? chunks(due, community, settings, deadline) : []) {
            const ids = group.map(row => row.member.id);
            try {
                await channel.send({
                    content: reminderText({ community, settings, who: ids.map(id => `<@${id}>`).join(' '), deadline }),
                    allowedMentions: { parse: [], users: ids },
                    flags: MessageFlags.SuppressEmbeds
                });
            } catch (error) {
                console.warn(`Applications: the apply channel refused a reminder: ${error.message}`);
                channel = null;
                break;
            }
            // Only a reminder people can see counts. The DM is a courtesy.
            const at = now();
            for (const row of group) {
                row.entry.remindedAt = at;
                if (deadline) {
                    row.entry.warnedAt = at;
                    row.entry.deadlineAt = deadline;
                }
                told.push(row);
            }
        }
        if (told.length) save();

        if (told.length < due.length) {
            channelFailedAt.set(community, now());
            await problem(community, 'reminder-channel', {
                title: '⚠️ Waiting Room Reminders Not Posted',
                description: `The bot could not post reminders in <#${settings.applyChannelId}>, so ${due.length - told.length} ${due.length - told.length === 1 ? 'person was' : 'people were'} not reminded, and nobody is removed without one. It needs to see the channel and send messages there, and AutoMod must let it mention up to ${MENTIONS_PER_MESSAGE} people.`
            });
        } else {
            solved(community, 'reminder-channel');
        }

        for (const row of told) {
            await within(row.member.send({
                content: reminderText({ community, settings, who: null, deadline }),
                allowedMentions: { parse: [] },
                flags: MessageFlags.SuppressEmbeds
            }).catch(error => console.log(`Applications: could not DM ${row.member.id} a reminder: ${error.message}`)), DM_WAIT_MS);
        }
        return told.length;
    }

    // ---- Removals ---------------------------------------------------------------------

    async function fetchMember(guild, userId) {
        try {
            return { member: await guild.members.fetch({ user: userId, force: true }) };
        } catch (error) {
            if (error?.code === UNKNOWN_MEMBER) return { gone: true };
            return { error };
        }
    }

    // Everything checked again, for one person, under their lock. Resolves to
    // { outcome: 'removed' | 'skipped' | 'failed', why, told }.
    async function removeOne(community, userId) {
        if (locks.has(userId)) return { outcome: 'skipped', why: 'already being handled' };
        locks.add(userId);
        try {
            const settings = settingsFor(community);
            if (!settings?.recent || !settings.accepting || !settings.kicksOn) return { outcome: 'skipped', why: 'removals are off' };
            const guild = await getGuild(guildOf(community));
            if (!guild) return { outcome: 'skipped', why: 'the server could not be reached' };
            if (roleProblem(guild, community)) return { outcome: 'skipped', why: 'the verified role cannot be trusted' };

            const found = await fetchMember(guild, userId);
            if (found.gone) {
                delete membersOf(guild.id)[userId];
                save();
                return { outcome: 'skipped', why: 'they left' };
            }
            if (found.error) return { outcome: 'skipped', why: `Discord did not say whether they are here: ${found.error.message}` };
            const member = found.member;
            const entry = membersOf(guild.id)[userId];
            if (!entry) return { outcome: 'skipped', why: 'nothing is known about them' };
            const letIn = () => member.user?.bot || isOwner(member) || isVerified(member, community)
                || isStaff(member, community) || isDeciding(userId);
            if (letIn()) return { outcome: 'skipped', why: 'they are let in, staff, or being decided on' };

            // The API's answer, and their time, both from now. Asked twice: once before the
            // DM, and again after it, right before the kick.
            const stillDue = async () => {
                const latest = settingsFor(community);
                if (!latest?.recent || !latest.accepting || !latest.kicksOn) return 'removals are off';
                if (letIn()) return 'they are let in, staff, or being decided on';
                const person = (await findPeople([userId])).get(userId);
                if (!person) return 'the website did not answer';
                if (person.has_open_application !== false) return 'they have applied';
                if (acceptedSinceJoining(person, member)) return 'they were accepted';
                if (letIn()) return 'they are let in, staff, or being decided on';
                const where = standing({ member, entry, person, settings: latest, community });
                if (where?.stage !== 'remove') return 'their time is not up';
                return null;
            };

            const notYet = await stillDue();
            if (notYet) return { outcome: 'skipped', why: notYet };

            const elsewhere = await checkElsewhere(userId, guild.id);
            if (elsewhere !== 'clear') {
                return { outcome: 'skipped', why: elsewhere === 'accepted' ? 'they are let in elsewhere' : 'another server could not be checked' };
            }

            if (!member.kickable) {
                entry.removalFailedAt = now();
                save();
                return { outcome: 'failed', why: 'the bot is not allowed to remove them (its role is too low, or it lacks Kick Members)' };
            }

            // Told while they still share a server with the bot. Once only, however many
            // tries the removal takes.
            let told = entry.removalToldAt ? 'earlier' : false;
            if (!entry.removalToldAt) {
                told = await within(member.send({
                    content: `You are being removed from ${label(community)} because you have not applied in time.\n\nYou are welcome back: apply here first, and the page gives you the link to join. ${settings.applyUrl}`,
                    allowedMentions: { parse: [] },
                    flags: MessageFlags.SuppressEmbeds
                }).then(() => true, () => false), DM_WAIT_MS);
                if (told) {
                    entry.removalToldAt = now();
                    save();
                }
            }

            // Things can change while the DM goes out.
            const changed = await stillDue();
            if (changed) return { outcome: 'skipped', why: `${changed}, just before` };

            try {
                await removeFromServer(member, `No application within ${settings.kickHours} hours (waiting room)`);
            } catch (error) {
                entry.removalFailedAt = now();
                save();
                return { outcome: 'failed', why: error.message, told };
            }
            delete membersOf(guild.id)[userId];
            save();
            return { outcome: 'removed', told, entry };
        } catch (error) {
            console.error(`Applications: could not handle removing ${userId}:`, error);
            return { outcome: 'skipped', why: error.message };
        } finally {
            locks.delete(userId);
        }
    }

    async function removeMany(community, guild, settings, userIds, byStaffId = null) {
        const results = [];
        if (!userIds.length) return results;
        const tracked = membersOf(guild.id);
        const since = Math.min(...userIds.map(userId => tracked[userId]?.warnedAt || 0));
        if (!await catchUpPosts(community, guild, settings, since)) {
            await problem(community, 'rooms', {
                title: '⚠️ Waiting Room Removals Paused',
                description: 'The bot could not read every waiting room channel, so it cannot tell whether people due for removal posted there. Nobody is removed until it can. It needs to see those channels and read their history.'
            });
            return userIds.map(userId => ({ userId, outcome: 'skipped', why: 'the waiting room could not be read' }));
        }
        solved(community, 'rooms');

        for (const userId of userIds) {
            results.push({ userId, ...await removeOne(community, userId) });
        }

        const removed = results.filter(one => one.outcome === 'removed');
        const failed = results.filter(one => one.outcome === 'failed');
        const dm = told => (told === 'earlier' ? 'Told by DM on an earlier try.' : told ? 'Told by DM.' : 'Their DMs are closed.');
        if (removed.length) {
            const items = removed.map(one => `<@${one.userId}>, warned ${one.entry?.warnedAt ? when(one.entry.warnedAt) : 'earlier'}. ${dm(one.told)}`);
            await alertStaff(community, {
                kind: 'denied',
                title: '👋 Removed From the Waiting Room',
                description: listed(`${removed.length === 1 ? 'This person' : `These ${removed.length} people`} had not applied within ${settings.kickHours} hours, and had been warned at least ${MIN_WARNING_MS / HOUR_MS} hours before. They can rejoin.${byStaffId ? ` Staff approval: <@${byStaffId}>.` : ''}`, items),
                ...(items.length > LIST_IN_MESSAGE ? { files: [textFile(`waiting-room-removed-${community}.txt`, removed.map(one => `${one.userId}: ${dm(one.told)}`))] } : {})
            });
        }
        if (failed.length) {
            const items = failed.map(one => `<@${one.userId}>: ${one.why}`);
            await alertStaff(community, {
                kind: 'error',
                title: '⚠️ Could Not Remove From the Waiting Room',
                description: listed(`The bot tries again in ${REMOVAL_RETRY_MS / HOUR_MS} hours.`, items),
                ...(items.length > LIST_IN_MESSAGE ? { files: [textFile(`waiting-room-not-removed-${community}.txt`, failed.map(one => `${one.userId}: ${one.why}`))] } : {})
            });
        }
        return results;
    }

    // A message lists the first few; the rest are in an attached file.
    const LIST_IN_MESSAGE = 20;

    function listed(intro, items) {
        const shown = items.slice(0, LIST_IN_MESSAGE).map(item => `• ${item}`);
        if (items.length > LIST_IN_MESSAGE) shown.push(`…and ${items.length - LIST_IN_MESSAGE} more, in the attached list.`);
        return [intro, ...shown].join('\n');
    }

    function textFile(name, rows) {
        return { attachment: Buffer.from(`${rows.join('\n')}\n`), name };
    }

    function listFile(name, rows) {
        return [textFile(name, rows.map(row => `${row.member.user?.username || 'unknown'} (${row.member.id})`))];
    }

    // More than the cap: nobody is removed until staff look at the list and press the button.
    async function holdRemovals(community, due) {
        const ids = due.map(row => row.member.id);
        const live = state.batches[community];
        const isLive = live && now() - live.at < BATCH_LIVES_MS;
        if (isLive && (now() - live.at < BATCH_REALERT_MS || ids.every(id => live.ids.includes(id)))) return;

        const batch = { id: String(now()), ids, at: now() };
        const message = await postWithButton(community, {
            title: '🛑 Waiting Room Removals Held',
            description: `${ids.length} ${ids.length === 1 ? 'person is' : 'people are'} due to be removed for not applying. More than the ${MAX_REMOVALS_PER_RUN} the bot removes by itself at once were due, so nobody is removed until a staff member checks the list (attached) and presses the button. Each is checked again first. Any earlier list of this kind is out of date. To stop removals instead, turn them off in admin.`,
            files: listFile(`waiting-room-held-${community}.txt`, due),
            button: { customId: `waitingroom:remove:${community}:${batch.id}`, label: `Remove these ${ids.length}` }
        });
        if (!message) return;
        state.batches[community] = batch;
        save();
    }

    // Resolves to the ids of those removed. Once removals are held, they stay held until a
    // staff member presses the button, however many are due by then.
    async function removeDue(community, guild, settings, rows) {
        const due = rows.filter(row => row.kind === 'none' && row.stage === 'remove');
        if (!due.length) {
            // Nobody left to hold.
            if (state.batches[community]) {
                delete state.batches[community];
                save();
            }
            return new Set();
        }
        if (due.length > MAX_REMOVALS_PER_RUN || state.batches[community]) {
            await holdRemovals(community, due);
            return new Set();
        }
        const results = await removeMany(community, guild, settings, due.map(row => row.member.id));
        return new Set(results.filter(one => one.outcome === 'removed').map(one => one.userId));
    }

    async function handleComponent(interaction) {
        const match = BUTTON.exec(interaction.customId || '');
        if (!match) return;
        const [, community, batchId] = match;
        const reply = content => interaction.reply({ content, flags: 64, allowedMentions: { parse: [] } });
        load();

        if (!communities.includes(community) || interaction.guildId !== guildOf(community)) return reply('❌ This button belongs to another server.');
        if (!interaction.member || !isStaff(interaction.member, community)) return reply('❌ Only staff can do this.');
        const batch = state.batches[community];
        if (!batch || batch.id !== batchId || now() - batch.at >= BATCH_LIVES_MS) {
            return reply('ℹ️ This list is out of date. A newer one is posted if people are still due.');
        }
        if (busyBatches.has(community)) return reply('ℹ️ These removals are already under way.');

        busyBatches.add(community);
        try {
            await interaction.deferReply({ flags: 64 });
            const settings = settingsFor(community);
            const guild = await getGuild(guildOf(community));
            if (!settings?.recent || !settings.accepting || !settings.kicksOn || !guild) {
                return interaction.editReply({ content: 'ℹ️ Removals are off now, or the settings cannot be read, so nobody was removed.', allowedMentions: { parse: [] } });
            }
            const results = await removeMany(community, guild, settings, batch.ids, interaction.user.id);
            if (state.batches[community]?.id === batchId) {
                delete state.batches[community];
                save();
            }
            await interaction.message?.edit({ components: [] }).catch(() => null);
            const count = outcome => results.filter(one => one.outcome === outcome).length;
            return interaction.editReply({
                content: `Removed ${count('removed')}. Skipped ${count('skipped')} whose situation changed${count('failed') ? `, and could not remove ${count('failed')}` : ''}.`,
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            console.error('Applications: the waiting room button failed:', error);
            return interaction.editReply?.({ content: '❌ Something went wrong. Check the staff log for who was removed.' }).catch(() => null);
        } finally {
            busyBatches.delete(community);
        }
    }

    // ---- The daily report ---------------------------------------------------------------

    // Discord allows 1024 characters a field and 6000 an embed, so each list is kept short.
    const FIELD_BUDGET = 850;

    function lines(rows, describe) {
        const shown = [];
        let length = 0;
        for (const row of rows) {
            const line = `<@${row.member.id}> ${describe(row)}`;
            if (length + line.length + 1 > FIELD_BUDGET) break;
            shown.push(line);
            length += line.length + 1;
        }
        if (shown.length < rows.length) shown.push(`…and ${rows.length - shown.length} more, in the attached list.`);
        return shown.join('\n') || 'Nobody.';
    }

    async function report(community, settings, rows) {
        const none = rows.filter(row => row.kind === 'none' && !row.perk);
        const perks = rows.filter(row => row.kind === 'none' && row.perk);
        const over = none.filter(row => now() >= row.limitAt);
        const reminded = none.filter(row => now() < row.limitAt && row.remindedAt);
        const notYet = none.filter(row => now() < row.limitAt && !row.remindedAt);
        const count = kind => rows.filter(row => row.kind === kind).length;

        const mode = !settings.remindersOn
            ? 'Reminders and removals are off, so this only shows what would happen.'
            : settings.kicksOn
                ? 'Reminders and removals are on.'
                : 'Reminders are on and removals are off, so nobody is removed.';
        const overText = row => (settings.kicksOn
            ? (row.removeAt ? `, removal ${when(row.removeAt)}` : ', to be warned first')
            : `, over the limit since ${when(row.limitAt)}`);

        const full = [
            `Waiting room report for ${label(community)}, ${iso(now())}`,
            mode,
            '',
            ...[['Over the time limit', over], ['Reminded', reminded], ['Not reminded yet', notYet], ['Subscribers and boosters', perks],
                ['Accepted but missing the verified role', rows.filter(row => row.kind === 'accepted')]]
                .flatMap(([title, group]) => [`${title} (${group.length}):`, ...group.map(row =>
                    `  ${row.member.user?.username || 'unknown'} (${row.member.id})${row.perk ? ` [${row.perk}]` : ''}, joined ${iso(toMs(row.member.joinedTimestamp))}${row.limitAt ? `, time limit ${iso(row.limitAt)}` : ''}${row.remindedAt ? `, reminded ${iso(row.remindedAt)}` : ''}`), ''])
        ].join('\n');

        return alertStaff(community, {
            kind: 'info',
            title: '📋 Waiting Room Report',
            description: `${mode} People without the verified role, by where they stand. Times count from the latest of joining, applications opening, their last application closing, losing the role and posting in the waiting room.`,
            fields: [
                { name: `Over the time limit (${over.length})`, value: lines(over, overText) },
                { name: `Reminded (${reminded.length})`, value: lines(reminded, row => `${when(row.remindedAt)}${row.removeAt ? `, removal ${when(row.removeAt)}` : ''}`) },
                { name: `Not reminded yet (${notYet.length})`, value: lines(notYet, row => `joined ${when(toMs(row.member.joinedTimestamp) || row.clock)}, ${settings.remindersOn ? 'reminder' : 'would be reminded'} ${when(row.remindAt)}`) },
                { name: `Subscribers and boosters without an application (${perks.length})`, value: lines(perks, row => `(${row.perk}), time limit ${when(row.limitAt)}${settings.kicksOn ? ', removed like anyone else' : ''}`) },
                ...(count('accepted') ? [{ name: `Accepted but missing the verified role (${count('accepted')})`, value: lines(rows.filter(row => row.kind === 'accepted'), () => 'was approved or let in: give them the role with /verify') }] : []),
                { name: 'With an application', value: String(count('applied')), inline: true },
                { name: 'Not known (the website did not answer)', value: String(count('unknown')), inline: true }
            ],
            files: [{ attachment: Buffer.from(full), name: `waiting-room-${community}.txt` }],
            footer: 'Removals happen at the time limit, and at least 16 hours after a reminder that warned about them.'
        });
    }

    // ---- Staff reminders for undecided applications -------------------------------------

    async function remindStaff(community, guild, settings, members) {
        if (!settings.forumChannelId) return;
        const listed = await listApplications(community);
        if (listed.outcome !== 'ok') return;

        const open = listed.applications.filter(one => one.open);
        const keys = new Set(open.map(one => `${community}:${one.id}`));
        let changed = false;
        for (const key of Object.keys(state.staffReminders)) {
            if (key.startsWith(`${community}:`) && !keys.has(key)) {
                delete state.staffReminders[key];
                changed = true;
            }
        }

        const waitMs = settings.staffReminderHours * HOUR_MS;
        const due = open.filter(one => {
            const posted = toMs(one.posted_at);
            const last = state.staffReminders[`${community}:${one.id}`] || 0;
            return !one.stale && one.status !== 'needs_info' && one.thread_id && !one.post_removed_at && posted
                && members.has(one.discord_id) && now() - posted >= waitMs && now() - last >= STAFF_REMINDER_REPEAT_MS;
        });

        // Those reminded longest ago first, so every one is named in turn.
        due.sort((a, b) => (state.staffReminders[`${community}:${a.id}`] || 0) - (state.staffReminders[`${community}:${b.id}`] || 0));
        const named = due.slice(0, 25);
        if (named.length) {
            const shown = named.map(one =>
                `• <@${one.discord_id}>, #${one.id}, posted ${when(toMs(one.posted_at))}: https://discord.com/channels/${guild.id}/${one.thread_id}`);
            if (due.length > named.length) shown.push(`…and ${due.length - named.length} more, named in the next reminder.`);
            const posted = await alertStaff(community, {
                kind: 'warning',
                title: '⏳ Applications Waiting for a Decision',
                description: `These applicants are in the waiting room, and their applications have waited at least ${settings.staffReminderHours} hours.\n${shown.join('\n')}`,
                footer: 'Repeated daily until each is decided.'
            });
            if (posted) {
                for (const one of named) state.staffReminders[`${community}:${one.id}`] = now();
                changed = true;
            }
        }
        if (changed) save();
    }

    // ---- Running ------------------------------------------------------------------------

    async function runCommunity(community) {
        const settings = settingsFor(community);
        if (!settings) return;
        noteOutage(community, settings);

        const guild = await getGuild(guildOf(community));
        if (!guild) return;
        const { lists, own, failed } = await memberLists(guild.id);

        if (own) await remindStaff(community, guild, settings, own);

        // Paused, keeping everything, while the switches cannot be trusted. While closed,
        // the switches read as off, so reopening restarts every clock and voids warnings.
        if (!settings.recent) return;
        const switched = noteSwitches(community, settings);
        if (switched) save();
        if (!settings.accepting) return;

        if (!lists) {
            await problem(community, 'lists', {
                title: '⚠️ Waiting Room Paused',
                description: `Nobody is reminded or removed in ${label(community)}, because the member list of ${failed || 'a server'} could not be read in full. People let in there would otherwise look as if they had not applied.`
            });
            return;
        }
        solved(community, 'lists');

        const why = roleProblem(guild, community);
        if (why) {
            await problem(community, 'role', {
                title: '⚠️ Waiting Room Paused',
                description: `Nobody is reminded or removed in ${label(community)}, because ${why}.`
            });
            return;
        }
        solved(community, 'role');

        const rows = await assess(community, guild, settings, lists);
        if (!rows) return;

        await remind(community, guild, settings, rows);
        const removed = await removeDue(community, guild, settings, rows);

        if (switched || now() - (state.reports[community] || 0) >= REPORT_EVERY_MS) {
            const fresh = rows.filter(row => !removed.has(row.member.id))
                .map(row => (row.kind === 'none' ? place(row, settings, community) : row));
            if (await report(community, settings, fresh)) {
                state.reports[community] = now();
                save();
            }
        }
    }

    async function run() {
        if (running) return;
        running = true;
        try {
            load();
            for (const community of communities) {
                try {
                    await runCommunity(community);
                } catch (error) {
                    console.error(`Applications: the waiting room run for ${community} failed:`, error);
                }
            }
        } finally {
            running = false;
        }
    }

    function start() {
        load();
        firstTimer = setTimeout(() => void run(), FIRST_RUN_AFTER_MS);
        firstTimer.unref?.();
        timer = setInterval(() => void run(), RUN_EVERY_MS);
        timer.unref?.();
    }

    function stop() {
        clearTimeout(firstTimer);
        clearInterval(timer);
    }

    return { start, stop, run, handleMessage, handleMemberRemove, handleComponent };
}

module.exports = {
    createWaitingRoom,
    isWaitingRoomComponent: isComponent,
    MAX_REMOVALS_PER_RUN,
    MAX_REMINDERS_PER_RUN,
    MIN_WARNING_MS
};
