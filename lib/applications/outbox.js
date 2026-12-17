// ---------------------------------------------------------------------------
// Applications: the saved queue of writes to the API
// ---------------------------------------------------------------------------
//
// What happened in Discord is on disk here before it is sent, and stays until the API has
// given a final answer, through outages and restarts. A write may be sent twice, never
// lost: the API treats a repeat as already done.
//
// One write is sent at a time. Writes about one person go in the order they happened, so a
// failing one holds up that person's later ones and nobody else's.

const { readJson, writeJson } = require('./storage');

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

// Doubles from the first to the last.
const FIRST_RETRY_MS = 5 * SECOND_MS;
const LAST_RETRY_MS = 5 * MINUTE_MS;

// Staff are told when something has waited this long, and again this often. Something else
// getting stuck meanwhile is news sooner.
const ALERT_AFTER_MS = 15 * MINUTE_MS;
const ALERT_EVERY_MS = 6 * 60 * MINUTE_MS;
const ALERT_NEWS_MS = 60 * MINUTE_MS;

// How long before trying again to tell staff about a refused write.
const TELL_AGAIN_MS = 5 * MINUTE_MS;

function isWrite(value) {
    return Boolean(value) && typeof value === 'object'
        && Number.isInteger(value.id) && Number.isInteger(value.queuedAt)
        && ['kind', 'person', 'community', 'path'].every(name => typeof value[name] === 'string')
        && Boolean(value.body) && typeof value.body === 'object';
}

