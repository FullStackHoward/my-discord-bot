// ---------------------------------------------------------------------------
// Vice Radar DM game registry: the review card and the bulk panel
// ---------------------------------------------------------------------------
//
// Pure builders, same as dm-plan.js: no client, no store, no env. The caller hands in the
// registry records and gets back payloads, which is what lets the Discord limits and the
// escaping of hostile game names be tested on their own.

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    StringSelectMenuBuilder
} = require('discord.js');
const { escapeName } = require('../dm-plan');

const PREFIX = 'radar:dmgame:';

// Discord's ceilings for select menus, message content and custom ids.
const OPTIONS_PER_SELECT = 25;
const OPTION_LABEL_MAX = 100;
const OPTION_DESCRIPTION_MAX = 100;
const CONTENT_MAX = 2000;

const STATUS_LABELS = { pending: 'Pending', allowed: 'Allowed', blocked: 'Blocked' };

function clip(text, max) {
    const value = String(text ?? '');
    return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

// Option labels are plain text, not markdown, so they are clipped rather than escaped.
// Empty labels are rejected by Discord, which a game called " " would otherwise produce.
function optionLabel(label) {
    return clip(String(label ?? '').trim() || '(unnamed)', OPTION_LABEL_MAX);
}

const stamp = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;

// Select option descriptions cannot render timestamps, so "last seen" is spelled out.
function agoText(ms, now) {
    const days = Math.floor(Math.max(0, now - ms) / (24 * 60 * 60 * 1000));
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    return `${days}d ago`;
}

// ---------------------------------------------------------------------------
// Custom ids
// ---------------------------------------------------------------------------
//
// Short record ids rather than game names, so every id stays far below Discord's 100
// character limit whatever a game calls itself.

const cardButtonId = (action, id) => `${PREFIX}${action}:${id}`;
const panelSelectId = (action, status, page) => `${PREFIX}panel-${action}:${status}:${page}`;
const panelPageId = (status, page) => `${PREFIX}page:${status}:${page}`;

function isDmGameComponent(customId) {
    return typeof customId === 'string' && customId.startsWith(PREFIX);
}

// Turns a custom id back into what it asks for, or null for anything unrecognized.
function parseCustomId(customId) {
    if (!isDmGameComponent(customId)) return null;

    const parts = customId.slice(PREFIX.length).split(':');
    const [kind] = parts;

    if ((kind === 'allow' || kind === 'block') && parts[1]) {
        return { kind: 'card', action: kind, id: parts[1] };
    }

    if ((kind === 'panel-allow' || kind === 'panel-block') && parts.length === 3) {
        return { kind: 'panel-select', action: kind.slice('panel-'.length), status: parts[1], page: Number(parts[2]) || 0 };
    }

    if (kind === 'page' && parts.length >= 3) {
        return { kind: 'panel-page', status: parts[1], page: Number(parts[2]) || 0 };
    }

    return null;
}

// ---------------------------------------------------------------------------
// The review card
// ---------------------------------------------------------------------------

// What the card says about DMs right now. Under the default allowlist the game is held,
// which is the normal case and why Allow is the main button.
function cardStatusLine(decision) {
    if (decision?.allow) return 'DMs were sent for this match. Block it to stop DMs about this game.';
    return 'DMs are held until you allow this game.';
}

// Options for sendStaffLogMessage. Names nobody: the headcount is the only thing about
// the match it carries.
function reviewCardOptions({ entry, count, decision, color }) {
    const label = escapeName(entry.label);

    return {
        color,
        title: '\u{1F3AE} Vice Radar: new game to review',
        description:
            `**${clip(label, 200)}** just reached ${count} players at once.\n`
            + `${cardStatusLine(decision)}\n\n`
            + 'Allow it if it is played together. Block it if it is single player.',
        fields: [
            { name: 'Players right now', value: String(count), inline: true },
            { name: 'First seen', value: stamp(entry.firstSeenAt || Date.now()), inline: true }
        ],
        footer: 'Owner only. Change it later with /radar-dm-games.',
        components: [reviewCardButtons(entry.id)]
    };
}

function reviewCardButtons(id) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(cardButtonId('allow', id))
            .setLabel('Allow DMs')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(cardButtonId('block', id))
            .setLabel('Block DMs')
            .setStyle(ButtonStyle.Danger)
    );
}

