import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransport } from '../frontend/transport.js';

const origin = 'https://tavern.test';
const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'local' }, body: JSON.stringify(body) });
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const flush = () => new Promise(resolve => setImmediate(resolve));
function harness(enabled) {
    const calls=[];
    const transport=createTransport({origin, enabled, fetch(input, init) { const wait=deferred(); calls.push({input,init,...wait}); return wait.promise; }});
    return { ...transport, calls };
}

test('worldbook concurrent reads share one request and independently consumable responses only while pending', async () => {
    const t=harness({readCoalescing:true});
    const a=t.fetch('/api/worldinfo/get',post({name:'book'}));
    const b=t.fetch('/api/worldinfo/get',post({name:'book'}));
    assert.equal(t.calls.length,1);
    t.calls[0].resolve(Response.json({entries:{one:1}}));
    const [ar,br]=await Promise.all([a,b]);
    assert.notEqual(ar,br);
    assert.deepEqual(await ar.json(),await br.json());
    const c=t.fetch('/api/worldinfo/get',post({name:'book'}));
    assert.equal(t.calls.length,2);
    t.calls[1].resolve(Response.json({entries:{two:2}})); await c;
    await t.dispose();
});

test('worldbook writes invalidate sharing and abortable or foreign requests stay independent', async () => {
    const t=harness({readCoalescing:true});
    const reqs=[t.fetch('/api/worldinfo/get',post({name:'book'})), t.fetch('/api/worldinfo/edit',post({name:'book',data:{}})), t.fetch('/api/worldinfo/get',post({name:'book'}))];
    const c=new AbortController();
    reqs.push(t.fetch('/api/worldinfo/get',{...post({name:'book'}),signal:c.signal}));
    reqs.push(t.fetch('https://other.test/api/worldinfo/get',post({name:'book'})));
    reqs.push(t.fetch('/api/worldinfo/get?other=1',post({name:'book'})));
    assert.equal(t.calls.length,6);
    t.calls.forEach(x=>x.resolve(Response.json({}))); await Promise.all(reqs); await t.dispose();
});

test('save queue preserves snapshots, real errors, and ordering after failure',async()=>{
    const t=harness({saveQueue:true});
    const a=t.fetch('/api/settings/save',post({v:1}));
    const b=t.fetch('/api/settings/save',post({v:2}));
    const c=t.fetch('/api/settings/save',post({v:3}));
    assert.equal(t.calls.length,1);
    assert.deepEqual(await t.calls[0].input.clone().json(),{v:1});
    t.calls[0].resolve(new Response('failure',{status:500}));
    assert.equal((await a).status,500); await flush();
    assert.equal(t.calls.length,2);
    const rejected=assert.rejects(b,/offline/); t.calls[1].reject(new Error('offline')); await rejected; await flush();
    assert.equal(t.calls.length,3); assert.deepEqual(await t.calls[2].input.clone().json(),{v:3});
    t.calls[2].resolve(Response.json({ok:true})); assert.equal((await c).ok,true);
    await t.dispose(); assert.equal(t.snapshot().pendingSaves,0);
});

test('queued cancellation rejects immediately without submitting and disposal drains accepted saves',async()=>{
    const t=harness({saveQueue:true}); const controller=new AbortController();
    const a=t.fetch('/api/settings/save',post({v:1}));
    const b=t.fetch('/api/settings/save',{...post({v:2}),signal:controller.signal});
    const aborted=assert.rejects(b,{name:'AbortError'}); controller.abort(); await aborted;
    const disposed=t.dispose();
    const c=t.fetch('/api/settings/save',post({v:3}));
    assert.equal(t.calls.length,1); t.calls[0].resolve(Response.json({})); await a; await flush();
    assert.equal(t.calls.length,2); assert.deepEqual(await t.calls[1].input.clone().json(),{v:3});
    t.calls[1].resolve(Response.json({})); await c; await disposed;
});

