// ---------------------------------------------------------------------------
// Applications: every call to the Vicers API
// ---------------------------------------------------------------------------
//
// Every answer is one of three, and nothing here throws:
//
//   ok           the API did it, or answered the question
//   refused      the API understood and said no; asking again gets the same answer
//   unavailable  anything else: no answer, an outage, a wrong secret, somebody else's page
//
// "unavailable" means unknown. It is never read as "has not applied" or "no applications".
// An answer only counts as the API's if it looks like one: during a deploy the web server
// can answer for it, with a 404 or even a 200.

const { APPLICATIONS_API_URL } = require('../config');

// For the whole answer, not just its first byte.
const TIMEOUT_MS = 10 * 1000;

// The API's limit for one question about people.
const MAX_PEOPLE = 100;

const REFUSALS = [400, 404, 409];

function isObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unavailable(reason) {
    return { outcome: 'unavailable', reason };
}

// `looksRight` says whether a 200 body is the answer to what was asked.
function interpret(status, text, looksRight) {
    if (status === 403) return unavailable('the API refused the bot\'s secret (403)');
    if (status !== 200 && !REFUSALS.includes(status)) return unavailable(`the API answered ${status}`);

    let body = null;
    try {
        body = JSON.parse(text);
    } catch {
        // Reported below, as any other body that is not the API's.
    }

    if (status === 200 && isObject(body) && looksRight(body)) return { outcome: 'ok', body };
    if (status !== 200 && isObject(body) && typeof body.error === 'string') {
        return { outcome: 'refused', status, code: body.error, detail: String(body.detail || ''), body };
    }
    return unavailable(`the API answered ${status} with something unexpected`);
}

// A secret is never sent in the clear, except to an API on this machine.
function isSafeAddress(url) {
    return url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

async function call(path, secretName, { body, looksRight, timeoutMs = TIMEOUT_MS }) {
    const secret = (process.env[secretName] || '').trim();
    if (!secret) return unavailable(`${secretName} is not set`);
    // Checked here, because the error for a bad header quotes it, and errors are logged.
    if (!/^[\x20-\x7E]+$/.test(secret)) return unavailable(`${secretName} has a line break or another character it cannot have`);

    try {
        const url = new URL(path, APPLICATIONS_API_URL);
        if (!isSafeAddress(url)) return unavailable('APPLICATIONS_API_URL has to start with https://');

        const response = await fetch(url, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                Accept: 'application/json',
                'X-Bot-Secret': secret,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            // Following one would take the secret along to wherever it points.
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs)
        });

        return interpret(response.status, await response.text(), looksRight);
    } catch (error) {
        if (error.name === 'TimeoutError') return unavailable(`the API did not answer within ${timeoutMs / 1000} seconds`);
        return unavailable(`could not reach the API: ${error.cause?.code || error.cause?.message || error.message}`);
    }
}

// The settings section for one community, as the API sent it. `body.applications` is null
// when the API has none.
function fetchSettings(community, options) {
    return call(`/api/bot-config/?community=${encodeURIComponent(community)}`, 'BOT_API_SECRET', {
        ...options,
        looksRight: body => body.community === community
            && (body.applications === null || isObject(body.applications))
    });
}

// Open applications, and closed ones whose post is still up: `body.applications`.
function listApplications(community, options) {
    return call(`/api/applications/bot/${community}/applications/`, 'APPLICATIONS_BOT_SECRET', {
        ...options,
        looksRight: body => body.community === community && Array.isArray(body.applications)
            && body.applications.every(one => isObject(one) && Number.isInteger(one.id)
                && typeof one.discord_id === 'string' && typeof one.open === 'boolean')
    });
}

function isPerson(one) {
    return isObject(one) && typeof one.discord_id === 'string' && typeof one.has_open_application === 'boolean'
        && (one.last_closed_at === null || !Number.isNaN(Date.parse(one.last_closed_at)));
}

// What the API knows about these people, by Discord id. Somebody missing from the Map is
// unknown, not "has not applied": nobody is reminded or removed over a missing entry.
async function findPeople(discordIds, options) {
    const wanted = [...new Set(discordIds)];
    const found = new Map();

    for (let start = 0; start < wanted.length; start += MAX_PEOPLE) {
        const asked = wanted.slice(start, start + MAX_PEOPLE);
        const query = asked.map(id => `discord_id=${encodeURIComponent(id)}`).join('&');
        const answer = await call(`/api/applications/bot/people/?${query}`, 'APPLICATIONS_BOT_SECRET', {
            ...options,
            looksRight: body => Array.isArray(body.people) && body.people.every(isPerson)
        });

        if (answer.outcome !== 'ok') {
            console.warn(`Applications: could not look up ${asked.length} people: ${answer.reason || answer.detail}`);
            continue;
        }

        for (const person of answer.body.people) {
            if (asked.includes(person.discord_id)) found.set(person.discord_id, person);
        }
    }

    return found;
}

// One write, by its path under bot/. Only the saved queue calls this: see outbox.js.
function sendWrite(path, body, options) {
    return call(`/api/applications/bot/${path}`, 'APPLICATIONS_BOT_SECRET', {
        ...options,
        body,
        looksRight: answer => typeof answer.changed === 'boolean'
    });
}

module.exports = {
    fetchSettings,
    listApplications,
    findPeople,
    sendWrite,
};
