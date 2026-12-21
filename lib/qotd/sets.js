// ---------------------------------------------------------------------------
// Question of the Day and Would You Rather: question sets
// ---------------------------------------------------------------------------
//
// Pure: no Discord, no files, no clock. Parses an uploaded CSV or JSON file into set
// items, validates and dedupes them, evaluates seasonal windows, and decides what to
// post next from a server's sets and its bags.
//
// A bag is the record of which items a set has already used this cycle:
// { cycle: null | <window start year>, used: [itemId, ...] }. The items still in the bag
// are the set's items minus `used`, so an item added to a set is in the bag straight away
// and a deleted one simply stops counting, with no separate reconcile list to keep.

const crypto = require('node:crypto');

const TYPES = ['qotd', 'wyr'];

const LIMITS = {
    qotdText: 400,
    wyrOption: 200,
    tag: 40,
    setName: 60,
    itemsPerSet: 5000,
    uploadBytes: 1024 * 1024
};

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const MENTION = /@everyone|@here|<@|<#/i;
const CURLY = /[{}]/;
const LINK = /http/i;

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

function normalizeText(value) {
    if (value === undefined || value === null) return '';
    return String(value).replace(ZERO_WIDTH, '').replace(/\s+/g, ' ').trim();
}

// Case, spacing and punctuation never make two questions different.
function dedupeKeyOf(text) {
    return normalizeText(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// For WYR the options are sorted first, so A and B swapped is the same item.
function itemKey(type, item) {
    if (type === 'wyr') return [dedupeKeyOf(item.a), dedupeKeyOf(item.b)].sort().join('|');
    return dedupeKeyOf(item.text);
}

// Stable across re-uploads, so an edited file keeps each unchanged question's place in
// the bag.
function itemId(type, item) {
    return crypto.createHash('sha1').update(`${type}:${itemKey(type, item)}`).digest('hex').slice(0, 10);
}

function normalizeTag(value) {
    const tag = normalizeText(value).toLowerCase();
    return tag ? tag.slice(0, LIMITS.tag) : null;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

// RFC 4180 style: quoted fields, commas and line breaks inside quotes, "" for a quote.
// Returns [{ line, fields }], where `line` is the file line the record starts on.
function parseCsv(input) {
    const text = String(input).replace(/^\uFEFF/, '');
    const records = [];
    let fields = [];
    let field = '';
    let inQuotes = false;
    let line = 1;
    let recordLine = 1;
    let sawContent = false;

    const endField = () => {
        fields.push(field);
        field = '';
    };

    const endRecord = () => {
        endField();
        if (sawContent || fields.length > 1 || fields[0] !== '') records.push({ line: recordLine, fields });
        fields = [];
        sawContent = false;
    };

    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];

        if (inQuotes) {
            if (char === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                if (char === '\n') line += 1;
                field += char;
            }
            continue;
        }

        if (char === '"') {
            inQuotes = true;
            sawContent = true;
        } else if (char === ',') {
            endField();
            sawContent = true;
        } else if (char === '\r') {
            // Swallowed: \r\n and lone \r both end a line below or are ignored.
            if (text[i + 1] !== '\n') {
                endRecord();
                line += 1;
                recordLine = line;
            }
        } else if (char === '\n') {
            endRecord();
            line += 1;
            recordLine = line;
        } else {
            field += char;
            sawContent = true;
        }
    }

    if (inQuotes) throw new Error(`a quoted field that starts on or before line ${recordLine} is never closed`);
    if (field !== '' || fields.length > 0 || sawContent) endRecord();

    return records;
}

const HEADER_ALIASES = {
    text: ['text', 'question'],
    a: ['a', 'option_a', 'optiona'],
    b: ['b', 'option_b', 'optionb'],
    tag: ['tag']
};

function headerIndex(header, key) {
    const names = header.map(name => normalizeText(name).toLowerCase());
    for (const alias of HEADER_ALIASES[key]) {
        const index = names.indexOf(alias);
        if (index !== -1) return index;
    }
    return -1;
}

// Rows from a CSV, as raw objects plus the label each rejection should quote.
function rowsFromCsv(text, type) {
    const records = parseCsv(text);
    if (records.length === 0) throw new Error('the file is empty');

    const header = records[0].fields;
    const columns = { tag: headerIndex(header, 'tag') };

    if (type === 'wyr') {
        columns.a = headerIndex(header, 'a');
        columns.b = headerIndex(header, 'b');
        if (columns.a === -1 || columns.b === -1) {
            throw new Error('a Would You Rather CSV needs a header row with columns `a` and `b` (or `option_a` and `option_b`), and optionally `tag`');
        }
    } else {
        columns.text = headerIndex(header, 'text');
        if (columns.text === -1) {
            throw new Error('a Question of the Day CSV needs a header row with a `text` column, and optionally `tag`');
        }
    }

    return records.slice(1).map(record => {
        const raw = {};
        for (const [key, index] of Object.entries(columns)) {
            if (index !== -1) raw[key] = record.fields[index];
        }
        return { label: `line ${record.line}`, raw };
    });
}

// A JSON upload is an array of items, or the object /qotd export writes
// ({ name, type, window, items }). Only the items are read: the command's own options
// say which set they go into.
function rowsFromJson(text, type) {
    let parsed;

    try {
        parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new Error(`the JSON could not be read (${error.message})`);
    }

    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
    if (!list) throw new Error('the JSON must be an array of items, or an object with an `items` array');

    return list.map((entry, index) => {
        const raw = {};
        if (entry && typeof entry === 'object') {
            if (type === 'wyr') {
                raw.a = entry.a ?? entry.option_a;
                raw.b = entry.b ?? entry.option_b;
            } else {
                raw.text = entry.text ?? entry.question;
            }
            raw.tag = entry.tag;
        } else if (type === 'qotd' && typeof entry === 'string') {
            raw.text = entry;
        }
        return { label: `item ${index + 1}`, raw };
    });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function textProblem(value, max, what) {
    if (!value) return `${what} is empty`;
    if (value.length > max) return `${what} is ${value.length} characters, over the ${max} limit`;
    if (CURLY.test(value)) return `${what} has a curly-brace token such as {name}, which is not supported yet`;
    if (MENTION.test(value)) return `${what} has @everyone, @here or a Discord mention`;
    return null;
}

// One raw row to a clean item, or { reason } when it must be rejected.
function validateRow(type, raw) {
    const tag = normalizeTag(raw.tag);

    if (type === 'wyr') {
        const a = normalizeText(raw.a);
        const b = normalizeText(raw.b);

        if (!a && !b) return { reason: 'both options are empty' };
        const problem = textProblem(a, LIMITS.wyrOption, 'option A') || textProblem(b, LIMITS.wyrOption, 'option B');
        if (problem) return { reason: problem };

        const item = { a, b, tag };
        return { item: { id: itemId(type, item), ...item } };
    }

    const text = normalizeText(raw.text);
    const problem = textProblem(text, LIMITS.qotdText, 'the question');
    if (problem) return { reason: problem };

    const item = { text, tag };
    return { item: { id: itemId(type, item), ...item } };
}

function hasLink(type, item) {
    return type === 'wyr' ? LINK.test(item.a) || LINK.test(item.b) : LINK.test(item.text);
}

// Parses an upload into items. Throws for a file that cannot be read at all; individual
// bad rows are returned in `rejected`, never thrown.
//
// Returns { items, rejected: [{ label, reason }], duplicates: [label], warnings: [label] }.
function parseUpload({ filename, text, type }) {
    if (!TYPES.includes(type)) throw new Error(`unknown type ${type}`);

    const lower = String(filename || '').toLowerCase();
    let rows;

    if (lower.endsWith('.csv')) rows = rowsFromCsv(text, type);
    else if (lower.endsWith('.json')) rows = rowsFromJson(text, type);
    else throw new Error('only .csv and .json files can be uploaded');

    const items = [];
    const rejected = [];
    const duplicates = [];
    const warnings = [];
    const seen = new Set();

    for (const { label, raw } of rows) {
        const result = validateRow(type, raw);

        if (result.reason) {
            rejected.push({ label, reason: result.reason });
            continue;
        }

        const key = itemKey(type, result.item);
        if (seen.has(key)) {
            duplicates.push(label);
            continue;
        }

        seen.add(key);
        if (hasLink(type, result.item)) warnings.push(label);
        items.push(result.item);
    }

    return { items, rejected, duplicates, warnings };
}

// Adds `incoming` to `existing`, skipping anything already there. Returns
// { items, added, duplicates }.
function mergeItems(type, existing, incoming) {
    const keys = new Set(existing.map(item => itemKey(type, item)));
    const items = [...existing];
    let added = 0;
    let duplicates = 0;

    for (const item of incoming) {
        const key = itemKey(type, item);
        if (keys.has(key)) {
            duplicates += 1;
            continue;
        }
        keys.add(key);
        items.push(item);
        added += 1;
    }

    return { items, added, duplicates };
}

// ---------------------------------------------------------------------------
// Seasonal windows
// ---------------------------------------------------------------------------

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// "12-01" -> "12-01". Also takes "12/1" and "12-1". Throws with a reason otherwise.
function parseMonthDay(input) {
    const match = /^\s*(\d{1,2})\s*[-/]\s*(\d{1,2})\s*$/.exec(String(input || ''));
    if (!match) throw new Error(`"${input}" is not a date like 12-01 (month then day)`);

    const month = Number(match[1]);
    const day = Number(match[2]);

    if (month < 1 || month > 12) throw new Error(`"${input}" has no month ${month}`);
    if (day < 1 || day > DAYS_IN_MONTH[month - 1]) throw new Error(`"${input}" has no day ${day} in month ${month}`);
    if (month === 2 && day === 29) throw new Error('02-29 cannot be used, since most years do not have it');

    return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseWindow(start, end) {
    const hasStart = Boolean(String(start || '').trim());
    const hasEnd = Boolean(String(end || '').trim());

    if (!hasStart && !hasEnd) return null;
    if (!hasStart || !hasEnd) throw new Error('a window needs both a start and an end date');

    return { start: parseMonthDay(start), end: parseMonthDay(end) };
}

// `monthDay` is today's "MM-DD". Inclusive at both ends; a start after the end wraps the
// new year.
function windowContains(window, monthDay) {
    if (!window) return false;
    if (window.start <= window.end) return monthDay >= window.start && monthDay <= window.end;
    return monthDay >= window.start || monthDay <= window.end;
}

// The year the window containing `today` started, which keys a seasonal bag's cycle so it
// refills once a season. `today` is "YYYY-MM-DD".
function windowStartYear(window, today) {
    const year = Number(today.slice(0, 4));
    const monthDay = today.slice(5);

    if (window.start <= window.end) return year;
    return monthDay >= window.start ? year : year - 1;
}

function describeWindow(window) {
    return window ? `${window.start} to ${window.end}` : 'none (base set)';
}

// ---------------------------------------------------------------------------
// Choosing what to post
// ---------------------------------------------------------------------------

function freshBag() {
    return { cycle: null, used: [] };
}

// The set's bag brought up to date for today: ids that no longer exist dropped, and a
// seasonal bag emptied when a new season has started. Returns a new object.
function currentBag(set, bag, today) {
    const ids = new Set(set.items.map(item => item.id));
    const next = {
        cycle: bag?.cycle ?? null,
        used: (bag?.used || []).filter(id => ids.has(id))
    };

    if (set.window) {
        const cycle = windowStartYear(set.window, today);
        if (next.cycle !== cycle) {
            next.cycle = cycle;
            next.used = [];
        }
    } else {
        next.cycle = null;
    }

    return next;
}

function remainingItems(set, bag) {
    const used = new Set(bag.used);
    return set.items.filter(item => !used.has(item.id));
}

// A summary for /qotd sets and preview: how many items are left and whether the window is
// open today.
function setStatus(set, bag, today) {
    const current = currentBag(set, bag, today);
    return {
        remaining: remainingItems(set, current).length,
        active: set.window ? windowContains(set.window, today.slice(5)) : null
    };
}

// Draws today's item for one type. Pure: returns the decision and the bags to save, and
// changes nothing it was given.
//
// sets: { setId: set } for one server. bags: { setId: bag }. today: "YYYY-MM-DD".
// Returns null when nothing can be drawn, otherwise
// { setId, set, item, seasonal, bags } where `bags` holds the updated bag of every set
// it looked at, with the drawn item marked used.
function draw({ sets, bags, type, today, lastTag = null, random = Math.random }) {
    const monthDay = today.slice(5);
    const pool = Object.entries(sets || {})
        .filter(([, set]) => set && set.type === type && set.enabled !== false && Array.isArray(set.items));

    const updated = {};
    const candidates = entries => entries
        .map(([setId, set]) => {
            const bag = currentBag(set, bags?.[setId], today);
            updated[setId] = bag;
            return { setId, set, bag, remaining: remainingItems(set, bag) };
        });

    // Seasonal sets whose window is open today take every post until they run out.
    const seasonal = candidates(pool.filter(([, set]) => set.window && windowContains(set.window, monthDay)))
        .filter(entry => entry.remaining.length > 0);

    let choices = seasonal;
    const isSeasonal = seasonal.length > 0;

    if (!isSeasonal) {
        choices = candidates(pool.filter(([, set]) => !set.window))
            .map(entry => {
                if (entry.remaining.length > 0 || entry.set.items.length === 0) return entry;
                // A base set refills when it runs dry.
                const bag = { cycle: null, used: [] };
                updated[entry.setId] = bag;
                return { ...entry, bag, remaining: [...entry.set.items] };
            })
            .filter(entry => entry.remaining.length > 0);
    }

    if (choices.length === 0) return null;

    // A set weighted by how much it has left, so sets run down together.
    const total = choices.reduce((sum, entry) => sum + entry.remaining.length, 0);
    let roll = random() * total;
    let chosen = choices[choices.length - 1];

    for (const entry of choices) {
        roll -= entry.remaining.length;
        if (roll < 0) {
            chosen = entry;
            break;
        }
    }

    // Avoid the tag posted last time when the bag offers something else. Untagged items
    // are never held back.
    const fresh = lastTag ? chosen.remaining.filter(item => !item.tag || item.tag !== lastTag) : chosen.remaining;
    const from = fresh.length > 0 ? fresh : chosen.remaining;
    const item = from[Math.min(from.length - 1, Math.floor(random() * from.length))];

    updated[chosen.setId] = { ...updated[chosen.setId], used: [...updated[chosen.setId].used, item.id] };

    return { setId: chosen.setId, set: chosen.set, item, seasonal: isSeasonal, bags: updated };
}

// ---------------------------------------------------------------------------
// Set names and ids
// ---------------------------------------------------------------------------

function slugify(name) {
    return normalizeText(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'set';
}

function newSetId(name, existingIds) {
    const base = slugify(name);
    if (!existingIds.includes(base)) return base;

    for (let n = 2; ; n += 1) {
        const id = `${base}-${n}`;
        if (!existingIds.includes(id)) return id;
    }
}

// By id, then by name ignoring case. Returns [setId, set] or null.
function findSet(sets, nameOrId) {
    const wanted = normalizeText(nameOrId);
    if (!wanted) return null;
    if (sets?.[wanted]) return [wanted, sets[wanted]];

    const lower = wanted.toLowerCase();
    return Object.entries(sets || {}).find(([, set]) => normalizeText(set.name).toLowerCase() === lower) || null;
}

// The upload/export shape of one item: no id, which is derived from the text.
function exportItem(type, item) {
    const out = type === 'wyr' ? { a: item.a, b: item.b } : { text: item.text };
    if (item.tag) out.tag = item.tag;
    return out;
}

module.exports = {
    TYPES,
    LIMITS,
    normalizeText,
    dedupeKeyOf,
    itemKey,
    itemId,
    parseCsv,
    parseUpload,
    mergeItems,
    parseMonthDay,
    parseWindow,
    windowContains,
    windowStartYear,
    describeWindow,
    freshBag,
    currentBag,
    remainingItems,
    setStatus,
    draw,
    slugify,
    newSetId,
    findSet,
    exportItem,
};
