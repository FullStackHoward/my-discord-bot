// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

const { ApplicationCommandOptionType, PermissionFlagsBits } = require('discord.js');
const client = require('./client');
const { ALL_GUILD_IDS, LOG_COLORS } = require('./config');
const { sendStaffLog, errorField } = require('./staff-log');
const { guildLabel } = require('./utils');
const { handleVerifyCommand } = require('./verification');
const { handleAnnounceCommand } = require('./announcements');
const { RADAR_COMMAND, radarConfigFor, handleViceRadarCommand, isRadarButton, handleRadarButton } = require('./radar');
const gameDigest = require('./radar/game-digest');
const {
    RADAR_DM_GAMES_COMMAND,
    handleRadarDmGamesCommand,
    handleRadarDmGamesAutocomplete,
    handleDmGameComponent,
    isDmGameComponent
} = require('./radar/dm-games/commands');
const {
    DIGEST_PREVIEW_COMMAND,
    RADAR_GAMES_COMMAND,
    handleDigestPreview,
    handleRadarGames
} = require('./radar/game-digest/commands');
const { activityConfigFor } = require('./activity');
const {
    handlePurgeCommand,
    handlePurgeExemptCommand,
    handlePurgeButton,
    isPurgeButton,
    handleExemptClearButton,
    isExemptClearButton
} = require('./activity/purge');
const { handleActivityCommand } = require('./activity/report');
const { gamerIdConfigFor } = require('./gamer-id');
const lobby = require('./lobby');
const {
    GAMER_ID_COMMAND,
    GAMER_ID_CLEANUP_COMMAND,
    handleGamerIdSweepCommand,
    handleGamerIdCleanupCommand,
    handleGamerIdButton,
    isGamerIdButton
} = require('./gamer-id/command');
const { introductionsConfigFor } = require('./introductions');
const {
    INTROS_SWEEP_COMMAND,
    INTROS_CLEANUP_COMMAND,
    handleIntrosSweepCommand,
    handleIntrosCleanupCommand,
    handleIntrosButton,
    isIntrosButton
} = require('./introductions/command');
const { motwConfigFor } = require('./motw');
const { MOTW_COMMAND, handleMotwCommand } = require('./motw/command');
const { qotdConfigFor } = require('./qotd');
const {
    QOTD_COMMAND,
    handleQotdCommand,
    handleQotdAutocomplete,
    handleQotdButton,
    isQotdButton
} = require('./qotd/command');
const applications = require('./applications');
const { isDecisionComponent } = require('./applications/decisions');
const { isWaitingRoomComponent } = require('./applications/waiting-room');

// These run alongside the !verify / !announce prefix handlers above. The two systems
// are independent, so the old commands stay live until the slash versions are
// confirmed working in production.
const SLASH_COMMANDS = [
    {
        name: 'verify',
        description: 'Manually verify a member in this server',
        options: [
            {
                name: 'user',
                description: 'The member to verify',
                type: ApplicationCommandOptionType.User,
                required: true
            }
        ]
    },
    {
        name: 'announce',
        description: 'Post an announcement to the Vicers community site',
        options: [
            {
                name: 'title',
                description: 'Announcement title',
                type: ApplicationCommandOptionType.String,
                required: true
            },
            {
                name: 'content',
                description: 'Announcement body',
                type: ApplicationCommandOptionType.String,
                required: true
            },
            {
                name: 'link',
                description: 'Optional link to include with the announcement',
                type: ApplicationCommandOptionType.String,
                required: false
            }
        ]
    }
];

// Owner-only activity commands. default_member_permissions hides them from the picker
// for regular members; the real gate is the VICER_ADMIN check inside each handler, since
// an Administrator can still see commands restricted this way.
const ACTIVITY_COMMANDS = [
    {
        name: 'activity',
        description: 'View who counts as active in this server',
        defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
        options: [
            {
                name: 'summary',
                description: 'Counts of active, inactive, Ghost and exempt members',
                type: ApplicationCommandOptionType.Subcommand,
                options: [
                    {
                        name: 'list',
                        description: 'Attach a full list of active members',
                        type: ApplicationCommandOptionType.Boolean,
                        required: false
                    }
                ]
            },
            {
                name: 'user',
                description: 'Activity details for one member',
                type: ApplicationCommandOptionType.Subcommand,
                options: [
                    {
                        name: 'member',
                        description: 'The member to look up',
                        type: ApplicationCommandOptionType.User,
                        required: true
                    }
                ]
            }
        ]
    },
    {
        name: 'purge-exempt',
        description: 'Manage members excluded from activity labeling and purges',
        defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
        options: [
            {
                name: 'add',
                description: 'Exempt a member from activity labeling and purges',
                type: ApplicationCommandOptionType.Subcommand,
                options: [
                    { name: 'user', description: 'The member to exempt', type: ApplicationCommandOptionType.User, required: true },
                    { name: 'note', description: 'Why they are exempt', type: ApplicationCommandOptionType.String, required: false }
                ]
            },
            {
                name: 'remove',
                description: 'Return a member to normal activity labeling',
                type: ApplicationCommandOptionType.Subcommand,
                options: [
                    { name: 'user', description: 'The member to un-exempt', type: ApplicationCommandOptionType.User, required: true }
                ]
            },
            {
                name: 'list',
                description: 'Show every manually exempted member',
                type: ApplicationCommandOptionType.Subcommand
            },
            {
                name: 'clear',
                description: 'Remove manual exemptions and return those members to normal activity labeling',
                type: ApplicationCommandOptionType.Subcommand,
                options: [
                    {
                        name: 'note_contains',
                        description: 'Only clear entries whose note contains this text (default: clear all)',
                        type: ApplicationCommandOptionType.String,
                        required: false
                    }
                ]
            }
        ]
    },
    {
        // Deliberately has no "days" option: the labels are the only time rules, and this
        // command acts on whoever currently holds the role it is pointed at.
        name: 'purge',
        description: 'Preview and remove Ghost or Inactive members (owner only, always confirms first)',
        defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
        options: [
            {
                name: 'target',
                description: 'Which label to purge? Choose every time.',
                type: ApplicationCommandOptionType.String,
                required: true,
                choices: [
                    { name: 'ghosts', value: 'ghosts' },
                    { name: 'inactive', value: 'inactive' },
                    { name: 'both', value: 'both' }
                ]
            },
            {
                // Required on purpose: whether to DM people before removing them is a
                // decision worth making explicitly on every run, and a default is the
                // kind of thing that gets forgotten.
                name: 'send_dm',
                description: 'DM each member before removing them? Choose every time.',
                type: ApplicationCommandOptionType.Boolean,
                required: true
            }
        ]
    }
];

