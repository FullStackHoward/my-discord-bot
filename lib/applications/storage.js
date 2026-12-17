// ---------------------------------------------------------------------------
// Applications: files on disk
// ---------------------------------------------------------------------------
//
// These hold what staff wrote about applicants, so they live beside the .env rather than
// in the project folder, which is under public_html, and only the bot's own user can read
// them.

const fs = require('node:fs');
const path = require('node:path');

// { value }, with null for a file that does not exist yet, or { error, movedTo } for one
// that cannot be used. That one is set aside, because the next save would replace it.
function readJson(file, isValid) {
    try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!isValid(value)) throw new Error('its contents are not what the bot wrote');
        return { value };
    } catch (error) {
        if (error.code === 'ENOENT') return { value: null };

        const movedTo = `${file}.corrupt-${Date.now()}`;
        try {
            fs.renameSync(file, movedTo);
            return { error, movedTo };
        } catch {
            return { error, movedTo: null };
        }
    }
}

// On the disk by the time this returns, and never half written. Throws if it cannot be.
function writeJson(file, value) {
    const temp = `${file}.tmp`;

    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Left over from a crash, it could have other permissions.
    fs.rmSync(temp, { force: true });

    const handle = fs.openSync(temp, 'wx', 0o600);
    try {
        fs.writeFileSync(handle, JSON.stringify(value));
        fs.fsyncSync(handle);
    } finally {
        fs.closeSync(handle);
    }
    fs.renameSync(temp, file);
}

module.exports = { readJson, writeJson };