test('background folders overlap the list request and are consumed once',async()=>{
    const t=harness({parallelBackgrounds:true});
    const a=t.fetch('/api/backgrounds/all',post({}));
    assert.equal(t.calls.length,2);
    assert.deepEqual(t.calls.map(x=>[x.input,JSON.parse(x.init.body)]),[
        ['/api/backgrounds/all',{}],['/api/backgrounds/folders',{}],
    ]);
    t.calls[1].resolve(Response.json({folders:[]}));
    t.calls[0].resolve(Response.json({images:[]})); await a;
    assert.deepEqual(await (await t.fetch('/api/backgrounds/folders',post({}))).json(),{folders:[]});
    assert.equal(t.calls.length,2); assert.equal(t.snapshot().prefetchedReads,0); await t.dispose();
});

test('background mutations discard speculative snapshots; unrelated payloads do not start speculation',async()=>{
    const t=harness({parallelBackgrounds:true});
    const a=t.fetch('/api/backgrounds/all',post({}));
    t.calls.slice().forEach(x=>x.resolve(Response.json({}))); await a;
    const mutation=t.fetch('/api/image-metadata/folders/set-thumbnails',post({updates:[]}));
    const fresh=t.fetch('/api/image-metadata/all',post({prefix:'backgrounds/'}));
    const unrelated=t.fetch('/api/backgrounds/all',post({extra:true}));
    assert.equal(t.calls.length,5);
    t.calls.slice(2).forEach(x=>x.resolve(Response.json({}))); await Promise.all([mutation,fresh,unrelated]); await t.dispose();
});

test('in-flight save cancellation does not let later writes overtake the actual submission',async()=>{
    const t=harness({saveQueue:true}); const controller=new AbortController();
    const a=t.fetch('/api/settings/save',{...post({v:1}),signal:controller.signal});
    const rejected=assert.rejects(a,{name:'AbortError'});
    controller.abort(); await rejected;
    assert.equal(t.calls[0].input.signal.aborted,false);
    const b=t.fetch('/api/settings/save',post({v:2}));
    assert.equal(t.calls.length,1);
    t.calls[0].resolve(Response.json({})); await flush();
    assert.equal(t.calls.length,2); t.calls[1].resolve(Response.json({})); await b; await t.dispose();
});

test('identity changes drain accepted saves, reject new snapshots, and preserve the native response',async()=>{
    const t=harness({saveQueue:true});
    const first=t.fetch('/api/settings/save',post({v:1}));
    const second=t.fetch('/api/settings/save',post({v:2}));
    const logout=t.fetch('/api/users/logout',{method:'POST'});
    await assert.rejects(t.fetch('/api/settings/save',post({v:3})),{name:'InvalidStateError'});
    assert.equal(t.calls.length,1);
    t.calls[0].resolve(Response.json({})); await first; await flush();
    assert.match(t.calls[1].input.url,/settings\/save$/);
    t.calls[1].resolve(Response.json({})); await second; await flush();
    assert.equal(t.calls[2].input,'/api/users/logout');
    t.calls[2].resolve(new Response(null,{status:204}));
    assert.equal((await logout).status,204); await t.dispose();
});

test('identity boundary drops old private sharing and speculative reads, including reads started during transition',async()=>{
    const t=harness({readCoalescing:true,parallelBackgrounds:true});
    const old=t.fetch('/api/worldinfo/get',post({name:'book'}));
    const all=t.fetch('/api/backgrounds/all',post({}));
    const logout=t.fetch('/api/users/logout',{method:'POST'});
    assert.equal(t.snapshot().prefetchedReads,0);
    const during=t.fetch('/api/worldinfo/get',post({name:'book'}));
    const again=t.fetch('/api/worldinfo/get',post({name:'book'}));
    await flush();
    assert.equal(t.calls.length,6);
    t.calls.forEach(call=>call.resolve(Response.json({}))); await Promise.all([old,all,logout,during,again]);
    assert.equal(t.snapshot().inflightReads,0); await t.dispose();
});

test('failed identity transition releases the save gate and preserves its failure response',async()=>{
    const t=harness({saveQueue:true});
    const login=t.fetch('/api/users/login',post({handle:'synthetic'})); await flush();
    t.calls[0].resolve(new Response('denied',{status:403}));
    assert.equal((await login).status,403);
    const save=t.fetch('/api/settings/save',post({v:1}));
    assert.equal(t.calls.length,2); t.calls[1].resolve(Response.json({})); await save;
    assert.equal(t.snapshot().identityChanging,false); await t.dispose();
});