// Guild-scoped rather than global: guild commands appear instantly and only show up
// in our two servers. Re-registering an identical definition is a no-op on Discord's
// side, so running this on every startup needs no separate deploy step.
async function registerSlashCommands() {
    for (const guildId of ALL_GUILD_IDS) {

        // Built per guild so /vice-radar and the activity commands only show up in
        // servers where those features are actually configured.
        const commands = [...SLASH_COMMANDS];
        if (radarConfigFor(guildId)) commands.push(RADAR_COMMAND, RADAR_DM_GAMES_COMMAND);
        // Vice Gamers only, so the two owner-only digest commands do not appear in a
        // server that has no digest to preview.
        if (gameDigest.isDigestGuild(guildId)) commands.push(DIGEST_PREVIEW_COMMAND, RADAR_GAMES_COMMAND);
        if (activityConfigFor(guildId)) commands.push(...ACTIVITY_COMMANDS);
        if (gamerIdConfigFor(guildId)) commands.push(GAMER_ID_COMMAND, GAMER_ID_CLEANUP_COMMAND);
        if (introductionsConfigFor(guildId)) commands.push(INTROS_SWEEP_COMMAND, INTROS_CLEANUP_COMMAND);
        if (motwConfigFor(guildId)) commands.push(MOTW_COMMAND);
        if (qotdConfigFor(guildId)) commands.push(QOTD_COMMAND);
        if (lobby.lobbyConfigFor(guildId)) commands.push(...lobby.LOBBY_COMMANDS);

        try {
            await client.application.commands.set(commands, guildId);
            console.log(`Registered ${commands.length} slash command(s) in ${guildLabel(guildId)}`);
        } catch (error) {
            // A bot invited without the applications.commands scope fails here. The bot
            // keeps running and the !verify / !announce prefix commands still work.
            console.error(`Failed to register slash commands in ${guildLabel(guildId)}:`, error);

            void sendStaffLog(guildId, {
                color: LOG_COLORS.error,
                title: '⚠️ Slash Command Registration Failed',
                description: `Slash commands could not be registered in ${guildLabel(guildId)}.`,
                fields: [errorField(error)],
                footer: 'Check that the bot was invited with the applications.commands scope.'
            });
        }
    }
}

