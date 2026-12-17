// ---------------------------------------------------------------------------
// Applications: the forum posts members vote on
// ---------------------------------------------------------------------------
//
// Every 30 seconds, for each community with an applications forum set in admin, and for
// no other:
//
// - An open application whose applicant is in the server gets a post. Someone who already
//   has the verified role is waived instead: they got in another way.
// - A post shows the answers, the flags and a vote count, kept up to date as verified
//   members and staff react with ✅ or ❌.
// - Flags for staff only go to the staff log, with a link to the post. Never on the post.
// - Once an application closes, its post says how and is locked. It is deleted when the
//   API says so: some days after the decision, or at once if the answers were erased.
//
// Nothing here decides anything. Votes advise staff, and staff decide (step 7).

const { ChannelType, ReactionType } = require('discord.js');
const { buildPost, threadName, applicationIdFromName, applicationIdFromMessage, answerEmbed, isAnswersMessage } = require('./post');
const { setOpenApplicants } = require('./open-applicants');
const { NO_MENTIONS } = require('./text');
const { readJson, writeJson } = require('./storage');

const SYNC_EVERY_MS = 30 * 1000;
const RECOUNT_AFTER_REACTION_MS = 4 * 1000;
// Reactions can be missed, for example while the bot restarts, so counts are redone anyway.
const RECOUNT_EVERY_MS = 10 * 60 * 1000;
const PROBLEM_REPEAT_MS = 6 * 60 * 60 * 1000;
// How long a decision made with a button outranks a listing that still shows it open.
const DECIDED_HERE_MS = 10 * 60 * 1000;

const YES = '✅';
const NO = '❌';

// Discord's error codes that mean the thing is gone, rather than unreachable for now.
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MEMBER = 10007;
const UNKNOWN_MESSAGE = 10008;
const NOT_ALLOWED = new Set([50001, 50013]);

