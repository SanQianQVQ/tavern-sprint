import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { FEATURES, defaultProviders } from '../shared/features.js';
import { normalizeProviders, providerOptions } from '../frontend/config.js';

const api = await import('../server/markdown-span-patch.js').catch(() => ({}));
const native = await fs.readFile(new URL('./fixtures/markdown-span-native.js', import.meta.url), 'utf8');
const file = 'public/scripts/util/showdown-patch.js';
async function patched(t) {
    assert.equal(typeof api.installMarkdownSpanPatch, 'function');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-span-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), native);
    assert.equal((await api.installMarkdownSpanPatch(root)).supported, true);
    return { root, source: await fs.readFile(path.join(root, file), 'utf8') };
}
function stage(source, enabled = true) {
    const context = vm.createContext({ console, __tavernSprintMarkdownSpanScan: enabled });
    vm.runInContext(`const parsers = {}; const showdown = { subParser(name, fn) { parsers[name] = fn; } };\n${source.replace('export ', '')}\naddShowdownPatch(showdown);`, context);
    return { context, run: vm.runInContext('parsers.unhashHTMLSpans', context) };
}
function apply(run, text, spans, transform) {
    const events = [];
    const globals = { gHtmlSpans: spans, converter: { _dispatch(event, value, options, current) {
        assert.equal(current, globals);
        events.push(event);
        return transform ? transform(event, value, current) : value;
    } } };
    return { output: run(text, {}, globals), events };
}

test('Markdown span scan is independently experimental, disabled by default and unavailable without source support', () => {
    assert.equal(FEATURES.markdownSpanScan?.experimental, true);
    assert.equal(defaultProviders().markdownSpanScan, 'native');
    assert.equal(normalizeProviders({ markdownSpanScan: 'tavern' }, { markdownSpanScan: { supported: false } }).markdownSpanScan, 'native');
    assert.equal(providerOptions('markdownSpanScan', { supported: false }, {}).find(option => option.value === 'tavern').disabled, true);
});

test('native span adapter installs idempotently, rejects source drift, and restores exact source', async t => {
    const { root, source } = await patched(t);
    assert.equal((await api.markdownSpanPatchStatus(root)).supported, true);
    assert.equal((await api.installMarkdownSpanPatch(root)).supported, true);
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), source);
    await api.removeMarkdownSpanPatch(root);
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), native);
    assert.equal((await api.markdownSpanPatchStatus(root)).supported, false);
    const drift = native.replace("text.replace('¨C' + i + 'C', repText)", "text.replaceAll('¨C' + i + 'C', repText)");
    await fs.writeFile(path.join(root, file), drift);
    assert.equal((await api.installMarkdownSpanPatch(root)).supported, false);
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), drift);
    await fs.writeFile(path.join(root, file), source.replace('__tavernSprintMarkdownSpanScan', '__otherSpanScan'));
    await assert.rejects(api.removeMarkdownSpanPatch(root), /modified/);
});

test('marker ordering, duplicates, malformed indices, nesting, replacement dollars and sparse spans match native', async t => {
    const { source } = await patched(t), baseline = stage(native).run;
    const cases = [
        ['¨C1C|¨C0C|¨C1C|¨C0C', ['<q>a</q>', '<em>b</em>']],
        ['¨C01C ¨C-1C ¨C+1C ¨C999999999999999999999999C ¨C1C', ['<q>a</q>', '<em>b</em>']],
        ['¨C¨C0C1C¨C1C¨C0C', ['<q>a</q>', '<em>b</em>']],
        ['¨C0C ¨C1C', ['<span>¨C1C</span>', '<em>b</em>']],
        ['¨C0C ¨C1C', ['<span>$&</span>', "<em>$'/$`/$$</em>"]],
        ['¨C0C ¨C1C', Array(2)], ['¨C0C ¨C1C', [undefined, null]],
        ['¨C0C ¨C1C', ['plain', '<b>b</b>']], ['¨C0C ¨C1C', []],
        ['¨C1CC0C ¨C2C', ['<q>a</q>', '¨', '<b>b</b>']],
        ['¨C0C ¨C1C', ['<q>one</q>']],
    ];
    for (const enabled of [false, true]) {
        const candidate = stage(source, enabled).run;
        for (const [text, spans] of cases) for (const mutate of [false, true]) {
            const transform = (event, value, globals) => {
                if (event.endsWith('.before') && mutate) { globals.gHtmlSpans = ['<i>new</i>', '<b>live</b>']; return value + '¨C0C'; }
                return event.endsWith('.after') ? 'after:' + value : value;
            };
            assert.deepEqual(apply(candidate, text, spans.slice(), transform), apply(baseline, text, spans.slice(), transform));
        }
        let reads = 0;
        const spans = ['<q>a</q>', '<em>b</em>'];
        Object.defineProperty(spans, 0, { get() { reads++; return `<q>${reads}</q>`; } });
        assert.equal(apply(candidate, '¨C0C ¨C1C', spans).output, '<q>1</q> <em>b</em>');
        assert.equal(reads, 1);
    }
});

test('fast span restoration avoids per-span full-text replacement while retaining RegExp capture state', async t => {
    const { source } = await patched(t);
    for (const [enabled, expectedReplacements] of [[false, 2000], [true, 0]]) {
        const { context, run } = stage(source, enabled);
        vm.runInContext(`let replacements = 0; const replace = String.prototype.replace; String.prototype.replace = function (...args) { replacements++; return replace.apply(this, args); }; /(preserved)/.test('preserved');`, context);
        const spans = Array.from({ length: 2000 }, (_, index) => `<q>${index}</q>`);
        const text = spans.map((_, index) => `¨C${index}C`).join(' ');
        assert.equal(apply(run, text, spans).output, spans.join(' '));
        assert.equal(vm.runInContext('replacements', context), expectedReplacements);
        assert.equal(vm.runInContext('RegExp.$1', context), 'preserved');
    }
});

