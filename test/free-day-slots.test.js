const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert');
const time = require('../lib/lobby/time');
const { loadFreeDays } = require('../lib/lobby/free-days');

const NY = 'America/New_York';
const AKL = 'Pacific/Auckland';

// Built-in holidays only, whatever is or is not in data/.
const freeDays = loadFreeDays({ file: path.join(os.tmpdir(), 'free-day-slots-no-such-file.json') });

// An instant from New York wall-clock fields. Only used for winter dates in these tests,
// where New York is a fixed UTC-5, so the arithmetic never meets a daylight-saving edge.
const nyWinter = (y, m, d, h = 0, min = 0) => Date.UTC(y, m - 1, d, h + 5, min);

const OPTIONS = { maxDays: 14, minLeadMinutes: 10 };

function slotsFrom(nowMs, zone = NY, options = OPTIONS) {
    return time.generateSlots(nowMs, zone, options);
}

// "Sat Dec 12 · 10:00 AM" style summary for readable assertions.
const describe = slot => `${slot.parts.weekdayName} ${slot.parts.monthName} ${slot.parts.day} ${slot.parts.hour}:${String(slot.parts.minute).padStart(2, '0')}`;
const keyOf = slot => `${slot.parts.monthName} ${slot.parts.day}`;

// ---------------------------------------------------------------------------
// isFreeDayLocal
// ---------------------------------------------------------------------------

test('isFreeDayLocal: a weekend is free with or without holidays', () => {
    const saturdayNoon = nyWinter(2026, 12, 12, 12);

    assert.equal(time.isFreeDayLocal(saturdayNoon, NY, freeDays), true);
    assert.equal(time.isFreeDayLocal(saturdayNoon, NY), true);
});

test('isFreeDayLocal: a holiday is free, the day around it is not', () => {
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 26, 12), NY, freeDays), true, 'Thanksgiving');
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 25, 12), NY, freeDays), false);
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 27, 12), NY, freeDays), false);
});

test('isFreeDayLocal: without the freeDays argument a holiday is just a weekday', () => {
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 26, 12), NY), false);
});

test('isFreeDayLocal: the observed Friday is free', () => {
    // Jul 4 2026 is a Saturday, so Fri Jul 3 is observed. New York is on daylight time.
    const fridayEvening = Date.UTC(2026, 6, 3, 20 + 4, 0);
    assert.equal(time.isFreeDayLocal(fridayEvening, NY, freeDays), true);
});

test('isFreeDayLocal: before 2am belongs to the previous day', () => {
    // Thanksgiving night: Fri Nov 27 00:30 is still Thursday's block, so free.
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 27, 0, 30), NY, freeDays), true);
    // The 2am cutoff: at 02:00 Friday it is just Friday.
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 27, 2, 0), NY, freeDays), false);
    // The night before a holiday: Thu Nov 26 00:30 belongs to Wednesday, not the holiday.
    assert.equal(time.isFreeDayLocal(nyWinter(2026, 11, 26, 0, 30), NY, freeDays), false);
});

test('isFreeDayLocal: a zone a day ahead uses its own local date', () => {
    // Thu Nov 26 12:00 in Auckland (NZDT, UTC+13) is Wed Nov 25 23:00 UTC.
    const aucklandThanksgiving = Date.UTC(2026, 10, 25, 23, 0);

    assert.equal(time.isFreeDayLocal(aucklandThanksgiving, AKL, freeDays), true,
        'it is Nov 26 where the member is');
    assert.equal(time.isFreeDayLocal(aucklandThanksgiving, NY, freeDays), false,
        'the same instant is a Wednesday evening in New York');
});

