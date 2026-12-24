// ---------------------------------------------------------------------------
// Ghost history scan: who has ever posted since joining
// ---------------------------------------------------------------------------
//
// Seeding only reads back 30 days and keeps the latest timestamp, so it cannot say how
// many messages someone has posted. This reads both main servers back to the earliest join
// date among members who have not yet shown enough to rule the Ghost label out.
//
// Being wrong here could put someone who did engage on a /purge list, so anything that was
// not read leaves the scan "incomplete", and nobody is a Ghost until both servers are
// "complete". It counts messages and moves "last active" forward: no role or member is
// changed from this file.

const { AttachmentBuilder, SnowflakeUtil } = require('discord.js');
const {
    LOG_COLORS,
    GHOST_ROLES_ENABLED,
    GHOST_THRESHOLD_DAYS,
    GHOST_MAX_MESSAGES,
    GHOST_CATCH_UP_MARGIN_MS,
    GHOST_MIN_MEMBER_RATIO,
    SEED_PAGE_DELAY_MS,
    SEED_CHANNEL_DELAY_MS,
    SEED_MAX_MESSAGES_PER_CHANNEL,
    SEED_PROGRESS_EVERY_MS
} = require('../config');
const { sendStaffLog, errorField } = require('../staff-log');
const { resolveGuild, fetchAllMembers, fetchMembersWithRatio, sleep, guildLabel } = require('../utils');
const activity = require('./index');
const { collectScannableChannels, formatDuration } = require('./seeding');

const UNKNOWN_CHANNEL = 10003;

let scanRunning = false;

// Set when another gap is noted while a pass is running, so that pass cannot declare
// itself complete without going back for it.
let rerunRequested = false;

async function runGhostScan() {
    if (!activity.ghostConfigured()) return;

    if (scanRunning) {
        rerunRequested = true;
        return;
    }

    scanRunning = true;
    let firstCompletion = false;

    try {
        do {
            rerunRequested = false;

            for (const guildId of activity.configuredActivityGuildIds()) {
                try {
                    if (await scanGuild(guildId)) firstCompletion = true;
                } catch (error) {
                    console.error(`Ghost scan failed for guild ${guildId}:`, error);
                    activity.guildState(guildId).ghostScan.status = 'incomplete';
                    activity.markStateDirty();

                    await sendStaffLog(guildId, {
                        color: LOG_COLORS.error,
                        title: '⚠️ Ghost Scan Failed',
                        description: `The Ghost history scan for ${guildLabel(guildId)} stopped early. Nobody is labeled Ghost until it completes.`,
                        fields: [errorField(error)],
                        footer: 'It carries on before the next daily sweep, or on a restart.'
                    });
                }
            }
        } while (rerunRequested);
    } finally {
        scanRunning = false;
        activity.flushActivityState(true);
    }

    if (firstCompletion && !GHOST_ROLES_ENABLED && activity.ghostScanComplete()) {
        for (const guildId of activity.configuredActivityGuildIds()) {
            await reportGhostRehearsal(guildId);
        }
    }
}

// Before each daily sweep, so one failed request does not hold the label off until
// somebody restarts the bot.
async function retryIncompleteGhostScan() {
    if (!activity.ghostConfigured() || scanRunning) return;

    const incomplete = activity.configuredActivityGuildIds()
        .some(guildId => activity.guildState(guildId).ghostScan.status === 'incomplete');

    if (incomplete) await runGhostScan();
}

