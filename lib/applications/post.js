// ---------------------------------------------------------------------------
// Applications: what an application post says
// ---------------------------------------------------------------------------
//
// Builds the forum post from an application as the API lists it. Nothing here talks to
// Discord. The post is read by every verified member, so `staff_only_flags`, the staff
// note and the denial reason never go in it.

const { safeText, plainLine } = require('./text');

// Discord's limits for one message.
const MESSAGE_EMBEDS_MAX = 10;
const MESSAGE_TEXT_MAX = 6000;
const DESCRIPTION_MAX = 4096;
const THREAD_NAME_MAX = 100;

// The summary is the part that changes, so it has a fixed budget: the answers then split
// across messages the same way every time the post is rebuilt.
const SUMMARY_BUDGET = 1200;
const FLAGS_BUDGET = 1500;
const ANSWER_BUDGET = MESSAGE_TEXT_MAX - SUMMARY_BUDGET - FLAGS_BUDGET;

const COLORS = {
    open: 0x5865F2,
    approved: 0x2ECC71,
    denied: 0xE74C3C,
    closed: 0x95A5A6,
    alert: 0xE74C3C,
    warn: 0xF39C12,
    info: 0x95A5A6
};

const SEVERITY = { alert: 3, warn: 2, info: 1 };
const SEVERITY_MARK = { alert: '🔴', warn: '🟠', info: '🔵' };

const STATUS_LINES = {
    submitted: 'Waiting for staff to decide.',
    in_review: 'Waiting for staff to decide.',
    needs_info: 'Staff asked a question and are waiting for the answer.',
    approved: 'Approved',
    denied: 'Denied',
    withdrawn: 'Withdrawn by the applicant.',
    waived: 'Closed: they got in another way'
};

// The answers that say what kind of member this is, for the thread name.
const NAME_KEYS = ['platforms', 'makes'];

const when = value => {
    const time = Date.parse(value);
    return Number.isFinite(time) ? `<t:${Math.floor(time / 1000)}:f>` : null;
};

// No application number: members read the forum, and only staff need it. The bot finds
// the number on the post's buttons instead (applicationIdFromMessage).
function threadName(application) {
    const kind = (application.answers || []).find(answer => NAME_KEYS.includes(answer?.key))?.display;
    const name = plainLine(application.username, 40) || 'Applicant';
    const full = kind ? `${name} · ${plainLine(kind, THREAD_NAME_MAX)}` : name;
    return plainLine(full, THREAD_NAME_MAX);
}

// The application number a thread name ends in. Only posts made before the number left
// the title have one.
function applicationIdFromName(name) {
    const match = /#(\d+)$/.exec(name || '');
    return match ? Number(match[1]) : null;
}

// The application number on a post's first message, from its buttons' ids
// (app:<action>:<number>), which nobody sees. Null when it has none.
function applicationIdFromMessage(message) {
    for (const row of message?.components || []) {
        for (const component of row?.components || []) {
            const id = component?.customId ?? component?.custom_id ?? component?.data?.custom_id;
            const match = /^app:[a-z-]+:(\d+)$/.exec(id || '');
            if (match) return Number(match[1]);
        }
    }
    return null;
}

function statusLine(application) {
    const line = STATUS_LINES[application.status] || safeText(application.status, 40);
    const by = /^\d{17,20}$/.test(application.decided_by || '') ? application.decided_by : null;
    // Waived by staff: someone let them in by hand, such as with /verify.
    if (application.status === 'waived') return by ? `${line}, let in by <@${by}>.` : `${line}.`;
    if (!['approved', 'denied'].includes(application.status)) return line;
    return by ? `${line} by <@${by}>.` : `${line}.`;
}

function color(application) {
    if (application.open) return COLORS.open;
    return COLORS[application.status] || COLORS.closed;
}

// { inServer: true | false | null, votes: { yes, no } | null }
function summaryEmbed(application, { inServer, votes }) {
    const lines = [`<@${application.discord_id}>`];

    const timeline = [
        ['Applied', application.submitted_at],
        ['Joined', application.joined_at],
        ['Posted', application.posted_at],
        [application.open ? null : 'Closed', application.closed_at]
    ].filter(([label, time]) => label && when(time)).map(([label, time]) => `${label} ${when(time)}`);
    if (timeline.length > 0) lines.push(timeline.join(' · '));

    lines.push('', `**Status:** ${statusLine(application)}`);
    if (application.open && inServer === false) lines.push('They are not in the server right now.');

    if (votes) {
        lines.push('', `**Votes:** ✅ ${votes.yes} · ❌ ${votes.no}`);
    } else if (application.open) {
        lines.push('', '**Votes:** counting…');
    }
    if (application.open) lines.push('-# Verified members and staff vote with ✅ or ❌. Votes advise staff, who decide.');

    return {
        // Titles may not read formatting, and a username has none: plain is right either way.
        title: plainLine(application.username, 200) || 'Applicant',
        description: lines.join('\n').slice(0, SUMMARY_BUDGET - 300),
        color: color(application)
    };
}