// getGuild(guildId) resolves to the guild or null. botUserId() is this bot's user id.
// isCounted(member, community) says whether that member's vote counts: verified or staff.
// isVerified(member, community) says whether they already got in.
function createPosts({
    guilds, file, getGuild, botUserId, settingsFor, listApplications, reports, alertStaff,
    isCounted, isVerified, now = Date.now
}) {
    // Saved, so a restart neither repeats a staff alert nor reopens a closed post.
    // Keyed by "community:application id". sentStaffFlags: flags sent. closedShown: status.
    // relayed: per question, what is done ('thread', 'log'). warned: alerts sent once.
    let saved = { sentStaffFlags: {}, closedShown: {}, relayed: {}, warned: {} };
    let loaded = false;

    // application id -> what the bot knows about its post while it is up.
    const entries = new Map();
    // message id -> application id, to find the post a reaction is on.
    const byMessage = new Map();
    const problems = new Map();

    let timer = null;
    let running = null;
    let syncAgain = false;
    let stopped = false;
    // application id -> the application as last listed, for the buttons.
    const lastSeen = new Map();
    // application id -> { status, decided_by, until }: closed with a button here. A listing
    // read before the API had it would show it open, with its buttons, until it catches up.
    const decidedHere = new Map();

    function load() {
        if (loaded) return;
        loaded = true;
        const { value, error } = readJson(file, data => data && typeof data.sentStaffFlags === 'object'
            && typeof data.closedShown === 'object' && data.sentStaffFlags && data.closedShown);
        if (value) saved = { relayed: {}, warned: {}, ...value };
        if (error) console.error('Applications: the saved post state could not be read, starting afresh:', error.message);
    }

    function save() {
        try {
            writeJson(file, saved);
        } catch (error) {
            console.error('Applications: could not save the post state:', error.message);
        }
    }

    // Once per problem, then again every few hours while it lasts.
    const keyOf = application => `${application.community}:${application.id}`;
    const flagId = flag => `${flag.key}|${flag.text}`;

    function problem(community, key, title, description, error) {
        const id = `${community}:${key}`;
        const last = problems.get(id);
        if (last !== undefined && now() - last < PROBLEM_REPEAT_MS) return;
        problems.set(id, now());
        console.warn(`Applications: ${title} (${community}): ${error?.message || description}`);
        void alertStaff(community, {
            kind: 'error',
            title,
            description,
            fields: error ? [{ name: 'Error', value: String(error.message || error).slice(0, 1000) }] : [],
            footer: 'Check the channel in admin and the bot\'s permissions.'
        });
    }

    function solved(community, key) {
        problems.delete(`${community}:${key}`);
    }

    // ------------------------------------------------------------------------
    // Reading Discord
    // ------------------------------------------------------------------------

    // The member, false if they are not in the server, or null if that is not known.
    async function memberOf(guild, discordId) {
        const cached = guild.members.cache.get(discordId);
        if (cached) return cached;
        try {
            return await guild.members.fetch(discordId);
        } catch (error) {
            if (error.code === UNKNOWN_MEMBER) return false;
            console.warn(`Applications: could not look up ${discordId}: ${error.message}`);
            return null;
        }
    }

    // { thread }, { missing: true }, or { unknown: true }.
    async function threadById(guild, threadId) {
        try {
            const thread = guild.channels.cache.get(threadId) || await guild.channels.fetch(threadId);
            if (!thread) return { missing: true };
            return { thread };
        } catch (error) {
            if (error.code === UNKNOWN_CHANNEL) return { missing: true };
            console.warn(`Applications: could not read post ${threadId}: ${error.message}`);
            return { unknown: true, error };
        }
    }

    async function forumFor(community, guild) {
        const forumId = settingsFor(community)?.forumChannelId;
        if (!forumId) return null;

        let forum = null;
        let error = null;
        try {
            forum = guild.channels.cache.get(forumId) || await guild.channels.fetch(forumId);
        } catch (caught) {
            error = caught;
        }
        if (!forum || forum.type !== ChannelType.GuildForum) {
            problem(community, 'forum', '⚠️ Applications Forum Not Usable',
                'The applications forum set in admin is not a forum channel the bot can see in this server, so no application is being posted.', error);
            return null;
        }
        solved(community, 'forum');
        return forum;
    }

    // Threads in the forum that this bot started, by application number: from the title
    // for older posts, otherwise from the first message's buttons. A first message that
    // cannot be read throws, so nothing is posted twice.
    async function botThreads(forum) {
        const found = new Map();
        const active = await forum.threads.fetchActive();
        for (const thread of active.threads.values()) {
            if (thread.parentId !== forum.id || thread.ownerId !== botUserId()) continue;
            let id = applicationIdFromName(thread.name);
            if (id === null) {
                try {
                    id = applicationIdFromMessage(await thread.fetchStarterMessage());
                } catch (error) {
                    if (error?.code !== UNKNOWN_MESSAGE) throw error;
                }
            }
            if (id !== null) found.set(id, thread);
        }
        return found;
    }

    // ------------------------------------------------------------------------
    // Flags the bot works out
    // ------------------------------------------------------------------------

    const lower = value => (typeof value === 'string' ? value.toLowerCase() : null);

    // Whether the member named in "Which member referred you?" is in the server.
    async function referrerFlags(guild, application) {
        const answer = (application.answers || []).find(one => one?.key === 'referred_by');
        const typed = String(answer?.value ?? answer?.display ?? '').trim();
        if (!typed) return [];
        // Only somebody already in: a verified member or staff, never the applicant or a bot.
        const canRefer = member => !member.user?.bot && member.id !== application.discord_id
            && isCounted(member, application.community);

        try {
            const matches = new Map();
            const byId = /^(?:<@!?)?(\d{17,20})>?$/.exec(typed);
            if (byId) {
                const member = await memberOf(guild, byId[1]);
                if (member === null) throw new Error('lookup failed');
                if (member && canRefer(member)) matches.set(member.id, member);
            } else {
                const name = typed.replace(/^@/, '').replace(/#\d{4}$/, '').trim().toLowerCase();
                if (name) {
                    const searched = await guild.members.search({ query: name.slice(0, 100), limit: 25 });
                    for (const member of [...guild.members.cache.values(), ...searched.values()]) {
                        const names = [member.user?.username, member.user?.globalName, member.nickname, member.displayName];
                        if (canRefer(member) && names.some(one => lower(one) === name)) matches.set(member.id, member);
                    }
                }
            }

            if (matches.size === 1) {
                return [{ key: 'referrer', severity: 'info', text: 'Referred by', mention: [...matches.keys()][0] }];
            }
            if (matches.size === 0) {
                return [{ key: 'referrer', severity: 'warn', text: `No verified member found named "${typed}". Staff, check who they mean.` }];
            }
            return [{ key: 'referrer', severity: 'warn', text: `${matches.size} members match the referrer "${typed}". Check which one.` }];
        } catch (error) {
            console.warn(`Applications: could not check the referrer for application ${application.id}: ${error.message}`);
            return [{ key: 'referrer', severity: 'info', text: 'The referrer could not be checked.' }];
        }
    }

    // Staff-only flags, such as a denial in the other community, go to the staff log once
    // each. One can turn up after the post is up.
    async function sendStaffFlags(entry) {
        const { application } = entry;
        // By wording too: the API keeps the key and changes the text, for example when the
        // other community denies them again.
        const sent = new Set(saved.sentStaffFlags[keyOf(application)] || []);
        const flags = (application.staff_only_flags || []).filter(flag => flag?.key && !sent.has(flagId(flag)));
        if (flags.length === 0) return;

        const posted = await alertStaff(application.community, {
            kind: 'warning',
            title: '🔒 Application: For Staff Only',
            description: `About <@${application.discord_id}>'s application (#${application.id}): ${entry.url}\nThis is not on the post, which members can read.`,
            fields: flags.map(flag => ({ name: flag.severity === 'alert' ? 'Alert' : 'Note', value: String(flag.text).slice(0, 1000) }))
        });
        if (!posted) return;

        saved.sentStaffFlags[keyOf(application)] = [...sent, ...flags.map(flagId)];
        save();
    }

    // ------------------------------------------------------------------------
    // Votes
    // ------------------------------------------------------------------------

    async function reactors(message, emoji) {
        const reaction = message.reactions.cache.find(one => one.emoji.name === emoji);
        const ids = new Set();
        if (!reaction) return ids;

        // Super reactions are listed apart from the others, and count the same.
        for (const type of [ReactionType.Normal, ReactionType.Burst]) {
            let after;
            // Bounded: 5,000 voters is far more than either server has.
            for (let page = 0; page < 50; page++) {
                const users = await reaction.users.fetch({ type, limit: 100, ...(after ? { after } : {}) });
                for (const user of users.values()) {
                    if (!user.bot) ids.add(user.id);
                }
                if (users.size < 100) break;
                after = [...users.keys()].pop();
            }
        }
        return ids;
    }

    // Unique people whose vote counts, with exactly one of the two. Someone with both
    // counts as neither. Throws if it cannot be worked out, so the last count stays.
    async function countVotes(entry) {
        const message = await entry.thread.messages.fetch(entry.messageId);
        entry.message = message;

        for (const emoji of [YES, NO]) {
            const mine = message.reactions.cache.find(one => one.emoji.name === emoji)?.me;
            if (!mine) await message.react(emoji);
        }

        const yes = await reactors(message, YES);
        const no = await reactors(message, NO);
        const votes = { yes: 0, no: 0 };
        for (const id of new Set([...yes, ...no])) {
            if (yes.has(id) && no.has(id)) continue;
            const member = await memberOf(entry.guild, id);
            if (member === null) throw new Error(`could not look up voter ${id}`);
            if (!member || !isCounted(member, entry.application.community)) continue;
            votes[yes.has(id) ? 'yes' : 'no']++;
        }

        entry.votes = votes;
        entry.countedAt = now();
        return votes;
    }

    // One thing at a time per post, so an edit never overtakes a newer one.
    function serial(entry, task) {
        const run = entry.chain.then(task).catch(error => handleDiscordError(entry, error));
        entry.chain = run;
        return run;
    }

    function handleDiscordError(entry, error) {
        if (error?.code === UNKNOWN_CHANNEL || error?.code === UNKNOWN_MESSAGE) {
            // Gone. The next sync finds out for sure and posts it again.
            entries.delete(entry.application.id);
            byMessage.delete(entry.messageId);
            return;
        }
        if (NOT_ALLOWED.has(error?.code)) {
            problem(entry.application.community, `post-${error.code}`, '⚠️ Application Post Not Updated',
                `The bot was not allowed to update an application post (${entry.url}). It needs to see the forum, send and manage messages and threads, add reactions and read message history there.`, error);
            return;
        }
        console.error(`Applications: could not update the post for application ${entry.application.id}:`, error);
    }

    async function render(entry) {
        const { embeds, components } = buildPost(entry.application, {
            inServer: entry.inServer, votes: entry.votes, extraFlags: entry.extraFlags
        });
        const shown = JSON.stringify([embeds, components]);
        await dropNumberFromTitle(entry);
        if (shown === entry.shown) return;

        const message = entry.message || await entry.thread.messages.fetch(entry.messageId);
        entry.message = message;
        await message.edit({ embeds, components, allowedMentions: NO_MENTIONS });
        entry.shown = shown;
    }

    // Posts made while the title ended in the application number lose it. Only those:
    // a title staff renamed by hand is left alone. Best effort, once per post.
    async function dropNumberFromTitle(entry) {
        const thread = entry.thread;
        if (entry.renamed || applicationIdFromName(thread?.name) !== entry.application.id) return;
        entry.renamed = true;
        try {
            await thread.setName(threadName(entry.application), 'The application number is for staff only');
        } catch (error) {
            console.warn(`Applications: could not take the number out of the title for application ${entry.application.id}: ${error.message}`);
        }
    }

    // Answers that did not fit in the first message follow it, once each. Checked on every
    // start, so a send that failed or a restart in between leaves none out.
    async function sendMissingAnswers(entry) {
        const { more } = buildPost(entry.application);
        if (more.length > 0) {
            const after = await entry.thread.messages.fetch({ after: entry.messageId, limit: 50 });
            const sent = [...after.values()].filter(one => one.author?.id === botUserId() && isAnswersMessage(one.embeds || [])).length;
            for (const embeds of more.slice(sent)) {
                await entry.thread.send({ embeds, allowedMentions: NO_MENTIONS });
            }
        }
        entry.moreChecked = true;
    }

    function recountSoon(entry, delay = RECOUNT_AFTER_REACTION_MS) {
        clearTimeout(entry.recountTimer);
        entry.recountTimer = setTimeout(() => {
            if (stopped || entries.get(entry.application.id) !== entry) return;
            void serial(entry, async () => {
                await countVotes(entry);
                await render(entry);
            });
        }, delay);
        entry.recountTimer.unref?.();
    }

    // For the reaction events. Reactions are only seen on posts the bot has read since it
    // started, which is every open one after the first sync.
    function handleReaction(reaction, user) {
        if (user?.bot) return;
        const id = byMessage.get(reaction?.message?.id);
        const entry = id === undefined ? null : entries.get(id);
        if (entry && entry.application.open) recountSoon(entry);
    }

    // The latest count for one application, counted now. Null if it has no post or the
    // count could not be done. For the decision buttons, which record it.
    async function votesFor(applicationId) {
        const entry = entries.get(applicationId);
        if (!entry) return null;
        try {
            return await serial(entry, () => countVotes(entry));
        } catch {
            return null;
        }
    }

    // ------------------------------------------------------------------------
    // Posting and closing
    // ------------------------------------------------------------------------

    function postUrl(guild, threadId) {
        return `https://discord.com/channels/${guild.id}/${threadId}`;
    }

    async function createPost(application, guild, forum, orphans) {
        const orphan = orphans.get(application.id);
        if (orphan && orphan.id !== application.thread_id) {
            // Made before a restart and never reported. Use it rather than post again.
            console.log(`Applications: found the post for application ${application.id} that was not reported yet.`);
            void reports.posted(application, {
                threadId: orphan.id, messageId: orphan.id, replaces: application.thread_id || undefined
            });
            return;
        }

        const extraFlags = await referrerFlags(guild, application);
        const post = buildPost(application, { inServer: true, extraFlags });
        const thread = await forum.threads.create({
            name: post.name,
            autoArchiveDuration: 10080,
            message: { embeds: post.embeds, components: post.components, allowedMentions: NO_MENTIONS },
            reason: `Application #${application.id}`
        });

        // Saved to disk before anything else can go wrong. In a forum the first message has
        // the thread's id.
        void reports.posted(application, {
            threadId: thread.id, messageId: thread.id, replaces: application.thread_id || undefined
        });
        console.log(`Applications: posted application ${application.id} for ${application.community}.`);

        const entry = track(application, guild, thread, thread.id);
        entry.extraFlags = extraFlags;
        entry.inServer = true;
        entry.shown = JSON.stringify([post.embeds, post.components]);

        await serial(entry, async () => {
            await sendMissingAnswers(entry);
            await countVotes(entry);
            await render(entry);
        });
        await sendStaffFlags(entry);
    }

    function track(application, guild, thread, messageId) {
        let entry = entries.get(application.id);
        if (!entry || entry.thread?.id !== thread.id) {
            if (entry) byMessage.delete(entry.messageId);
            entry = {
                application, guild, thread, messageId, url: postUrl(guild, thread.id),
                chain: Promise.resolve(), votes: null, countedAt: null, inServer: null,
                extraFlags: null, shown: null, message: null, recountTimer: null, moreChecked: false, closedStatus: null
            };
            entries.set(application.id, entry);
            byMessage.set(messageId, application.id);
        }
        entry.application = application;
        entry.thread = thread;
        return entry;
    }

    function forget(applicationId) {
        const entry = entries.get(applicationId);
        if (!entry) return;
        clearTimeout(entry.recountTimer);
        byMessage.delete(entry.messageId);
        entries.delete(applicationId);
    }

    async function removePost(application, thread) {
        if (thread) await thread.delete(`Application #${application.id} closed`);
        forget(application.id);
        delete saved.closedShown[keyOf(application)];
        delete saved.sentStaffFlags[keyOf(application)];
        save();
        void reports.postRemoved(application, application.thread_id);
        console.log(`Applications: removed the post for application ${application.id}.`);
    }

    // An open application whose post is up.
    async function keepOpen(application, guild, thread) {
        const entry = track(application, guild, thread, application.message_id || thread.id);

        // Never waived here: once it is posted, the verified role can mean staff approved it
        // and the decision is on its way. Staff decide what happens to a posted application.
        const member = await memberOf(guild, application.discord_id);
        if (member !== null) entry.inServer = Boolean(member);
        if (member && !application.joined_at) void reports.joined(application);

        if (entry.extraFlags === null) entry.extraFlags = await referrerFlags(guild, application);

        await serial(entry, async () => {
            if (thread.archived) await thread.setArchived(false, 'Application still open');
            if (!entry.moreChecked) await sendMissingAnswers(entry);
            if (entry.countedAt === null || now() - entry.countedAt >= RECOUNT_EVERY_MS) await countVotes(entry);
            await render(entry);
        });
        await sendStaffFlags(entry);
        await relayAnswers(entry.application, { thread: entry.thread, url: entry.url });
    }

    // An answer to a staff question goes on the post and to the staff log, then the API is
    // told it was passed on. Each part is done once, through restarts. Without a thread (the
    // application has closed since), only staff are told.
    async function relayAnswers(application, { thread, url }) {
        for (const question of application.questions || []) {
            if (!question?.answered_at || question.relayed_at) continue;
            const key = `${keyOf(application)}:${question.id}`;
            const done = new Set(saved.relayed[key] || []);

            if (!done.has('thread') && thread) {
                await thread.send({ embeds: [answerEmbed(question)], allowedMentions: NO_MENTIONS });
                done.add('thread');
                saved.relayed[key] = [...done];
                save();
            }
            if (!done.has('log')) {
                const posted = await alertStaff(application.community, {
                    kind: 'info',
                    title: '💬 Applicant Answered',
                    description: `<@${application.discord_id}> answered a staff question about their application (#${application.id})${application.open ? '' : ', which has closed since'}.${url ? ` ${url}` : ''}`,
                    fields: [
                        { name: 'Question', value: String(question.text || '').slice(0, 1000) || '—' },
                        { name: 'Answer', value: String(question.answer || '').slice(0, 1000) || '—' }
                    ]
                });
                if (!posted) return;
                done.add('log');
                saved.relayed[key] = [...done];
                save();
            }
            void reports.answerRelayed(application, question.id);
        }
    }

    // Approved, but they are in the server without the verified role: the role was not
    // given, perhaps because the bot restarted in between. Staff are told once.
    async function checkApproved(application, guild) {
        const key = `${keyOf(application)}:role`;
        if (saved.warned[key] || application.status !== 'approved') return;
        const closed = Date.parse(application.closed_at);
        if (!Number.isFinite(closed) || now() - closed > 24 * 60 * 60 * 1000) return;
        // Give the button time to give the role first.
        if (now() - closed < 2 * 60 * 1000) return;

        const member = await memberOf(guild, application.discord_id);
        if (!member || isVerified(member, application.community)) return;
        const posted = await alertStaff(application.community, {
            kind: 'error',
            title: '⚠️ Approved Without the Role',
            description: `<@${application.discord_id}>'s application (#${application.id}) was approved, but they do not have the verified role. Give it with /verify.`
        });
        if (!posted) return;
        saved.warned[key] = true;
        save();
    }

    // A closed application whose post is up and not due to go yet. The edit is made once;
    // if locking or archiving then fails, only those are tried again.
    async function showClosed(application, guild, thread) {
        if (saved.closedShown[keyOf(application)] === application.status) {
            forget(application.id);
            return;
        }
        const entry = track(application, guild, thread, application.message_id || thread.id);
        if (entry.closedStatus !== application.status) {
            entry.closedStatus = application.status;
            entry.shown = null;
        }
        if (entry.extraFlags === null) entry.extraFlags = await referrerFlags(guild, application);

        let done = false;
        await serial(entry, async () => {
            if (entry.shown === null) {
                if (thread.archived) await thread.setArchived(false, 'Showing how the application closed');
                await countVotes(entry).catch(() => null);
                await render(entry);
            }
            if (!thread.locked) await thread.setLocked(true, `Application #${application.id} closed`);
            if (!thread.archived) await thread.setArchived(true, `Application #${application.id} closed`);
            saved.closedShown[keyOf(application)] = application.status;
            save();
            done = true;
        });
        if (done) forget(application.id);
    }

    async function starterGone(thread, application) {
        try {
            await thread.messages.fetch(application.message_id || thread.id);
            return false;
        } catch (error) {
            if (error.code === UNKNOWN_MESSAGE) return true;
            throw error;
        }
    }

    async function syncOne(application, guild, context) {
        // A stale listing can be older than a decision made here, so it does not replace one.
        if (application.stale) {
            if (!lastSeen.has(application.id)) lastSeen.set(application.id, application);
            return;
        }
        const mine = decidedHere.get(application.id);
        if (mine) {
            if (!application.open || now() >= mine.until) decidedHere.delete(application.id);
            else application = { ...application, open: false, status: mine.status, decided_by: mine.decided_by };
        }
        lastSeen.set(application.id, application);
        if (!application.open) {
            await checkApproved(application, guild);
            // An answer that came in just before the decision is still passed on.
            await relayAnswers(application, { thread: null, url: application.thread_id ? postUrl(guild, application.thread_id) : null });
        }
        const hasPost = Boolean(application.thread_id) && !application.post_removed_at;

        if (hasPost) {
            const found = await threadById(guild, application.thread_id);
            if (found.unknown) {
                if (NOT_ALLOWED.has(found.error?.code)) {
                    problem(application.community, `read-${application.id}`, '⚠️ Application Post Not Reachable',
                        `The bot is not allowed to see the post for application #${application.id} any more, so it cannot keep it up to date${application.post_should_go ? ' or remove it, though it is due to go' : ''}.`, found.error);
                }
                return;
            }

            if (application.post_should_go) {
                await removePost(application, found.thread || null);
                return;
            }
            if (found.missing && !application.open) {
                await removePost(application, null);
                return;
            }
            if (found.thread && !(await starterGone(found.thread, application))) {
                if (application.open) await keepOpen(application, guild, found.thread);
                else await showClosed(application, guild, found.thread);
                return;
            }
            if (found.thread) {
                // Its first message was deleted, so there is nothing left to vote on or edit.
                // Closed: it goes. Open: it is locked and a new post takes its place.
                forget(application.id);
                if (!application.open) {
                    await removePost(application, found.thread);
                    return;
                }
                await found.thread.setLocked(true, 'The application is posted again').catch(() => null);
                await found.thread.setArchived(true, 'The application is posted again').catch(() => null);
            }
            // Open, and the post was deleted in Discord: post it again below.
            forget(application.id);
        }

        if (!application.open || application.erased) return;

        const member = await memberOf(guild, application.discord_id);
        if (!member) return;
        if (isVerified(member, application.community)) {
            console.log(`Applications: ${application.discord_id} already has the verified role, so application ${application.id} is waived.`);
            void reports.waived(application);
            return;
        }
        if (!application.joined_at) void reports.joined(application);

        const forum = await context.forum();
        if (!forum) return;
        await createPost(application, guild, forum, await context.orphans(forum));
    }

    async function syncCommunity(community) {
        // Nothing at all happens in a community until its forum is set in admin.
        const settings = settingsFor(community);
        if (!settings?.forumChannelId) return;
        const guild = await getGuild(guilds[community]);
        if (!guild) return;

        const listed = await listApplications(community);
        if (listed.outcome !== 'ok') return;

        // Looked up once per sync, and only if something needs posting.
        let forum;
        let orphans;
        const context = {
            forum: async () => (forum === undefined ? (forum = await forumFor(community, guild)) : forum),
            orphans: async channel => {
                if (orphans === undefined) {
                    orphans = await botThreads(channel).catch(error => {
                        console.warn(`Applications: could not read the forum's posts: ${error.message}`);
                        return null;
                    });
                }
                // Not knowing could mean posting twice, so nothing is posted this time.
                if (orphans === null) throw new Error('the forum\'s posts could not be read');
                return orphans;
            }
        };

        setOpenApplicants(guilds[community], listed.applications.filter(one => one.open).map(one => one.discord_id));

        const listedIds = new Set();
        for (const application of listed.applications) {
            listedIds.add(application.id);
            if (stopped) return;
            try {
                await syncOne(application, guild, context);
            } catch (error) {
                if (NOT_ALLOWED.has(error?.code)) {
                    problem(community, `sync-${error.code}`, '⚠️ Application Not Posted',
                        `The bot was not allowed to post or update application #${application.id}. It needs to see the applications forum, create posts, send and manage messages and threads, add reactions and read message history there.`, error);
                } else if (Number.isInteger(error?.code) && error.code > 0) {
                    // Discord refused, for example a forum that requires tags (40067).
                    problem(community, `sync-${error.code}`, '⚠️ Application Not Posted',
                        `Discord refused to post or update application #${application.id}. If the forum requires tags on new posts, turn that off.`, error);
                } else {
                    console.error(`Applications: could not handle application ${application.id}:`, error);
                }
            }
        }

        // Applications the API no longer lists have nothing left to do.
        for (const [id, entry] of entries) {
            if (entry.application.community === community && !listedIds.has(id)) forget(id);
        }
        let changed = false;
        for (const [id, application] of lastSeen) {
            if (application.community === community && !listedIds.has(id)) {
                lastSeen.delete(id);
                decidedHere.delete(id);
            }
        }
        for (const store of [saved.sentStaffFlags, saved.closedShown, saved.relayed, saved.warned]) {
            for (const key of Object.keys(store)) {
                const [owner, id] = key.split(':');
                if (owner === community && !listedIds.has(Number(id))) {
                    delete store[key];
                    changed = true;
                }
            }
        }
        if (changed) save();
    }

    // Asked for while one is running, it runs once more straight after, and the promise
    // resolves when that is done.
    function sync() {
        if (stopped) return Promise.resolve();
        if (running) {
            syncAgain = true;
            return running;
        }
        running = (async () => {
            try {
                load();
                do {
                    syncAgain = false;
                    for (const community of Object.keys(guilds)) {
                        await syncCommunity(community);
                    }
                } while (syncAgain && !stopped);
            } catch (error) {
                console.error('Applications: the post sync failed:', error);
            } finally {
                running = null;
            }
        })();
        return running;
    }

    // The application as last listed, or null. For the buttons when the API cannot be read.
    function applicationFor(id) {
        return lastSeen.get(id) || null;
    }

    // A decision made with the buttons, shown at once rather than at the next sync. The
    // next listing replaces it with what the API says.
    function changed(application) {
        lastSeen.set(application.id, application);
        if (!application.open) {
            decidedHere.set(application.id, { status: application.status, decided_by: application.decided_by, until: now() + DECIDED_HERE_MS });
        }
        const entry = entries.get(application.id);
        if (entry && !stopped) {
            entry.application = { ...entry.application, ...application };
            void serial(entry, () => render(entry));
        }
        void sync();
    }

    function start() {
        load();
        stopped = false;
        void sync();
        timer = setInterval(() => void sync(), SYNC_EVERY_MS);
        timer.unref?.();
    }

    function stop() {
        stopped = true;
        clearInterval(timer);
        for (const entry of entries.values()) clearTimeout(entry.recountTimer);
    }

    return { start, stop, sync, handleReaction, votesFor, applicationFor, changed };
}

module.exports = { createPosts, YES, NO };
