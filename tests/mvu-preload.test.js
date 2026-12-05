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
        setTimeout, clearTimeout, AbortController, requestIdleCallback:fn=>setTimeout(fn,0), cancelIdleCallback:clearTimeout };
    const context = {eventTypes:{CHAT_CHANGED:'chat'}, eventSource:{on:(name,fn)=>handlers.set(name,fn),removeListener:(name)=>handlers.delete(name)}};
    const runtime = installMvuPreload({globals,context});
    await runtime.scan();
    assert.equal(calls.length,9);
    assert.equal(calls[0].options.credentials,'omit');
    assert.equal(calls[0].options.cache,'default');
    assert.equal(runtime.snapshot().completed,9);
    await runtime.scan(); assert.equal(calls.length,9);
    runtime.dispose(); assert.equal(handlers.size,0);
});
test('disposal before idle cancels predictive warmup without requiring a helper', async () => {
    const globals = {setTimeout,clearTimeout,AbortController,fetch:async()=>{throw Error('not expected');}};
    const runtime = installMvuPreload({globals,context:{}});
    assert.equal(runtime.snapshot().available,false); assert.equal(runtime.snapshot().predictiveAvailable,true); runtime.dispose();
    await runtime.scan(); assert.equal(runtime.snapshot().active,0);
});
test('a chat switch during a download discovers the new chat and disposal aborts outstanding work', async () => {
    let content = `import '${url}'`, release, signal;
    const requests = [];
    const globals = { setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,TavernHelper:{getScriptTrees:()=>[script(content)]},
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

test('third-party multi-source loaders expose exact URLs without executing variable imports', () => {
    const sources = [
        'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js',
        'https://testingcf.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js',
        'https://fastly.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js',
        'https://raw.githubusercontent.com/MagicalAstrogy/MagVarUpdate/master/artifact/bundle.js',
    ];
    const content = `(async function () { var mvuSources = ${JSON.stringify(sources)}; for (const url of mvuSources) { try { await import(url); break; } catch (error) {} } })();`;
    assert.deepEqual(collectMvuImports([script(content)]), sources);
    assert.deepEqual(collectMvuImports([script(`import * as framework from '${url}';`)]), [url]);
    assert.deepEqual(collectMvuImports([script('import(`' + url + '`)')]), [url]);
});

test('discovery rejects comments, embedded code text, unsafe hosts and malformed raw paths', () => {
    const inputs = [
        `// '${url}'`, `/* '${url}' */`, `const text = "import '${url}'"`,
        "import 'https://raw.githubusercontent.com/MagicalAstrogy/MagVarUpdate/artifact/bundle.js'",
        "import 'https://cdn.jsdelivr.net.evil.test/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js'",
        'import(`https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@${version}/artifact/bundle.js`)',
        `import '${url}?token=secret'`, `import '${url}#fragment'`,
    ];
    for (const input of inputs) assert.deepEqual(collectMvuImports([script(input)]), [], input);
});

test('opt-in warms all common sources after app ready and idle without any helper or card', async () => {
    const { EventEmitter } = await import('node:events');
    const events = new EventEmitter(), idle = [], calls = [];
    const globals = { setTimeout, clearTimeout, requestIdleCallback: callback => { idle.push(callback); return idle.length; }, cancelIdleCallback() {},
        fetch: async (input, options) => { calls.push({input,options}); return new Response('framework'); } };
    const runtime = installMvuPreload({globals,context:{eventTypes:{APP_READY:'ready',CHAT_CHANGED:'chat'},eventSource:events}});
    try {
        assert.equal(calls.length, 0); assert.equal(idle.length, 0);
        events.emit('ready');
        const pending = runtime.scan();
        assert.equal(calls.length, 0);
        for (let i=0;i<100 && runtime.snapshot().completed<9;i++) {
            idle.shift()?.(); await new Promise(resolve=>setImmediate(resolve));
        }
        await pending;
        assert.equal(calls.length, 9);
        assert.equal(new Set(calls.map(call=>call.input)).size, 9);
        assert.ok(calls.some(call=>call.input === 'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js'));
        for (const {options} of calls) { assert.equal(options.priority,'low'); assert.equal(options.cache,'default'); assert.equal(options.credentials,'omit'); }
        assert.equal(runtime.snapshot().available, false);
        assert.equal(runtime.snapshot().completed, 9);
        assert.equal(runtime.snapshot().resources.length, 9);
    } finally { runtime.dispose(); }
    assert.equal(events.listenerCount('ready')+events.listenerCount('chat'),0);
});

test('a failed source does not stop independent remaining sources and snapshots cannot mutate queue records', async () => {
    let calls=0, active=0, peak=0;
    const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
        fetch:async()=>{calls++;active++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));active--;return calls===1 ? new Response('',{status:503}) : new Response('ok');}};
    const runtime=installMvuPreload({globals,context:{}});
    try {
        await runtime.scan();
        const state=runtime.snapshot();assert.equal(state.failed,1);assert.equal(state.completed,8);assert.equal(state.scheduled,9);assert.equal(peak,1);
        assert.equal(state.resources[0].error,'HTTP 503');assert.equal(state.bytes,16);
        state.resources[0].error='modified';assert.equal(runtime.snapshot().resources[0].error,'HTTP 503');
    } finally {runtime.dispose();}
});