// Resolves to true when this server's history was read to the end for the first time.
async function scanGuild(guildId) {
    const scan = activity.guildState(guildId).ghostScan;
    if (scan.status === 'complete') return false;

    const guild = await resolveGuild(guildId);
    if (!guild) throw new Error('The server could not be reached.');

    const fetched = await fetchMembersWithRatio(guild, GHOST_MIN_MEMBER_RATIO);
    if (fetched.error) throw fetched.error;
    if (!fetched.ok) throw new Error(`Only ${fetched.fetched} of ${fetched.expected} members were returned, so some could be missed.`);

    const passStartedAt = Date.now();
    const firstTime = !scan.completedAt;
    // A clean catch-up after a restart is routine; anything else is worth a post.
    const quiet = scan.status === 'catching-up';

    if (!scan.startedAt) scan.startedAt = passStartedAt;
    if (!quiet) scan.status = 'running';
    activity.markStateDirty();
    activity.flushActivityState(true);

    const collected = await collectScannableChannels(guild, { maxThreadPages: Infinity });
    const channels = collected.scannable.filter(channel => !activity.isIgnoredChannel(channel));
    const failed = [...collected.failures];

    // A channel that cannot be read now has to be read in full if that ever changes, since
    // nothing posted in it meanwhile was seen.
    const unread = new Set([
        ...collected.skipped.map(channel => channel.id),
        ...collected.scannable.filter(channel => activity.isIgnoredChannel(channel)).map(channel => channel.id)
    ]);
    const done = new Set(scan.completedChannels.filter(id => !unread.has(id)));
    scan.completedChannels = [...done];

    // Deleted channels cannot be finished, and have nothing left to read.
    if (collected.failures.length === 0) {
        const present = new Set(channels.map(channel => channel.id));
        for (const id of Object.keys(scan.cappedChannels)) {
            if (!present.has(id)) delete scan.cappedChannels[id];
        }
    }

    const unresolved = new Map();
    for (const member of fetched.members.values()) {
        if (!member.user?.bot && member.joinedTimestamp) unresolved.set(member.id, member.joinedTimestamp);
    }

    // The earliest join date among members still in question, or null when there are none.
    const earliestJoin = () => {
        let earliest = Infinity;

        for (const [userId, joinedAt] of unresolved) {
            if (activity.memberEngagement(userId).engaged) unresolved.delete(userId);
            else earliest = Math.min(earliest, joinedAt);
        }

        return unresolved.size > 0 ? earliest : null;
    };

    const gapStart = scan.catchUpFrom ? scan.catchUpFrom - GHOST_CATCH_UP_MARGIN_MS : null;
    // All of it, even when nobody is in question: it also brings "last active" up to date.
    const sinceGap = () => gapStart;

    if (!quiet) {
        await sendStaffLog(guildId, {
            color: LOG_COLORS.activity,
            title: '👻 Ghost Scan Started',
            description: `Reading message history in ${guildLabel(guildId)} back to when current members joined. This can take a while on a server with a long history.`,
            fields: [
                { name: 'Channels', value: `${channels.length}`, inline: true },
                { name: 'Already Read', value: `${channels.filter(channel => done.has(channel.id)).length}`, inline: true },
                { name: 'Members In Question', value: `${earliestJoin() === null ? 0 : unresolved.size}`, inline: true }
            ],
            footer: 'Ghost scan'
        });
    }

    let messagesRead = 0;
    let channelsHandled = 0;
    let lastProgressAt = Date.now();

    for (const channel of channels) {
        const name = channel.name || channel.id;
        let requested = false;

        try {
            const resumeFrom = scan.cappedChannels[channel.id]?.before;

            // Every channel, since a full read stops early once nobody is in question.
            if (gapStart !== null) {
                const gap = await readBack(guild, channel, sinceGap);
                messagesRead += gap.messagesRead;
                requested = gap.messagesRead > 0;
                if (gap.stoppedAt) throw new Error('Too many messages since the last heartbeat');
            }

            if (!done.has(channel.id)) {
                const history = await readBack(guild, channel, earliestJoin, resumeFrom);
                messagesRead += history.messagesRead;
                requested = requested || history.messagesRead > 0;

                if (history.stoppedAt) {
                    scan.cappedChannels[channel.id] = { name, before: history.stoppedAt };
                } else {
                    delete scan.cappedChannels[channel.id];
                    done.add(channel.id);
                    scan.completedChannels.push(channel.id);
                }

                // Checkpoint per channel so a restart never redoes finished work.
                activity.markStateDirty();
                activity.flushActivityState(true);
            }
        } catch (error) {
            // Deleted while the scan was running, along with everything in it.
            if (error.code !== UNKNOWN_CHANNEL) {
                console.error(`Ghost scan: could not read #${name}:`, error.message);
                failed.push({ id: channel.id, name: `#${name}`, error: error.message });
            }
            requested = true;
        }

        channelsHandled++;

        if (!quiet && Date.now() - lastProgressAt >= SEED_PROGRESS_EVERY_MS) {
            lastProgressAt = Date.now();

            await sendStaffLog(guildId, {
                color: LOG_COLORS.activity,
                title: '👻 Ghost Scan Progress',
                fields: [
                    { name: 'Channels', value: `${channelsHandled} / ${channels.length}`, inline: true },
                    { name: 'Messages Read', value: `${messagesRead}`, inline: true },
                    { name: 'Members In Question', value: `${unresolved.size}`, inline: true }
                ],
                footer: 'Ghost scan'
            });
        }

        if (requested) await sleep(SEED_CHANNEL_DELAY_MS);
    }

    // Another gap opened during this pass. Leave the status alone: the next pass covers it.
    if (rerunRequested) return false;

    const capped = Object.values(scan.cappedChannels).map(channel => `#${channel.name}`);
    const complete = failed.length === 0 && capped.length === 0;

    scan.failedChannels = failed;
    scan.skippedChannels = collected.skipped.map(channel => channel.label);
    scan.status = complete ? 'complete' : 'incomplete';

    if (complete) {
        scan.catchUpFrom = 0;
        if (firstTime) scan.completedAt = Date.now();
    }

    activity.markStateDirty();
    activity.flushActivityState(true);

    console.log(`Ghost scan ${scan.status} for ${guild.name}: ${messagesRead} message(s) read, ${failed.length} failure(s)`);

    if (!quiet || !complete) {
        await reportScan(guildId, { complete, capped, failed, messagesRead, channelCount: channels.length, elapsedMs: Date.now() - passStartedAt });
    }

    return complete && firstTime;
}

