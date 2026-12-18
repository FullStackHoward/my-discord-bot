// Verification: who gets the verified role.

const { MessageFlags } = require('discord.js');
const { SERVER_CONFIGS, LOG_COLORS } = require('./config');
const { sendStaffLog, errorField } = require('./staff-log');
const {
    resolveGuild,
    canManageRole,
    hasStaffPermission,
    guildLabel,
    isMainServer,
    respondWithError
} = require('./utils');

// ---------------------------------------------------------------------------
// Granting the verified role
// ---------------------------------------------------------------------------

// Told about every member who gets the verified role, by any route, after the role is on.
// The applications feature closes their open applications this way. Never awaited.
let onVerified = null;
function setVerifiedListener(listener) {
    onVerified = listener;
}

// Told about everyone who joins a main server and is not verified on joining, so the
// applications feature can tell them what to do. Never awaited.
let onUnverifiedJoin = null;
function setJoinListener(listener) {
    onUnverifiedJoin = listener;
}

// The one place the verified role is granted. Every route goes through here so each does
// the same things in the same order: the role, then the staff log. Who is due the role, and whether the bot may grant it, is the caller's to check.
//
// `log` is the staff log entry. `onGranted` runs as soon as the role is on, ahead of the
// slower steps, for a caller with somebody waiting on an answer. `by` is the id of the staff
// member who let them in by hand, if one did. Throws if Discord refuses the role, with
// nothing logged.
async function grantVerified(member, { log, auditReason, onGranted, by }) {
    const guildId = member.guild.id;

    await member.roles.add(member.guild.roles.cache.get(SERVER_CONFIGS[guildId].verifiedRoleId), auditReason);
    if (onVerified) {
        try {
            onVerified(member, { byStaffId: by });
        } catch (error) {
            console.error('Could not report a verification:', error);
        }
    }
    if (onGranted) await onGranted();

    await sendStaffLog(guildId, log);
}

// A staff decision to let somebody in: the role here, then on every other server they are
// in. Returns what stopped it, or null once they are verified. Whether `staffUser` is
// allowed to is the caller's to check. Throws if Discord refuses the role. `title` and
// `fields` change the staff log entry, for an approved application.
async function verifyByStaff(member, staffUser, { onGranted, title = '✅ Manually Verified', fields = [] } = {}) {
    const guildId = member.guild.id;
    const { verifiedRoleId } = SERVER_CONFIGS[guildId];

    if (!member.guild.roles.cache.has(verifiedRoleId)) return 'role-missing';
    if (!canManageRole(member.guild, verifiedRoleId)) return 'role-too-high';
    if (member.roles.cache.has(verifiedRoleId)) return 'already-verified';

    await grantVerified(member, {
        onGranted,
        by: staffUser.id,
        log: {
            color: LOG_COLORS.verifyManual,
            title,
            description: `**${member.user.tag}** (<@${member.id}>) was verified in ${guildLabel(guildId)}.`,
            fields: [
                { name: 'Verified By', value: `**${staffUser.tag}** (<@${staffUser.id}>)` },
                ...fields
            ]
        }
    });
    console.log(`${staffUser.tag} verified ${member.user.tag} in ${member.guild.name} (${guildId})`);

    await autoVerifyInOtherServers(member.id, guildId);
    return null;
}

// What /verify and !verify answer when verifyByStaff stops short.
function verifyProblemReply(problem, member) {
    if (problem === 'role-missing') return '❌ Verified role not found. Please check the role ID configuration for this server.';
    if (problem === 'role-too-high') return '❌ I cannot assign this role. My role must be positioned above the verified role in server settings.';
    return `❌ ${member.user.tag} is already verified.`;
}

// Handle member joining a server

