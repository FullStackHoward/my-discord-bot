// ---------------------------------------------------------------------------
// Applications: who has an open application, as last read from the API
// ---------------------------------------------------------------------------
//
// Kept apart from the rest so activity labels and /purge can ask without loading the
// applications feature. Filled by the post sync, only in communities whose forum is set.
// Unknown counts as no: the new-member grace period covers most applicants anyway.

const byGuild = new Map();

function setOpenApplicants(guildId, discordIds) {
    byGuild.set(guildId, new Set(discordIds));
}

function hasOpenApplication(guildId, discordId) {
    return byGuild.get(guildId)?.has(discordId) ?? false;
}

module.exports = { setOpenApplicants, hasOpenApplication };
