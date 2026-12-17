// ---------------------------------------------------------------------------
// Applications: making what applicants wrote safe to show in Discord
// ---------------------------------------------------------------------------
//
// The text reads as it was typed, and no mention, link, invite preview or formatting comes
// out of it. That is about looks. What stops a ping is NO_MENTIONS, so every message with
// applicant text in it needs both.

const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });

// Control characters, blank characters, half characters, and the marks that reverse how
// text is read. Any of these can make text look like something it is not. The joiners that
// emoji are built from stay.
const INVISIBLE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u200B\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u115F\u1160\u2800\u3164\uFFA0]|\p{Cs}/gu;

// Something to see, rather than only spaces and joiners.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

const ZERO_WIDTH_SPACE = '\u200B';

// Everything Discord would act on. A backslash makes it plain text.
const ACTS = new RegExp([
    '[\\\\*_~`|<>\\[\\]#]',                         // formatting, mentions and masked links
    ':(?=//)',                                      // links
    '(?<=discord(?:app)?)\\.(?=gg|com|gift)',       // invites, which work without https://
    '(?<=^ *)[-+](?= )', '(?<=^ *\\d+)\\.(?= )'     // lists
].join('|'), 'gimu');

// The two that Discord looks for in the raw text, where a backslash changes nothing:
// @everyone and @here, and the <@ and <# of a mention. Not the start of a longer name or
// address (@heresjohnny, me@here.com), which staff may need to copy.
const MENTIONS = /@(?=(?:everyone|here)(?![\w-]|\.\w))|<(?=[@#])/giu;

function readable(value) {
    const text = String(value ?? '')
        .replace(/\r\n?|[\u2028\u2029]/g, '\n')
        .replace(/\t/g, ' ')
        .replace(INVISIBLE, '')
        .trim();
    return VISIBLE.test(text) ? text : '';
}

// For messages, and embed titles, descriptions and fields. Text too long for `max` ends in
// an ellipsis. The result is never more than three times as long as what was typed, so an
// answer of 1000 characters always fits an embed description (4096), though not always a
// field (1024). Empty when there is nothing to see, even for a required answer: Discord
// refuses an empty field, so show something else.
function safeText(value, max) {
    const text = readable(value)
        .replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n')
        // None of the rest could fit, and the patterns above are slow on very long text.
        .slice(0, max + 1);

    const broken = new Set([...text.matchAll(MENTIONS)].map(match => match.index));
    const escaped = new Set([...text.matchAll(ACTS)].map(match => match.index));

    // Cut between characters, so never inside an escape or an emoji's two halves.
    let safe = '';
    let room = '';
    let index = 0;
    for (const character of text) {
        const shown = (escaped.has(index) ? '\\' : '') + character + (broken.has(index) ? ZERO_WIDTH_SPACE : '');
        index += character.length;
        safe += shown;
        if (safe.length < max) room = safe;
    }
    return safe.length <= max ? safe : `${room.trimEnd()}…`;
}

// For thread names, embed footers and embed authors, where Discord reads no formatting and
// a backslash would show. Empty when there is nothing to see.
function plainLine(value, max) {
    const text = readable(value).replace(/\s+/g, ' ');
    if (text.length <= max) return text;

    let cut = '';
    for (const character of text) {
        if (cut.length + character.length >= max) break;
        cut += character;
    }
    return `${cut.trimEnd()}…`;
}

module.exports = { NO_MENTIONS, safeText, plainLine };