// `extra` are flags the bot worked out itself, such as the referrer check.
function flagsEmbed(application, extra = []) {
    const flags = [...(application.flags || []), ...extra]
        .filter(flag => flag && typeof flag.text === 'string')
        .sort((a, b) => (SEVERITY[b.severity] || 0) - (SEVERITY[a.severity] || 0));
    if (flags.length === 0) return null;

    const top = flags[0].severity;
    let description = '';
    for (const flag of flags) {
        // Flag text can name what someone typed, such as the referrer, so it is cleaned too.
        // `mention` is a member the bot found, shown as one; never something typed.
        const mention = /^\d{17,20}$/.test(flag.mention || '') ? ` <@${flag.mention}>` : '';
        const line = `${SEVERITY_MARK[flag.severity] || '⚪'} ${safeText(flag.text, 300) || '(no text)'}${mention}\n`;
        if (description.length + line.length > FLAGS_BUDGET - 100) {
            description += '…';
            break;
        }
        description += line;
    }

    return { title: 'Flags', description: description.trimEnd(), color: COLORS[top] || COLORS.info };
}

// Each answer as one block of text, label first.
function answerBlocks(application) {
    return (application.answers || []).filter(Boolean).map(answer => {
        const label = safeText(answer.label, 300) || safeText(answer.key, 100) || 'Question';
        const shown = typeof answer.display === 'string' ? answer.display : (answer.display == null ? '' : String(answer.display));
        const value = safeText(shown, 3000) || '*(nothing to show)*';
        return `**${label}**\n${value}`;
    });
}

// Blocks into embed descriptions of at most `size` characters, never splitting one block
// unless it is longer than that by itself.
function pack(blocks, size) {
    const descriptions = [];
    let current = '';
    for (const block of blocks) {
        const pieces = [];
        for (let rest = block; rest.length > 0;) {
            // Not inside an escape or an emoji.
            let cut = Math.min(rest.length, size);
            while (cut < rest.length && cut > 1 && (/[\uDC00-\uDFFF]/.test(rest[cut]) || rest[cut - 1] === '\\')) cut--;
            pieces.push(rest.slice(0, cut));
            rest = rest.slice(cut);
        }
        for (const piece of pieces) {
            const joined = current ? `${current}\n\n${piece}` : piece;
            if (joined.length <= size) {
                current = joined;
            } else {
                if (current) descriptions.push(current);
                current = piece;
            }
        }
    }
    if (current) descriptions.push(current);
    return descriptions;
}

// The staff buttons, while the application is open. Anyone can see them; only staff can
// use them, which the bot checks on every press.
function staffButtons(application) {
    if (!application.open || application.erased) return [];
    const button = (style, label, action) => ({ type: 2, style, label, custom_id: `app:${action}:${application.id}` });
    return [{
        type: 1,
        components: [button(3, 'Approve', 'approve'), button(4, 'Deny', 'deny'), button(2, 'Needs info', 'ask')]
    }];
}

// The whole post: the first message, which is edited as votes and status change, and any
// further messages for answers that did not fit. The split depends only on the answers.
function buildPost(application, { inServer = null, votes = null, extraFlags = [] } = {}) {
    const summary = summaryEmbed(application, { inServer, votes });
    const flags = flagsEmbed(application, extraFlags);
    const head = [summary, flags].filter(Boolean);
    const components = staffButtons(application);

    if (application.erased) {
        return { name: threadName(application), embeds: head, components, more: [] };
    }

    const answers = pack(answerBlocks(application), Math.min(DESCRIPTION_MAX, ANSWER_BUDGET))
        // One colour always: messages after the first are never edited.
        .map(description => ({ description, color: COLORS.open }));

    const first = [];
    let used = 0;
    let index = 0;
    while (index < answers.length && first.length + head.length < MESSAGE_EMBEDS_MAX
        && used + answers[index].description.length <= ANSWER_BUDGET) {
        used += answers[index].description.length;
        first.push(answers[index++]);
    }

    const more = [];
    let message = [];
    let size = 0;
    for (; index < answers.length; index++) {
        const length = answers[index].description.length;
        if (message.length > 0 && (size + length > MESSAGE_TEXT_MAX - 100 || message.length === MESSAGE_EMBEDS_MAX)) {
            more.push(message);
            message = [];
            size = 0;
        }
        message.push(answers[index]);
        size += length;
    }
    if (message.length > 0) more.push(message);

    if (first.length > 0) first[0] = { title: 'Answers', ...first[0] };
    else if (more.length > 0) more[0][0] = { title: 'Answers', ...more[0][0] };

    return { name: threadName(application), embeds: [...head, ...first], components, more };
}

// A staff question and the applicant's answer, posted in the thread once it is answered.
function answerEmbed(question) {
    const asker = /^\d{17,20}$/.test(question.asked_by || '') ? ` by <@${question.asked_by}>` : '';
    return {
        title: 'The applicant answered a question',
        description: `**Asked${asker}**\n${safeText(question.text, 1800) || '*(nothing to show)*'}\n\n**Answer**\n${safeText(question.answer, 2000) || '*(nothing to show)*'}`,
        color: COLORS.open
    };
}

// Whether a message's embeds are answers that did not fit in the first message, rather than
// a question or answer added later. Only the first carries a title.
function isAnswersMessage(embeds) {
    return embeds.length > 0 && embeds.every(one => !one.title || one.title === 'Answers');
}

module.exports = { buildPost, threadName, applicationIdFromName, applicationIdFromMessage, flagsEmbed, answerEmbed, isAnswersMessage, MESSAGE_TEXT_MAX };