test('isFreeDayLocal: the daylight-saving weekends keep their day', () => {
    // Spring forward, Sun Mar 8 2026 in New York: 02:00 EST jumps to 03:00 EDT.
    const sundayLate = Date.UTC(2026, 2, 9, 3, 30); // Sun 23:30 EDT
    const mondayAfterMidnight = Date.UTC(2026, 2, 9, 4, 30); // Mon 00:30 EDT, still Sunday's block
    assert.equal(time.isFreeDayLocal(sundayLate, NY, freeDays), true);
    assert.equal(time.isFreeDayLocal(mondayAfterMidnight, NY, freeDays), true);

    // A Monday holiday right after the change: Tue 00:30 EDT belongs to the holiday.
    const holiday = iso => (iso === '2026-03-09' ? 'Test holiday' : null);
    const tuesdayAfterMidnight = Date.UTC(2026, 2, 10, 4, 30);
    assert.equal(time.isFreeDayLocal(tuesdayAfterMidnight, NY, holiday), true);
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 2, 10, 7, 0), NY, holiday), false, 'Tue 03:00 EDT is Tuesday');

    // Fall back, Sun Nov 1 2026: 01:30 happens twice. A Monday holiday follows.
    const novHoliday = iso => (iso === '2026-11-02' ? 'Test holiday' : null);
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 10, 3, 5, 30), NY, novHoliday), true, 'Tue 00:30 EST');
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 10, 3, 6, 30), NY, novHoliday), true, 'Tue 01:30 EST');
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 10, 3, 8, 0), NY, novHoliday), false, 'Tue 03:00 EST');

    // The two 01:30s on the fall-back night itself are both still Saturday night's block.
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 10, 1, 5, 30), NY, freeDays), true, 'first 01:30 (EDT)');
    assert.equal(time.isFreeDayLocal(Date.UTC(2026, 10, 1, 6, 30), NY, freeDays), true, 'second 01:30 (EST)');
});

// ---------------------------------------------------------------------------
// matchesAvailability
// ---------------------------------------------------------------------------

test('matchesAvailability: a holiday uses the weekend blocks when free days are passed', () => {
    const thanksgivingAfternoon = nyWinter(2026, 11, 26, 14);

    assert.equal(time.matchesAvailability(thanksgivingAfternoon, NY, [], ['afternoon'], freeDays), true);
    assert.equal(time.matchesAvailability(thanksgivingAfternoon, NY, ['afternoon'], [], freeDays), false);
});

test('matchesAvailability: a plain weekday still uses the weekday blocks', () => {
    const wednesdayAfternoon = nyWinter(2026, 11, 25, 14);

    assert.equal(time.matchesAvailability(wednesdayAfternoon, NY, ['afternoon'], [], freeDays), true);
    assert.equal(time.matchesAvailability(wednesdayAfternoon, NY, [], ['afternoon'], freeDays), false);
});

test('matchesAvailability: with no freeDays argument a holiday is a weekday, as before', () => {
    const thanksgivingAfternoon = nyWinter(2026, 11, 26, 14);

    assert.equal(time.matchesAvailability(thanksgivingAfternoon, NY, ['afternoon'], []), true);
    assert.equal(time.matchesAvailability(thanksgivingAfternoon, NY, [], ['afternoon']), false);
});

test('matchesAvailability: a holiday night rolls into the late block of that holiday', () => {
    // Fri Nov 27 00:30 is Thanksgiving's late block.
    const holidayNight = nyWinter(2026, 11, 27, 0, 30);

    assert.equal(time.matchesAvailability(holidayNight, NY, [], ['late'], freeDays), true);
    assert.equal(time.matchesAvailability(holidayNight, NY, ['late'], [], freeDays), false);
});

test('matchesAvailability: a zone a day ahead matches on its own holiday', () => {
    const aucklandThanksgiving = Date.UTC(2026, 10, 25, 23, 0); // Thu 12:00 in Auckland

    assert.equal(time.matchesAvailability(aucklandThanksgiving, AKL, [], ['afternoon'], freeDays), true);
});

// ---------------------------------------------------------------------------
// defaultSlots
// ---------------------------------------------------------------------------

