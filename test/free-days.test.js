const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { loadFreeDays } = require('../lib/lobby/free-days');

// Every test names its own file under a fresh temp directory and passes it in, so none of
// them can depend on (or touch) a real data/lfg-free-days.json.
let dir;
let warnings;
let realWarn;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-days-test-'));
    warnings = [];
    realWarn = console.warn;
    console.warn = message => warnings.push(String(message));
});

afterEach(() => {
    console.warn = realWarn;
    fs.rmSync(dir, { recursive: true, force: true });
});

const missingFile = () => path.join(dir, 'does-not-exist.json');

function writeFile(content, name = 'free-days.json') {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}

// Bump the mtime explicitly: two writes inside one filesystem timestamp tick would
// otherwise look unchanged to the cache.
function touch(file, secondsAhead) {
    const when = new Date(Date.now() + secondsAhead * 1000);
    fs.utimesSync(file, when, when);
}

const builtIns = () => loadFreeDays({ file: missingFile() });

test('floating holidays land on the right date across several years', () => {
    const free = builtIns();

    const expected = {
        2025: { mlk: '2025-01-20', presidents: '2025-02-17', memorial: '2025-05-26', labor: '2025-09-01', columbus: '2025-10-13', thanksgiving: '2025-11-27' },
        2026: { mlk: '2026-01-19', presidents: '2026-02-16', memorial: '2026-05-25', labor: '2026-09-07', columbus: '2026-10-12', thanksgiving: '2026-11-26' },
        2027: { mlk: '2027-01-18', presidents: '2027-02-15', memorial: '2027-05-31', labor: '2027-09-06', columbus: '2027-10-11', thanksgiving: '2027-11-25' },
        2028: { mlk: '2028-01-17', presidents: '2028-02-21', memorial: '2028-05-29', labor: '2028-09-04', columbus: '2028-10-09', thanksgiving: '2028-11-23' }
    };

    const names = {
        mlk: 'Martin Luther King Jr. Day',
        presidents: "Presidents' Day",
        memorial: 'Memorial Day',
        labor: 'Labor Day',
        columbus: "Columbus or Indigenous Peoples' Day",
        thanksgiving: 'Thanksgiving'
    };

    for (const [year, dates] of Object.entries(expected)) {
        for (const [key, iso] of Object.entries(dates)) {
            assert.equal(free(iso), names[key], `${names[key]} ${year}`);
        }
    }
});

test('the neighbouring days of a floating holiday are not free', () => {
    const free = builtIns();

    assert.equal(free('2026-11-25'), null);
    assert.equal(free('2026-11-27'), null);
    assert.equal(free('2026-05-18'), null, 'the Monday before Memorial Day');
    assert.equal(free('2026-09-14'), null, 'the second Monday of September');
});

test('fixed-date holidays land on their date', () => {
    const free = builtIns();

    assert.equal(free('2026-01-01'), "New Year's Day");
    assert.equal(free('2026-06-19'), 'Juneteenth');
    assert.equal(free('2026-11-11'), 'Veterans Day');
    assert.equal(free('2026-12-25'), 'Christmas');
    assert.equal(free('2026-07-04'), 'Independence Day');
});

test('a fixed holiday on a Saturday also frees the Friday before', () => {
    const free = builtIns();

    // Jul 4 2026 and Dec 25 2027 are Saturdays.
    assert.equal(free('2026-07-03'), 'Independence Day (observed)');
    assert.equal(free('2027-12-24'), 'Christmas (observed)');
    assert.equal(free('2026-07-06'), null, 'the Monday after is untouched');
});

test('a fixed holiday on a Sunday also frees the Monday after', () => {
    const free = builtIns();

    // Jul 4 2027 and Dec 25 2022 are Sundays.
    assert.equal(free('2027-07-05'), 'Independence Day (observed)');
    assert.equal(free('2022-12-26'), 'Christmas (observed)');
    assert.equal(free('2027-07-02'), null, 'the Friday before is untouched');
});

test('a fixed holiday on a weekday has no observed day', () => {
    const free = builtIns();

    // Dec 25 2026 is a Friday.
    assert.equal(free('2026-12-24'), null);
    assert.equal(free('2026-12-28'), null);
});

test('New Year observed across the year boundary', () => {
    const free = builtIns();

    // Jan 1 2028 is a Saturday, so Fri Dec 31 2027 is the observed day, in the earlier year.
    assert.equal(free('2028-01-01'), "New Year's Day");
    assert.equal(free('2027-12-31'), "New Year's Day (observed)");

    // Jan 1 2023 is a Sunday, so Mon Jan 2 2023 is free.
    assert.equal(free('2023-01-02'), "New Year's Day (observed)");
});

test('an ordinary day, a malformed date and an empty string are not free', () => {
    const free = builtIns();

    assert.equal(free('2026-03-11'), null);
    assert.equal(free('not-a-date'), null);
    assert.equal(free(''), null);
});

test('a missing file means built-ins only and says nothing', () => {
    const free = builtIns();

    assert.equal(free('2026-11-26'), 'Thanksgiving');
    assert.deepEqual(warnings, []);
});