async function handleInteractionCreate(interaction) {
    // Autocomplete, selects and modal submits were all dropped before the LFG feature
    // existed, so each gets its own branch ahead of the button and chat-input handling.
    if (interaction.isAutocomplete()) {
        try {
            if (interaction.commandName === 'radar-dm-games') {
                await handleRadarDmGamesAutocomplete(interaction);
            } else if (interaction.commandName === 'qotd') {
                await handleQotdAutocomplete(interaction);
            } else {
                await lobby.handleLobbyAutocomplete(interaction);
            }
        } catch (error) {
            console.error('Error handling autocomplete:', error);
        }
        return;
    }

    if (interaction.isStringSelectMenu()) {
        if (isDmGameComponent(interaction.customId)) {
            try {
                await handleDmGameComponent(interaction);
            } catch (error) {
                console.error('Error handling a Vice Radar DM games select:', error);
            }
            return;
        }

        if (!lobby.isLobbyComponent(interaction.customId)) return;

        try {
            await lobby.handleLobbySelect(interaction);
        } catch (error) {
            console.error('Error handling a select menu:', error);
        }
        return;
    }

    if (interaction.isModalSubmit()) {
        if (isDecisionComponent(interaction.customId)) {
            await applications.handleDecisionComponent(interaction);
            return;
        }

        if (!lobby.isLobbyComponent(interaction.customId)) return;

        try {
            await lobby.handleLobbyModal(interaction);
        } catch (error) {
            console.error('Error handling a modal submit:', error);
        }
        return;
    }

    // The purge confirm/cancel buttons route through here rather than a collector, so
    // the gating is explicit and does not depend on collector behavior for ephemeral
    // replies. handlePurgeButton re-checks the owner on every press.
    if (interaction.isButton()) {
        // Application posts. Handles its own errors.
        if (isDecisionComponent(interaction.customId)) {
            await applications.handleDecisionComponent(interaction);
            return;
        }

        // Held waiting room removals. Handles its own errors.
        if (isWaitingRoomComponent(interaction.customId)) {
            await applications.handleWaitingRoomComponent(interaction);
            return;
        }

        if (isPurgeButton(interaction.customId)) {
            try {
                await handlePurgeButton(interaction);
            } catch (error) {
                console.error('Error handling a purge button press:', error);
            }
            return;
        }

        if (isExemptClearButton(interaction.customId)) {
            try {
                await handleExemptClearButton(interaction);
            } catch (error) {
                console.error('Error handling an exemption clear button press:', error);
            }
            return;
        }

        if (isGamerIdButton(interaction.customId)) {
            try {
                await handleGamerIdButton(interaction);
            } catch (error) {
                console.error('Error handling a gamer ID sweep button press:', error);
            }
            return;
        }

        // /qotd replace and delete. Re-checks the owner on every press.
        if (isQotdButton(interaction.customId)) {
            try {
                await handleQotdButton(interaction);
            } catch (error) {
                console.error('Error handling a /qotd button press:', error);
            }
            return;
        }

        if (isIntrosButton(interaction.customId)) {
            try {
                await handleIntrosButton(interaction);
            } catch (error) {
                console.error('Error handling an introductions sweep button press:', error);
            }
            return;
        }

        // Ahead of isRadarButton: these share the radar: prefix, and the match button
        // handler would answer them "that match has ended".
        if (isDmGameComponent(interaction.customId)) {
            try {
                await handleDmGameComponent(interaction);
            } catch (error) {
                console.error('Error handling a Vice Radar DM games button press:', error);
            }
            return;
        }

        if (isRadarButton(interaction.customId)) {
            try {
                await handleRadarButton(interaction);
            } catch (error) {
                console.error('Error handling a Vice Radar button press:', error);
            }
            return;
        }

        if (lobby.isLobbyComponent(interaction.customId)) {
            try {
                await lobby.handleLobbyButton(interaction);
            } catch (error) {
                console.error('Error handling an LFG button press:', error);
            }
            return;
        }

        return;
    }

    if (!interaction.isChatInputCommand()) return;

    try {
        if (interaction.commandName === 'verify') {
            await handleVerifyCommand(interaction);
        } else if (interaction.commandName === 'announce') {
            await handleAnnounceCommand(interaction);
        } else if (interaction.commandName === 'vice-radar') {
            await handleViceRadarCommand(interaction);
        } else if (interaction.commandName === 'radar-digest-preview') {
            await handleDigestPreview(interaction);
        } else if (interaction.commandName === 'radar-games') {
            await handleRadarGames(interaction);
        } else if (interaction.commandName === 'radar-dm-games') {
            await handleRadarDmGamesCommand(interaction);
        } else if (interaction.commandName === 'activity') {
            await handleActivityCommand(interaction);
        } else if (interaction.commandName === 'purge-exempt') {
            await handlePurgeExemptCommand(interaction);
        } else if (interaction.commandName === 'purge') {
            await handlePurgeCommand(interaction);
        } else if (interaction.commandName === 'gamer-id-sweep') {
            await handleGamerIdSweepCommand(interaction);
        } else if (interaction.commandName === 'gamer-id-cleanup') {
            await handleGamerIdCleanupCommand(interaction);
        } else if (interaction.commandName === 'intros-sweep') {
            await handleIntrosSweepCommand(interaction);
        } else if (interaction.commandName === 'intros-cleanup') {
            await handleIntrosCleanupCommand(interaction);
        } else if (interaction.commandName === 'motw') {
            await handleMotwCommand(interaction);
        } else if (interaction.commandName === 'qotd') {
            await handleQotdCommand(interaction);
        } else if (interaction.commandName === 'lobby') {
            await lobby.handleLobbyCommand(interaction);
        } else if (interaction.commandName === 'lfg-profile') {
            await lobby.handleAvailabilityCommand(interaction);
        } else if (interaction.commandName === 'lobby-stats') {
            await lobby.handleLobbyStatsCommand(interaction);
        } else if (interaction.commandName === 'lobby-games') {
            await lobby.handleLobbyGamesCommand(interaction);
        }
    } catch (error) {
        // Safety net for anything the handlers below don't catch themselves, e.g. the
        // interaction expiring before we could respond to it at all.
        console.error(`Error handling /${interaction.commandName}:`, error);
    }
}

module.exports = {
    SLASH_COMMANDS,
    ACTIVITY_COMMANDS,
    registerSlashCommands,
    handleInteractionCreate,
};
