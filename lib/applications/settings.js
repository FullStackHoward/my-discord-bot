// ---------------------------------------------------------------------------
// Applications: settings staff edit in Django admin
// ---------------------------------------------------------------------------
//
// Read every minute and kept on disk, so an outage or a restart during one still knows the
// channels and roles. Switches are different: reminders and kicks only count as on while
// the copy is recent, because staff may have turned them off since.

const { readJson, writeJson } = require('./storage');

const MINUTE_MS = 60 * 1000;
const REFRESH_MS = MINUTE_MS;
const RECENT_MS = 10 * MINUTE_MS;

// Staff hear about an outage once it has lasted this long, even while the copy says closed:
// applications may have opened since.
const ALERT_AFTER_MS = 60 * MINUTE_MS;

const isId = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const isBlankOr = check => value => value === '' || check(value);
const isLink = value => typeof value === 'string' && /^https:\/\//i.test(value);
const isSwitch = value => typeof value === 'boolean';
const isCount = value => Number.isInteger(value) && value >= 1;
const isDate = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));

// [name in the API, name here, what it has to be, the value when it is left out (if allowed)]
const FIELDS = [
    ['accepting', 'accepting', isSwitch],
    ['reminders_on', 'remindersOn', isSwitch],
    ['kicks_on', 'kicksOn', isSwitch],
    ['opened_at', 'openedAt', value => value === null || isDate(value)],
    ['apply_url', 'applyUrl', isBlankOr(isLink)],
    ['rules_url', 'rulesUrl', isBlankOr(isLink)],
    ['discord_url', 'discordUrl', isBlankOr(isLink)],
    ['waiting_room_channel_id', 'waitingRoomChannelId', isBlankOr(isId)],
    ['apply_channel_id', 'applyChannelId', isBlankOr(isId)],
    ['forum_channel_id', 'forumChannelId', isBlankOr(isId)],
    ['staff_log_channel_id', 'staffLogChannelId', isBlankOr(isId)],
    // Added after the rest: blank when an older API leaves it out.
    ['chat_channel_id', 'chatChannelId', isBlankOr(isId), ''],
    ['verified_role_id', 'verifiedRoleId', isBlankOr(isId)],
    ['staff_role_ids', 'staffRoleIds', value => Array.isArray(value) && value.every(isId)],
    ['reminder_hours', 'reminderHours', isCount],
    ['kick_hours', 'kickHours', isCount],
    ['staff_reminder_hours', 'staffReminderHours', isCount],
    ['post_removal_days', 'postRemovalDays', isCount]
];

// { settings }, or { problem } naming what the API sent that cannot be right. Half a set of
// settings is not used: the last good copy is better. Keys not listed above are ignored.
function parseSettings(section) {
    if (section === null) return { settings: null };

    const settings = {};
    for (const [theirs, ours, isRight, missing] of FIELDS) {
        const value = section[theirs] === undefined && missing !== undefined ? missing : section[theirs];
        if (!isRight(value)) return { problem: `the API sent an unusable ${theirs}` };
        settings[ours] = value;
    }
    return { settings };
}

// communities: ['vicegamers', ...]. alertStaff(community, options) posts to the staff log
// and never throws.
function createSettings({ communities, file, fetchSettings, alertStaff, now = Date.now }) {
    // community -> { section, fetchedAt }. fetchedAt is null for a copy read back from disk.
    const copies = new Map();
    // community -> { since, alerted, reason }, only while the API is not answering.
    const outages = new Map();
    let refreshing = null;
    let timer = null;

    function load() {
        const { value, error } = readJson(file, saved => Boolean(saved) && typeof saved === 'object');
        if (error) console.error('Applications: the saved settings could not be read, waiting for the API:', error.message);

        for (const community of communities) {
            const section = value?.[community];
            if (section && parseSettings(section).settings) copies.set(community, { section, fetchedAt: null });
        }
    }

    function save() {
        try {
            writeJson(file, Object.fromEntries([...copies].map(([community, copy]) => [community, copy.section])));
        } catch (error) {
            console.error('Applications: could not save the settings, so a restart needs the API:', error.message);
        }
    }

    // The settings for one community, or null if there are none. `recent` says whether they
    // are what the API has now.
    function get(community) {
        const copy = copies.get(community);
        const settings = copy ? parseSettings(copy.section).settings : null;
        if (!settings) return null;

        const recent = copy.fetchedAt !== null && now() - copy.fetchedAt < RECENT_MS;
        return {
            ...settings,
            recent,
            remindersOn: settings.remindersOn && recent,
            kicksOn: settings.kicksOn && recent
        };
    }

    async function noteFailure(community, reason) {
        const outage = outages.get(community) || { since: now(), alerted: false, reason: null };
        outages.set(community, outage);

        // Once per reason, rather than every minute.
        if (outage.reason !== reason) {
            const standing = copies.has(community) ? 'using the last good copy' : 'and there is no earlier copy';
            console.warn(`Applications: no settings for ${community}, ${standing}: ${reason}`);
        }
        outage.reason = reason;

        if (outage.alerted || now() - outage.since < ALERT_AFTER_MS) return;
        outage.alerted = true;
        await alertStaff(community, {
            kind: 'error',
            title: '⚠️ Application Settings Not Reachable',
            description: 'The bot has not been able to read the application settings for an hour. Reminders and removals are paused, and changes made in admin have no effect in Discord until this is over.',
            fields: [{ name: 'Last Error', value: reason }]
        });
    }

    async function noteSuccess(community, section) {
        const outage = outages.get(community);
        outages.delete(community);

        const changed = JSON.stringify(copies.get(community)?.section) !== JSON.stringify(section);
        copies.set(community, { section, fetchedAt: now() });
        if (changed) save();

        if (outage) console.log(`Applications: settings for ${community} are being read again.`);
        if (outage?.alerted) {
            await alertStaff(community, {
                kind: 'recovered',
                title: '✅ Application Settings Reachable Again',
                description: 'The bot is reading the application settings again.'
            });
        }
    }

    async function refreshAll() {
        for (const community of communities) {
            const answer = await fetchSettings(community);
            if (answer.outcome !== 'ok') {
                await noteFailure(community, answer.reason || answer.detail);
                continue;
            }

            const { problem } = parseSettings(answer.body.applications);
            if (problem) await noteFailure(community, problem);
            else await noteSuccess(community, answer.body.applications);
        }
    }

    // Reads them now. Asked again meanwhile, it waits for the same answer.
    function refresh() {
        refreshing ??= refreshAll().finally(() => { refreshing = null; });
        return refreshing;
    }

    async function start() {
        load();
        timer = setInterval(() => void refresh(), REFRESH_MS);
        await refresh();
    }

    function stop() {
        clearInterval(timer);
    }

    return { get, refresh, start, stop };
}

module.exports = { createSettings, parseSettings };
