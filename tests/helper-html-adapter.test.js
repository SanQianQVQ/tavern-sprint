import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
const api = await import('../server/helper-html-adapter.js').catch(() => ({}));
const helper = process.env.TAVERN_HELPER_TEST_ROOT;

test('HTML preprocessing adapter leaves unrecognized modules unchanged', () => {
    assert.equal(typeof api.adaptHelperHtml, 'function');
    for (const source of ['export const x=1;', 'function arbitrary(content){return content}']) {
        const result = api.adaptHelperHtml(source);
        assert.equal(result.supported, false); assert.equal(result.source, source);
    }
});
async function entry() { return fs.readFile(path.join(helper, 'dist/index.js'), 'utf8'); }
function extract(source) {
    const match = /function ([\w$]+)\(([\w$]+)\)\{(?:(?:\/\* TavernSprint helper HTML \*\/)[\s\S]*?)?let [\w$]+=\/min-height\\s\*/.exec(source);
    assert.ok(match, 'recognized real helper preprocessing function');
    const end = source.indexOf('}function ', match.index);
    assert.ok(end > match.index);
    return { name: match[1], source: source.slice(match.index, end + 1) };
}
function runner(source, enabled) {
    const fn = extract(source);
    const context = vm.createContext({ __tavernSprintHelperHtml: enabled });
    const run = vm.runInContext(fn.source + ';' + fn.name, context);
    return { run, context };
}
const cases = [
    '<div style="color:red">无高度样式</div>',
    '<style>body{min-height:100vh;}</style>',
    '<div style="MIN-HEIGHT: 25VH">大小写</div>',
    "<div style='min-height:50vh'>单引号</div>",
    '<style>body{min-height:calc(100vh - 20px);}</style>',
    'el.style.minHeight = "100vh";',
    'el.style.minHeight = "calc(100vh - 20px)";',
    'el.style.setProperty("min-height", "calc(100vh - 20px)");',
    'el.style.setProperty("min-height", "50vh");',
    '.STYLE.MINHEIGHT=\n\'75VH\';',
    '<style>b{min-height:100vh}</style>el.style.minHeight="calc(50vh - 1px)";',
    '<div style="{min-height:20vh}"></div>',
    '<div style="color:red">min-height:25vh</div>"',
    '<div style="height:100vh"></div>',
    '<style>x{min-height:100vhx}</style>',
    '<script>const text="vh min-height";</script>',
    '<div style="min-height:000100.50vh"></div>',
    '<div style="min-height:20vh;">\n<script>e.style.minHeight="30vh"</script>',
];
test('real helper conversion preserves exact output with independent opt-out and diagnostics', { skip: !helper }, async () => {
    const source = await entry(), result = api.adaptHelperHtml(source);
    assert.equal(result.supported, true, result.reason);
    const baseline = runner(source, false);
    for (const enabled of [false, true]) {
        const candidate = runner(result.source, enabled);
        for (const content of cases) assert.equal(candidate.run(content), baseline.run(content), content);
        assert.equal(candidate.context.__tavernSprintHelperHtmlState?.active === true, enabled);
    }
    // Preserve the native detection gate, rather than broadening JS conversions.
    assert.equal(runner(result.source, true).run(cases[6]), cases[6]);
    assert.equal(runner(result.source, true).run(cases[7]), cases[7]);
});
test('unrelated source and unfamiliar preprocessing behavior are not rewritten', { skip: !helper }, async () => {
    const source = await entry();
    const result = api.adaptHelperHtml(source);
    assert.equal(result.supported, true, result.reason);
    assert.equal(api.adaptHelperHtml(result.source).supported, false);
    const fn = extract(source);
    for (const changed of [source.replace('if(!t&&!n&&!r)return e;', 'if(!t&&!n)return e;'), source.replace('let i=e=>e.replace', 'console.log(n);let i=e=>e.replace')]) {
        assert.notEqual(changed, source);
        const refused = api.adaptHelperHtml(changed); assert.equal(refused.supported, false); assert.equal(refused.source, changed);
    }
    const duplicate = source + '\n' + fn.source;
    assert.equal(api.adaptHelperHtml(duplicate).supported, false);
});
test('keyword fast path skips repeated inline-style lookahead; CSS match short-circuits later detectors', { skip: !helper }, async () => {
    const source = await entry(), adapted = api.adaptHelperHtml(source);
    assert.equal(adapted.supported, true, adapted.reason);
    for (const [prefix, maxInlineChecks] of [['', 0], ['<style>body{min-height:100vh}</style>', 0]]) {
        for (const enabled of [false, true]) {
            const { run, context } = runner(adapted.source, enabled);
            vm.runInContext(`let inlineChecks=0;const original=RegExp.prototype.test;RegExp.prototype.test=function(value){if(this.source.startsWith('style\\\\s*='))inlineChecks++;return original.call(this,value)}`, context);
            const content = prefix + '<section style="color:red;padding:4px">table row</section>'.repeat(500);
            assert.equal(run(content), runner(source, false).run(content));
            assert.equal(vm.runInContext('inlineChecks', context), enabled ? maxInlineChecks : 1);
        }
    }
});
test('composition keeps embedded source-map text and both independent adapters', { skip: !helper }, async () => {
    const { adaptHelperEntry } = await import('../server/helper-resource.js');
    const source=await entry(),trailer='\n//# sourceMappingURL=index.js.map';
    assert.ok(source.endsWith(trailer));
    const injected=source.slice(0,-trailer.length)+'\nconst message="//# sourceMappingURL=example";'+trailer;
    const result=adaptHelperEntry(injected);
    assert.equal(result.features.helperEvents.supported,true);assert.equal(result.features.helperHtml.supported,true);
    assert.ok(result.source.endsWith('const message="//# sourceMappingURL=example";'));
});
test('mixed CSS, malformed attributes and script strings remain byte-for-byte equivalent', { skip: !helper }, async () => {
    const source=await entry(), adapted=api.adaptHelperHtml(source);
    assert.equal(adapted.supported,true,adapted.reason);
    const baseline=runner(source,false), candidate=runner(adapted.source,true);
    const fragments=[...cases,'"',"'",'\n',';', '{','}', 'min-height:', ' vh ', 'style="', 'setProperty(', '.style.minHeight=', '0.3VH', '\u2028', '\t'];
    let seed=93;
    for(let sample=0;sample<600;sample++){
        let content='';
        for(let index=0;index<12;index++) {seed=(Math.imul(seed,1664525)+1013904223)>>>0;content+=fragments[seed%fragments.length];}
        assert.equal(candidate.run(content),baseline.run(content),content);
    }
});
function renamePreprocessingBinding(source, before, after) {
    const fn=extract(source);
    const renamed=before==='i'
        ? fn.source.replace('let i=',`let ${after}=`).replace(/\bi(?=\()/g,after)
        : fn.source.replace(new RegExp(`\\b${before}\\b`,'g'),after);
    assert.notEqual(renamed,fn.source);
    return source.replace(fn.source,renamed);
}
test('diagnostic local never shadows a recognized HTML parameter', { skip: !helper }, async () => {
    const source=await entry();
    for(const parameter of ['state','__tavernSprintHtmlDiagnostics','__tavernSprintHtmlDiagnostics_']){
        const renamed=renamePreprocessingBinding(source,'e',parameter), result=api.adaptHelperHtml(renamed);
        assert.equal(result.supported,true,result.reason);
        const baseline=runner(renamed,false);
        for(const enabled of [false,true]){
            const candidate=runner(result.source,enabled);
            for(const content of cases)assert.equal(candidate.run(content),baseline.run(content),parameter);
        }
    }
});
test('globalThis shadowing cannot inject a broken HTML path, including when disabled', { skip: !helper }, async () => {
    const source=await entry();
    const {adaptHelperEntry}=await import('../server/helper-resource.js');
    for(const binding of ['e','t','n','r','i']){
        const renamed=renamePreprocessingBinding(source,binding,'globalThis'), result=api.adaptHelperHtml(renamed);
        assert.equal(result.supported,false,binding);assert.equal(result.source,renamed);
        const baseline=runner(source,false);
        for(const enabled of [false,true]){
            const candidate=runner(result.source,enabled);
            for(const content of cases)assert.equal(candidate.run(content),baseline.run(content),binding);
        }
        const combined=adaptHelperEntry(renamed);
        assert.equal(combined.features.helperEvents.supported,true);
        assert.equal(combined.features.helperHtml.supported,false);
    }
});