test('predictive downloads stop at the page byte budget and release the oversized body', async () => {
    let calls=0,cancelled=0;
    const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
        fetch:async()=>{calls++;return new Response(new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(1024*1024));},cancel(){cancelled++;}}));}};
    const runtime=installMvuPreload({globals,context:{}});
    try {
        await runtime.scan();
        const state=runtime.snapshot();assert.equal(calls,2);assert.equal(cancelled,2);assert.equal(state.failed,2);assert.equal(state.skipped,7);assert.equal(state.phase,'complete');
        assert.ok(state.receivedBytes<=17*1024*1024);assert.equal(state.bytes,0);
    } finally {runtime.dispose();}
});

test('helper discovered new versions are queued later without rewriting versions or fetching duplicates', async () => {
    const calls=[];let content=`import '${url}'`;
    const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
        TavernHelper:{getScriptTrees:()=>[script(content)]},fetch:async input=>{calls.push(input);return new Response('ok');}};
    const runtime=installMvuPreload({globals,context:{}});
    try {
        await runtime.scan();assert.equal(calls.length,9);assert.equal(runtime.snapshot().discovered,1);
        content=`const sources=['${url.replace('@master','@beta')}']; sources.forEach(url=>import(url));`;
        await runtime.scan();assert.equal(calls.length,10);assert.equal(calls.at(-1),url.replace('@master','@beta'));
        await runtime.scan();assert.equal(calls.length,10);
    } finally {runtime.dispose();}
});

test('script sources and all common URLs warm independently along with exact versions', async () => {
 const fallback=url.replace('gcore','fastly'), unused=url.replace('gcore','testingcf'), other=url.replace('@master','@beta'), calls=[];
 const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
  TavernHelper:{getScriptTrees:()=>[script(`const urls=${JSON.stringify([url,fallback,unused])}`),script(`import '${other}'`)]},
  fetch:async input=>{calls.push(input);return new Response('ok',{status:input===url?503:200});}};
 const runtime=installMvuPreload({globals,context:{}});
 try {await runtime.scan();assert.equal(calls.length,10);assert.equal(calls[0],url);for (const source of [url,fallback,unused,other]) assert.ok(calls.includes(source));await runtime.scan();assert.equal(calls.length,10);}
 finally {runtime.dispose();}
});


test('refresh mode uses reload without conditional headers on every new startup, while auto keeps native freshness', async () => {
    for (const [refreshMode, expected] of [[undefined,'default'],['auto','default'],['reload','reload']]) {
        const calls=[];
        const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
            fetch:async (input,options)=>{calls.push({input,options});return new Response('ok');}};
        for (let launch=0;launch<2;launch++) {
            const runtime=installMvuPreload({globals,context:{},refreshMode});
            try {await runtime.scan();assert.equal(runtime.snapshot().completed,9);await runtime.scan();}
            finally {runtime.dispose();}
        }
        assert.equal(calls.length,18);
        for (const {options} of calls) {assert.equal(options.cache,expected);assert.equal(options.headers,undefined);}
    }
});

test('common sources reserve capacity and exact discovery is bounded to 32 URLs across scans', async () => {
    const calls=[], versions=Array.from({length:40},(_,i)=>url.replace('@master',`@v${i}`));
    const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
        TavernHelper:{getScriptTrees:()=>[script(`const sources=${JSON.stringify(versions)}`)]},
        fetch:async input=>{calls.push(input);return new Response('ok');}};
    const runtime=installMvuPreload({globals,context:{}});
    try {await runtime.scan();await runtime.scan();assert.equal(calls.length,32);assert.equal(new Set(calls).size,32);
        assert.ok(calls.includes(url));assert.ok(calls.includes('https://raw.githubusercontent.com/MagicalAstrogy/MagVarUpdate/master/artifact/bundle.js'));
        assert.ok(calls.includes(versions[0]));assert.equal(runtime.snapshot().scheduled,32);
    } finally {runtime.dispose();}
});