// The card once somebody has decided: the original embed, plus who decided what. The
// buttons come off with it, so the card cannot be pressed twice, and go back on if the
// game is reset to undecided, since it is waiting on a decision again.
function decidedCardPayload({ embed, id, status, decidedBy, decidedAt = Date.now(), note }) {
    const base = embed ? EmbedBuilder.from(embed) : new EmbedBuilder().setTitle('\u{1F3AE} Vice Radar game');
    const who = /^\d+$/.test(String(decidedBy)) ? `<@${decidedBy}>` : String(decidedBy || 'someone');

    const verdict = status === 'allowed'
        ? `✅ DMs allowed by ${who} ${stamp(decidedAt)}`
        : status === 'blocked'
            ? `⛔ DMs blocked by ${who} ${stamp(decidedAt)}`
            : `↩️ Reset to undecided by ${who} ${stamp(decidedAt)}`;

    const fields = (base.data.fields || []).filter(field => field.name !== 'Decision');
    base.setFields(...fields, { name: 'Decision', value: note ? `${verdict}\n${note}` : verdict });

    const components = status === 'pending' && id ? [reviewCardButtons(id)] : [];

    return { embeds: [base], components };
}

// ---------------------------------------------------------------------------
// The bulk panel
// ---------------------------------------------------------------------------

function pageCountFor(total) {
    return Math.max(1, Math.ceil(total / OPTIONS_PER_SELECT));
}

function clampPage(page, total) {
    return Math.min(Math.max(0, Number(page) || 0), pageCountFor(total) - 1);
}

// `entries` is every record with the chosen status, already sorted. Each select applies
// the moment it is picked, the same "saves as you pick" behaviour as /lfg-profile: a
// button press does not carry a select menu's current values, so a confirm button could
// not see what had been picked.
function reviewPanel({ entries, status = 'pending', page = 0, policy = 'allowlist', now = Date.now(), notice = null }) {
    const total = entries.length;
    const current = clampPage(page, total);
    const pages = pageCountFor(total);
    const slice = entries.slice(current * OPTIONS_PER_SELECT, (current + 1) * OPTIONS_PER_SELECT);

    const heading = `**Vice Radar DM games: ${STATUS_LABELS[status] || status}** (${total} game${total === 1 ? '' : 's'}, page ${current + 1} of ${pages})`;
    const policyLine = policy === 'blocklist'
        ? 'Policy: **blocklist**. Undecided games send DMs.'
        : 'Policy: **allowlist**. Undecided games are held until you allow them.';

    const lines = slice.map(entry =>
        `· **${clip(escapeName(entry.label), 80)}**, peak ${entry.peakConcurrent || 0}, last seen ${stamp(entry.lastSeenAt || now)}`);

    const body = [notice, heading, policyLine, '', ...(lines.length > 0 ? lines : ['Nothing here.'])]
        .filter(line => line !== null && line !== undefined)
        .join('\n');

    const options = slice.map(entry => ({
        label: optionLabel(entry.label),
        description: clip(`Peak ${entry.peakConcurrent || 0} players, last seen ${agoText(entry.lastSeenAt || now, now)}`, OPTION_DESCRIPTION_MAX),
        value: String(entry.id)
    }));

    const components = [];

    if (options.length > 0 && status !== 'allowed') {
        components.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId(panelSelectId('allow', status, current))
                .setPlaceholder('Allow DMs for...')
                .setMinValues(1)
                .setMaxValues(options.length)
                .addOptions(options)
        ));
    }

    if (options.length > 0 && status !== 'blocked') {
        components.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId(panelSelectId('block', status, current))
                .setPlaceholder('Block DMs for...')
                .setMinValues(1)
                .setMaxValues(options.length)
                .addOptions(options)
        ));
    }

    const filterButton = target => new ButtonBuilder()
        .setCustomId(panelPageId(target, 0) + (target === status ? ':f' : ''))
        .setLabel(STATUS_LABELS[target])
        .setStyle(target === status ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(target === status);

    components.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(panelPageId(status, current - 1))
            .setLabel('Previous')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(current === 0),
        new ButtonBuilder()
            .setCustomId(panelPageId(status, current + 1) + ':n')
            .setLabel('Next')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(current >= pages - 1),
        filterButton('pending'),
        filterButton('allowed'),
        filterButton('blocked')
    ));

    return { content: clip(body, CONTENT_MAX), components };
}

module.exports = {
    PREFIX,
    OPTIONS_PER_SELECT,
    isDmGameComponent,
    parseCustomId,
    cardButtonId,
    reviewCardOptions,
    decidedCardPayload,
    reviewPanel,
    clampPage,
    optionLabel,
};
