// ---------------------------------------------------------------------------
// Question of the Day and Would You Rather: post wording
// ---------------------------------------------------------------------------
//
// Every member-facing string lives here, the same way lib/motw/copy.js works. The embed
// color is the Member of the Week announcement's, so no new brand color is invented.

const { COLOR } = require('../motw/copy');

const QOTD_TITLE = '☀️ Question of the Day';
const WYR_TITLE = '🤔 Would You Rather';
const QOTD_FOOTER = 'Answer right here in chat';
const WYR_FOOTER = 'Vote with 🅰️ or 🅱️';
const REACTION_A = '🅰️';
const REACTION_B = '🅱️';

const TYPE_LABELS = {
    qotd: 'Question of the Day',
    wyr: 'Would You Rather'
};

// Seasonal posts carry the set's name in front, for example "Christmas · Answer right
// here in chat".
function qotdFooter(seasonalSetName) {
    return seasonalSetName ? `${seasonalSetName} · ${QOTD_FOOTER}` : QOTD_FOOTER;
}

function qotdDescription(item) {
    return item.text;
}

function wyrDescription(item) {
    return `${REACTION_A} **${item.a}**\n\n**or**\n\n${REACTION_B} **${item.b}**`;
}

module.exports = {
    COLOR,
    QOTD_TITLE,
    WYR_TITLE,
    QOTD_FOOTER,
    WYR_FOOTER,
    REACTION_A,
    REACTION_B,
    TYPE_LABELS,
    qotdFooter,
    qotdDescription,
    wyrDescription,
};
