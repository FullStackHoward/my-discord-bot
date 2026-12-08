// ---------------------------------------------------------------------------
// Free days: weekends are handled by time.js, this module adds holidays
// ---------------------------------------------------------------------------
//
// A holiday is a day a member is likely to be free the way they are on a weekend, so
// the weekend blocks on their profile apply and the default `when` list offers the whole
// day. It only changes what is shown and matched: a wrong or missing holiday never
// blocks anybody, because every slot can still be reached by typing.
//
// Built-ins are the US federal holidays, so there is no upkeep. A gitignored JSON file
// adds and removes days without a deploy, the same pattern as data/radar-games.json:
//
//   {
//     "add": [
//       { "month": 12, "day": 24, "name": "Christmas Eve" },
//       { "month": 11, "weekday": "thu", "nth": 4, "offsetDays": 1, "name": "Day after Thanksgiving" },
//       { "month": 5, "weekday": "mon", "nth": "last", "name": "Some last-Monday day" },
//       { "date": "2027-07-05", "name": "One-off day" }
//     ],
//     "remove": ["Columbus or Indigenous Peoples' Day"]
//   }
//
// Every add entry takes an optional "offsetDays" (negative for before). "remove" matches
// a name case-insensitively and also drops that holiday's observed day.
//
// Dates are local calendar dates (YYYY-MM-DD), so a member in any zone gets their own
// Dec 25. Pure apart from reading the one file.

const fs = require('node:fs');
const { LOBBY_FREE_DAYS_ENABLED, LOBBY_FREE_DAYS_FILE } = require('../config');

const WEEKDAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

// `fixed` holidays also get an observed day: a Saturday holiday frees the Friday before,
// a Sunday holiday frees the Monday after. Weekend dates are free anyway.
const BUILT_IN_RULES = [
    { name: "New Year's Day", month: 1, day: 1, observed: true },
    { name: 'Martin Luther King Jr. Day', month: 1, weekday: 'mon', nth: 3 },
    { name: "Presidents' Day", month: 2, weekday: 'mon', nth: 3 },
    { name: 'Memorial Day', month: 5, weekday: 'mon', nth: 'last' },
    { name: 'Juneteenth', month: 6, day: 19, observed: true },
    { name: 'Independence Day', month: 7, day: 4, observed: true },
    { name: 'Labor Day', month: 9, weekday: 'mon', nth: 1 },
    { name: "Columbus or Indigenous Peoples' Day", month: 10, weekday: 'mon', nth: 2 },
    { name: 'Veterans Day', month: 11, day: 11, observed: true },
    { name: 'Thanksgiving', month: 11, weekday: 'thu', nth: 4 },
    { name: 'Christmas', month: 12, day: 25, observed: true }
];

const pad = n => String(n).padStart(2, '0');

function isoOf(ms) {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// Every date here is built in UTC and read back in UTC, so the host machine's own zone
// and daylight saving can never move a calendar date.
function dayMs(year, month, day) {
    return Date.UTC(year, month - 1, day);
}

// The day of month a rule lands on in a given year, or null when it does not exist that
// year (a fifth Thursday, Feb 30).
function ruleDay(rule, year) {
    if (rule.weekday === undefined) {
        const probe = new Date(dayMs(year, rule.month, rule.day));
        return probe.getUTCMonth() === rule.month - 1 ? rule.day : null;
    }

    const weekday = WEEKDAYS[rule.weekday];
    const daysInMonth = new Date(Date.UTC(year, rule.month, 0)).getUTCDate();

    if (rule.nth === 'last') {
        const lastWeekday = new Date(dayMs(year, rule.month, daysInMonth)).getUTCDay();
        return daysInMonth - ((lastWeekday - weekday + 7) % 7);
    }

    const firstWeekday = new Date(dayMs(year, rule.month, 1)).getUTCDay();
    const day = 1 + ((weekday - firstWeekday + 7) % 7) + (rule.nth - 1) * 7;
    return day <= daysInMonth ? day : null;
}

// Every { iso, name, base } this rule produces for the calendar year `year`. `base` is
// the rule's own name, which "remove" matches against even for an observed day.
function expandRule(rule, year) {
    const out = [];
    const offsetMs = (rule.offsetDays || 0) * 24 * 60 * 60 * 1000;

    if (rule.date) {
        const [y, m, d] = rule.date.split('-').map(Number);
        if (y === year) out.push({ iso: isoOf(dayMs(y, m, d) + offsetMs), name: rule.name, base: rule.name });
        return out;
    }

    const day = ruleDay(rule, year);
    if (day === null) return out;

    const ms = dayMs(year, rule.month, day);
    out.push({ iso: isoOf(ms + offsetMs), name: rule.name, base: rule.name });

    if (rule.observed) {
        const weekday = new Date(ms).getUTCDay();
        const DAY = 24 * 60 * 60 * 1000;
        if (weekday === 6) out.push({ iso: isoOf(ms - DAY), name: `${rule.name} (observed)`, base: rule.name });
        if (weekday === 0) out.push({ iso: isoOf(ms + DAY), name: `${rule.name} (observed)`, base: rule.name });
    }

    return out;
}

// A date's name lookup. Offsets and observed days can cross a year boundary (Jan 1 on a
// Saturday frees Dec 31), so a year's map is built from the year either side and then
// trimmed to dates that really fall inside it.
function buildNamer(rules, removed) {
    const years = new Map();

    function yearMap(year) {
        if (years.has(year)) return years.get(year);

        const map = new Map();

        // Rules outermost so the list order decides a shared date: built-ins first.
        for (const rule of rules) {
            for (const y of [year - 1, year, year + 1]) {
                for (const entry of expandRule(rule, y)) {
                    if (removed.has(entry.base.toLowerCase())) continue;
                    if (!entry.iso.startsWith(`${year}-`)) continue;
                    if (!map.has(entry.iso)) map.set(entry.iso, entry.name);
                }
            }
        }

        years.set(year, map);
        return map;
    }

    return function freeDayName(isoDate) {
        const year = Number(String(isoDate).slice(0, 4));
        if (!Number.isInteger(year)) return null;
        return yearMap(year).get(isoDate) || null;
    };
}

// Returns the problem with an add entry, or null when it is usable.
function ruleProblem(rule) {
    if (!rule || typeof rule !== 'object') return 'not an object';
    if (typeof rule.name !== 'string' || !rule.name.trim()) return 'missing name';
    if (rule.offsetDays !== undefined && !Number.isInteger(rule.offsetDays)) return 'offsetDays must be a whole number';

    if (rule.date !== undefined) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rule.date);
        if (!match) return 'date must look like 2027-07-05';
        const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (isoOf(dayMs(y, m, d)) !== rule.date) return 'date does not exist';
        return null;
    }

    if (!Number.isInteger(rule.month) || rule.month < 1 || rule.month > 12) return 'month must be 1 to 12';

    if (rule.weekday !== undefined) {
        if (!(String(rule.weekday).toLowerCase() in WEEKDAYS)) return 'weekday must be sun to sat';
        const nthOk = rule.nth === 'last' || (Number.isInteger(rule.nth) && rule.nth >= 1 && rule.nth <= 5);
        if (!nthOk) return 'nth must be 1 to 5 or "last"';
        return null;
    }

    if (!Number.isInteger(rule.day) || rule.day < 1 || rule.day > 31) return 'day must be 1 to 31';
    return null;
}