test('read-only optimizations do not acquire ownership of native saves during logout',async()=>{
    const t=harness({readCoalescing:true});
    const logout=t.fetch('/api/users/logout',{method:'POST'}); await flush();
    const save=t.fetch('/api/settings/save',post({v:1}));
    assert.equal(t.calls.length,2);
    t.calls.forEach(call=>call.resolve(Response.json({}))); await Promise.all([logout,save]); await t.dispose();
});

test('metadata is read after backgrounds/all generates its fresh index', async () => {
    let metadata = {version:0};
    const generating = deferred();
    const t = createTransport({origin, enabled:{parallelBackgrounds:true}, fetch: async input => {
        if (input === '/api/backgrounds/all') { await generating.promise; metadata = {version:1}; return Response.json({images:[]}); }
        if (input === '/api/backgrounds/folders') return Response.json([]);
        return Response.json(metadata);
    }});
    const all = t.fetch('/api/backgrounds/all',post({}));
    await flush(); generating.resolve(); await all;
    await t.fetch('/api/backgrounds/folders',post({}));
    const actual = await (await t.fetch('/api/image-metadata/all',post({prefix:'backgrounds/'}))).json();
    assert.equal(actual.version,1);
    await t.dispose();
});

test('entity readers are invalidated only after successful identity changes', async () => {
    let status=403, invalidations=0;
    const transport=createTransport({origin,fetch:async()=>new Response(null,{status}),onIdentityChanged:()=>invalidations++});
    assert.equal((await transport.fetch('/api/users/login',post({handle:'test'}))).status,403);
    assert.equal(invalidations,0);
    status=204;
    assert.equal((await transport.fetch('/api/users/logout',{method:'POST'})).status,204);
    assert.equal(invalidations,1);
    await transport.dispose();
});

test('identity observation and read optimizations never parse or stringify unrelated large POST bodies',async()=>{
    const body=JSON.stringify({content:'x'.repeat(8*1024*1024)});
    for(const enabled of [{},{readCoalescing:true,parallelBackgrounds:true}]) {
        const t=harness(enabled),requests=[];
        const parse=JSON.parse,stringify=JSON.stringify;
        let parses=0,serializations=0;
        try {
            JSON.parse=(...args)=>{parses++;return parse(...args);};
            JSON.stringify=(...args)=>{serializations++;return stringify(...args);};
            for(const path of ['/api/chats/save','/api/presets/save','/api/quick-replies/save','/api/worldinfo/edit']) {
                const init={method:'POST',body};
                requests.push(t.fetch(path,init));
                assert.equal(t.calls.at(-1).init,init);
            }
        } finally { JSON.parse=parse;JSON.stringify=stringify; }
        t.calls.forEach(call=>call.resolve(new Response(null,{status:204})));
        await Promise.all(requests);await t.dispose();
        assert.equal(parses,0);assert.equal(serializations,0);
    }
});

