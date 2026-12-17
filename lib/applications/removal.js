// ---------------------------------------------------------------------------
// Applications: removing someone from a server
// ---------------------------------------------------------------------------
//
// The one place the applications feature removes anyone: a kick, never a ban, so they can
// rejoin and apply again. Deny uses it now, and the waiting-room sweep will. Keep it the
// only kick in lib/applications; a test checks.

async function removeFromServer(member, reason) {
    await member.kick(reason);
}

module.exports = { removeFromServer };