test('server-backed MVU warmup requires confirmed plugin storage, not a parallel page fetch',async()=>{
 const calls=[],globals={fetch:()=>assert.fail('must use worker'),setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
 __tavernSprintAssetCache:{warmMvu:async(url,{refreshMode})=>{calls.push({url,refreshMode});return {stored:true,bytes:15,cacheHit:true};}}};
 const runtime=installMvuPreload({globals,context:{}});await runtime.scan();
 assert.equal(calls.length,9);assert.equal(runtime.snapshot().cacheMode,'plugin');assert.equal(runtime.snapshot().completed,9);
 assert.ok(runtime.snapshot().resources.every(item=>item.storage==='CacheStorage'));runtime.dispose();
});
test('failed worker persistence never silently falls back to HTTP-only successful prewarm',async()=>{
 const globals={fetch:()=>assert.fail('must not fall back'),setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
 __tavernSprintAssetCache:{warmMvu:async()=>{throw Error('storage full');}}};
 const runtime=installMvuPreload({globals,context:{}});await runtime.scan();assert.equal(runtime.snapshot().completed,0);assert.equal(runtime.snapshot().failed,9);runtime.dispose();
});

test('worker download failures count toward the page byte budget',async()=>{
 const budgets=[],globals={fetch:()=>assert.fail('must not fall back'),setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
 __tavernSprintAssetCache:{warmMvu:async(url,{byteBudget})=>{budgets.push(byteBudget);throw Object.assign(Error('quota'),{receivedBytes:8*1024*1024});}}};
 const runtime=installMvuPreload({globals,context:{}});await runtime.scan();
 assert.deepEqual(budgets,[16*1024*1024,8*1024*1024]);assert.equal(runtime.snapshot().failed,2);assert.equal(runtime.snapshot().skipped,7);runtime.dispose();
});

test('unconfirmed worker channel timeout stops the remaining prewarm queue',async()=>{
 let calls=0;const globals={fetch:()=>assert.fail(),setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout,
 __tavernSprintAssetCache:{warmMvu:async()=>{calls++;throw Object.assign(Error('channel timeout'),{code:'ASSET_CACHE_TIMEOUT'});}}};
 const runtime=installMvuPreload({globals,context:{}});await runtime.scan();assert.equal(calls,1);assert.equal(runtime.snapshot().skipped,8);runtime.dispose();
});

function retryFixture(fetch) {
    const timers = new Map(); let next = 0;
    const globals = {fetch, setTimeout:(fn, delay)=>{const id=++next;timers.set(id,{fn,delay});return id;},clearTimeout:id=>timers.delete(id),
        requestIdleCallback:fn=>setImmediate(fn),cancelIdleCallback:clearImmediate};
    return {runtime:installMvuPreload({globals,context:{}}),timers,
        fire(delay){const entry=[...timers].find(([,timer])=>timer.delay===delay);assert.ok(entry,`timer ${delay}`);timers.delete(entry[0]);entry[1].fn();}};
}

test('transient failures retry with bounded backoff while successful sources stay cached', async()=>{
    const calls=new Map();const fixture=retryFixture(async input=>{calls.set(input,(calls.get(input)||0)+1);return new Response('ok',{status:input===url?503:200});});
    const {runtime,timers}=fixture;
    try {
        await runtime.scan();assert.equal(runtime.snapshot().failed,1);
        for(const delay of [30000,120000,300000]) {fixture.fire(delay);await runtime.scan();}
        const item=runtime.snapshot().resources.find(item=>item.url===url);
        assert.equal(item.attempts,4);assert.equal(item.autoRetries,3);assert.equal(item.nextRetryAt,null);assert.equal(item.canRetry,true);
        assert.equal(calls.get(url),4);assert.equal([...calls.values()].filter(count=>count===1).length,8);assert.equal(timers.size,0);
    } finally {runtime.dispose();}
});

test('manual retry is immediate, deduplicated, cancels backoff and clears prior failure on success',async()=>{
    let failed=true;const {runtime,timers}=retryFixture(async input=>new Response('ok',{status:input===url&&failed?503:200}));
    try {await runtime.scan();failed=false;assert.equal(runtime.retry(url),true);assert.equal(runtime.retry(url),false);assert.equal(runtime.retry(url.replace('@master','@unknown')),false);
        await runtime.scan();const state=runtime.snapshot(),item=state.resources.find(item=>item.url===url);
        assert.equal(state.failed,0);assert.equal(state.completed,9);assert.equal(item.error,'');assert.equal(item.attempts,2);assert.equal(item.canRetry,false);assert.equal(timers.size,0);
    } finally {runtime.dispose();}
});