// send(path, body) is the API call. tellRefused(refusal) and alertStaff(community, options)
// post to staff, and are not waited for: a slow post must not hold up the queue.
// tellRefused resolves to whether staff were told. followUp(saved) does what was saved with
// whenAccepted() once the API accepts that write, even after a restart; not waited for.
function createOutbox({ file, send, tellRefused, alertStaff, followUp = () => {}, now = Date.now }) {
    // All three are saved. Writes are oldest first: { id, kind, person, community,
    // applicationId, path, body, queuedAt, alerted, followUp }. Refusals are the ones staff
    // have not been told about yet: { kind, person, community, applicationId, status, detail }.
    let writes = [];
    let refusals = [];
    let lastAlertAt = null;
    let nextId = 1;

    // write id -> { promise, resolve }, for whoever queued it since this start.
    const waiting = new Map();
    // person -> { failures, retryAt, woken }, while their first write is not getting through.
    const holds = new Map();

    let loaded = false;
    let running = false;
    let stopped = false;
    let timer = null;
    let saveFailed = false;
    let telling = false;
    let tellTimer = null;
    const watchers = new Set();

    // A time in the future means the clock was set back, so there is no telling how long.
    const since = time => (time > now() ? Infinity : now() - time);

    function tell(post) {
        Promise.resolve().then(post).catch(error => console.error('Applications: could not tell staff:', error));
    }

    // Before anything else touches the queue, because the first save replaces the file.
    function load() {
        if (loaded) return;
        loaded = true;

        const { value, error, movedTo } = readJson(file, saved => Array.isArray(saved?.writes) && saved.writes.every(isWrite)
            && Array.isArray(saved.refusals));
        writes = value?.writes || [];
        refusals = value?.refusals || [];
        lastAlertAt = value?.lastAlertAt ?? null;
        nextId = Math.max(0, ...writes.map(write => write.id)) + 1;

        if (!error) return;
        console.error('Applications: the saved queue could not be read:', error.message);
        tell(() => alertStaff(null, {
            kind: 'error',
            title: '⚠️ Application Queue Unreadable',
            description: 'The bot\'s saved queue of application updates could not be read, so updates that had not reached the website yet may be missing there. Compare recent decisions in Discord with admin.',
            fields: [{ name: movedTo ? 'File Set Aside As' : 'File', value: movedTo || file }]
        }));
    }

    function save() {
        try {
            writeJson(file, { writes, refusals, lastAlertAt });
            saveFailed = false;
        } catch (error) {
            console.error('Applications: could not save the queue:', error.message);
            if (saveFailed) return;
            saveFailed = true;
            tell(() => alertStaff(null, {
                kind: 'error',
                title: '⚠️ Application Queue Not Saved',
                description: 'Application updates are still being sent, but could not be saved to disk. Any not sent yet are lost if the bot restarts.',
                fields: [{ name: 'Error', value: error.message }]
            }));
        }
    }

    // Saves a write and starts sending it. Resolves to the API's final answer, however long
    // that takes, and never rejects; a caller with somebody waiting should not wait forever.
    // The same write queued again while it is still waiting is the same write.
    function add({ kind, person, community, applicationId, path, body }) {
        load();

        const same = writes.find(write => write.path === path && JSON.stringify(write.body) === JSON.stringify(body));
        if (same) return answerTo(same);

        // Through JSON, so what is sent now is exactly what would be sent after a restart.
        const write = JSON.parse(JSON.stringify({
            id: nextId++, kind, person, community, applicationId, path, body, queuedAt: now()
        }));
        writes.push(write);
        save();

        const answer = answerTo(write);
        void run();
        return answer;
    }

    function answerTo(write) {
        if (!waiting.has(write.id)) {
            let resolve;
            const promise = new Promise(done => { resolve = done; });
            waiting.set(write.id, { promise, resolve });
        }
        return waiting.get(write.id).promise;
    }

    // Saves `saved` (plain JSON) with the write that `answer` (from add) is waiting for, to be
    // handed to followUp() once the API accepts it, through restarts; dropped if refused.
    // False when that write has already been answered: the answer is then the final one.
    function whenAccepted(answer, saved) {
        const write = writes.find(one => waiting.get(one.id)?.promise === answer);
        if (!write) return false;
        write.followUp = JSON.parse(JSON.stringify(saved));
        save();
        return true;
    }

    // The first write of each person with anything waiting.
    function heads() {
        const seen = new Set();
        return writes.filter(write => !seen.has(write.person) && seen.add(write.person));
    }

    // How long until this person's turn. Never more than the longest wait there is, so a
    // clock that was set back cannot stop the queue.
    function waitFor(write) {
        const wait = (holds.get(write.person)?.retryAt ?? 0) - now();
        return wait > LAST_RETRY_MS ? 0 : Math.max(0, wait);
    }

    async function run() {
        if (running || stopped) return;
        running = true;

        try {
            for (;;) {
                const due = heads().find(write => waitFor(write) === 0);
                if (!due || stopped) break;
                await attempt(due);
            }
        } finally {
            running = false;
        }

        wakeForNextRetry();
    }

    function wakeForNextRetry() {
        clearTimeout(timer);
        if (stopped || writes.length === 0) return;

        timer = setTimeout(() => void run(), Math.min(...heads().map(waitFor)));
    }

    async function attempt(write) {
        let answer;
        try {
            answer = await send(write.path, write.body);
        } catch (error) {
            // Not supposed to happen, and no reason to lose the write if it does.
            answer = { outcome: 'unavailable', reason: error.message };
        }

        if (answer.outcome === 'unavailable') {
            const hold = holds.get(write.person);
            const failures = (hold?.failures ?? 0) + 1;
            holds.set(write.person, {
                failures,
                woken: hold?.woken ?? false,
                retryAt: now() + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LAST_RETRY_MS)
            });
            console.warn(`Applications: ${write.kind} for application ${write.applicationId} not sent yet (attempt ${failures}): ${answer.reason}`);
            alertIfStuck(answer.reason);
            // The disk may be fine again, and until this works a restart would lose them.
            if (saveFailed) save();
            return;
        }

        writes = writes.filter(one => one !== write);
        if (answer.outcome === 'refused') {
            const { kind, person, community, applicationId } = write;
            refusals.push({ kind, person, community, applicationId, status: answer.status, detail: answer.detail });
        }
        for (const watcher of watchers) watcher.add(write.person);
        holds.delete(write.person);
        // The API is answering, so anybody waiting out an outage goes now. Only once each: if
        // it fails again the trouble is with that write, and it keeps its own pace.
        for (const hold of holds.values()) {
            if (!hold.woken) Object.assign(hold, { woken: true, retryAt: 0 });
        }

        const caughtUp = writes.length === 0 && lastAlertAt !== null;
        if (caughtUp) lastAlertAt = null;
        save();

        waiting.get(write.id)?.resolve(answer);
        waiting.delete(write.id);

        if (answer.outcome === 'ok' && write.followUp) {
            const saved = write.followUp;
            Promise.resolve().then(() => followUp(saved))
                .catch(error => console.error(`Applications: could not finish what waited on application ${write.applicationId}:`, error));
        }

        if (answer.outcome === 'refused') {
            console.warn(`Applications: ${write.kind} for application ${write.applicationId} refused: ${answer.status} ${answer.code}`);
            void tellRefusals();
        }

        if (caughtUp) {
            tell(() => alertStaff(null, {
                kind: 'recovered',
                title: '✅ Application Updates Caught Up',
                description: 'Nothing is waiting to reach the website any more.'
            }));
        }
    }

    function alertIfStuck(reason) {
        const stuck = writes.filter(write => since(write.queuedAt) >= ALERT_AFTER_MS);
        if (stuck.length === 0) return;

        const quietFor = stuck.some(write => !write.alerted) ? ALERT_NEWS_MS : ALERT_EVERY_MS;
        if (lastAlertAt !== null && since(lastAlertAt) < quietFor) return;

        lastAlertAt = now();
        for (const write of stuck) write.alerted = true;
        save();
        const numbers = [...new Set(stuck.map(write => `#${write.applicationId}`))];
        tell(() => alertStaff(null, {
            kind: 'error',
            title: '⚠️ Application Updates Waiting',
            description: 'What happened in Discord is not reaching the website, so applicants may see an old status. The bot keeps trying.',
            fields: [
                { name: 'Applications', value: numbers.slice(0, 20).join(', ') + (numbers.length > 20 ? ` and ${numbers.length - 20} more` : '') },
                { name: 'Last Error', value: reason }
            ]
        }));
    }

    // Keeps trying until staff have seen each one, through restarts: it is the only sign
    // that something they did was not accepted.
    async function tellRefusals() {
        if (telling) return;
        telling = true;
        clearTimeout(tellTimer);

        while (refusals.length > 0) {
            const refusal = refusals[0];
            let told = false;
            try {
                told = await tellRefused(refusal);
            } catch (error) {
                console.error('Applications: could not tell staff about a refused update:', error);
            }
            if (!told || stopped) break;
            refusals = refusals.filter(one => one !== refusal);
            save();
        }

        telling = false;
        if (refusals.length > 0 && !stopped) tellTimer = setTimeout(() => void tellRefusals(), TELL_AGAIN_MS);
    }

    // For reading from the API while the queue is sending to it. The answer can be out of
    // date about anybody with a write waiting before, during or after. Asked by person,
    // because a decision in one community also closes their application in the other.
    function watch() {
        load();
        const changed = new Set(writes.map(write => write.person));
        watchers.add(changed);

        return {
            isStale: person => changed.has(person) || writes.some(write => write.person === person),
            end: () => watchers.delete(changed)
        };
    }

    function start() {
        load();
        if (writes.length > 0) console.log(`Applications: ${writes.length} update(s) left from before the restart.`);
        void run();
        void tellRefusals();
    }

    function stop() {
        stopped = true;
        clearTimeout(timer);
        clearTimeout(tellTimer);
    }

    return { add, whenAccepted, watch, start, stop };
}

module.exports = { createOutbox };
