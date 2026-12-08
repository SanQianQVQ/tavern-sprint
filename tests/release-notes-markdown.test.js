import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import showdown from 'showdown';

test('release Markdown preserves three-dot compare URLs, bare links and nested lists', async () => {
    const { releaseMarkdownContent } = await import('../frontend/release-notes-markdown.js');
    const compare = 'https://github.com/SanQianQVQ/tavern-sprint/compare/v0.1.27...v0.1.31';
    const document = new JSDOM('').window.document;
    const fragment = releaseMarkdownContent(`[Full compare](${compare})\n\n${compare}.\n\n- Changes\n  - Details`, showdown, document);
    assert.deepEqual([...fragment.querySelectorAll('a')].map(link => link.href), [compare, compare]);
    assert.equal(fragment.querySelector('p:nth-child(2)').textContent, `${compare}.`);
    assert.equal(fragment.querySelector('li > ul > li').textContent, 'Details');
});

test('release Markdown keeps linked image labels as text without keeping the media', async () => {
    const { releaseMarkdownContent } = await import('../frontend/release-notes-markdown.js');
    const document = new JSDOM('').window.document;
    const asset = 'https://example.invalid/diagram.png', guide = 'https://example.invalid/guide';
    const fragment = releaseMarkdownContent(`[![&lt;b&gt;Migration diagram&lt;/b&gt;](${asset})](${guide})`, showdown, document);
    assert.equal(fragment.querySelector('img, b'), null);
    assert.equal(fragment.querySelector('a').href, guide);
    assert.equal(fragment.querySelector('a').textContent, '<b>Migration diagram</b>');
});
