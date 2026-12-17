// The link in the /purge DM: the application page of the server they were removed from,
// never a Discord link. An explicit PURGE_REAPPLY_URL wins, then the community's apply_url
// from admin, then the built-in page.

const { test } = require('node:test');
const assert = require('node:assert');

// Unset here, so the default wiring below reads as it does on a server without it.
delete process.env.PURGE_REAPPLY_URL;

const { VG, VC, APP } = require('./support/membership');
const { reapplyUrlFor, purgeDmText, DEFAULT_REAPPLY_URLS } = require('../lib/activity/purge');
const { PURGE_REAPPLY_URL } = require('../lib/config');

const GAMERS_PAGE = 'https://vicegamers.com/apply/';
const CREATORS_PAGE = 'https://vicecreators.com/apply/';

const settingsWith = urls => community => (community in urls ? { applyUrl: urls[community] } : null);

const member = { displayName: 'Sam', user: { username: 'sam' } };

test('the built-in pages are each community\'s own application page', () => {
    assert.deepStrictEqual(DEFAULT_REAPPLY_URLS, { vicegamers: GAMERS_PAGE, vicecreators: CREATORS_PAGE });
});

test('unset, PURGE_REAPPLY_URL is blank rather than a Discord link', () => {
    assert.strictEqual(PURGE_REAPPLY_URL, '');
});

test('with no override and no settings, each server gets its own built-in page', () => {
    const none = () => null;
    assert.strictEqual(reapplyUrlFor(VG, { override: '', settingsFor: none }), GAMERS_PAGE);
    assert.strictEqual(reapplyUrlFor(VC, { override: '', settingsFor: none }), CREATORS_PAGE);
});

test('the community\'s apply_url from admin is used for its own server', () => {
    const settingsFor = settingsWith({
        vicegamers: 'https://gamers.example/apply/',
        vicecreators: 'https://creators.example/apply/'
    });
    assert.strictEqual(reapplyUrlFor(VG, { override: '', settingsFor }), 'https://gamers.example/apply/');
    assert.strictEqual(reapplyUrlFor(VC, { override: '', settingsFor }), 'https://creators.example/apply/');
});

test('a blank apply_url falls back to that community\'s built-in page', () => {
    const settingsFor = settingsWith({ vicegamers: '', vicecreators: 'https://creators.example/apply/' });
    assert.strictEqual(reapplyUrlFor(VG, { override: '', settingsFor }), GAMERS_PAGE);
    assert.strictEqual(reapplyUrlFor(VC, { override: '', settingsFor }), 'https://creators.example/apply/');
});

test('an explicit PURGE_REAPPLY_URL wins over apply_url and the built-in page, on both servers', () => {
    const asked = [];
    const settingsFor = community => { asked.push(community); return { applyUrl: 'https://admin.example/apply/' }; };
    const override = 'https://override.example/';
    assert.strictEqual(reapplyUrlFor(VG, { override, settingsFor }), override);
    assert.strictEqual(reapplyUrlFor(VC, { override, settingsFor }), override);
    assert.deepStrictEqual(asked, []);
});

test('settings that cannot be read fall back to the built-in page', t => {
    t.mock.method(console, 'warn', () => {});
    const settingsFor = () => { throw new Error('not loaded'); };
    assert.strictEqual(reapplyUrlFor(VG, { override: '', settingsFor }), GAMERS_PAGE);
    assert.strictEqual(reapplyUrlFor(VC, { override: '', settingsFor }), CREATORS_PAGE);
});

test('a server that is not a main server has no link, even with an override', () => {
    assert.strictEqual(reapplyUrlFor(APP, { override: 'https://override.example/', settingsFor: () => null }), null);
    assert.strictEqual(reapplyUrlFor(undefined, { override: '', settingsFor: () => null }), null);
});

test('by default the DM uses the live application settings, here not loaded, so the built-in page', () => {
    // The applications feature is never started in this file, so it has no settings yet.
    assert.strictEqual(reapplyUrlFor(VG), GAMERS_PAGE);
    assert.strictEqual(reapplyUrlFor(VC), CREATORS_PAGE);
});

test('the DM links the page of the server they were removed from and never discord.vicers.net', () => {
    const gamers = purgeDmText(member, { id: VG, name: 'Vice Gamers' });
    const creators = purgeDmText(member, { id: VC, name: 'Vice Creators' });

    assert.match(gamers, /reapply any time at https:\/\/vicegamers\.com\/apply\/\. /);
    assert.match(creators, /reapply any time at https:\/\/vicecreators\.com\/apply\/\. /);
    for (const text of [gamers, creators]) assert.doesNotMatch(text, /discord\.vicers\.net|discord\.gg/);
});

test('the DM works out its own link from the server, whatever else is passed', () => {
    const settingsFor = community => ({ applyUrl: `https://${community}.example/apply/` });
    assert.match(purgeDmText(member, { id: VG, name: 'Vice Gamers' }, { override: '', settingsFor }), /at https:\/\/vicegamers\.example\/apply\/\. /);
    assert.match(purgeDmText(member, { id: VC, name: 'Vice Creators' }, { override: '', settingsFor }), /at https:\/\/vicecreators\.example\/apply\/\. /);
    // A link passed in, as the old signature allowed, cannot replace the server's own page.
    const text = purgeDmText(member, { id: VC, name: 'Vice Creators' }, 'https://discord.vicers.net');
    assert.doesNotMatch(text, /discord\.vicers\.net/);
    assert.match(text, /reapply any time at https:\/\/vicecreators\.com\/apply\/\. /);
});

test('without a link the DM still reads as a sentence', () => {
    const text = purgeDmText(member, { id: APP, name: 'Elsewhere' });
    assert.match(text, /you are welcome to reapply any time\. We would be glad to see you again\.$/);
});