// Reads one channel newest to oldest until `stopAt()` is passed. That is worked out again
// for each page, since it moves forward as members are ruled out. Returns stoppedAt, the
// oldest message ID read, only when the per-channel cap cut it short.
async function readBack(guild, channel, stopAt, before) {
    let messagesRead = 0;

    while (true) {
        const floor = stopAt();
        if (floor === null) break;

        // Nothing has been posted here since then, so there is no need to ask.
        if (!before && channel.lastMessageId && SnowflakeUtil.timestampFrom(channel.lastMessageId) < floor) break;

        const page = await channel.messages.fetch({ limit: 100, cache: false, ...(before ? { before } : {}) });
        if (page.size === 0) break;

        let oldest = null;

        for (const message of page.values()) {
            messagesRead++;
            if (!oldest || message.createdTimestamp < oldest.createdTimestamp) oldest = message;

            if (!activity.isMemberMessage(message)) continue;

            // Only from this stay: someone who left and came back starts again.
            const joinedAt = guild.members.cache.get(message.author.id)?.joinedTimestamp;
            if (!joinedAt || message.createdTimestamp < joinedAt) continue;

            activity.markActive(guild.id, message.author.id, message.createdTimestamp, 'message');
            activity.recordMessage(guild.id, message.author.id, message.id);
        }

        before = oldest.id;

        if (oldest.createdTimestamp < floor || page.size < 100) break;
        if (messagesRead >= SEED_MAX_MESSAGES_PER_CHANNEL) return { messagesRead, stoppedAt: before };

        await sleep(SEED_PAGE_DELAY_MS);
    }

    return { messagesRead, stoppedAt: null };
}

// A long list belongs in an attachment, not a truncated embed field.
function listField(name, lines, files, filename) {
    const text = lines.join('\n') || 'None';
    if (text.length <= 1000) return { name, value: text };

    files.push(new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: filename }));
    return { name, value: `${lines.length} entries, see the attached list.` };
}

