// ---------------------------------------------------------------------------
// Applications: the staff buttons on each post
// ---------------------------------------------------------------------------
//
// Approve gives the verified role, Deny removes them from the server (a kick, never a ban),
// and Needs info asks them a question they answer on their application page. Every press is
// checked again: staff only, an application that is still open, one decision at a time.
//
// The decision goes to the API first, so a decision someone else already made is never
// acted on twice. If the API does not answer in time, the bot goes ahead: the decision is
// saved and sent when it answers, as the API's rules ask.

const { MessageFlags } = require('discord.js');
const { NO_MENTIONS, safeText } = require('./text');

const PREFIX = 'app:';
const ACTIONS = new Set(['approve', 'approve-yes', 'approve-no', 'deny', 'ask', 'deny-form', 'ask-form']);
// How long a press waits for the API before going ahead.
const API_WAIT_MS = 8000;
// A decision made here is remembered this long, so the post's buttons cannot make a second
// one while the API catches up.
const REMEMBER_MS = 60 * 60 * 1000;
const TEXT_MAX = 1000;
// How long counting the votes may take: before the Approve question, and before a decision.
const CONFIRM_VOTES_MS = 1500;
const VOTES_MS = 5000;

const UNKNOWN_MEMBER = 10007;

function parseId(customId) {
    const match = /^app:([a-z-]+):(\d+)$/.exec(customId || '');
    if (!match || !ACTIONS.has(match[1])) return null;
    return { action: match[1], id: Number(match[2]) };
}

function isDecisionComponent(customId) {
    return parseId(customId) !== null;
}