test('defaultSlots: the first 25 on a work-week afternoon span evening anchors then the weekend', () => {
    // Wed Dec 9 2026, 3pm in New York.
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });

    assert.equal(picks.length, 25);
    assert.deepEqual(picks.slice(0, 6).map(describe), [
        'Wed Dec 9 17:00', 'Wed Dec 9 18:00', 'Wed Dec 9 19:00',
        'Wed Dec 9 20:00', 'Wed Dec 9 21:00', 'Wed Dec 9 22:00'
    ]);
    assert.equal(describe(picks[6]), 'Thu Dec 10 17:00', 'tomorrow evening');
    assert.equal(describe(picks[12]), 'Sat Dec 12 10:00', 'then the next free day, across the day');
    assert.equal(describe(picks[18]), 'Sat Dec 12 22:00');
    assert.equal(describe(picks[19]), 'Sun Dec 13 10:00');
    assert.equal(describe(picks[24]), 'Sun Dec 13 20:00', 'the last Sunday slot is what gets dropped');
    assert.deepEqual(picks.map(slot => slot.instantMs), picks.map(slot => slot.instantMs).sort((a, b) => a - b));
});

test('defaultSlots: every pick is on the hour and carries the epoch-second value', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });

    for (const slot of picks) {
        assert.equal(slot.parts.minute, 0);
        assert.equal(slot.value, String(slot.instantMs / 1000));
    }
});

test('defaultSlots: a window with weekdays only offers the evening anchors', () => {
    // Mon Dec 7, 3pm, three days ahead: Mon, Tue, Wed and part of Thu, no weekend.
    const slots = slotsFrom(nyWinter(2026, 12, 7, 15), NY, { maxDays: 3, minLeadMinutes: 10 });
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });

    assert.deepEqual([...new Set(picks.map(slot => slot.parts.hour))], [17, 18, 19, 20, 21, 22]);
    assert.equal(picks.length, 18);
});

test('defaultSlots: when today is a free day it gets the whole day', () => {
    // Sat Dec 12, 9am.
    const slots = slotsFrom(nyWinter(2026, 12, 12, 9));
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });

    assert.deepEqual(picks.slice(0, 7).map(slot => slot.parts.hour), time.FREE_DAY_ANCHOR_HOURS);
    assert.equal(keyOf(picks[0]), 'Dec 12');
    assert.equal(keyOf(picks[7]), 'Dec 13', 'tomorrow, Sunday, is also a whole day');
    assert.equal(picks.length, 25);
    // Then the next free days, the following weekend.
    assert.equal(keyOf(picks[14]), 'Dec 19');
});

test('defaultSlots: a holiday gets the whole day, and is skipped to when it is the next free day', () => {
    // Tue Nov 24 2026, noon, with Thanksgiving on Thursday.
    const slots = slotsFrom(nyWinter(2026, 11, 24, 12));
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });
    const thanksgiving = picks.filter(slot => keyOf(slot) === 'Nov 26');

    assert.deepEqual(thanksgiving.map(slot => slot.parts.hour), time.FREE_DAY_ANCHOR_HOURS);
    assert.equal(picks.filter(slot => keyOf(slot) === 'Nov 27').length, 0, 'Friday is an ordinary work day');
    assert.equal(picks.filter(slot => keyOf(slot) === 'Nov 28').length > 0, true, 'Saturday is the second free day');

    // Without holidays Thursday is only an evening, which is today's behaviour.
    const plain = time.defaultSlots(slots, { limit: 40, zone: NY });
    assert.deepEqual(plain.filter(slot => keyOf(slot) === 'Nov 26').map(slot => slot.parts.hour), time.WORK_DAY_ANCHOR_HOURS);
});