test('explicit native save confirmation matches its unique settings request, not earlier saves or events', async () => {
    const transport = harness({});
    assert.equal(typeof transport.confirmSettingsSave, 'function');
    const old = transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'old' } } }));
    let done = false;
    const pending = transport.confirmSettingsSave('current', async () => {
        await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'current' }, unsaved: true } }));
    }).then(() => { done = true; });
    await flush(); transport.calls[0].resolve(Response.json({ result: 'ok' })); await old; await flush();
    assert.equal(done, false);
    transport.calls[1].resolve(Response.json({ result: 'ok' })); await pending;
    assert.equal(done, true);
});
test('native save confirmation recognizes gzip payloads and reports swallowed native failures', async () => {
    for (const compressed of [false, true]) {
        const transport = harness({});
        assert.equal(typeof transport.confirmSettingsSave, 'function');
        const options = post({ extension_settings: { tavernSprint: { saveRequestId: 'gzip-id' } } });
        if (compressed) {
            options.body = await new Response(new Blob([options.body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
            options.headers['Content-Encoding'] = 'gzip';
        }
        const saved = transport.confirmSettingsSave('gzip-id', async () => {
            try { await transport.fetch('/api/settings/save', options); } catch { /* native save catches network failures */ }
        });
        const rejected = assert.rejects(saved, /offline/);
        while (!transport.calls.length) await flush();
        transport.calls[0].reject(new Error('offline')); await rejected;
    }
});
test('native deferral, cached BaiBaoKu response, and HTTP failure cannot report confirmation', async () => {
    const transport = harness({});
    assert.equal(typeof transport.confirmSettingsSave, 'function');
    await assert.rejects(transport.confirmSettingsSave('id', async () => {}), /未发出本次/);
    for (const response of [new Response('', { status: 503 }), Response.json({}, { headers: { 'x-baibaoku-frontend-save-cache': 'hit' } })]) {
        const pending = transport.confirmSettingsSave('id', async () => {
            await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'id' } } }));
        });
        const rejected = assert.rejects(pending, /保存失败|缓存/);
        await flush(); transport.calls.at(-1).resolve(response); await rejected;
    }
});
test('logout cancels native confirmation even when a late fetch ignores cancellation', async () => {
    const transport = harness({});
    assert.equal(typeof transport.confirmSettingsSave, 'function');
    const controller = new AbortController();
    const pending = transport.confirmSettingsSave('id', async () => {
        await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'id' } } }));
    }, controller.signal);
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await flush(); controller.abort(); await rejected;
    transport.calls[0].resolve(Response.json({ result: 'ok' })); await flush();
    await assert.rejects(transport.confirmSettingsSave('next', async () => {}), /未发出本次/);
});

test('cancelled native compression cannot submit its late old-page snapshot', async () => {
    const transport = harness({}); const controller = new AbortController(); const compression = deferred();
    const pending = transport.confirmSettingsSave('old-page', async () => {
        await compression.promise;
        try { await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'old-page' } } })); } catch { /* native catch */ }
    }, controller.signal);
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    controller.abort(); await rejected; compression.resolve(); await flush();
    assert.equal(transport.calls.length, 0);
});

test('confirmation rejects native HTTP 200 disk errors, empty or invalid JSON without consuming caller response', async () => {
    for (const body of ['{"code":"ENOSPC"}', '{}', '', 'not-json']) {
        const response = new Response(body, { status: 200 });
        const transport = createTransport({ origin, fetch: async () => response });
        let nativeUpdated = false;
        await assert.rejects(transport.confirmSettingsSave('current', async () => {
            try {
                await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'current' } } }));
                nativeUpdated = true;
            } catch { /* native save catches the rejected response */ }
        }), /未确认.*保存/);
        assert.equal(nativeUpdated, false);
        assert.equal(response.bodyUsed, false);
    }
    for (const payload of [{ result: 'ok' }, { result: 'ok', skipped: true }]) {
        const response = Response.json(payload);
        const transport = createTransport({ origin, fetch: async () => response });
        await transport.confirmSettingsSave('current', async () => {
            const returned = await transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'current' } } }));
            assert.deepEqual(await returned.json(), payload);
        });
    }
});

test('confirmation preserves FIFO when a gzip request is followed by a plain native save', async () => {
    const calls = [];
    const transport = createTransport({ origin, enabled: { saveQueue: true }, fetch: async request => {
        calls.push(request.headers.get('content-encoding') || 'plain');
        return Response.json({ result: 'ok' });
    } });
    const compressed = post({ extension_settings: { tavernSprint: { saveRequestId: 'first' } } });
    compressed.body = await new Response(new Blob([compressed.body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    compressed.headers['Content-Encoding'] = 'gzip';
    await transport.confirmSettingsSave('first', async () => {
        await Promise.all([
            transport.fetch('/api/settings/save', compressed),
            transport.fetch('/api/settings/save', post({ extension_settings: { tavernSprint: { saveRequestId: 'second' } } })),
        ]);
    });
    assert.deepEqual(calls, ['gzip', 'plain']);
});