// Turn the parsed file into usable add rules and a removal set. Unusable entries are
// dropped and reported together so one typo does not throw away the rest of the file.
function interpretFile(parsed) {
    const problems = [];
    const rules = [];

    for (const [index, rule] of (Array.isArray(parsed.add) ? parsed.add : []).entries()) {
        const problem = ruleProblem(rule);
        if (problem) {
            problems.push(`add[${index}] ${problem}`);
            continue;
        }

        rules.push({ ...rule, weekday: rule.weekday === undefined ? undefined : String(rule.weekday).toLowerCase() });
    }

    const removed = new Set((Array.isArray(parsed.remove) ? parsed.remove : [])
        .filter(name => typeof name === 'string')
        .map(name => name.trim().toLowerCase()));

    return { rules, removed, problems };
}

const noFreeDays = () => null;
const builtInNamer = buildNamer(BUILT_IN_RULES, new Set());

// mtime cache, because the `when` autocomplete fires on every keystroke. One stat per
// call, one parse per edit, and the warning for a broken file prints once per edit
// rather than once per keystroke.
const cache = { file: null, stamp: null, namer: null };

function loadFileNamer(file) {
    let stat;

    try {
        stat = fs.statSync(file);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            const stamp = `error:${error.code}`;
            if (cache.file === file && cache.stamp === stamp) return cache.namer;

            console.warn(`LFG free days: ${file} could not be read (${error.message}); using the built-in holidays.`);
            Object.assign(cache, { file, stamp, namer: builtInNamer });
            return builtInNamer;
        }

        // No file is the normal case, not a problem.
        Object.assign(cache, { file, stamp: 'missing', namer: builtInNamer });
        return builtInNamer;
    }

    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (cache.file === file && cache.stamp === stamp) return cache.namer;

    let namer;

    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('top level must be an object');

        const { rules, removed, problems } = interpretFile(parsed);

        if (problems.length > 0) {
            console.warn(`LFG free days: ${file} has entries that were skipped (${problems.join('; ')}).`);
        }

        namer = buildNamer([...BUILT_IN_RULES, ...rules], removed);
    } catch (error) {
        console.warn(`LFG free days: ${file} could not be read (${error.message}); using the built-in holidays.`);
        namer = builtInNamer;
    }

    Object.assign(cache, { file, stamp, namer });
    return namer;
}

// The `freeDays` value the rest of the feature passes around: a function from a local
// ISO date to a holiday name, or null. With the feature switched off it knows no
// holidays, so free days are weekends only.
function loadFreeDays({ enabled = LOBBY_FREE_DAYS_ENABLED, file = LOBBY_FREE_DAYS_FILE } = {}) {
    if (!enabled) return noFreeDays;
    return loadFileNamer(file);
}

module.exports = {
    BUILT_IN_RULES,
    loadFreeDays
};
