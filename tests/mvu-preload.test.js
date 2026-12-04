import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMvuImports, installMvuPreload } from '../frontend/mvu-preload.js';

const url = 'https://gcore.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@master/artifact/bundle.js';
const script = content => ({ type:'script', enabled:true, content });
test('MVU discovery keeps the actual version and ignores disabled scripts, comments and unrelated code', () => {
    const input = [script(`import '${url}'`), script(`// import '${url.replace('@master','@beta')}'\nconst text = "import '${url.replace('@master','@unused')}'";`),
        {type:'folder',enabled:false,scripts:[script(`import '${url.replace('@master','@disabled')}'`)]},
        script(`import 'https://evil.test/gh/MagicalAstrogy/MagVarUpdate@master/artifact/bundle.js'`)];
    assert.deepEqual(collectMvuImports(input), [url]);
});
test('preload uses native HTTP cache with bounded reads, deduplicates URLs, and never executes framework code', async () => {
    const calls = [], handlers = new Map();
    const globals = { fetch:async (input, options) => {calls.push({input,options}); return new Response('throw new Error("must not execute");');},
        TavernHelper:{getScriptTrees:() => [script(`import '${url}'`)]},
        setTimeout, clearTimeout, AbortController };
    const context = {eventTypes:{CHAT_CHANGED:'chat',APP_READY:'ready'}, eventSource:{on:(name,fn)=>handlers.set(name,fn),removeListener:(name)=>handlers.delete(name)}};
    const runtime = installMvuPreload({globals,context});
    await runtime.scan();
    assert.equal(calls.length,1);
    assert.equal(calls[0].options.credentials,'omit');
    assert.equal(calls[0].options.cache,'default');
    assert.equal(runtime.snapshot().completed,1);
    await runtime.scan(); assert.equal(calls.length,1);
    runtime.dispose(); assert.equal(handlers.size,0);
});
test('missing helper and aborted preloads release resources without blocking chat events', async () => {
    const globals = {setTimeout,clearTimeout,AbortController,fetch:async()=>{throw Error('not expected');}};
    const runtime = installMvuPreload({globals,context:{}});
    await runtime.scan(); assert.equal(runtime.snapshot().available,false); runtime.dispose();
    await runtime.scan(); assert.equal(runtime.snapshot().active,0);
});
test('a chat switch during a download discovers the new chat and disposal aborts outstanding work', async () => {
    let content = `import '${url}'`, release, signal;
    const requests = [];
    const globals = { setTimeout,clearTimeout,TavernHelper:{getScriptTrees:()=>[script(content)]},
        fetch:async (input, options) => {
            requests.push(input); signal = options.signal;
            if (requests.length === 1) return new Promise(resolve => { release=()=>resolve(new Response('first')); });
            return new Promise((resolve,reject) => options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));
        } };
    const runtime = installMvuPreload({globals,context:{}});
    const first = runtime.scan();
    while (!release) await new Promise(resolve=>setImmediate(resolve));
    content = `import '${url.replace('@master','@beta')}'`;
    const next = runtime.scan(); release();
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(requests.length,2);
    runtime.dispose(); assert.equal(signal.aborted,true);
    await Promise.all([first,next]); assert.equal(runtime.snapshot().active,0);
});