test('stable failures require manual retry and disposal clears all scheduled retries',async()=>{
    const {runtime,timers}=retryFixture(async input=>new Response('',{status:input===url?404:503}));
    await runtime.scan();const item=runtime.snapshot().resources.find(item=>item.url===url);
    assert.equal(item.nextRetryAt,null);assert.equal(item.canRetry,true);assert.equal(timers.size,8);
    runtime.dispose();assert.equal(timers.size,0);assert.equal(runtime.retry(url),false);
});

test('retry bytes remain charged and exhausting the page budget removes earlier backoff plans',async()=>{
    const timers=new Map(); let calls=0;
    const globals={fetch:()=>assert.fail(),setTimeout:(fn,delay)=>{timers.set(fn,{fn,delay});return fn;},clearTimeout:id=>timers.delete(id),requestIdleCallback:fn=>setImmediate(fn),cancelIdleCallback:clearImmediate,
        __tavernSprintAssetCache:{warmMvu:async()=>{calls++;throw Object.assign(new Error('network'),{code:'MVU_NETWORK',receivedBytes:8*1024*1024});}}};
    const next=installMvuPreload({globals,context:{}});
    try {await next.scan();assert.equal(calls,2);assert.equal(timers.size,0);assert.equal(next.snapshot().resources[0].nextRetryAt,null);assert.equal(next.retry(next.snapshot().resources[0].url),false);assert.equal(next.snapshot().resources[0].retryBlockedReason,'page-byte-budget');}
    finally {next.dispose();}
});

test('unknown worker budget stays blocked across later scans and manual retries',async()=>{
    let calls=0,content='';const globals={fetch:()=>assert.fail(),setTimeout,clearTimeout,requestIdleCallback:fn=>setImmediate(fn),cancelIdleCallback:clearImmediate,
        TavernHelper:{getScriptTrees:()=>[script(content)]},__tavernSprintAssetCache:{warmMvu:async()=>{calls++;throw Object.assign(new Error('unknown'),{code:'ASSET_CACHE_TIMEOUT'});}}};
    const runtime=installMvuPreload({globals,context:{}});
    try {await runtime.scan();const failed=runtime.snapshot().resources.find(item=>item.status==='failed');assert.equal(runtime.retry(failed.url),false);assert.equal(failed.retryBlockedReason,'budget-unknown');content=`import '${url.replace('@master','@new')}'`;await runtime.scan();assert.equal(calls,1);}
    finally {runtime.dispose();}
});

test('synchronous status subscribers cannot start concurrent drains',async()=>{
    let runtime,active=0,peak=0,calls=0;
    const globals={setTimeout,clearTimeout,requestIdleCallback:fn=>setImmediate(fn),cancelIdleCallback:clearImmediate,
        CustomEvent:class{},dispatchEvent(){void runtime?.scan();},fetch:async()=>{active++;calls++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));active--;return new Response('ok');}};
    runtime=installMvuPreload({globals,context:{}});
    try {await runtime.scan();assert.equal(calls,9);assert.equal(peak,1);}
    finally {runtime.dispose();}
});

test('manual attempts preserve cumulative failed bytes while resetting per-attempt bytes',async()=>{
    const budgets=[];let failed=true;
    const globals={fetch:()=>assert.fail(),setTimeout,clearTimeout,requestIdleCallback:fn=>setImmediate(fn),cancelIdleCallback:clearImmediate,
        __tavernSprintAssetCache:{warmMvu:async(input,{byteBudget})=>{
            if(input===url){budgets.push(byteBudget);if(failed)throw Object.assign(new Error('storage'),{receivedBytes:2*1024*1024});return {stored:true,bytes:1024,receivedBytes:1024};}
            return {stored:true,bytes:1,receivedBytes:0,cacheHit:true};
        }}};
    const runtime=installMvuPreload({globals,context:{}});
    try {await runtime.scan();assert.equal(runtime.retry(url),true);await runtime.scan();failed=false;assert.equal(runtime.retry(url),true);await runtime.scan();
        assert.deepEqual(budgets,[16*1024*1024,14*1024*1024,12*1024*1024]);const state=runtime.snapshot();assert.equal(state.receivedBytes,4*1024*1024+1024);assert.equal(state.resources.find(item=>item.url===url).bytes,1024);assert.equal(state.failed,0);}
    finally {runtime.dispose();}
});
