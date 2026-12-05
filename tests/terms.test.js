import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { TERMS_VERSION, TERMS_TITLE, TERMS_SECTIONS } from '../shared/terms.js';
import { isPublicFile } from '../tools/check-public-files.mjs';
import { LANGUAGES } from '../frontend/i18n.js';

test('published terms document matches the version and complete text presented by the application', async () => {
    const document = await fs.readFile(new URL('../docs/disclaimer.md', import.meta.url), 'utf8');
    assert.ok(document.startsWith(`# ${TERMS_TITLE}\n`));
    assert.ok(document.includes(`条款版本：${TERMS_VERSION}`));
    for (const section of TERMS_SECTIONS) {
        assert.ok(document.includes(`## ${section.title}\n`), section.title);
        for (const paragraph of section.paragraphs) assert.ok(document.includes(paragraph), section.title);
    }
    assert.doesNotMatch(document, /## 参考|https:\/\//);
    assert.equal(isPublicFile('docs/disclaimer.md'), true);
});

test('every locale includes the current terms and explicit agreement labels', async () => {
    const keys = [TERMS_TITLE, ...TERMS_SECTIONS.flatMap(section => [section.title, ...section.paragraphs]),
        '我已阅读并同意上述条款。', '确认'];
    for (const locale of Object.keys(LANGUAGES)) {
        const dictionary = JSON.parse(await fs.readFile(new URL(`../frontend/locales/${locale}.json`, import.meta.url), 'utf8'));
        for (const key of keys) assert.ok(dictionary[key]?.trim(), `${locale}: ${key}`);
    }
});
