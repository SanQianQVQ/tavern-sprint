import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as api from '../server/macro-text-patch.js';
const directory = 'public/scripts/macros/engine';
const originals = Object.fromEntries(await Promise.all(['MacroLexer', 'MacroParser', 'MacroEngine'].map(async name => [name, await fs.readFile(new URL(`./fixtures/macros/${name}.js`, import.meta.url), 'utf8')])));
const chevrotain = import.meta.resolve('chevrotain');
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'macro-text-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, directory), { recursive: true });
    for (const [name, source] of Object.entries(originals)) await fs.writeFile(path.join(root, directory, `${name}.js`), source, { mode: 0o640 });
    return root;
}
const file = (root, name) => path.join(root, directory, `${name}.js`);
async function runtime(root, name) {
    for (const module of ['MacroLexer', 'MacroParser']) {
        const source = (await fs.readFile(file(root, module), 'utf8'))
            .replace("import { chevrotain } from '../../../lib.js';", `import * as chevrotain from '${chevrotain}';`)
            .replace("'./MacroLexer.js'", `'./${name}-MacroLexer.mjs'`);
        await fs.writeFile(path.join(root, `${name}-${module}.mjs`), source);
    }
    const lexer = (await import(pathToFileURL(path.join(root, `${name}-MacroLexer.mjs`)))).MacroLexer;
    const parser = (await import(pathToFileURL(path.join(root, `${name}-MacroParser.mjs`)))).MacroParser;
    const engine = await fs.readFile(file(root, 'MacroEngine'), 'utf8');
    const end = engine.indexOf("            { priority: 20, source: 'core:legacy-trim' },");
    const start = engine.lastIndexOf('        this.addPostProcessor(\n', end) + '        this.addPostProcessor(\n'.length;
    const trim = new Function(`return (${engine.slice(start, end).trim().replace(/,$/, '')});`)();
    return { lexer, parser, trim };
}
const canonical = value => JSON.parse(JSON.stringify(value, (key, value) => key === 'tokenTypeIdx' || key === 'stack' ? undefined : key === 'tokenType' ? value.name : value));

test('large plaintext and legacy trim keep complete 8 MiB strings without regex stack overflow', async t => {
    const root = await fixture(t);
    const baseline = await runtime(root, 'baseline');
    assert.throws(() => baseline.lexer.tokenize('x'.repeat(8 * 1024 * 1024)), RangeError);
    assert.throws(() => baseline.trim('\n'.repeat(8 * 1024 * 1024)), RangeError);
    await api.installMacroTextPatch(root);
    const patched = await runtime(root, 'patched');
    globalThis.__tavernSprintConsentAccepted=true;
    t.after(()=>{delete globalThis.__tavernSprintConsentAccepted;});
    for (const input of ['x'.repeat(8 * 1024 * 1024), 'x{'.repeat(4 * 1024 * 1024), '😀'.repeat(2 * 1024 * 1024), 'x\r\n'.repeat(Math.floor(8 * 1024 * 1024 / 3)), 'x'.repeat(4 * 1024 * 1024) + '{{{user}}}' + 'x{'.repeat(2 * 1024 * 1024)]) {
        const lexed = patched.lexer.tokenize(input);
        assert.equal(lexed.errors.length, 0);
        assert.equal(lexed.tokens.map(token => token.image).join(''), input);
        assert.equal(lexed.tokens.at(-1).endOffset, input.length - 1);
        assert.equal(patched.parser.parseDocument(input).errors.length, 0);
    }
    assert.equal(patched.trim('\n'.repeat(8 * 1024 * 1024)), '\n'.repeat(8 * 1024 * 1024));
    assert.equal(patched.trim('\r\n'.repeat(4 * 1024 * 1024) + '{{TrIm}}'), '');
    assert.equal(patched.trim('{{trim}}' + '\r\n'.repeat(4 * 1024 * 1024)), '');
    assert.equal(patched.trim('x\r\n{{TRIM}}\n'.repeat(500000)), 'x'.repeat(500000));
});

test('real lexer/parser preserve tokens, CST, errors and UTF-16 locations across 2021 cases', async t => {
    const root = await fixture(t), baseline = await runtime(root, 'baseline');
    await api.installMacroTextPatch(root);
    const patched = await runtime(root, 'patched');
    globalThis.__tavernSprintConsentAccepted=true;
    t.after(()=>{delete globalThis.__tavernSprintConsentAccepted;});
    const corpus = ['', 'x', '{', '{{', '{{{', '{{{{', '{{{{{', 'x{y', 'x{{user}}z', '{{{user}}}', '{{{{user}}}}', 'x\r\ny\rz\nt\u2028u\u2029v{{user}}😀', '😀\ud800\udc00\ud800{{user}}\udc00', '{{foo::a::{{user}}}}', '{{.foo=bar}}', '{{.foo--}}', '{{// comment}}', '{{{😀}}', '{{foo::😀}}tail', '{{>foo::a|b}}', '{{foo x\ny}}'];
    const alphabet = ['x', '{', '}', '\r', '\n', '😀', '\ud800', '\udc00', ' ', ':'];
    let seed = 17;
    for (let i = 0; i < 2000; i++) {
        let input = '';
        for (let j = 0; j < 1 + i % 64; j++) { seed = (seed * 1664525 + 1013904223) >>> 0; input += alphabet[seed % alphabet.length]; }
        corpus.push(input);
    }
    for (const accepted of [false, true]) for (const input of corpus) {
        globalThis.__tavernSprintConsentAccepted=accepted;
        assert.deepEqual(canonical(patched.lexer.tokenize(input)), canonical(baseline.lexer.tokenize(input)), JSON.stringify(input));
        assert.deepEqual(canonical(patched.parser.parseDocument(input)), canonical(baseline.parser.parseDocument(input)), JSON.stringify(input));
    }
});

