const { test } = require('node:test');
const assert = require('node:assert');
const { safeText, plainLine } = require('../lib/applications/text');

const Z = '\u200B';
const shows = (typed, safe) => assert.strictEqual(safeText(typed, 4096), safe, typed);

// What Discord does with a backslash: the next character is shown as it is.
const asSeen = safe => safe.replace(/\\([^0-9A-Za-z\s])/g, '$1').replaceAll(Z, '');

test('ordinary answers are left alone', () => {
    for (const text of ['I play 3-4 nights a week.', 'me@example.com', 'It\'s 7:30 pm (EST) - usually!', 'Zoë 日本語 🎮', 'one\ntwo\n\nthree', 'well-known 2.5 + 1', '@someone']) {
        shows(text, text);
    }
});

test('mentions are broken up', () => {
    shows('@everyone @here @Everyone', `@${Z}everyone @${Z}here @${Z}Everyone`);
    shows('<@123>', `\\<${Z}@123\\>`);
    shows('<@&123> <#123>', `\\<${Z}@&123\\> \\<${Z}\\#123\\>`);
    shows(`@every${Z}one`, `@${Z}everyone`);
    shows('@\u202Eeveryone', `@${Z}everyone`);
});

test('an address that only looks like a ping can still be copied', () => {
    for (const text of ['@heresjohnny', 'me@hereford.ac.uk', 'me@here.com', '@everyone-codes', '@everyone_x']) {
        assert.ok(!safeText(text, 100).includes(Z), text);
    }
    shows('(@here)', `(@${Z}here)`);
    shows('hi @everyone.', `hi @${Z}everyone.`);
});

test('links and invites are shown but not clickable', () => {
    shows('https://example.com/a_b', 'https\\://example.com/a\\_b');
    shows('[free nitro](https://x.test)', '\\[free nitro\\](https\\://x.test)');
    shows('<https://x.test>', '\\<https\\://x.test\\>');
    shows('steam://run/1', 'steam\\://run/1');
    shows('discord.gg/abc Discord.com/invite/abc discordapp.com/invite/abc',
        'discord\\.gg/abc Discord\\.com/invite/abc discordapp\\.com/invite/abc');
});

test('formatting is shown as typed', () => {
    shows('**a** __b__ ~~c~~ `d` ||e||', '\\*\\*a\\*\\* \\_\\_b\\_\\_ \\~\\~c\\~\\~ \\`d\\` \\|\\|e\\|\\|');
    shows('# big\n-# small\n> quote', '\\# big\n-\\# small\n\\> quote');
    shows('- a\n  - b\n+ c\n1. d\n12. e', '\\- a\n  \\- b\n\\+ c\n1\\. d\n12\\. e');
    shows('<:smile:1> <t:1:R> </verify:1>', '\\<:smile:1\\> \\<t:1:R\\> \\</verify:1\\>');
    shows('\\*not escaped\\*', '\\\\\\*not escaped\\\\\\*');
});

test('whatever is typed, it reads the same', () => {
    const parts = ['@everyone', '<@1>', '<#1>', '*', '_', '\\', '`', '||', '> ', '# ', '- ', '1. ', 'https://a.b', 'discord.gg/x', '🎮', 'word', ' ', '\n', '[a](b)'];
    let seed = 7;
    const next = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };

    for (let round = 0; round < 3000; round++) {
        const typed = Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join('').trim().replace(/\n{3,}/g, '\n\n');
        const safe = safeText(typed, 10000);
        assert.strictEqual(asSeen(safe), typed);
        assert.doesNotMatch(safe, /@(everyone|here)(?![\w-]|\\_|\.\w)|<[@#]|\w:\/\/|discord\.gg/);
        assert.ok(safe.length <= typed.length * 3);
    }
});

test('invisible characters, half characters and empty values', () => {
    shows('a\u0000b\u0007c\uFEFFd\u2066e\uD800f', 'abcdef');
    shows('a\r\nb\rc\u2028d\te', 'a\nb\nc\nd e');
    shows('a\n\n\n\n\nb', 'a\n\nb');
    shows('👩‍👩‍👧 ❤️', '👩‍👩‍👧 ❤️');
    for (const nothing of [null, undefined, '', ' \n\t\u200B']) shows(nothing, '');
    shows(42, '42');
    for (const blank of ['\u3164', '\u2800', '\u115F', '\u200D', '\u{E0068}', ' \u3164 \n']) {
        shows(blank, '');
        assert.strictEqual(plainLine(blank, 100), '');
    }
    shows('a\n \n \n \nb', 'a\n\nb');
    shows('🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}');
});

test('long text is cut to fit, never inside an escape or an emoji', () => {
    assert.strictEqual(safeText('abcde', 5), 'abcde');
    assert.strictEqual(safeText('abcdef', 5), 'abcd…');
    assert.strictEqual(safeText('abc*def', 5), 'abc…');
    assert.strictEqual(safeText('abc🎮def', 5), 'abc…');
    assert.ok(safeText('<#'.repeat(500), 4096).endsWith('\\#'));

    for (let max = 1; max < 60; max++) {
        const cut = safeText('*🎮@everyone<@1> '.repeat(5), max);
        assert.ok(cut.length <= max, `${cut.length} > ${max}`);
        assert.ok(cut.isWellFormed());
        assert.doesNotMatch(cut, /\\…$/);
    }
});

test('a thread name is one line with nothing escaped', () => {
    assert.strictEqual(plainLine('  x_Sniper_x \n PC,\tXbox ', 100), 'x_Sniper_x PC, Xbox');
    assert.strictEqual(plainLine('a'.repeat(101), 100), `${'a'.repeat(99)}…`);
    assert.strictEqual(plainLine('🎮'.repeat(60), 100), `${'🎮'.repeat(49)}…`);
});