test('the file can add fixed, nth, last, offset and exact-date days', () => {
    const file = writeFile({
        add: [
            { month: 12, day: 24, name: 'Christmas Eve' },
            { month: 11, weekday: 'thu', nth: 4, offsetDays: 1, name: 'Day after Thanksgiving' },
            { month: 8, weekday: 'fri', nth: 'last', name: 'Last Friday of August' },
            { date: '2027-03-10', name: 'One-off day' },
            { date: '2027-02-10', offsetDays: -1, name: 'Day before the one-off' }
        ]
    });

    const free = loadFreeDays({ file });

    assert.equal(free('2026-12-24'), 'Christmas Eve');
    assert.equal(free('2026-11-27'), 'Day after Thanksgiving');
    assert.equal(free('2027-11-26'), 'Day after Thanksgiving');
    assert.equal(free('2026-08-28'), 'Last Friday of August');
    assert.equal(free('2027-08-27'), 'Last Friday of August');
    assert.equal(free('2027-03-10'), 'One-off day', 'an exact date is that year only');
    assert.equal(free('2028-03-10'), null);
    assert.equal(free('2027-02-09'), 'Day before the one-off');
    assert.equal(free('2026-11-26'), 'Thanksgiving', 'built-ins are still there');
    assert.deepEqual(warnings, []);
});

test('an offset that crosses a year boundary lands in the right year', () => {
    const file = writeFile({ add: [{ month: 12, day: 31, offsetDays: 1, name: 'Day after New Year\'s Eve' }] });
    const free = loadFreeDays({ file });

    assert.equal(free('2027-01-01'), "New Year's Day", 'the built-in name wins on a shared date');
    assert.equal(free('2027-01-02'), null);
});

test('remove drops a built-in and its observed day, case-insensitively', () => {
    const file = writeFile({ remove: ["columbus or indigenous peoples' day", 'Independence Day'] });
    const free = loadFreeDays({ file });

    assert.equal(free('2026-10-12'), null);
    assert.equal(free('2026-07-04'), null);
    assert.equal(free('2026-07-03'), null, 'the observed day goes with it');
    assert.equal(free('2026-11-26'), 'Thanksgiving');
    assert.deepEqual(warnings, []);
});

test('remove can also drop a day the file added', () => {
    const file = writeFile({
        add: [{ month: 12, day: 24, name: 'Christmas Eve' }],
        remove: ['Christmas Eve']
    });

    assert.equal(loadFreeDays({ file })('2026-12-24'), null);
});

test('a fifth weekday that does not exist that year is skipped', () => {
    const file = writeFile({ add: [{ month: 2, weekday: 'mon', nth: 5, name: 'Fifth Monday' }] });
    const free = loadFreeDays({ file });

    // Feb 2026 has four Mondays, Feb 2016 has five (leap year starting on a Monday).
    assert.equal(free('2026-02-23'), null);
    assert.equal(free('2016-02-29'), 'Fifth Monday');
});

test('a broken file falls back to built-ins and warns exactly once', () => {
    const file = writeFile('{ this is not json');
    const free = loadFreeDays({ file });

    assert.equal(free('2026-11-26'), 'Thanksgiving');
    assert.equal(free('2026-12-24'), null);

    // Autocomplete asks on every keystroke; the warning must not repeat.
    loadFreeDays({ file });
    loadFreeDays({ file })('2026-11-26');

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /LFG free days/);
});

test('a file that is not an object is treated as broken', () => {
    const file = writeFile('[1, 2, 3]');

    assert.equal(loadFreeDays({ file })('2026-11-26'), 'Thanksgiving');
    assert.equal(warnings.length, 1);
});

test('bad entries are skipped with one warning and the good ones still apply', () => {
    const file = writeFile({
        add: [
            { month: 12, day: 24, name: 'Christmas Eve' },
            { month: 13, day: 1, name: 'No such month' },
            { name: 'No date at all' },
            { month: 3, day: 3 }
        ]
    });
    const free = loadFreeDays({ file });

    assert.equal(free('2026-12-24'), 'Christmas Eve');
    assert.equal(free('2026-03-03'), null);
    assert.equal(warnings.length, 1);

    loadFreeDays({ file })('2026-12-24');
    assert.equal(warnings.length, 1, 'still once after more lookups');
});

test('an edit is picked up, and a fixed file warns again only for the new content', () => {
    const file = writeFile({ add: [{ month: 12, day: 24, name: 'Christmas Eve' }] });
    assert.equal(loadFreeDays({ file })('2026-12-24'), 'Christmas Eve');

    fs.writeFileSync(file, JSON.stringify({ add: [{ month: 12, day: 31, name: "New Year's Eve" }] }));
    touch(file, 5);

    const free = loadFreeDays({ file });
    assert.equal(free('2026-12-24'), null);
    assert.equal(free('2026-12-31'), "New Year's Eve");

    fs.writeFileSync(file, '{ broken');
    touch(file, 10);

    assert.equal(loadFreeDays({ file })('2026-12-31'), null);
    assert.equal(warnings.length, 1);
});

test('a file that appears after startup is picked up', () => {
    const file = path.join(dir, 'late.json');
    assert.equal(loadFreeDays({ file })('2026-12-24'), null);

    fs.writeFileSync(file, JSON.stringify({ add: [{ month: 12, day: 24, name: 'Christmas Eve' }] }));

    assert.equal(loadFreeDays({ file })('2026-12-24'), 'Christmas Eve');
});

test('disabled means no holidays at all, even with a file', () => {
    const file = writeFile({ add: [{ month: 12, day: 24, name: 'Christmas Eve' }] });
    const free = loadFreeDays({ enabled: false, file });

    assert.equal(free('2026-11-26'), null);
    assert.equal(free('2026-12-24'), null);
    assert.deepEqual(warnings, []);
});