async function handleGuildMemberAdd(member) {
    // Hoisted out of the try so the catch below knows which log channel to use.
    const guildId = member.guild.id;

    try {
        const serverConfig = SERVER_CONFIGS[guildId];

        if (!serverConfig) {
            console.log(`Member joined unconfigured server: ${guildId}`);
            return;
        }

        console.log(`${member.user.tag} joined ${member.guild.name} (${guildId})`);

        await sendStaffLog(guildId, {
            color: LOG_COLORS.join,
            title: '📥 Member Joined',
            description: `**${member.user.tag}** (<@${member.id}>) joined ${guildLabel(guildId)}.`,
            fields: [
                { name: 'Account Created', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
                { name: 'Member Count', value: `${member.guild.memberCount}`, inline: true }
            ]
        });

        const verificationSource = await checkAutoVerificationSource(member.user.id, guildId);

        if (verificationSource.shouldVerify && canManageRole(member.guild, serverConfig.verifiedRoleId)) {
            const verificationBasis = verificationSource.fromOtherMainServer
                ? 'being verified on the other main server'
                : 'being verified in another Vice Community server';

            await grantVerified(member, {
                log: {
                    color: LOG_COLORS.verifyAuto,
                    title: '✅ Auto-Verified',
                    description: `**${member.user.tag}** (<@${member.id}>) was auto-verified in ${guildLabel(guildId)} on join.`,
                    fields: [
                        { name: 'Source', value: `Verified from ${verificationBasis}.` }
                    ]
                }
            });
            console.log(`Auto-verified ${member.user.tag} in ${member.guild.name}`);

            try {
                if (verificationSource.fromOtherMainServer) {
                    await member.send(`✅ You've been automatically verified in **${member.guild.name}** based on your verification status in another Vice Community server.`);
                }
            } catch (dmError) {
                console.log(`Could not send DM to ${member.user.tag}`);
            }
        } else if (verificationSource.shouldVerify) {
            console.error(`Cannot auto-verify ${member.user.tag} in ${member.guild.name} - missing verified role or role hierarchy issue`);

            await sendStaffLog(guildId, {
                color: LOG_COLORS.error,
                title: '⚠️ Auto-Verify Failed',
                description: `**${member.user.tag}** (<@${member.id}>) should have been auto-verified in ${guildLabel(guildId)}, but the role could not be granted.`,
                fields: [
                    { name: 'Reason', value: 'The verified role is missing, or the bot\'s highest role sits below it.' }
                ],
                footer: 'Fix the role setup, then verify this member manually with !verify.'
            });
        } else if (onUnverifiedJoin && isMainServer(guildId)) {
            Promise.resolve()
                .then(() => onUnverifiedJoin(member))
                .catch(error => console.error('Could not send the join message:', error));
        }
    } catch (error) {
        console.error('Error in guildMemberAdd event:', error);

        await sendStaffLog(guildId, {
            color: LOG_COLORS.error,
            title: '⚠️ Join Handler Failed',
            description: `Something went wrong while processing **${member.user.tag}** (<@${member.id}>) joining ${guildLabel(guildId)}. They may not have been verified.`,
            fields: [errorField(error)],
            footer: 'The hourly reconciliation pass will retry anything that was missed.'
        });
    }
}

// Function to check if a user should be auto-verified and identify the source
async function checkAutoVerificationSource(userId, joinedGuildId) {
    try {
        let fromOtherMainServer = false;
        let shouldVerify = false;

        const mainServers = [process.env.VG_GUILD_ID, process.env.VC_GUILD_ID];

        for (const [serverId, config] of Object.entries(SERVER_CONFIGS)) {
            if (serverId === joinedGuildId) continue;

            const guild = await resolveGuild(serverId);
            if (!guild) {
                console.log(`Guild ${serverId} not found`);
                continue;
            }

            try {
                const member = await guild.members.fetch(userId);

                if (member && member.roles.cache.has(config.verifiedRoleId)) {
                    console.log(`User ${userId} is verified in ${guild.name}`);
                    shouldVerify = true;

                    if (mainServers.includes(serverId) && mainServers.includes(joinedGuildId)) {
                        fromOtherMainServer = true;
                    }
                }
            } catch (fetchError) {
                // User is not in this guild, continue checking others
            }
        }

        return {
            shouldVerify,
            fromOtherMainServer
        };
    } catch (error) {
        console.error('Error checking auto-verification:', error);

        await sendStaffLog(joinedGuildId, {
            color: LOG_COLORS.error,
            title: '⚠️ Verification Check Failed',
            description: `Could not work out whether <@${userId}> should be auto-verified in ${guildLabel(joinedGuildId)}, so they were left unverified.`,
            fields: [errorField(error)],
            footer: 'The hourly reconciliation pass will retry.'
        });

        return { shouldVerify: false, fromOtherMainServer: false };
    }
}

// Slash-command form of !verify. Same checks, same order, same downstream calls.
async function handleVerifyCommand(interaction) {
    try {
        const guildId = interaction.guildId;
        const serverConfig = SERVER_CONFIGS[guildId];

        if (!serverConfig) {
            return interaction.reply({ content: '❌ This bot is not configured for this server.', flags: MessageFlags.Ephemeral });
        }

        if (!hasStaffPermission(interaction.member, interaction.user.id, serverConfig)) {
            return interaction.reply({ content: '❌ You don\'t have permission to verify users.', flags: MessageFlags.Ephemeral });
        }

        // Unlike a mention, the user option can resolve someone who isn't in this server.
        const targetUser = interaction.options.getMember('user');
        if (!targetUser) {
            return interaction.reply({ content: '❌ That user is not a member of this server.', flags: MessageFlags.Ephemeral });
        }

        const problem = await verifyByStaff(targetUser, interaction.user, {
            // Public, like the old message.reply, so the rest of staff sees the action.
            onGranted: () => interaction.reply(`✅ ${targetUser.user.tag} has been verified!`)
        });

        if (problem) {
            return interaction.reply({ content: verifyProblemReply(problem, targetUser), flags: MessageFlags.Ephemeral });
        }
    } catch (error) {
        console.error('Error during verification:', error);
        await respondWithError(interaction, '❌ An error occurred while verifying the user. Please check bot permissions.');
    }
}

// Function to auto-verify user in other servers after manual verification
async function autoVerifyInOtherServers(userId, verifiedInGuildId) {
    try {
        for (const [serverId, config] of Object.entries(SERVER_CONFIGS)) {
            if (serverId === verifiedInGuildId) continue;

            const guild = await resolveGuild(serverId);
            if (!guild) continue;

            try {
                const member = await guild.members.fetch(userId);

                if (member && !member.roles.cache.has(config.verifiedRoleId) && canManageRole(guild, config.verifiedRoleId)) {
                    await grantVerified(member, {
                        log: {
                            color: LOG_COLORS.verifyAuto,
                            title: '✅ Auto-Verified',
                            description: `**${member.user.tag}** (<@${member.id}>) was auto-verified in ${guildLabel(serverId)}.`,
                            fields: [
                                { name: 'Source', value: `Manually verified on ${guildLabel(verifiedInGuildId)}.` }
                            ]
                        }
                    });
                    console.log(`Auto-verified ${member.user.tag} in ${guild.name} after manual verification`);
                }
            } catch (fetchError) {
                // User is not in this guild, continue
            }
        }
    } catch (error) {
        console.error('Error auto-verifying in other servers:', error);
    }
}

// In-memory equivalent of checkAutoVerificationSource, using the member lists
// already fetched for this sweep.
function isVerifiedElsewhere(userId, currentGuildId, guildMembers) {
    for (const [serverId, entry] of guildMembers.entries()) {
        if (serverId === currentGuildId) continue;

        const member = entry.members.get(userId);
        if (member && member.roles.cache.has(SERVER_CONFIGS[serverId].verifiedRoleId)) {
            return true;
        }
    }
    return false;
}

module.exports = {
    grantVerified,
    setVerifiedListener,
    setJoinListener,
    verifyByStaff,
    verifyProblemReply,
    handleGuildMemberAdd,
    checkAutoVerificationSource,
    handleVerifyCommand,
    autoVerifyInOtherServers,
    isVerifiedElsewhere,
};
