const http = require('node:http');
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');

Object.assign(process.env, { APPLICATIONS_BOT_SECRET: 'own-secret', BOT_API_SECRET: 'shared-secret' });
const config = require('../lib/config');

const requests = [];
let reply = () => {};
let api;

const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
        requests.push({ method: request.method, url: request.url, headers: request.headers, body });
        reply(response, request);
    });
});

const answerWith = (status, body, headers = {}) => response => {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
};

before(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    config.APPLICATIONS_API_URL = `http://127.0.0.1:${server.address().port}`;
    api = require('../lib/applications/api');
});
beforeEach(() => { requests.length = 0; });
after(() => { server.closeAllConnections(); server.close(); });

const application = changes => ({ id: 1, discord_id: '1'.repeat(18), open: true, ...changes });
const person = (id, changes) => ({ discord_id: id, has_open_application: false, last_closed_at: null, communities: {}, ...changes });

test('a write carries this bot\'s own secret and the body', async () => {
    reply = answerWith(200, { changed: true, application: {} });

    const answer = await api.sendWrite('applications/5/decide/', { decision: 'denied', reason: 'Not yet – sorry 🎮' });

    assert.deepStrictEqual(answer, { outcome: 'ok', body: { changed: true, application: {} } });
    assert.strictEqual(requests[0].method, 'POST');
    assert.strictEqual(requests[0].url, '/api/applications/bot/applications/5/decide/');
    assert.strictEqual(requests[0].headers['x-bot-secret'], 'own-secret');
    assert.strictEqual(requests[0].headers['content-type'], 'application/json');
    assert.deepStrictEqual(JSON.parse(requests[0].body), { decision: 'denied', reason: 'Not yet – sorry 🎮' });
});

test('settings use the shared secret, never this bot\'s own', async () => {
    reply = answerWith(200, { community: 'vicegamers', minecraft: null, applications: null });

    assert.strictEqual((await api.fetchSettings('vicegamers')).outcome, 'ok');
    assert.strictEqual(requests[0].url, '/api/bot-config/?community=vicegamers');
    assert.strictEqual(requests[0].headers['x-bot-secret'], 'shared-secret');
});

test('only the API\'s own 400, 404 and 409 are a no', async () => {
    for (const status of [400, 404, 409]) {
        reply = answerWith(status, { error: 'already_closed', detail: 'Already denied.', application: { id: 5 } });
        assert.deepStrictEqual(await api.sendWrite('x/', {}), {
            outcome: 'refused', status, code: 'already_closed', detail: 'Already denied.',
            body: { error: 'already_closed', detail: 'Already denied.', application: { id: 5 } }
        });
    }
});

test('everything else is unknown', async () => {
    const own = { error: 'nope', detail: 'No.' };
    const cases = {
        'a wrong secret': answerWith(403, own),
        'too many requests': answerWith(429, own),
        'an outage': answerWith(503, own),
        'an error': answerWith(500, '<h1>Server Error</h1>'),
        'any other status': answerWith(401, own),
        'the web server\'s own 404': answerWith(404, '<h1>Not Found</h1>'),
        'somebody else\'s JSON 404': answerWith(404, { message: 'no route' }),
        'a 200 that is a page': answerWith(200, '<html></html>'),
        'a 200 with the wrong shape': answerWith(200, { ok: true }),
        'a 200 that is a list': answerWith(200, []),
        'a 200 that is null': answerWith(200, 'null'),
        'a 201': answerWith(201, { changed: true }),
        'a redirect': answerWith(302, '', { Location: '/elsewhere/' }),
        'a dropped connection': response => response.destroy(),
        'an answer cut short': response => {
            response.writeHead(200, { 'Content-Length': 100 });
            response.write('{"changed": true');
            setTimeout(() => response.destroy(), 10);
        }
    };

    for (const [name, answer] of Object.entries(cases)) {
        requests.length = 0;
        reply = answer;
        const got = await api.sendWrite('x/', {});
        assert.strictEqual(got.outcome, 'unavailable', name);
        assert.ok(got.reason, name);
        assert.strictEqual(requests.length, 1, `${name}: asked once, redirect not followed`);
    }
});