// Resolves to what the promise does, or null if it takes longer than `ms`.
function within(promise, ms) {
    let timer;
    return Promise.race([
        promise,
        new Promise(resolve => {
            timer = setTimeout(() => resolve(null), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

function refusedText(answer) {
    if (answer.code === 'already_closed') {
        return 'Someone already decided this application, or the applicant withdrew it. Nothing was done.';
    }
    return `The website refused it (${answer.detail || answer.code || answer.status}). Nothing was done. Check the application in admin.`;
}

// The votes counted now, { yes, no }, or undefined if they cannot be counted in time.
async function countVotes(votesFor, id, ms) {
    const votes = await within(Promise.resolve().then(() => votesFor(id)).catch(() => null), ms);
    return votes && Number.isInteger(votes.yes) && Number.isInteger(votes.no) ? { yes: votes.yes, no: votes.no } : undefined;
}

function votesText(votes) {
    return votes ? `✅ ${votes.yes} · ❌ ${votes.no}` : 'Not counted';
}

function textInput(customId, label, { required, placeholder }) {
    return {
        type: 1,
        components: [{
            type: 4, custom_id: customId, label, style: 2, required, max_length: TEXT_MAX, placeholder
        }]
    };
}

// communityOf(guildId) -> community or null. label(community) -> its name.
// applicationFor(id) -> the application as last listed, or null.
// changed(application) shows a decision on the post without waiting for the next sync.
// cannotGiveRole(member) -> why the verified role cannot be given ('role-missing',
// 'role-too-high'), or null.
// saveForLater(decision, saved) keeps `saved` on disk with the decision still on its way to
// the API, and hands it to announceSaved() once the API accepts it, even after a restart.
// False if the API has answered already. getGuild(community) -> that community's server.
function createDecisions({
    communityOf, label, settingsFor, mainChatFor, applicationFor, reports, votesFor, isStaff, isVerified,
    verifyByStaff, verifyProblemReply, cannotGiveRole, removeFromServer, alertStaff, changed, fetchUser,
    saveForLater, getGuild, apiWaitMs = API_WAIT_MS, now = Date.now
}) {
    // Without these a main chat post waiting for the API would be lost, or hold up the press.
    if (typeof saveForLater !== 'function' || typeof getGuild !== 'function') {
        throw new TypeError('createDecisions needs saveForLater and getGuild.');
    }
    // application id: a press being handled. Discord id: their decision is being carried out.
    const busy = new Set();
    const deciding = new Set();
    // application id -> when a decision made here can be forgotten.
    const decided = new Map();

    function remember(application) {
        decided.set(application.id, now() + REMEMBER_MS);
        for (const [id, until] of decided) if (until <= now()) decided.delete(id);
    }

    function postUrl(application) {
        return application.thread_id
            ? `https://discord.com/channels/${application.guild_id}/${application.thread_id}`
            : null;
    }

    // { community, application } or { refusal }. Checked on every press and every form.
    function check(interaction, id) {
        const community = communityOf(interaction.guildId);
        if (!community) return { refusal: '❌ Applications are not handled in this server.' };
        if (!interaction.member || !isStaff(interaction.member, community)) {
            return { refusal: '❌ Only staff can decide applications.' };
        }
        const application = applicationFor(id);
        if (!application || application.community !== community) {
            return { refusal: '❌ The bot has not read this application yet. Try again in a minute.' };
        }
        if (!application.open || decided.has(id) && decided.get(id) > now()) {
            return { refusal: 'ℹ️ This application is already closed.' };
        }
        if (busy.has(id)) return { refusal: 'ℹ️ Someone is deciding this application right now.' };
        return { community, application: { ...application, guild_id: interaction.guildId } };
    }

    // The member, or null if they are not in the server. Throws if Discord would not say.
    async function findMember(guild, userId) {
        try {
            return await guild.members.fetch(userId);
        } catch (error) {
            if (error?.code === UNKNOWN_MEMBER) return null;
            throw error;
        }
    }

    async function directMessage(member, userId, content) {
        try {
            const user = member?.user || await fetchUser(userId);
            await user.send({ content, allowedMentions: NO_MENTIONS, flags: MessageFlags.SuppressEmbeds });
            return true;
        } catch (error) {
            console.warn(`Applications: could not DM ${userId}: ${error.message}`);
            return false;
        }
    }

    // Posted in the members' main chat, mentioning the person. Resolves to true, false if it
    // failed, or null when no chat is set.
    async function announce(guild, community, person, content) {
        const channelId = mainChatFor(community);
        if (!channelId) return null;
        try {
            const channel = await guild.channels.fetch(channelId);
            await channel.send({ content, allowedMentions: { parse: [], users: [person] }, flags: MessageFlags.SuppressEmbeds });
            return true;
        } catch (error) {
            console.warn(`Applications: could not post in the main chat about ${person}: ${error.message}`);
            return false;
        }
    }

    // The main chat is told only once the API has accepted the decision, since it cannot be
    // taken back. If the API is slow, that is when it answers: the post is saved with the
    // decision once the role is given (or they are removed), so a restart after that does not
    // lose it. A restart in the seconds before still does. Resolves like announce(), or 'later'.
    async function announceOnceRecorded(interaction, community, person, decision, answer, content) {
        if (!mainChatFor(community)) return null;
        if (answer) return answer.outcome === 'ok' ? announce(interaction.guild, community, person, content) : null;
        if (saveForLater(decision, { kind: 'announce', community, person, content })) return 'later';
        // The API answered while the role was being given, so this is at once. Never a wait
        // for the API: staff are waiting for the reply.
        const final = await within(decision, 1000);
        if (!final) {
            console.error(`Applications: the main chat post about ${person} could not be kept for later, so it is not posted.`);
            return false;
        }
        return final.outcome === 'ok' ? announce(interaction.guild, community, person, content) : null;
    }

    // A main chat post saved by announceOnceRecorded, now that the API has accepted the
    // decision. Resolves like announce().
    async function announceSaved(saved) {
        const { kind, community, person, content } = saved || {};
        if (kind !== 'announce' || typeof content !== 'string' || !/^\d{17,20}$/.test(person || '')) return null;
        if (!mainChatFor(community)) return null;
        let guild;
        try {
            guild = await getGuild(community);
        } catch (error) {
            console.warn(`Applications: could not post in the main chat about ${person}: ${error.message}`);
            return false;
        }
        if (!guild) {
            console.warn(`Applications: could not post in the main chat about ${person}: the server is not available.`);
            return false;
        }
        return announce(guild, community, person, content);
    }

    function announcedText(announced) {
        if (announced === false) return ' It could not be posted in the main chat.';
        if (announced === 'later') return ' It will be posted in the main chat once the website confirms.';
        return '';
    }

    // A verified applicant cannot be approved or denied: they got in another way.
    function closeAsWaived(application) {
        remember(application);
        void reports.waived(application);
        changed({ ...application, open: false, status: 'waived' });
    }

    // ---- Approve -------------------------------------------------------------------

    async function askToApprove(interaction, application) {
        // Discord wants an answer within 3 seconds.
        const votes = await countVotes(votesFor, application.id, CONFIRM_VOTES_MS);
        await interaction.reply({
            content: `Approve <@${application.discord_id}>'s application (#${application.id})? They get the verified role${mainChatFor(application.community) ? ' and are welcomed in the main chat' : ''}. Votes: ${votesText(votes)}.`,
            components: [{
                type: 1,
                components: [
                    { type: 2, style: 3, label: 'Approve', custom_id: `app:approve-yes:${application.id}` },
                    { type: 2, style: 2, label: 'Cancel', custom_id: `app:approve-no:${application.id}` }
                ]
            }],
            allowedMentions: NO_MENTIONS,
            flags: MessageFlags.Ephemeral
        });
    }

    async function approve(interaction, { community, application }) {
        const say = content => interaction.editReply({ content, components: [], allowedMentions: NO_MENTIONS });
        const person = application.discord_id;

        const member = await findMember(interaction.guild, person);
        if (!member) {
            return say(`❌ <@${person}> is not in the server, so they cannot be given the role. Approve once they are back, or deny now.`);
        }
        if (isVerified(member, community)) {
            closeAsWaived(application);
            return say(`ℹ️ <@${person}> is already verified, so their application is closed as "got in another way".`);
        }
        // A problem the bot can see now is fixed first, rather than an approval without a role.
        const roleProblem = cannotGiveRole(member);
        if (roleProblem) {
            return say(`❌ ${verifyProblemReply(roleProblem, member).replace(/^❌ /, '')} Nothing was done.`);
        }

        const votes = await countVotes(votesFor, application.id, VOTES_MS);
        const decision = reports.decided(application, { decision: 'approved', decidedBy: interaction.user.id, votes });
        const answer = await within(decision, apiWaitMs);
        if (answer?.outcome === 'refused') return say(`❌ ${refusedText(answer)}`);
        remember(application);

        let problem;
        try {
            const url = postUrl(application);
            problem = await verifyByStaff(member, interaction.user, {
                title: '✅ Application Approved',
                fields: [
                    { name: 'Application', value: url ? `[#${application.id}](${url})` : `#${application.id}` },
                    { name: 'Votes', value: votesText(votes) }
                ]
            });
        } catch (error) {
            console.error(`Applications: could not give the verified role for application ${application.id}:`, error);
            problem = 'refused';
        }
        changed({ ...application, open: false, status: 'approved', decided_by: interaction.user.id });

        if (problem) {
            const why = problem === 'refused'
                ? 'Discord refused the role. Check the bot\'s permissions.'
                : verifyProblemReply(problem, member).replace(/^❌ /, '');
            return say(`⚠️ Approved, but <@${person}> did not get the role: ${why} Give it with /verify once that is fixed.`);
        }

        await directMessage(member, person, `✅ Your application to ${label(community)} was approved. Welcome in!`);
        const announced = await announceOnceRecorded(interaction, community, person, decision, answer,
            `🎉 Please welcome <@${person}>, the newest member of ${label(community)}!`);
        return say(`✅ Approved <@${person}>. They have the verified role.${announcedText(announced)}${answer ? '' : ' The website was slow to answer and will be told shortly.'}`);
    }

    // ---- Deny ----------------------------------------------------------------------

    function denyForm(application) {
        const inChat = Boolean(mainChatFor(application.community));
        return {
            custom_id: `app:deny-form:${application.id}`,
            title: `Deny application #${application.id}`.slice(0, 45),
            components: [
                textInput('reason', inChat ? 'Reason, shown to them and in main chat' : 'Reason, shown to the applicant', {
                    required: false,
                    placeholder: inChat
                        ? 'Optional. They see it, and so do members in the main chat.'
                        : 'Optional. They see it on their application page.'
                }),
                textInput('note', 'Staff note, only staff see it', { required: false, placeholder: 'Optional.' })
            ]
        };
    }

    async function deny(interaction, { community, application }) {
        const say = content => interaction.editReply({ content, allowedMentions: NO_MENTIONS });
        const person = application.discord_id;
        const reason = interaction.fields.getTextInputValue('reason').trim().slice(0, TEXT_MAX);
        const staffNote = interaction.fields.getTextInputValue('note').trim().slice(0, TEXT_MAX);

        const member = await findMember(interaction.guild, person);
        if (member && isVerified(member, community)) {
            closeAsWaived(application);
            return say(`ℹ️ <@${person}> is verified, so they cannot be denied. Their application is closed as "got in another way".`);
        }

        const votes = await countVotes(votesFor, application.id, VOTES_MS);
        const decision = reports.decided(application, {
            decision: 'denied', decidedBy: interaction.user.id,
            reason: reason || undefined, staffNote: staffNote || undefined, votes
        });
        const answer = await within(decision, apiWaitMs);
        if (answer?.outcome === 'refused') return say(`❌ ${refusedText(answer)}`);
        remember(application);
        changed({ ...application, open: false, status: 'denied', decided_by: interaction.user.id });

        // Told before they are removed, while they still share a server with the bot.
        const applyUrl = settingsFor(community)?.applyUrl;
        const told = await directMessage(member, person, [
            `Your application to ${label(community)} was not accepted.`,
            reason ? `\n**Reason:** ${reason}` : '',
            applyUrl ? `\nYou can see it and apply again here: ${applyUrl}` : ''
        ].join('\n'));

        let removed;
        if (!member) {
            removed = 'They were not in the server.';
        } else {
            try {
                await removeFromServer(member, `Application #${application.id} denied`);
                removed = 'Removed from the server. They can rejoin.';
            } catch (error) {
                console.error(`Applications: could not remove ${person} after a denial:`, error);
                removed = `Could not remove them: ${error.message}`;
            }
        }

        // Named as well as mentioned: they were just removed, and Discord may then show the
        // mention as an unknown user.
        const name = safeText(member?.user?.username || application.username, 100);
        const who = name ? `**${name}** (<@${person}>)` : `<@${person}>`;
        const announced = await announceOnceRecorded(interaction, community, person, decision, answer,
            `${who}'s application to ${label(community)} was not accepted.${reason ? `\n**Reason:** ${reason}` : ''}`);

        const url = postUrl(application);
        await alertStaff(community, {
            kind: 'denied',
            title: '❌ Application Denied',
            description: `<@${person}>'s application (#${application.id}) was denied by <@${interaction.user.id}>.${url ? ` ${url}` : ''}`,
            fields: [
                { name: 'Reason', value: reason || 'None given.' },
                ...(staffNote ? [{ name: 'Staff Note', value: staffNote }] : []),
                { name: 'Votes', value: votesText(votes), inline: true },
                { name: 'Told by DM', value: told ? 'Yes' : 'No, their DMs are closed', inline: true },
                { name: 'Removed', value: removed }
            ]
        });

        return say(`❌ Denied <@${person}>. ${removed} ${told ? 'They were told by DM.' : 'Their DMs are closed; the reason is on their application page.'}${announcedText(announced)}${answer ? '' : ' The website was slow to answer and will be told shortly.'}`);
    }

    // ---- Needs info ----------------------------------------------------------------

    function askForm(application) {
        return {
            custom_id: `app:ask-form:${application.id}`,
            title: `Question for application #${application.id}`.slice(0, 45),
            components: [
                textInput('question', 'Question, shown to the applicant', {
                    required: true, placeholder: 'They answer it on their application page.'
                })
            ]
        };
    }

    async function ask(interaction, { community, application }) {
        const say = content => interaction.editReply({ content, allowedMentions: NO_MENTIONS });
        const person = application.discord_id;
        const text = interaction.fields.getTextInputValue('question').trim().slice(0, TEXT_MAX);
        if (!text) return say('❌ Type a question.');

        const answer = await within(reports.asked(application, {
            requestId: interaction.id, askedBy: interaction.user.id, text
        }), apiWaitMs);
        if (answer?.outcome === 'refused') return say(`❌ ${refusedText(answer)}`);
        changed({ ...application, status: 'needs_info', decided_by: interaction.user.id });

        try {
            await interaction.channel?.send({
                embeds: [{
                    title: '❓ Staff asked the applicant',
                    description: `${safeText(text, 1900)}\n\n-# Asked by <@${interaction.user.id}>. Their answer will appear here.`,
                    color: 0xFEE75C
                }],
                allowedMentions: NO_MENTIONS
            });
        } catch (error) {
            console.warn(`Applications: could not add the question to the post for application ${application.id}: ${error.message}`);
        }

        // Pinged where they can see it, since many have DMs closed; a DM if that fails.
        const settings = settingsFor(community);
        const where = settings?.applyUrl ? `: ${settings.applyUrl}` : '.';
        const ping = `<@${person}>, staff have a question about your application. Answer it on your application page${where}`;
        let pinged = null;
        if (settings?.applyChannelId) {
            try {
                const channel = await interaction.guild.channels.fetch(settings.applyChannelId);
                await channel.send({ content: ping, allowedMentions: { parse: [], users: [person] }, flags: MessageFlags.SuppressEmbeds });
                pinged = `They were pinged in <#${settings.applyChannelId}>.`;
            } catch (error) {
                console.warn(`Applications: could not ping ${person} in the apply channel: ${error.message}`);
            }
        }
        if (!pinged) {
            const member = await findMember(interaction.guild, person).catch(() => null);
            pinged = await directMessage(member, person, ping)
                ? 'They were told by DM.'
                : 'They could not be pinged or sent a DM, but the question is on their application page.';
        }

        return say(`❓ Asked. ${pinged}${answer ? '' : ' The website was slow to answer and will be told shortly.'}`);
    }

    // ---- Routing -------------------------------------------------------------------

    async function refuse(interaction, content) {
        const payload = { content, components: [], allowedMentions: NO_MENTIONS };
        if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
        if (interaction.isButton?.() && interaction.message?.flags?.has?.(MessageFlags.Ephemeral)) {
            return interaction.update(payload);
        }
        return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    }

    // Runs `acknowledge` then `work` with the application marked busy. Marked before the
    // first await, so a second press during Discord's round trip is refused. For a decision
    // that closes it, the person is marked too, so the verification hook leaves their
    // applications to this decision; a question closes nothing.
    async function decide(checked, { closes }, acknowledge, work) {
        const { application } = checked;
        busy.add(application.id);
        if (closes) deciding.add(application.discord_id);
        try {
            await acknowledge();
            return await work();
        } finally {
            busy.delete(application.id);
            if (closes) deciding.delete(application.discord_id);
        }
    }

    async function handleComponent(interaction) {
        const parsed = parseId(interaction.customId);
        if (!parsed) return;
        const { action, id } = parsed;

        try {
            if (action === 'approve-no') {
                return await interaction.update({ content: 'Not approved.', components: [] });
            }

            const checked = check(interaction, id);
            if (checked.refusal) return await refuse(interaction, checked.refusal);

            if (action === 'approve') return await askToApprove(interaction, checked.application);
            if (action === 'deny') return await interaction.showModal(denyForm(checked.application));
            if (action === 'ask') return await interaction.showModal(askForm(checked.application));

            if (action === 'approve-yes') {
                return await decide(checked, { closes: true },
                    () => interaction.update({ content: 'Approving…', components: [] }),
                    () => approve(interaction, checked));
            }

            const defer = () => interaction.deferReply({ flags: MessageFlags.Ephemeral });
            if (action === 'deny-form') return await decide(checked, { closes: true }, defer, () => deny(interaction, checked));
            if (action === 'ask-form') return await decide(checked, { closes: false }, defer, () => ask(interaction, checked));
        } catch (error) {
            console.error(`Applications: the ${action} press on application ${id} failed:`, error);
            try {
                await refuse(interaction, '❌ Something went wrong. Check the staff log, then try again.');
            } catch (replyError) {
                console.error('Applications: could not answer the press:', replyError.message);
            }
        }
    }

    return {
        handleComponent,
        announceSaved,
        isDeciding: discordId => deciding.has(discordId),
        wasDecided: id => decided.has(id) && decided.get(id) > now()
    };
}

module.exports = { createDecisions, isDecisionComponent, PREFIX };