test('legacy trim preserves isolated CR, Unicode separators, case and adjacent markers across 5008 cases', async t => {
    const root = await fixture(t), baseline = await runtime(root, 'baseline');
    await api.installMacroTextPatch(root);
    const patched = await runtime(root, 'patched');
    globalThis.__tavernSprintConsentAccepted=true;
    t.after(()=>{delete globalThis.__tavernSprintConsentAccepted;});
    const corpus = ['', '{{trim}}', 'x\n{{trim}}\r\ny', '\r{{trim}}\r', '\r\r\n{{TrIm}}\r\r\n', '\n{{trim}}\n{{trim}}\r\n', '\u2028{{trim}}\u2029', '😀\ud800\n{{TRIM}}\r\n\udc00'];
    const alphabet = ['x', '\n', '\r', '{{trim}}', '{{TRIM}}', '{{trim }}', '\u2028', '😀', '{{{trim}}}'];
    let seed = 19;
    for (let i = 0; i < 5000; i++) {
        let input = '';
        for (let j = 0; j < 1 + i % 40; j++) { seed = (seed * 1664525 + 1013904223) >>> 0; input += alphabet[seed % alphabet.length]; }
        corpus.push(input);
    }
    for (const input of corpus) assert.equal(patched.trim(input), baseline.trim(input), JSON.stringify(input));
    assert.equal(patched.trim('\r\u2028\n{{TRIM}}\r\n\u2029\r'), '\r\u2028\u2029\r');
});

test('installation requires both compatible sources and supports idempotent exact removal with unrelated edits and modes', async t => {
    const root = await fixture(t);
    assert.equal(typeof api.installMacroTextPatch, 'function');
    assert.equal((await api.macroTextPatchStatus(root)).supported, false);
    assert.equal((await api.installMacroTextPatch(root)).supported, true);
    assert.equal((await api.macroTextPatchStatus(root)).supported, true);
    const installed = await fs.readFile(file(root, 'MacroLexer'), 'utf8');
    assert.equal((await fs.stat(file(root, 'MacroLexer'))).mode & 0o777, 0o640);
    assert.equal((await fs.stat(file(root, 'MacroEngine'))).mode & 0o777, 0o640);
    const record = JSON.parse(await fs.readFile(path.join(root, '.tavern-sprint-macro-text-patch.json'), 'utf8'));
    assert.equal(record.status, 'installed');
    assert.equal(record.files.length, 2);
    assert.equal((await api.installMacroTextPatch(root)).supported, true);
    assert.equal(await fs.readFile(file(root, 'MacroLexer'), 'utf8'), installed);
    for (const name of ['MacroLexer', 'MacroEngine']) await fs.appendFile(file(root, name), '\n// unrelated update\n');
    await api.removeMacroTextPatch(root);
    for (const name of ['MacroLexer', 'MacroEngine']) assert.equal(await fs.readFile(file(root, name), 'utf8'), originals[name] + '\n// unrelated update\n');
    await assert.rejects(fs.stat(path.join(root, '.tavern-sprint-macro-text-patch.json')), { code: 'ENOENT' });
    await api.removeMacroTextPatch(root);
});

test('unknown, duplicate or modified sources are unsupported without partial installation or destructive removal', async t => {
    assert.equal(typeof api.installMacroTextPatch, 'function');
    for (const [name, mutate] of [
        ['MacroEngine', source => source.replace('source: \'core:legacy-trim\'', 'source: \'changed\'')],
        ['MacroLexer', source => source + source],
    ]) {
        const root = await fixture(t);
        await fs.writeFile(file(root, name), mutate(originals[name]));
        assert.equal((await api.installMacroTextPatch(root)).supported, false);
        for (const other of ['MacroLexer', 'MacroEngine'].filter(other => other !== name)) assert.equal(await fs.readFile(file(root, other), 'utf8'), originals[other]);
    }
    const root = await fixture(t);
    await api.installMacroTextPatch(root);
    await fs.writeFile(file(root, 'MacroEngine'), (await fs.readFile(file(root, 'MacroEngine'), 'utf8')).replace('const parts = [];', 'const parts = ["changed"];'));
    const lexer = await fs.readFile(file(root, 'MacroLexer'), 'utf8');
    assert.equal((await api.macroTextPatchStatus(root)).supported, false);
    assert.equal((await api.installMacroTextPatch(root)).supported, false);
    await assert.rejects(api.removeMacroTextPatch(root), /modified/i);
    assert.equal(await fs.readFile(file(root, 'MacroLexer'), 'utf8'), lexer);
});

