// Secrets live outside public_html so the web server can never serve them.
require('dotenv').config({ path: require('path').join(require('os').homedir(), '.config', 'vice-verify-bot', '.env') });

const client = require('./lib/client');
const {
    BOT_TOKEN,
    RECONCILIATION_INTERVAL_MS,
    EVENT_REMINDER_CHECK_INTERVAL_MS,
    ACTIVITY_STATE_FLUSH_INTERVAL_MS,
    ACTIVITY_VOICE_TICK_INTERVAL_MS,
    ACTIVITY_ROLE_SWEEP_INTERVAL_MS,
    ACTIVITY_ROLE_SWEEP_START_DELAY_MS,
    GHOST_SCAN_START_DELAY_MS,
    GAMER_ID_RECONCILE_INTERVAL_MS,
    GAMER_ID_RECONCILE_START_DELAY_MS,
    INTRO_RECONCILE_INTERVAL_MS,
    INTRO_RECONCILE_START_DELAY_MS,
    LOBBY_SWEEP_INTERVAL_MS,
    LOBBY_SWEEP_START_DELAY_MS,
    SERVER_CONFIGS,
    LOG_COLORS
} = require('./lib/config');
const { sendStaffLogToAllServers, errorField } = require('./lib/staff-log');
const { warnAboutMissingConfig } = require('./lib/utils');
const verification = require('./lib/verification');
const reconciliation = require('./lib/reconciliation');
const events = require('./lib/events');
const slashCommands = require('./lib/slash-commands');
const prefixCommands = require('./lib/prefix-commands');
const radar = require('./lib/radar');
const gameDigest = require('./lib/radar/game-digest');
const radarDmGames = require('./lib/radar/dm-games');
const activity = require('./lib/activity');
const activitySeeding = require('./lib/activity/seeding');
const ghostScan = require('./lib/activity/ghost-scan');
const activityRoleSweep = require('./lib/activity/role-sweep');
const gamerId = require('./lib/gamer-id');
const introductions = require('./lib/introductions');
const motw = require('./lib/motw');
const qotd = require('./lib/qotd');
const lobby = require('./lib/lobby');
const applications = require('./lib/applications');