async function converter(source, enabled) {
    const require = createRequire(import.meta.url);
    const library = await fs.readFile(require.resolve('showdown'), 'utf8');
    const context = vm.createContext({ console, __tavernSprintMarkdownSpanScan: enabled });
    vm.runInContext(library + '\n' + native.replace('export ', '') + '\naddShowdownPatch(showdown);', context);
    if (source !== native) vm.runInContext(source.replace('export ', '') + '\naddShowdownPatch(showdown);', context);
    vm.runInContext(`const converter = new showdown.Converter({ emoji:true, literalMidWordUnderscores:true, parseImgDimensions:true, tables:true, underline:true, simpleLineBreaks:true, strikethrough:true, disableForced4SpacesIndentedSublists:true });`, context);
    return { context, convert: value => { context.input = value; return vm.runInContext('converter.makeHtml(input)', context); } };
}

test('actual Showdown conversion stays identical for rich Markdown, fenced HTML and dynamic extension callbacks', async t => {
    const { source } = await patched(t);
    const baseline = await converter(native, false), candidate = await converter(source, true);
    for (const instance of [baseline, candidate]) vm.runInContext(`
        let revision = 0; const calls = [];
        converter.addExtension({ type:'lang', filter(text) { calls.push('lang'); return text.replace('{{live}}', String(++revision)); } });
        converter.listen('unhashHTMLSpans.before', (event, text, parser, options, globals) => { calls.push(event); return text; });
        converter.listen('unhashHTMLSpans.after', (event, text) => { calls.push(event); return text; });
        converter.addExtension({ type:'output', filter(text) { calls.push('output'); return text; } });`, instance.context);
    const rich = Array.from({ length: 100 }, (_, i) => `## Heading ${i}\n\n**Bold** and _emphasis_, <q>quoted</q> and <span class="note">inline</span>, [link](https://example.invalid/${i}) {{live}}.`).join('\n\n');
    const inputs = [rich, rich, '- List\n  - Nested <b>bold</b>\n\n> Quoted <i>text</i>', '| A | B |\n| - | - |\n| <q>q</q> | x |', '```html\n<html><head><style>.card{color:red}</style></head><body><div>Dynamic {{live}}</div><script>window.count++;</script></body></html>\n```', '<div markdown="1">**Bold** and <q>text</q></div>', 'Literal ¨C0C with $& and \\*escape\\*', '<span><em>nested</em></span>', '<img src=x onerror=alert(1)> <svg onload=alert(2)></svg> <a href="javascript:alert(3)">x</a>', '| <img src=x onerror=alert(1)> | B |\n| - | - |\n| <q>x</q> | y |'];
    for (const input of inputs) assert.equal(candidate.convert(input), baseline.convert(input));
    assert.deepEqual(Array.from(vm.runInContext('calls', candidate.context)), Array.from(vm.runInContext('calls', baseline.context)));
    assert.equal(vm.runInContext('revision', candidate.context), vm.runInContext('revision', baseline.context));
});

test('span batching preserves actual Proxy/accessor reads, live array changes and mixed native replacements', async t => {
    const { source } = await patched(t), baseline = stage(native).run, candidate = stage(source).run;
    const cases = [
        () => {
            const reads = [];
            const spans = new Proxy(['<q>descriptor value</q>', '<em>second</em>'], { get(target, key, receiver) { reads.push(String(key)); return key === '0' ? '<q>get trap</q>' : Reflect.get(target, key, receiver); } });
            return { spans, reads };
        },
        () => {
            const reads = [], spans = ['<q>a</q>', '<em>b</em>', '<b>c</b>'];
            Object.defineProperty(spans, 1, { get() { reads.push(1); return '<i>$&</i>'; } });
            return { spans, reads };
        },
        () => {
            const reads = [], spans = ['<q>a</q>', '<em>b</em>', '<b>c</b>'];
            Object.defineProperty(spans, 0, { get() { reads.push(0); spans[2] = '<strong>changed</strong>'; return '<q>live</q>'; } });
            return { spans, reads };
        },
        () => {
            const reads = [], spans = ['<q>a</q>', '<em>b</em>'];
            Object.defineProperty(spans, 0, { get() { reads.push(0); if (spans.length === 2) spans.push('<b>new</b>'); return '<q>live</q>'; } });
            return { spans, reads };
        },
        () => {
            const reads = [], spans = ['<q>a</q>', '<em>b</em>', '<b>c</b>'];
            Object.defineProperty(spans, 0, { get() { reads.push(0); spans.length = 1; return '<q>live</q>'; } });
            return { spans, reads };
        },
        () => ({ spans: [, '<em>b</em>', '<i>¨C1C</i>'], reads: [] }),
        () => ({ spans: ['<q>a</q>', '<em>¨C0C</em>', '<b>c</b>'], reads: [] }),
        () => ({ spans: ['<q>a</q>', "<em>$' $` $$</em>", '<b>c</b>'], reads: [] }),
    ];
    for (const create of cases) {
        const results = [];
        for (const run of [baseline, candidate]) {
            const { spans, reads } = create();
            results.push({ ...apply(run, '¨C2C ¨C0C ¨C1C ¨C2C ¨C0C', spans), reads });
        }
        assert.deepEqual(results[1], results[0]);
    }
});