test('partial prepared installations recover and status never advertises one-sided support', async t => {
    assert.equal(typeof api.installMacroTextPatch, 'function');
    const root = await fixture(t);
    await api.installMacroTextPatch(root);
    await fs.writeFile(file(root, 'MacroEngine'), originals.MacroEngine);
    const recordPath = path.join(root, '.tavern-sprint-macro-text-patch.json');
    const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    record.status = 'prepared';
    await fs.writeFile(recordPath, JSON.stringify(record));
    assert.equal((await api.macroTextPatchStatus(root)).supported, false);
    assert.equal((await api.installMacroTextPatch(root)).supported, true);
    assert.equal((await api.macroTextPatchStatus(root)).supported, true);
    assert.equal(JSON.parse(await fs.readFile(recordPath, 'utf8')).status, 'installed');
});

test('service exposes separate macroText status, refreshes both source identities and central uninstall restores sources', async t => {
    const { createService, removePatch } = await import('../server/index.js');
    const root = await fixture(t);
    await fs.writeFile(path.join(root, 'public/index.html'), '<html><head></head><body><script type="module" src="script.js"></script></body></html>');
    await fs.writeFile(path.join(root, 'public/script.js'), 'export const unchanged = true;');
    await fs.writeFile(path.join(root, 'package.json'), '{"version":"1.19.1"}');
    await consentFixture(root);
    const service = await createService(root);
    t.after(() => service.dispose());
    let status = await service.status();
    assert.equal(status.macroText.supported, true);
    assert.equal(Object.hasOwn(status.capabilities, 'macroText'), false);
    assert.equal(status.capabilities.corePreload.supported, true);
    for (const name of ['MacroLexer', 'MacroEngine']) {
        await fs.writeFile(file(root, name), originals[name]);
        status = await service.status();
        assert.equal(status.macroText.supported, false);
        assert.equal(status.capabilities.corePreload.supported, true);
        await api.installMacroTextPatch(root);
        assert.equal((await service.status()).macroText.supported, true);
    }
    await removePatch(root);
    for (const name of ['MacroLexer', 'MacroEngine']) assert.equal(await fs.readFile(file(root, name), 'utf8'), originals[name]);
    assert.equal((await service.status()).macroText.supported, false);
});

test('prepare-startup installs macro sources even when unrelated adapters are unsupported', async t => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const root = await fixture(t);
    await consentFixture(root);
    let result;
    try { result = await promisify(execFile)(process.execPath, [new URL('../tools/prepare-startup.js', import.meta.url).pathname, root]); }
    catch (error) { assert.equal(error.code, 1); result = error; }
    assert.equal(JSON.parse(result.stdout).macroText.supported, true);
    assert.equal((await api.macroTextPatchStatus(root)).supported, true);
});

test('macro optimizations stay native until account consent and revert when consent is lost', async t => {
    const root=await fixture(t); await api.installMacroTextPatch(root);
    const patched=await runtime(root,'consent-gate');
    t.after(()=>{delete globalThis.__tavernSprintConsentAccepted;});
    delete globalThis.__tavernSprintConsentAccepted;
    const large='x'.repeat(8*1024*1024), newlines='\n'.repeat(8*1024*1024);
    assert.throws(()=>patched.lexer.tokenize(large),RangeError);
    assert.throws(()=>patched.trim(newlines),RangeError);
    globalThis.__tavernSprintConsentAccepted=true;
    assert.equal(patched.lexer.tokenize(large).tokens[0].image,large);
    assert.equal(patched.trim(newlines),newlines);
    globalThis.__tavernSprintConsentAccepted=false;
    assert.throws(()=>patched.lexer.tokenize(large),RangeError);
    assert.throws(()=>patched.trim(newlines),RangeError);
});

test('legacy macro adapters upgrade to consent-aware code and both generations uninstall exactly', async t => {
    const previous=JSON.parse(await fs.readFile(new URL('./fixtures/macro-text-legacy.json',import.meta.url),'utf8'));
    for (const upgrade of [false,true]) {
        const root=await fixture(t);
        for (const patch of previous) {
            const file=path.join(root,patch.file);const source=await fs.readFile(file,'utf8');
            await fs.writeFile(file,source.replace(patch.original,patch.replacement));
        }
        assert.equal((await api.macroTextPatchStatus(root)).supported,false);
        if(upgrade) {
            assert.equal((await api.installMacroTextPatch(root)).supported,true);
            const patched=await runtime(root,'legacy-upgrade');
            assert.throws(()=>patched.trim('\n'.repeat(8*1024*1024)),RangeError);
        }
        await api.removeMacroTextPatch(root);
        for(const name of ['MacroLexer','MacroEngine'])assert.equal(await fs.readFile(file(root,name),'utf8'),originals[name]);
    }
});
