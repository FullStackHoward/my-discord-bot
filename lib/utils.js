// Small helpers shared across features. Nothing here knows about any one feature.

const { MessageFlags } = require('discord.js');
const client = require('./client');
const { isCleanupEnabled } = require('./gamer-id/state');
const { isCleanupEnabled: isIntroductionsCleanupEnabled } = require('./introductions/state');
const {
    VG_GUILD_ID,
    VC_GUILD_ID,
    APP_GUILD_ID,
    ALL_GUILD_IDS,
    SERVER_CONFIGS,
    LOG_CHANNELS,
    TIER_ORDER,
    MEMBER_FETCH_ATTEMPTS,
    MEMBER_FETCH_RETRY_MS,
    APP_CHAT_CHANNEL_ID,
    APP_SUBMIT_CHANNEL_ID,
    APP_SWEEP_ENABLED,
    APP_VERIFICATION_SOURCE_ENABLED,
    ACTIVITY_ROLES_ENABLED,
    GAMER_ID_FORUM_ENV_NAMES,
    MOTW_ENABLED
} = require('./config');

// Guild lookup that falls back to a fetch when the guild isn't warm in cache.
async function resolveGuild(guildId) {
    if (!guildId) return null;
    return client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Discord allows one full member list per guild every 30 seconds. discord.js rejects with
// a GatewayRateLimitError as soon as a second one is refused, and its `data.retry_after`
// (seconds) can be longer than the usual delay, so retrying any sooner would fail again.
function memberFetchRetryDelay(error) {
    const retryAfter = error?.data?.retry_after;
    if (!Number.isFinite(retryAfter)) return MEMBER_FETCH_RETRY_MS;
    return Math.max(MEMBER_FETCH_RETRY_MS, Math.ceil(retryAfter * 1000) + 1000);
}

// Full guild member fetch with a retry. Throws the last error if every attempt fails,
// so callers keep their existing "skip this guild and log it" handling.
async function fetchAllMembers(guild) {
    let lastError;

    for (let attempt = 1; attempt <= MEMBER_FETCH_ATTEMPTS; attempt++) {
        try {
            return await guild.members.fetch();
        } catch (error) {
            lastError = error;
            console.warn(`Member fetch for ${guild.name} failed (attempt ${attempt}/${MEMBER_FETCH_ATTEMPTS}): ${error.message}`);

            if (attempt < MEMBER_FETCH_ATTEMPTS) {
                await sleep(memberFetchRetryDelay(error));
            }
        }
    }

    throw lastError;
}

// True when the bot's highest role sits above the target role, i.e. it can grant/revoke it.
// A member list that came back short is the one genuinely dangerous failure in any
// feature that acts on absence: treating current members as departed would delete the
// wrong thing. This returns the facts and leaves the sentence to the caller, because
// what gets lost differs by feature and that wording ends up in a staff log.
//
// Lives here rather than in lib/gamer-id so any other feature that needs the same check
// can share it instead of copying it.
async function fetchMembersWithRatio(guild, minRatio) {
    let members;

    try {
        members = await fetchAllMembers(guild);
    } catch (error) {
        return { members: null, ok: false, fetched: 0, expected: 0, ratio: 0, error };
    }

    const expected = guild.memberCount || 0;
    const ratio = expected > 0 ? members.size / expected : 1;

    return {
        members,
        ok: ratio >= minRatio,
        fetched: members.size,
        expected,
        ratio,
        error: null
    };
}


function canManageRole(guild, roleId) {
    if (!roleId) return false;

    const role = guild.roles.cache.get(roleId);
    if (!role) {
        console.error(`Role ${roleId} not found in ${guild.name}`);
        return false;
    }

    const botMember = guild.members.me;
    if (!botMember) return false;

    return role.position < botMember.roles.highest.position;
}

// Permission check function
function hasStaffPermission(member, userId, serverConfig) {
    if (serverConfig.staffUserIds.includes(userId)) {
        return true;
    }
    return serverConfig.staffRoleIds.some(roleId => member.roles.cache.has(roleId));
}

function isMainServer(guildId) {
    return guildId === VG_GUILD_ID || guildId === VC_GUILD_ID;
}

function otherMainServerId(guildId) {
    return guildId === VG_GUILD_ID ? VC_GUILD_ID : VG_GUILD_ID;
}

function guildLabel(guildId) {
    if (guildId === VG_GUILD_ID) return 'Vice Gamers';
    if (guildId === VC_GUILD_ID) return 'Vice Creators';
    if (APP_GUILD_ID && guildId === APP_GUILD_ID) return 'the Application Server';
    return guildId;
}

// Warn once at startup about config the new features depend on, so a missing
// .env entry shows up in the PM2 log instead of silently disabling a feature.
function warnAboutMissingConfig() {
    for (const guildId of ALL_GUILD_IDS) {
        if (!LOG_CHANNELS[guildId]) {
            console.warn(`No bot log channel configured for ${guildLabel(guildId)} - staff logs will be skipped.`);
        }
    }

    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        const tiers = SERVER_CONFIGS[guildId]?.tierRoleIds || {};
        const missing = TIER_ORDER.filter(tierName => !tiers[tierName]);
        if (missing.length > 0) {
            console.warn(`Missing tier role IDs for ${guildLabel(guildId)}: ${missing.join(', ')} - members holding them are not recognized as subscribers by the activity roles, so they can be labeled and would appear purgeable.`);
        }
    }

    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        const radar = SERVER_CONFIGS[guildId]?.radar || {};
        if (!radar.roleId && !radar.channelId) continue; // Radar deliberately off here
        if (!radar.roleId || !radar.channelId) {
            console.warn(`Vice Radar is half-configured for ${guildLabel(guildId)} - both the role and the channel are required, so Radar is disabled there.`);
        }

        // Only ever a warning. These two name the places a lone player is pointed at when
        // nobody else on Radar is playing their game; without an id the DM still names
        // the channel as plain text, so a missing one costs a clickable link and nothing
        // more. Radar is never disabled over them.
        const missing = [
            !radar.gameForumsChannelId && 'game forums',
            !radar.gameChatChannelId && 'game chat'
        ].filter(Boolean);

        if (missing.length > 0) {
            console.warn(`Vice Radar: no ${missing.join(' or ')} channel ID for ${guildLabel(guildId)} - the DM sent when nobody else on Radar is playing your game will name ${missing.length === 1 ? 'it' : 'them'} as plain text instead of linking.`);
        }
    }

    if (!APP_GUILD_ID) {
        // Stated rather than warned: running without one is a supported setup.
        console.log('No Application Server configured (APP_GUILD_ID is unset) - its sweep, auto-kick and verification source are all off.');
    } else {
        // Always stated, on or off, so a restart confirms that a change to either one took.
        console.log(`Application Server sweep is ${APP_SWEEP_ENABLED ? 'ON' : 'OFF - no reminders or removals there'}.`);
        console.log(`Application Server as a verification source is ${APP_VERIFICATION_SOURCE_ENABLED ? 'ON' : 'OFF - the Accepted role no longer verifies anyone on the main servers'}.`);

        if (APP_SWEEP_ENABLED && !APP_VERIFICATION_SOURCE_ENABLED) {
            console.warn('The Application Server sweep is ON while its Accepted role no longer verifies anyone - accepted applicants are still told to join a main server, and will wait there unverified until staff run /verify. Turn the sweep off as well.');
        }

        const appConfig = SERVER_CONFIGS[APP_GUILD_ID] || {};

        if (!appConfig.pendingRoleId) {
            console.warn('No APP_PENDING_ROLE configured - applicants under review cannot be told apart from people who never applied, so apply reminders and their kicks are disabled.');
        }

        if (!appConfig.deniedRoleId) {
            console.warn('No APP_DENIED_ROLE configured - denied applicants will not be removed, and apply reminders are disabled.');
        }

        if (!APP_CHAT_CHANNEL_ID) {
            console.warn('No APP_CHAT configured - application reminders will be skipped, so nobody will be removed for not applying or not joining.');
        }

        if (!APP_SUBMIT_CHANNEL_ID) {
            console.warn('No APP_SUBMIT_CHANNEL configured - the apply reminder will say #submit-your-application as plain text instead of linking the channel.');
        }
    }

    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        const activity = SERVER_CONFIGS[guildId]?.activity || {};
        if (!activity.activeRoleId && !activity.inactiveRoleId) continue; // deliberately off here
        if (!activity.activeRoleId || !activity.inactiveRoleId) {
            console.warn(`Activity roles are half-configured for ${guildLabel(guildId)} - both the Active and Inactive role IDs are required, so activity labeling is disabled there.`);
        }
    }

    const anyActivityConfigured = [VG_GUILD_ID, VC_GUILD_ID].some(guildId => {
        const activity = SERVER_CONFIGS[guildId]?.activity || {};
        return activity.activeRoleId && activity.inactiveRoleId;
    });

    if (anyActivityConfigured && !ACTIVITY_ROLES_ENABLED) {
        console.warn('ACTIVITY_ROLES_ENABLED is not true - activity signals are recorded and the daily sweep reports what it would do, but no Active/Inactive role is ever applied and /purge refuses to run.');
    }

    if (!process.env.VICER_ADMIN) {
        console.warn('No VICER_ADMIN configured - /purge, /purge-exempt, /activity, /gamer-id-sweep, /intros-sweep and /motw will deny everyone, and !announce / /announce are also disabled.');
    }

    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        const lobbyConfig = SERVER_CONFIGS[guildId]?.lobby || {};

        if (!lobbyConfig.channelId) continue;
        if (!lobbyConfig.defaultVoiceChannelId) {
            console.warn(`LFG lobbies are enabled for ${guildLabel(guildId)} but no default voice channel is set - hosts can still pick one per lobby.`);
        }
    }

    const gamerIdForum = SERVER_CONFIGS[VG_GUILD_ID]?.gamerId?.forumChannelId;

    if (!gamerIdForum) {
        console.warn(`No gamer ID forum configured (${GAMER_ID_FORUM_ENV_NAMES.join(' or ')}) - departed members' gamer ID posts are not cleaned up.`);
    } else if (!isCleanupEnabled(VG_GUILD_ID)) {
        console.warn('Gamer ID automatic cleanup is OFF - leaves and the daily reconcile report what they would remove but delete nothing. Run /gamer-id-cleanup enable to switch it on. /gamer-id-sweep deletes on Confirm either way.');
    }

    // Member of the Week needs both the role and the channel; one without the other is
    // almost certainly a typo, so it is called out rather than silently ignored.
    let anyMotwConfigured = false;

    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        const motw = SERVER_CONFIGS[guildId]?.motw || {};
        if (!motw.roleId && !motw.channelId) continue; // deliberately off here

        if (!motw.roleId || !motw.channelId) {
            console.warn(`Member of the Week is half-configured for ${guildLabel(guildId)} - both the role and the channel are required, so it is disabled there.`);
        } else {
            anyMotwConfigured = true;
        }
    }

    if (anyMotwConfigured && !MOTW_ENABLED) {
        console.warn('MOTW_ENABLED is not true - Member of the Week counts messages and writes a staff-log rehearsal each Monday, but posts nothing and changes no role.');
    }

    // Unset is a valid choice (no introductions forum there), so only the OFF state of a
    // configured server earns a line.
    for (const guildId of [VG_GUILD_ID, VC_GUILD_ID]) {
        if (!SERVER_CONFIGS[guildId]?.introductions?.forumChannelId) continue;

        if (!isIntroductionsCleanupEnabled(guildId)) {
            console.warn(`Introductions automatic cleanup is OFF for ${guildLabel(guildId)} - leaves and the daily reconcile report which threads they would delete but delete nothing. Run /intros-cleanup enable there to switch it on. /intros-sweep deletes on Confirm either way.`);
        }
    }
}

// An interaction may already have been replied to or deferred by the time an error
// lands, and each of those needs a different call. Never throws.
async function respondWithError(interaction, content) {
    const payload = { content, flags: MessageFlags.Ephemeral };

    try {
        if (interaction.deferred || interaction.replied) {
            await interaction.followUp(payload);
        } else {
            await interaction.reply(payload);
        }
    } catch (error) {
        console.error('Failed to send interaction error reply:', error);
    }
}

module.exports = {
    resolveGuild,
    sleep,
    fetchAllMembers,
    fetchMembersWithRatio,
    canManageRole,
    hasStaffPermission,
    isMainServer,
    otherMainServerId,
    guildLabel,
    warnAboutMissingConfig,
    respondWithError,
};
