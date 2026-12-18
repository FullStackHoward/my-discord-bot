// Fake Discord for the membership lifecycle tests (verification and reconciliation). Only lib/client is stubbed: config, utils and staff-log are the
// real ones, so role hierarchy, staff checks and log wording are exercised too.
//
// `node --test` runs every file under test/, so this one shows up as an extra passing
// entry with no tests of its own.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), `membership-${process.pid}-`));
// On exit rather than in after(), so the run of this file by itself is tidied up too.
process.on('exit', () => fs.rmSync(TEMP, { recursive: true, force: true }));

const VG = '920000000000000001';
const VC = '920000000000000002';

const ROLES = {
    vgVerified: '920000000000000011',
    vgStaff: '920000000000000012',
    vcVerified: '920000000000000021',
    vcStaff: '920000000000000022'
};

const LOG_CHANNELS = {
    [VG]: '920000000000000041',
    [VC]: '920000000000000042'
};

// Staff by user ID rather than by role, one per server.
const STAFF_USERS = {
    [VG]: '920000000000000061',
    [VC]: '920000000000000062'
};

const OWNER = '920000000000000071';

Object.assign(process.env, {
    VG_GUILD_ID: VG,
    VC_GUILD_ID: VC,
    VG_VERIFIED_ROLE: ROLES.vgVerified,
    VG_STAFF_ROLE_1: ROLES.vgStaff,
    VG_STAFF_USER_1: STAFF_USERS[VG],
    VC_VERIFIED_ROLE: ROLES.vcVerified,
    VC_STAFF_ROLE_1: ROLES.vcStaff,
    VC_STAFF_USER_1: STAFF_USERS[VC],
    VG_LOG_CHANNEL: LOG_CHANNELS[VG],
    VC_LOG_CHANNEL: LOG_CHANNELS[VC],
    INTRO_STATE_PATH: path.join(TEMP, 'introductions-state.json')
});

for (const name of ['VG_STAFF_ROLE_2', 'VG_STAFF_USER_2', 'VC_STAFF_ROLE_2', 'VC_STAFF_USER_2']) {
    delete process.env[name];
}
// Left behind in an old .env, these must change nothing.
process.env.APP_GUILD_ID = '920000000000000003';
process.env.APP_VERIFIED_ROLE = '920000000000000031';

function stub(request, exports) {
    const filename = require.resolve(request);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const client = {
    guilds: {
        cache: new Map(),
        fetch: async () => { throw discordError(10004, 'Unknown Guild'); }
    }
};

stub('../../lib/client', client);

// None of these has an env override, so they are changed on the loaded config before any
// module copies them out. The state paths must never be the real files.
const config = require('../../lib/config');
config.GAMER_ID_STATE_PATH = path.join(TEMP, 'gamer-id-state.json');
config.MEMBER_FETCH_RETRY_MS = 0;

function discordError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

// Everything the bot did that a person could notice, in order: grants, kicks and DMs.
// Staff logs are kept apart.
const actions = [];
const logs = [];
const guilds = {};

function makeGuild(id, name, roleIds) {
    const guild = {
        id,
        name,
        ownerId: OWNER,
        memberCount: 0,
        roster: new Map(),
        listFetches: 0,
        // Set to a function to make a single-member or whole-list fetch fail or lie.
        fetchOne: null,
        fetchList: null,
        roles: { cache: new Map(roleIds.map(roleId => [roleId, { id: roleId, position: 1 }])) },
        channels: {
            cache: new Map(),
            fetch: async () => { throw discordError(10003, 'Unknown Channel'); }
        },
        members: {
            me: { roles: { highest: { position: 10 } } },
            async fetch(wanted) {
                if (wanted === undefined) {
                    guild.listFetches++;
                    return guild.fetchList ? guild.fetchList() : new Map(guild.roster);
                }
                // fetch({ user, force }) asks Discord rather than the cache.
                const userId = typeof wanted === 'object' ? wanted.user : wanted;
                if (typeof wanted === 'object' && wanted.force) guild.forcedFetches = (guild.forcedFetches || 0) + 1;

                if (guild.fetchOne) return guild.fetchOne(userId);
                if (guild.roster.has(userId)) return guild.roster.get(userId);
                throw discordError(10007, 'Unknown Member');
            }
        }
    };

    guild.channels.cache.set(LOG_CHANNELS[id], {
        isTextBased: () => true,
        async send({ embeds }) { logs.push({ guild: id, ...embeds[0].toJSON() }); }
    });

    return guild;
}

// Fresh, empty servers. Call before each test.
function reset() {
    actions.length = 0;
    logs.length = 0;
    client.guilds.cache.clear();

    guilds[VG] = makeGuild(VG, 'Vice Gamers', [ROLES.vgVerified, ROLES.vgStaff]);
    guilds[VC] = makeGuild(VC, 'Vice Creators', [ROLES.vcVerified, ROLES.vcStaff]);

    for (const guild of Object.values(guilds)) client.guilds.cache.set(guild.id, guild);
}

function addMember(guildId, id, {
    roles = [], bot = false, kickable = true, joinedTimestamp = null,
    addError = null, kickError = null, dmError = null
} = {}) {
    const guild = guilds[guildId];

    const member = {
        id,
        guild,
        user: { id, tag: `user-${id}`, bot, createdTimestamp: 1_600_000_000_000 },
        joinedTimestamp,
        kickable,
        roles: {
            cache: new Set(roles),
            async add(role) {
                if (addError) throw addError;
                actions.push({ grant: role.id, to: id });
                this.cache.add(role.id);
            }
        },
        async kick(reason) {
            if (kickError) throw kickError;
            actions.push({ kick: id, from: guildId, reason });
            guild.roster.delete(id);
        },
        async send(content) {
            if (dmError) throw dmError;
            actions.push({ dm: id, content });
        }
    };

    guild.roster.set(id, member);
    guild.memberCount = guild.roster.size;
    return member;
}

// Staff logs as "<server>: <title>", which is enough to say who was told what.
function logTitles() {
    const names = { [VG]: 'VG', [VC]: 'VC' };
    return logs.map(log => `${names[log.guild]}: ${log.title}`);
}

module.exports = {
    VG, VC, ROLES, STAFF_USERS, OWNER,
    config, client, guilds, actions, logs,
    reset, addMember, logTitles, discordError, stub
};