async function reportScan(guildId, { complete, capped, failed, messagesRead, channelCount, elapsedMs }) {
    const { recordingStartedAt, skippedChannels } = activity.guildState(guildId).ghostScan;
    const files = [];

    await sendStaffLog(guildId, {
        color: complete ? LOG_COLORS.activityPromote : LOG_COLORS.error,
        title: complete ? '✅ Ghost Scan Complete' : '⚠️ Ghost Scan Incomplete',
        description: complete
            ? `Message history for ${guildLabel(guildId)} has been read. The Ghost label needs this in both servers.`
            : `Some message history in ${guildLabel(guildId)} was not read, so nobody is labeled Ghost in either server. It carries on before the next daily sweep, or on a restart.`,
        fields: [
            { name: 'Channels', value: `${channelCount}`, inline: true },
            { name: 'Messages Read', value: `${messagesRead}`, inline: true },
            { name: 'Elapsed', value: formatDuration(elapsedMs), inline: true },
            ...(failed.length > 0 ? [listField('Could Not Read', failed.map(f => `${f.name}: ${f.error}`), files, `ghost-scan-failed-${guildId}.txt`)] : []),
            ...(capped.length > 0 ? [listField(`Stopped At ${SEED_MAX_MESSAGES_PER_CHANNEL} Messages`, capped, files, `ghost-scan-capped-${guildId}.txt`)] : []),
            listField('Skipped (No Access)', skippedChannels, files, `ghost-scan-skipped-${guildId}.txt`),
            {
                name: '⚠️ Known Gaps',
                value: [
                    'Someone who only posted in a skipped channel looks like a Ghost. Review that list before turning on GHOST_ROLES_ENABLED.',
                    `Discord has no voice history. Voice sessions are only reliably counted from <t:${Math.floor(recordingStartedAt / 1000)}:D>. Before that, one is known only if it was the last thing a member did.`,
                    'Deleted messages cannot be seen.',
                    'Archived private threads may be missed.'
                ].map(line => `• ${line}`).join('\n')
            }
        ],
        footer: 'Ghost scan',
        files
    });
}

// Who would be a Ghost, while GHOST_ROLES_ENABLED is off. Changes nothing. `members` is
// the sweep's own list, to save asking Discord for it twice.
async function reportGhostRehearsal(guildId, members = null) {
    if (!activity.ghostScanComplete()) {
        await sendStaffLog(guildId, {
            color: LOG_COLORS.activityDemote,
            title: '👻 Ghost Rehearsal Not Ready',
            description: 'The history scan has to be complete in both servers before anyone can be read as a Ghost.',
            fields: activity.configuredActivityGuildIds().map(id => ({
                name: guildLabel(id), value: activity.guildState(id).ghostScan.status, inline: true
            })),
            footer: 'GHOST_ROLES_ENABLED is off - no roles were changed'
        });
        return;
    }

    if (!members) {
        try {
            const guild = await resolveGuild(guildId);
            members = await fetchAllMembers(guild);
        } catch (error) {
            console.error(`Ghost rehearsal: could not fetch members for ${guildLabel(guildId)}:`, error);
            return; // the daily sweep reports it too
        }
    }

    const now = Date.now();
    const ghosts = [...members.values()]
        .filter(member => activity.classifyMember(member, guildId, now, { rehearseGhost: true }).status === 'ghost')
        .sort((a, b) => a.joinedTimestamp - b.joinedTimestamp);

    const files = [];

    if (ghosts.length > 0) {
        const body = [
            'Would be Ghost (GHOST_ROLES_ENABLED is off - no roles were changed)',
            `Guild: ${guildLabel(guildId)} (${guildId})`,
            `Generated: ${new Date(now).toISOString()}`,
            `Rule: joined ${GHOST_THRESHOLD_DAYS}+ days ago, ${GHOST_MAX_MESSAGES} or fewer messages across both servers, no voice session`,
            '',
            ...ghosts.map(member => {
                const { messages, voice } = activity.describeEngagement(member.id);
                return [
                    member.user?.tag || member.id,
                    member.id,
                    `joined ${new Date(member.joinedTimestamp).toISOString().slice(0, 10)}`,
                    `messages: ${messages}`,
                    `voice: ${voice}`,
                    `label now: ${activity.describeHeldLabels(member, guildId)}`
                ].join(' | ');
            })
        ].join('\n');

        files.push(new AttachmentBuilder(Buffer.from(body, 'utf8'), {
            name: `would-be-ghost-${guildId}-${new Date(now).toISOString().slice(0, 10)}.txt`
        }));
    }

    await sendStaffLog(guildId, {
        color: LOG_COLORS.activityDemote,
        title: '👻 Would Be Ghost',
        description: `**${ghosts.length}** member(s) of ${guildLabel(guildId)} would be labeled Ghost.${ghosts.length > 0 ? ' The full list is attached.' : ''}`,
        footer: 'GHOST_ROLES_ENABLED is off - no roles were changed',
        files
    });
}

module.exports = {
    runGhostScan,
    retryIncompleteGhostScan,
    reportGhostRehearsal,
};
