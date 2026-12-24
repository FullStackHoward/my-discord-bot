// Fake Discord for the Ghost label tests. Only lib/client is stubbed. Set
// process.env.GHOST_ROLES_ENABLED before requiring this to test with the label switched off.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { ChannelType, Collection, SnowflakeUtil } = require('discord.js');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), `ghost-${process.pid}-`));
process.on('exit', () => fs.rmSync(TEMP, { recursive: true, force: true }));

const VG = '930000000000000001';
const VC = '930000000000000002';
const OWNER = '930000000000000071';
const LOGS = { [VG]: '930000000000000041', [VC]: '930000000000000042' };
const IGNORED = '930000000000000051';

const ROLES = {
    [VG]: { active: '930000000000000011', inactive: '930000000000000012', ghost: '930000000000000013', staff: '930000000000000014', tier: '930000000000000015', star: '930000000000000016' },
    [VC]: { active: '930000000000000021', inactive: '930000000000000022', ghost: '930000000000000023', staff: '930000000000000024', tier: '930000000000000025', star: '930000000000000026' }
};

for (const name of Object.keys(process.env)) {
    if (/^(VG|VC|ACTIVITY|GHOST_(THRESHOLD|MAX)|PURGE)_/.test(name)) delete process.env[name];
}

process.env.GHOST_ROLES_ENABLED ??= 'true';

Object.assign(process.env, {
    VG_GUILD_ID: VG, VC_GUILD_ID: VC,
    VG_LOG_CHANNEL: LOGS[VG], VC_LOG_CHANNEL: LOGS[VC],
    VICER_ADMIN: OWNER,
    ACTIVITY_ROLES_ENABLED: 'true',
    ACTIVITY_IGNORED_CHANNELS: IGNORED,
    VG_CONTRIBUTOR_ROLE: ROLES[VG].star, VC_STAR_ARTIST_ROLE: ROLES[VC].star
});

for (const [prefix, guildId] of [['VG', VG], ['VC', VC]]) {
    process.env[`${prefix}_ACTIVE_ROLE`] = ROLES[guildId].active;
    process.env[`${prefix}_INACTIVE_ROLE`] = ROLES[guildId].inactive;
    process.env[`${prefix}_GHOST_ROLE`] = ROLES[guildId].ghost;
    process.env[`${prefix}_STAFF_ROLE_1`] = ROLES[guildId].staff;
    process.env[`${prefix}_TIER_VICER_PLUS`] = ROLES[guildId].tier;
}

const client = {
    guilds: { cache: new Map(), fetch: async () => { throw new Error('Unknown Guild'); } },
    ws: { shards: new Collection([[0, { status: 0 }]]) }
};

const clientPath = require.resolve('../../lib/client');
require.cache[clientPath] = { id: clientPath, filename: clientPath, loaded: true, exports: client };

// Changed on the loaded config before any module copies them out. The state paths must never
// be the real files.
const config = require('../../lib/config');
config.ACTIVITY_STATE_PATH = path.join(TEMP, 'activity-state.json');
config.PURGE_LOG_PATH = path.join(TEMP, 'purge-log.jsonl');
config.MEMBER_FETCH_RETRY_MS = 0;
config.SEED_PAGE_DELAY_MS = 0;
config.SEED_CHANNEL_DELAY_MS = 0;
config.SEED_MAX_MESSAGES_PER_CHANNEL = 200;
config.PURGE_ACTION_DELAY_MS = 0;

const activity = require('../../lib/activity');

const DAY = 24 * 60 * 60 * 1000;
const guilds = {};
const logs = [];
const kicks = [];

let sequence = 0;
const nextId = (timestamp = Date.now()) => SnowflakeUtil.generate({ timestamp, increment: BigInt(sequence++ % 4096) }).toString();

function makeGuild(id, name) {
    const guild = {
        id, name, ownerId: OWNER, memberCount: 0,
        roles: { cache: new Map(Object.values(ROLES[id]).map(roleId => [roleId, { id: roleId, position: 1 }])) },
        channels: {
            cache: new Map(),
            fetch: async () => null,
            fetchActiveThreads: async () => ({ threads: new Map() })
        },
        scheduledEvents: { cache: new Map() },
        voiceStates: { cache: new Map() },
        members: {
            me: { roles: { highest: { position: 10 } } },
            cache: new Map(),
            async fetch(userId) {
                if (userId === undefined) return new Map(guild.members.cache);
                const member = guild.members.cache.get(userId);
                if (!member) throw new Error('Unknown Member');
                return member;
            }
        }
    };

    guild.channels.cache.set(LOGS[id], {
        id: LOGS[id],
        type: -1,
        isTextBased: () => true,
        async send({ embeds, files = [] }) {
            logs.push({ guild: id, ...embeds[0].toJSON(), files: files.map(file => file.attachment.toString()) });
        }
    });

    return guild;
}