test('defaultSlots: a holiday Monday follows the weekend', () => {
    // Fri Jan 15 2027, noon. MLK Day is Mon Jan 18.
    const slots = slotsFrom(nyWinter(2027, 1, 15, 12));
    const picks = time.defaultSlots(slots, { freeDays, zone: NY });
    const monday = picks.filter(slot => keyOf(slot) === 'Jan 18');

    assert.equal(monday.length > 0, true);
    assert.equal(monday[0].parts.hour, 10, 'MLK Day is offered from the morning');
    assert.equal(picks.length, 25);
});

test('defaultSlots: tiers truncate lowest first and latest first', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15)); // Wednesday afternoon

    // Budget of 8: only tier one (today and tomorrow), the earliest eight.
    const eight = time.defaultSlots(slots, { limit: 8, freeDays, zone: NY });
    assert.deepEqual(eight.map(describe).slice(-2), ['Thu Dec 10 17:00', 'Thu Dec 10 18:00']);
    assert.equal(eight.length, 8);

    // Budget of 14: tier one (12) plus the first two of the next free day.
    const fourteen = time.defaultSlots(slots, { limit: 14, freeDays, zone: NY });
    assert.deepEqual(fourteen.slice(-2).map(describe), ['Sat Dec 12 10:00', 'Sat Dec 12 12:00']);
    assert.equal(fourteen.filter(slot => keyOf(slot) === 'Dec 13').length, 0);
});

test('defaultSlots: later weekdays fill in only after the next two free days', () => {
    // Wed 3pm with a 10 day window and a larger budget: Fri Dec 11 only appears at the end.
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15), NY, { maxDays: 10, minLeadMinutes: 10 });
    const picks = time.defaultSlots(slots, { limit: 40, freeDays, zone: NY });
    const days = [...new Set(picks.map(keyOf))];

    assert.deepEqual(days.slice(0, 5), ['Dec 9', 'Dec 10', 'Dec 11', 'Dec 12', 'Dec 13']);
    assert.equal(picks.length, 40);

    // With a 30 budget Friday (tier three) is cut before any tier-two slot.
    const thirty = time.defaultSlots(slots, { limit: 26, freeDays, zone: NY });
    assert.equal(thirty.filter(slot => keyOf(slot) === 'Dec 11').length, 0);
    assert.equal(thirty.filter(slot => keyOf(slot) === 'Dec 13').length, 7);
});

test('defaultSlots: with no on-the-hour anchor at all it falls back to the first slots', () => {
    const halfHours = slotsFrom(nyWinter(2026, 12, 9, 15)).filter(slot => slot.parts.minute === 30);
    const picks = time.defaultSlots(halfHours, { freeDays, zone: NY });

    assert.equal(picks.length, 25);
    assert.deepEqual(picks, halfHours.slice(0, 25));
    assert.deepEqual(time.defaultSlots([], { freeDays, zone: NY }), []);
});

test('defaultSlots: never more than 25, always in time order, whenever it is asked', () => {
    // Every three hours for ninety days, in two zones, across a daylight-saving change
    // and two holiday stretches.
    const start = Date.UTC(2026, 9, 1);

    for (const zone of [NY, AKL]) {
        for (let i = 0; i < 30 * 8 * 3; i++) {
            const nowMs = start + i * 3 * time.HOUR_MS;
            const picks = time.defaultSlots(slotsFrom(nowMs, zone), { freeDays, zone, nowMs });

            assert.ok(picks.length > 0, `some choices at ${new Date(nowMs).toISOString()} in ${zone}`);
            assert.ok(picks.length <= 25, `at most 25 at ${new Date(nowMs).toISOString()} in ${zone}`);

            for (let j = 1; j < picks.length; j++) {
                assert.ok(picks[j].instantMs > picks[j - 1].instantMs, 'strictly increasing');
            }
        }
    }
});

