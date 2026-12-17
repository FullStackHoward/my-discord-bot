// ---------------------------------------------------------------------------
// Applications: the message for someone who joins without being let in
// ---------------------------------------------------------------------------
//
// Asks the API, as they join, whether they have applied. Most have, since the websites send
// people here after they apply: they are told to wait. Anyone else is told how to apply,
// and if the API does not answer the message is true either way. Posted in the apply
// channel with a mention, which they can always see, and also sent as a DM if theirs are
// open. A DM that fails is not tried again.
//
// Nothing is sent where the apply channel is not set. While a community is not accepting
// applications, only people who already applied are messaged.

const { MessageFlags } = require('discord.js');
const { plainLine } = require('./text');

// communityOf(guildId) -> community or null. findPeople(ids) -> Map of what the API knows.
// syncPostsNow() posts their application now rather than at the next sync.
function createJoin({ communityOf, label, settingsFor, findPeople, isStaff, syncPostsNow }) {
    // { kind, elsewhere }. kind: 'applied' here, 'elsewhere' (open only in the other
    // community, which lets them in here too once approved), 'not-applied' or 'unknown'.
    async function standing(member, community) {
        let people;
        try {
            people = await findPeople([member.id]);
        } catch (error) {
            console.warn(`Applications: could not look up ${member.id} as they joined: ${error.message}`);
            return { kind: 'unknown' };
        }
        const person = people?.get?.(member.id);
        if (!person) return { kind: 'unknown' };
        const here = person.communities?.[community];
        // An older API says only whether they applied anywhere.
        if (!here) return { kind: person.has_open_application ? 'unknown' : 'not-applied' };
        if (here.open) return { kind: 'applied' };
        const elsewhere = Object.keys(person.communities).find(other => other !== community && person.communities[other]?.open);
        if (elsewhere) return { kind: 'elsewhere', elsewhere };
        // Open somewhere the bot does not know by name: never told they will be removed.
        if (person.has_open_application) return { kind: 'unknown' };
        return { kind: 'not-applied' };
    }

    // `who` starts the message: a mention in the channel, nothing in a DM. The channel post
    // is in the waiting room itself, so it never names it. A DM's "here" would be the DM,
    // so the DM names the channel where it has to.
    function message({ kind, elsewhere }, community, settings, who) {
        const name = label(community);
        const hello = `👋 Welcome to ${name}${who ? `, ${who}` : ''}!`;
        const applyUrl = settings.applyUrl;
        const room = `<#${settings.waitingRoomChannelId || settings.applyChannelId}>`;
        const sayItWhere = who ? 'here' : `in ${room}`;
        const referred = `Were you referred by a member? Say so ${sayItWhere} and staff can let you in.`;
        const deadline = settings.kicksOn
            ? ` Please apply within ${settings.kickHours} hours of joining, or you will be removed (you can always rejoin).`
            : '';
        const paragraphs = (...parts) => [hello, ...parts.filter(Boolean)].join('\n\n');

        if (kind === 'applied') {
            return paragraphs(
                'We have your application. Hold tight while staff look at it: the rest of the server opens up once it is approved.',
                applyUrl && `You can check on it here: ${applyUrl}`
            );
        }
        if (kind === 'elsewhere') {
            return paragraphs(`We have your application to ${label(elsewhere)}. Once it is approved you get in here too, so hold tight while staff look at it.`);
        }
        if (kind === 'not-applied') {
            // Someone who applied with another Discord account looks like they have not applied.
            const otherAccount = 'Already applied? Check that you signed in on the application page with this same Discord account.';
            return paragraphs(
                `To join in, apply here: ${applyUrl}`,
                `Staff look at each application, so hold tight until they decide.${deadline}`,
                `${otherAccount}\n${referred}`
            );
        }
        return paragraphs(
            `If you have already applied, hold tight while staff look at your application. If not, apply here: ${applyUrl}`,
            referred
        );
    }

    async function handleJoin(member) {
        const community = communityOf(member.guild.id);
        if (!community || member.user?.bot || isStaff(member, community)) return;
        const settings = settingsFor(community);
        if (!settings?.applyChannelId) return;

        const found = await standing(member, community);
        if (found.kind === 'applied') void Promise.resolve(syncPostsNow()).catch(() => {});
        const needsApplyPage = found.kind === 'not-applied' || found.kind === 'unknown';
        if (needsApplyPage && (!settings.accepting || !settings.applyUrl)) return;

        const tag = plainLine(member.user?.username || member.id, 100);
        try {
            const channel = await member.guild.channels.fetch(settings.applyChannelId);
            await channel.send({
                content: message(found, community, settings, `<@${member.id}>`),
                allowedMentions: { parse: [], users: [member.id] },
                flags: MessageFlags.SuppressEmbeds
            });
        } catch (error) {
            console.warn(`Applications: could not post the join message for ${tag}: ${error.message}`);
        }
        try {
            await member.send({ content: message(found, community, settings, null), allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds });
        } catch (error) {
            console.log(`Applications: could not DM ${tag} the join message: ${error.message}`);
        }
    }

    return { handleJoin };
}

module.exports = { createJoin };