function reset() {
    fs.rmSync(config.ACTIVITY_STATE_PATH, { force: true });
    fs.rmSync(config.PURGE_LOG_PATH, { force: true });
    logs.length = 0;
    kicks.length = 0;

    for (const [id, name] of [[VG, 'Vice Gamers'], [VC, 'Vice Creators']]) {
        guilds[id] = makeGuild(id, name);
        client.guilds.cache.set(id, guilds[id]);
    }

    activity.loadActivityState();

    for (const id of [VG, VC]) activity.guildState(id).seeding.status = 'complete';
}

// As if the history scan had finished with nothing found.
function scanDone() {
    for (const id of [VG, VC]) {
        Object.assign(activity.guildState(id).ghostScan, { status: 'complete', startedAt: 1, completedAt: 1, lastHeartbeatAt: Date.now() });
    }
}

function addMember(guildId, userId, { days = 60, roles = [], bot = false, premium = false } = {}) {
    const guild = guilds[guildId];
    const held = new Map(roles.map(role => [ROLES[guildId][role], true]));

    const member = {
        id: userId, guild, displayName: userId,
        user: { id: userId, tag: userId, username: userId, bot },
        joinedTimestamp: Date.now() - days * DAY,
        premiumSince: premium ? new Date() : null,
        kickable: true,
        roles: {
            cache: held,
            async add(roleId) { held.set(roleId, true); },
            async remove(roleIds) { for (const roleId of [].concat(roleIds)) held.delete(roleId); }
        },
        async send() {},
        async kick(reason) { kicks.push({ guildId, userId, reason }); guild.members.cache.delete(userId); }
    };

    guild.members.cache.set(userId, member);
    guild.memberCount = guild.members.cache.size;
    return member;
}

function removeMember(member) {
    member.guild.members.cache.delete(member.id);
    member.guild.memberCount--;
    return activity.handleGuildMemberRemove(member);
}

function makeMessage(guildId, userId, { ago = 0, extra = {} } = {}) {
    const createdTimestamp = Date.now() - ago * DAY;
    return {
        id: nextId(createdTimestamp), createdTimestamp, guild: guilds[guildId],
        author: { id: userId, bot: false }, webhookId: null, system: false,
        channelId: 'general', channel: { id: 'general' }, member: guilds[guildId].members.cache.get(userId),
        ...extra
    };
}

async function post(guildId, userId, options) {
    const message = makeMessage(guildId, userId, options);
    await activity.handleMessageCreate(message);
    return message;
}

// Sits in voice for the given number of minutes, ending now.
async function sitInVoice(t, guildId, userId, minutes) {
    const guild = guilds[guildId];
    const member = guild.members.cache.get(userId);
    const now = Date.now();
    const at = (channelId) => ({ guild, id: userId, member, channelId });

    const clock = t.mock.method(Date, 'now', () => now - minutes * 60000);
    await activity.handleVoiceStateUpdate(at(null), at('voice'));
    clock.mock.restore();
    await activity.handleVoiceStateUpdate(at('voice'), at(null));
}

// A text channel holding these messages, served newest first in pages like Discord's.
function addChannel(guildId, id, messages, { readable = true, fail = null } = {}) {
    const newest = [...messages].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    const channel = {
        id, name: id, type: ChannelType.GuildText,
        lastMessageId: newest[0]?.id ?? null,
        fetches: 0,
        fail,
        newest,
        permissionsFor: () => ({ has: () => readable }),
        messages: {
            async fetch({ limit, before }) {
                channel.fetches++;
                if (channel.fail) throw channel.fail;
                const rest = before ? newest.filter(m => BigInt(m.id) < BigInt(before)) : newest;
                return new Map(rest.slice(0, limit).map(m => [m.id, m]));
            }
        }
    };
    guilds[guildId].channels.cache.set(id, channel);
    return channel;
}

const statusOf = (member, options) => activity.classifyMember(member, member.guild.id, Date.now(), options).status;
const reasonOf = member => activity.classifyMember(member, member.guild.id).exemptReason;
const labelsOf = member => activity.heldLabels(member, member.guild.id);

function makeInteraction(guildId, options) {
    const interaction = {
        guildId, commandName: 'purge', user: { id: OWNER, tag: 'owner' }, replies: [],
        options: {
            data: [],
            getString: name => options[name] ?? null,
            getBoolean: name => options[name] ?? null,
            getSubcommand: () => options.sub,
            getMember: name => options[name] ?? null,
            getUser: name => options[name]?.user ?? null
        }
    };
    for (const method of ['reply', 'editReply', 'update', 'followUp']) {
        interaction[method] = async payload => { interaction.replies.push(typeof payload === 'string' ? { content: payload } : payload); };
    }
    interaction.deferReply = async () => {};
    return interaction;
}

module.exports = {
    VG, VC, ROLES, DAY, IGNORED, config, client, activity, guilds, logs, kicks,
    reset, scanDone, addMember, removeMember, makeMessage, post, sitInVoice, addChannel,
    statusOf, reasonOf, labelsOf, makeInteraction
};