test('defaultSlots: a zone far ahead of the server still anchors on its own clock', () => {
    // Wed Dec 9 2026 3pm in Auckland (NZDT) is Wed 02:00 UTC.
    const nowMs = Date.UTC(2026, 11, 9, 2, 0);
    const picks = time.defaultSlots(slotsFrom(nowMs, AKL), { freeDays, zone: AKL, nowMs });
    const day = slot => `${slot.parts.weekdayName}`;

    for (const slot of picks) {
        const free = slot.parts.weekdayName === 'Sat' || slot.parts.weekdayName === 'Sun';
        assert.ok((free ? time.FREE_DAY_ANCHOR_HOURS : time.WORK_DAY_ANCHOR_HOURS).includes(slot.parts.hour),
            `${day(slot)} ${slot.parts.hour}`);
    }

    assert.equal(picks[0].parts.weekdayName, 'Wed');
});

// ---------------------------------------------------------------------------
// capChoices
// ---------------------------------------------------------------------------

test('capChoices: 25 or fewer come back untouched', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const few = time.filterSlots(slots, 'sat 8');

    assert.equal(time.capChoices(few), few);
    assert.equal(time.capChoices([]).length, 0);
});

test('capChoices: "sat 8" keeps both the hour and the half hour', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const picks = time.capChoices(time.filterSlots(slots, 'sat 8'));
    const labels = picks.map(slot => slot.label);

    assert.ok(labels.includes('Sat Dec 12 · 8:00 AM'));
    assert.ok(labels.includes('Sat Dec 12 · 8:30 AM'));
    assert.ok(labels.includes('Sat Dec 12 · 8:00 PM'));
    assert.ok(labels.includes('Sat Dec 12 · 8:30 PM'));
    assert.ok(labels.includes('Sat Dec 19 · 8:30 PM'));
});

test('capChoices: a bare "sat" is thinned and spans both Saturdays', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const matches = time.filterSlots(slots, 'sat');

    assert.ok(matches.length > 25, 'precondition: more matches than Discord can show');

    const picks = time.capChoices(matches);

    assert.ok(picks.length <= 25);
    assert.ok(picks.length > 10);
    assert.deepEqual([...new Set(picks.map(keyOf))], ['Dec 12', 'Dec 19']);
    assert.equal(picks[0], matches[0], 'starts at the first match');
    assert.ok(picks.every(slot => slot.parts.minute === 0), 'on the hour while it is still too many');
});

test('capChoices: when the hourly slots alone fit, all of them and only them are kept', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15), NY, { maxDays: 2, minLeadMinutes: 10 });
    const matches = time.filterSlots(slots, 'tomorrow');

    assert.ok(matches.length > 25);

    const picks = time.capChoices(matches);
    assert.deepEqual(picks, matches.filter(slot => slot.parts.minute === 0));
});

test('capChoices: over the limit even on the hour takes every Nth', () => {
    const fake = Array.from({ length: 100 }, (_, i) => ({ label: `slot ${i}`, parts: { minute: 0 } }));
    const picks = time.capChoices(fake);

    assert.equal(picks.length, 25);
    assert.deepEqual(picks.slice(0, 3), [fake[0], fake[4], fake[8]]);

    const odd = Array.from({ length: 51 }, (_, i) => ({ label: `slot ${i}`, parts: { minute: 0 } }));
    assert.ok(time.capChoices(odd).length <= 25, 'ceil keeps an awkward length under the limit');
    assert.equal(time.capChoices(odd).length, 17);
});

test('capChoices: a query that only matches half hours still returns something', () => {
    const slots = slotsFrom(nyWinter(2026, 12, 9, 15));
    const picks = time.capChoices(time.filterSlots(slots, ':30'));

    assert.ok(picks.length > 0);
    assert.ok(picks.length <= 25);
    assert.ok(picks.every(slot => slot.parts.minute === 30));
});

test('capChoices: a custom limit is honoured', () => {
    const fake = Array.from({ length: 40 }, (_, i) => ({ label: `slot ${i}`, parts: { minute: 0 } }));

    assert.ok(time.capChoices(fake, 10).length <= 10);
});