// Bot ready event
client.once('ready', () => {
    console.log(`${client.user.tag} is now online and ready!`);
    console.log(`Configured for ${Object.keys(SERVER_CONFIGS).length} server(s)`);

    warnAboutMissingConfig();
    events.loadEventReminderState();

    void slashCommands.registerSlashCommands();

    void events.syncEventChannels();
    setInterval(() => {
        void events.syncEventChannels();
    }, 15 * 60 * 1000);

    void reconciliation.runReconciliation();
    setInterval(() => {
        void reconciliation.runReconciliation();
    }, RECONCILIATION_INTERVAL_MS);

    void events.runEventReminderSweep();
    setInterval(() => {
        void events.runEventReminderSweep();
    }, EVENT_REMINDER_CHECK_INTERVAL_MS);

    // Activity tracking. State first, then in-progress voice sessions, then the periodic
    // jobs. Seeding runs in the background so a long backfill never blocks startup.
    activity.loadActivityState();
    activity.initVoiceSessions();
    void activity.announceActivityStartup();

    setInterval(() => {
        void activity.runVoiceTick();
    }, ACTIVITY_VOICE_TICK_INTERVAL_MS);

    setInterval(() => {
        // Saved with the counts it vouches for, so a restart knows where a gap begins.
        activity.recordGhostHeartbeat();
        activity.flushActivityState();
    }, ACTIVITY_STATE_FLUSH_INTERVAL_MS);

    const seeded = activitySeeding.runSeedingForAllGuilds();

    // The Ghost history scan, after seeding so the two never read history at once. Later
    // boots only read what was missed while the bot was away.
    setTimeout(() => {
        void seeded.then(() => ghostScan.runGhostScan());
    }, GHOST_SCAN_START_DELAY_MS);

    // Registered here so it never sees the first connection, only a later one that could
    // not be resumed. Discord does not replay the messages in between.
    client.on('shardReady', () => {
        activity.noteGhostGap();
        void ghostScan.runGhostScan();
    });

    // Offset from reconciliation, the other full-member-list job, which runs at boot.
    setTimeout(() => {
        void activityRoleSweep.runActivityRoleSweep();
        setInterval(() => {
            void activityRoleSweep.runActivityRoleSweep();
        }, ACTIVITY_ROLE_SWEEP_INTERVAL_MS);
    }, ACTIVITY_ROLE_SWEEP_START_DELAY_MS);

    // Gamer ID forum cleanup. The daily reconcile is the safety net for leaves the bot was
    // offline for; 35 minutes keeps it clear of the other full-member-list jobs, which run
    // at boot, +5 and +20 minutes.
    void gamerId.announceGamerIdStartup();

    setTimeout(() => {
        void gamerId.runGamerIdReconcile();
        setInterval(() => {
            void gamerId.runGamerIdReconcile();
        }, GAMER_ID_RECONCILE_INTERVAL_MS);
    }, GAMER_ID_RECONCILE_START_DELAY_MS);

    // Introductions forum cleanup. Same shape as the gamer ID one; 50 minutes keeps its
    // full member fetch clear of the jobs at boot, +5, +20 and +35 minutes.
    void introductions.announceIntroductionsStartup();

    setTimeout(() => {
        void introductions.runIntroductionsReconcile();
        setInterval(() => {
            void introductions.runIntroductionsReconcile();
        }, INTRO_RECONCILE_INTERVAL_MS);
    }, INTRO_RECONCILE_START_DELAY_MS);

    // LFG lobbies. State first, then the board, then the minute sweep. The start offset
    // keeps the first pass clear of the other boot work.
    lobby.wireStateHooks();
    lobby.loadLobbyState();
    lobby.startFlushInterval();
    lobby.announceLobbyStartup();

    for (const guildId of lobby.configuredLobbyGuildIds()) {
        void lobby.upsertBoard(guildId);
    }

    setTimeout(() => {
        void lobby.runLobbySweep();
        setInterval(() => {
            void lobby.runLobbySweep();
        }, LOBBY_SWEEP_INTERVAL_MS);
    }, LOBBY_SWEEP_START_DELAY_MS);

    // Vice Radar's per-game DM registry. The file is loaded synchronously the first time
    // anything reads it, so a presence event that beats this still sees the real list;
    // this starts the flush and reports a quarantined file or a missing log channel.
    const radarGuildIds = Object.keys(SERVER_CONFIGS).filter(guildId => radar.radarConfigFor(guildId));
    if (radarGuildIds.length > 0) {
        void radarDmGames.start(radarGuildIds);
    }

    // Vice Radar weekly game digest. Ticks every minute; the five-minute sampling slot
    // and the Sunday post are both decided inside the tick, so the interval can drift or
    // restart without changing what gets credited or posting twice.
    if (gameDigest.digestGuildIds().length > 0) {
        gameDigest.startFlushing();

        void gameDigest.runDigestTick();
        setInterval(() => {
            void gameDigest.runDigestTick();
        }, 60 * 1000);
    }

    // Member of the Week. Same shape as the digest: an immediate tick, so a restart at
    // 9:05 on a Monday catches up, then one a minute. Whether the week is due is decided
    // inside the tick, and a week is marked handled only once it has posted.
    if (motw.configuredMotwGuildIds().length > 0) {
        motw.startFlushing();

        void motw.runMotwTick();
        setInterval(() => {
            void motw.runMotwTick();
        }, 60 * 1000);
    }

    // Question of the Day and Would You Rather. Same shape again: an immediate tick, so a
    // restart at 10:05 catches up, then one a minute. A slot is marked handled as soon as
    // its post is sent.
    if (qotd.configuredQotdGuildIds().length > 0) {
        qotd.startFlushing();
        void qotd.announceStartup();

        void qotd.runQotdTick();
        setInterval(() => {
            void qotd.runQotdTick();
        }, 60 * 1000);
    }

    // Applications sent on the websites. Off until its secret is set.
    void applications.start();
});

// ---------------------------------------------------------------------------
// Listener wiring. Each handler lives in the module that owns its feature.
// ---------------------------------------------------------------------------

client.on('guildMemberAdd', verification.handleGuildMemberAdd);
client.on('guildScheduledEventUserAdd', events.handleScheduledEventUserAdd);
client.on('messageCreate', prefixCommands.handleMessageCreate);
client.on('interactionCreate', slashCommands.handleInteractionCreate);
client.on('presenceUpdate', (oldPresence, newPresence) => {
    void radar.handlePresenceUpdate(newPresence);
});
client.on('guildMemberRemove', radar.handleGuildMemberRemove);

// Activity tracking listeners. messageCreate is a second, separate listener rather than
// a branch inside the prefix-command one, so neither feature can break the other.
client.on('messageCreate', activity.handleMessageCreate);