test('an answer that never finishes is given up on', async () => {
    reply = () => {};
    assert.match((await api.sendWrite('x/', {}, { timeoutMs: 50 })).reason, /did not answer within/);

    reply = response => {
        response.writeHead(200);
        const drip = setInterval(() => response.write(' '), 10);
        response.on('close', () => clearInterval(drip));
    };
    assert.match((await api.sendWrite('x/', {}, { timeoutMs: 80 })).reason, /did not answer within/);
});

test('without a secret nothing is sent', async () => {
    for (const value of ['', '  ']) {
        process.env.APPLICATIONS_BOT_SECRET = value;
        assert.deepStrictEqual(await api.sendWrite('x/', {}), { outcome: 'unavailable', reason: 'APPLICATIONS_BOT_SECRET is not set' });
    }
    for (const value of ['half\nother-half', 'caf\u00E9', '\u201Cquoted\u201D']) {
        process.env.APPLICATIONS_BOT_SECRET = value;
        const { outcome, reason } = await api.sendWrite('x/', {});
        assert.strictEqual(outcome, 'unavailable');
        assert.match(reason, /^APPLICATIONS_BOT_SECRET has a line break/, 'never the value itself, which would be logged');
    }
    process.env.APPLICATIONS_BOT_SECRET = 'own-secret';
    assert.strictEqual(requests.length, 0);
});

test('a secret is never sent unencrypted to another machine', async () => {
    const real = config.APPLICATIONS_API_URL;
    const load = address => {
        config.APPLICATIONS_API_URL = address;
        delete require.cache[require.resolve('../lib/applications/api')];
        return require('../lib/applications/api');
    };

    assert.match((await load('http://api.test').sendWrite('x/', {})).reason, /has to start with https/);
    assert.strictEqual((await load('not an address').sendWrite('x/', {})).outcome, 'unavailable');
    api = load(real);
});

test('a list that is not a proper list is unknown, not empty', async () => {
    reply = answerWith(200, { community: 'vicegamers', applications: [application()] });
    assert.strictEqual((await api.listApplications('vicegamers')).body.applications.length, 1);

    for (const body of [
        { community: 'vicecreators', applications: [] },
        { community: 'vicegamers' },
        { community: 'vicegamers', applications: {} },
        { community: 'vicegamers', applications: [application({ discord_id: 111111111111111111 })] },
        { community: 'vicegamers', applications: [application({ open: undefined })] }
    ]) {
        reply = answerWith(200, body);
        assert.strictEqual((await api.listApplications('vicegamers')).outcome, 'unavailable', JSON.stringify(body));
    }
});

test('people are asked about 100 at a time, each once', async () => {
    const ids = Array.from({ length: 250 }, (_, n) => `${100000000000000000n + BigInt(n)}`);
    reply = (response, request) => {
        const asked = new URL(request.url, 'http://x').searchParams.getAll('discord_id');
        answerWith(200, { people: asked.map(id => person(id)) })(response);
    };

    const found = await api.findPeople([...ids, ids[0]]);

    assert.deepStrictEqual([...found.keys()], ids);
    assert.deepStrictEqual(requests.map(({ url }) => url.split('discord_id=').length - 1), [100, 100, 50]);
    assert.ok(requests.every(({ url }) => url.length < 4000), 'fits in one request line');
    assert.strictEqual((await api.findPeople([])).size, 0);
});

test('people the API did not answer about are missing, so nobody is taken to have not applied', async () => {
    const ids = Array.from({ length: 150 }, (_, n) => `${100000000000000000n + BigInt(n)}`);
    let turn = 0;
    reply = (response, request) => {
        if (turn++ === 0) return answerWith(503, { error: 'busy' })(response);
        const asked = new URL(request.url, 'http://x').searchParams.getAll('discord_id');
        return answerWith(200, { people: [person('999999999999999999'), ...asked.slice(1).map(id => person(id))] })(response);
    };

    const found = await api.findPeople(ids);
    assert.deepStrictEqual([...found.keys()], ids.slice(101));

    for (const wrong of [{ has_open_application: null }, { has_open_application: undefined }, { last_closed_at: undefined }, { last_closed_at: 'soon' }]) {
        reply = answerWith(200, { people: [person(ids[0], wrong)] });
        assert.strictEqual((await api.findPeople([ids[0]])).size, 0, JSON.stringify(wrong));
    }
});
