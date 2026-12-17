// ---------------------------------------------------------------------------
// Applications: closing the applications of people verified another way
// ---------------------------------------------------------------------------
//
// Someone who gets the verified role by any route other than Approve (/verify, automatic
// verification, the reconciliation) has their open applications in both communities closed
// as waived. Gathered for a few seconds, since one verification is often followed by
// another on the other server, and tried again while the API cannot be read.

const WAIVE_AFTER_MS = 5000;
const WAIVE_RETRY_MS = 60 * 1000;
const WAIVE_TRIES = 60;

// isDeciding(discordId): a decision about them is being carried out, which closes it.
// wasDecided(applicationId): a decision was made here and may not have reached the API.
function createWaiver({
    communities, listApplications, reports, isDeciding, wasDecided, sync,
    afterMs = WAIVE_AFTER_MS, retryMs = WAIVE_RETRY_MS, tries = WAIVE_TRIES
}) {
    // Discord id -> { by: staff id or null, tries }.
    const waiting = new Map();
    let timer = null;

    function schedule(delay) {
        if (timer) return;
        timer = setTimeout(() => void run(), delay);
        timer.unref?.();
    }

    // Called as the role goes on. `byStaffId` when a staff member let them in by hand.
    function onVerified(member, { byStaffId } = {}) {
        if (isDeciding(member.id)) return;
        const earlier = waiting.get(member.id);
        waiting.set(member.id, { by: byStaffId || earlier?.by || null, tries: 0 });
        schedule(afterMs);
    }

    async function run() {
        timer = null;
        const people = new Map(waiting);
        const unsure = new Set();
        let waived = false;

        for (const community of communities) {
            let listed;
            try {
                listed = await listApplications(community);
            } catch (error) {
                listed = { outcome: 'unavailable', reason: error.message };
            }
            if (listed.outcome !== 'ok') {
                for (const id of people.keys()) unsure.add(id);
                continue;
            }
            for (const application of listed.applications) {
                const person = people.get(application.discord_id);
                if (!person || !application.open) continue;
                if (isDeciding(application.discord_id) || wasDecided(application.id)) continue;
                // Something about it is still on its way to the API. Looked at again later.
                if (application.stale) {
                    unsure.add(application.discord_id);
                    continue;
                }
                void reports.waived(application, person.by ? { decidedBy: person.by } : {});
                waived = true;
            }
        }

        for (const [id, person] of people) {
            // Verified again meanwhile: that entry starts afresh.
            if (waiting.get(id) !== person) continue;
            if (unsure.has(id) && person.tries + 1 < tries) {
                person.tries += 1;
            } else {
                if (unsure.has(id)) console.warn(`Applications: gave up closing the applications of ${id}, who was verified.`);
                waiting.delete(id);
            }
        }
        if (waiting.size) schedule(retryMs);
        if (waived) void sync();
    }

    function stop() {
        clearTimeout(timer);
        timer = null;
    }

    return { onVerified, run, stop };
}

module.exports = { createWaiver };