// A third messageCreate listener: keeps the LFG channel to slash commands and lobby
// cards only, deleting anything else and DMing the poster what to use instead. Inert
// unless LOBBY_CHANNEL_GUARD_ENABLED is on.
client.on('messageCreate', lobby.handleMessageCreate);

// A fourth: counts messages for Member of the Week. Cheap and synchronous, and its own
// listener so it cannot break the others.
client.on('messageCreate', motw.handleMessageCreate);
client.on('voiceStateUpdate', activity.handleVoiceStateUpdate);
client.on('guildMemberRemove', activity.handleGuildMemberRemove);

// A third listener on the same event, alongside the radar and activity ones: a departing
// member's gamer ID posts are queued for removal, debounced so a burst of leaves (a /purge
// run, say) produces one scan rather than one per person.
client.on('guildMemberRemove', gamerId.handleGuildMemberRemove);

// Another, for the introductions forum: a departing member's introduction thread is
// queued for deletion on the same debounce, independently of the gamer ID one.
client.on('guildMemberRemove', introductions.handleGuildMemberRemove);

// And one for Member of the Week, which drops the leaver's message counts.
client.on('guildMemberRemove', motw.handleGuildMemberRemove);

// A fourth listener on the same event: clears the leaver's LFG profile, frees their
// seats and cancels lobbies they were hosting.
client.on('guildMemberRemove', lobby.handleGuildMemberRemove);

// A guildMemberUpdate listener for the LFG newcomer prompt.
client.on('guildMemberUpdate', lobby.handleGuildMemberUpdate);

// A second, for Vice Radar: somebody who opts in while already playing is told about the
// match they are in rather than waiting for their next presence event.
client.on('guildMemberUpdate', radar.handleGuildMemberUpdate);

// The applications waiting room: a post there restarts the poster's removal clock, and
// somebody who leaves is forgotten.
client.on('messageCreate', applications.handleWaitingRoomMessage);
client.on('guildMemberRemove', applications.handleWaitingRoomMemberRemove);

// Votes on application posts. A removal of all reactions, or of one emoji, is a removal too.
client.on('messageReactionAdd', applications.handleReaction);
client.on('messageReactionRemove', applications.handleReaction);
client.on('messageReactionRemoveEmoji', reaction => applications.handleReaction(reaction, null));
client.on('messageReactionRemoveAll', message => applications.handleReaction({ message }, null));

// Error handling
client.on('error', error => {
    console.error('Client error:', error);

    void sendStaffLogToAllServers({
        color: LOG_COLORS.error,
        title: '⚠️ Bot Client Error',
        description: 'The bot reported a Discord client error and may have briefly lost its connection.',
        fields: [errorField(error)],
        footer: 'If this repeats, check the PM2 log on the server.'
    });
});

process.on('unhandledRejection', error => {
    console.error('Unhandled promise rejection:', error);

    void sendStaffLogToAllServers({
        color: LOG_COLORS.error,
        title: '⚠️ Unhandled Error',
        description: 'The bot hit an unhandled error. Whatever action triggered it may not have completed.',
        fields: [errorField(error)],
        footer: 'If this repeats, check the PM2 log on the server.'
    });
});

// Adding a signal handler replaces Node's default exit, so each one has to flush the
// activity state and then exit explicitly. Without this, a PM2 restart during a deploy
// would drop up to a minute of recorded activity.
function shutdown(signal) {
    console.log(`Received ${signal}, flushing activity state before exit.`);

    try {
        activity.flushActivityState(true);
    } catch (error) {
        console.error('Failed to flush activity state on shutdown:', error);
    }

    try {
        lobby.flushLobbyState(true);
    } catch (error) {
        console.error('Failed to flush lobby state on shutdown:', error);
    }

    try {
        gameDigest.flush();
    } catch (error) {
        console.error('Failed to flush the Radar digest state on shutdown:', error);
    }

    try {
        radarDmGames.flush();
    } catch (error) {
        console.error('Failed to flush the Radar DM game registry on shutdown:', error);
    }

    try {
        motw.flush();
    } catch (error) {
        console.error('Failed to flush the Member of the Week state on shutdown:', error);
    }

    try {
        qotd.flush();
    } catch (error) {
        console.error('Failed to flush the QOTD state on shutdown:', error);
    }

    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Login to Discord
client.login(BOT_TOKEN);
