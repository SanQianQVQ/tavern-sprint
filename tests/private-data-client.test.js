import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { installPrivateDataCache } from '../frontend/private-data.js';
import { createCacheManager } from '../frontend/cache-manager.js';
import { createPrivateStore } from '../frontend/private-store.js';
import { createPrivateDataService, privateDataScope } from '../server/private-data.js';
import { installPrivateDataPatch } from '../server/private-data-patch.js';
import { EntityCatalogRegistry } from '../server/entity-catalog.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function environment(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'private-client-'));
    const user = { profile: { handle: 'alice', created: 1 }, directories: { root, worlds: path.join(root, 'worlds'), openAI_Settings: path.join(root, 'OpenAI Settings') } };
    await fs.mkdir(user.directories.worlds); await fs.mkdir(user.directories.openAI_Settings);
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'private-client-index-'));
    const registry = new EntityCatalogRegistry({ cacheRoot });
    const service = createPrivateDataService({ worldId: name => `${name}.json`, entityCatalog: (u, c) => registry.forUser(u, c) });
    const scope = await privateDataScope(user), indexedDB = new IDBFactory(), calls = [], notices = [], runtimes = [];
    let before = async () => {}, after = async () => {};
    const fetchImpl = async (input, options = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        const pathname = new URL(url, 'https://tavern.test').pathname;
        const body = options.body ? JSON.parse(options.body) : input instanceof Request ? await input.clone().json() : {};
        calls.push({ pathname, body }); await before(pathname, body, options.signal);
        if (pathname === '/api/plugins/tavern-sprint/config') return Response.json({ privateData: { scope: await privateDataScope(user) } });
        if (pathname === '/api/users/logout' || pathname === '/api/users/login') return Response.json({ ok: true });
        if (pathname === '/api/worldinfo/delete') {
            await fs.rm(path.join(user.directories.worlds, `${body.name}.json`));
            await after(pathname, body); return Response.json({ ok: true });
        }
        if (pathname === '/api/worldinfo/edit' || pathname === '/api/worldinfo/import') {
            await fs.writeFile(path.join(user.directories.worlds, `${body.name}.json`), JSON.stringify(body.data));
            await after(pathname, body); return Response.json({ ok: true });
        }
        const kind = pathname.split('/').at(-1);
        try {
            const result = await service[kind](user, body, { signal: options.signal });
            await after(pathname, body, result); options.signal?.throwIfAborted();
            const headers = { 'X-TavernSprint-Scope': result.scope, 'Content-Type': 'application/json' };
            if (result.revision) headers['X-TavernSprint-Revision'] = result.revision;
            return new Response(result.unchanged ? null : result.text, { status: result.unchanged ? 204 : 200, headers });
        } catch (error) { if (error.name === 'AbortError') throw error; return Response.json({ code: error.code }, { status: error.status || 500 }); }
    };
    function install(extra = {}) {
        const events = new EventTarget();
        const globals = { location: { origin: 'https://tavern.test' }, indexedDB, fetch: fetchImpl,
            addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), ...extra };
        const runtime = installPrivateDataCache({ globals, plan: { providers: { worldCache: 'tavern', presetCache: 'tavern', presetLazy: 'tavern' }, capabilities: { worldCache: { supported: true }, presetCache: { supported: true }, presetLazy: { supported: true } }, privateData: { scope } }, onNotice: message => notices.push(message) });
        runtimes.push(runtime); return { globals, runtime };
    }
    t.after(async () => { await Promise.all(runtimes.map(runtime => runtime.dispose())); await registry.dispose(); await fs.rm(root, { recursive: true, force: true }); await fs.rm(cacheRoot, { recursive: true, force: true }); });
    return { root, user, scope, indexedDB, calls, notices, install, service, before: fn => { before = fn; }, after: fn => { after = fn; }, write: (name, data) => fs.writeFile(path.join(user.directories.worlds, `${name}.json`), JSON.stringify(data)) };
}
const read = (globals, name, signal) => globals.fetch('/api/worldinfo/get', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }), signal });

test('atomic settings saves do not change the account scope when birthtime falls back to ctime', async t => {
    const stat = fs.stat;
    t.mock.method(fs, 'stat', async (file, options) => {
        const result = await stat(file, options);
        if (options?.bigint && result.isDirectory()) result.birthtimeNs = result.ctimeNs;
        return result;
    });
    const env = await environment(t), { globals, runtime } = env.install();
    const management = createCacheManager({ globals });
    t.after(() => management.dispose());
    await env.write('world', { entries: { value: 'current lore' } });
    await fs.writeFile(path.join(env.user.directories.openAI_Settings, 'default.json'), '{"prompt":"current preset"}');
    const readPreset = () => globals.fetch('/api/plugins/tavern-sprint/catalog/entities/openai/get', {
        method: 'POST', body: JSON.stringify({ id: 'default.json' }),
    });
    assert.equal((await (await readPreset()).json()).body, '{"prompt":"current preset"}');
    await runtime.stats();

    const settings = path.join(env.root, 'settings.json');
    await fs.writeFile(`${settings}.tmp`, '{}');
    await fs.rename(`${settings}.tmp`, settings);

    assert.deepEqual((await management.list({ categoryId: 'worlds' })).items, []);
    const world = await (await read(globals, 'world')).json();
    assert.equal(world.entries.value, 'current lore');
    await runtime.stats();
    assert.deepEqual((await management.list({ categoryId: 'worlds' })).items.map(item => item.label), ['world']);
    const cache = new Map([['world', world]]);
    await runtime.beforeWorldPhase(cache, {});
    assert.equal(cache.get('world'), world);
    assert.equal((await (await readPreset()).json()).body, '{"prompt":"current preset"}');
    assert.equal(runtime.snapshot().persistentHits, 1);
});

test('8 MiB world refresh hits persistent storage with a bodyless revision response and detects external changes', async t => {
    const env = await environment(t), content = 'large world '.repeat(720000);
    await env.write('large', { entries: { 0: { content } } });
    let { globals, runtime } = env.install();
    assert.equal((await (await read(globals, 'large')).json()).entries[0].content, content);
    assert.equal((await runtime.stats()).entries, 1); await runtime.dispose();
    ({ globals, runtime } = env.install());
    assert.equal((await (await read(globals, 'large')).json()).entries[0].content, content);
    assert.ok(env.calls.at(-1).body.cachedRevision); assert.equal(runtime.snapshot().persistentHits, 1); assert.equal(runtime.snapshot().downloadedBodies, 0);
    const nativeCache = new Map([['large', { entries: { 0: { content } } }]]);
    await runtime.beforeWorldPhase(nativeCache, {}); assert.equal(nativeCache.size, 1);
    await env.write('large', { entries: { 0: { content: 'changed outside this page' } } });
    await runtime.beforeWorldPhase(nativeCache, {}); assert.equal(nativeCache.size, 0);
    assert.equal((await (await read(globals, 'large')).json()).entries[0].content, 'changed outside this page');
});

test('generation batches version checks once, preserves pending drafts, and does not transfer bodies', async t => {
    const env = await environment(t), { globals, runtime } = env.install();
    const cache = new Map();
    for (const name of ['a', 'b', 'c']) { await env.write(name, { entries: { name } }); cache.set(name, await (await read(globals, name)).json()); }
    const before = env.calls.length;
    await Promise.all([runtime.beforeWorldPhase(cache, {}), runtime.beforeWorldPhase(cache, {})]);
    assert.equal(env.calls.length - before, 1); assert.deepEqual(env.calls.at(-1).body.names, ['a', 'b', 'c']);
    runtime.markWorldDraft('b'); cache.set('b', { entries: { draft: true } });
    await env.write('b', { entries: { elsewhere: true } });
    await runtime.beforeWorldPhase(cache, {});
    assert.equal(cache.get('b').entries.draft, true); assert.deepEqual(env.calls.at(-1).body.names, ['a', 'c']);
    assert.equal(runtime.snapshot().downloadedBodies, 3);
});

test('a read cannot overtake Request-body decoding or the actual save response', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { value: 'old' } });
    await read(globals, 'a'); await runtime.stats();
    let releaseBody, releaseSave;
    const payload = JSON.stringify({ name: 'a', data: { entries: { value: 'new' } } });
    const stream = new ReadableStream({ start(controller) { releaseBody = () => { controller.enqueue(new TextEncoder().encode(payload)); controller.close(); }; } });
    env.after(async pathname => { if (pathname === '/api/worldinfo/edit') await new Promise(resolve => { releaseSave = resolve; }); });
    const saving = globals.fetch(new Request('https://tavern.test/api/worldinfo/edit', { method: 'POST', body: stream, duplex: 'half' }));
    const reading = read(globals, 'a'); const before = env.calls.length;
    await tick(); assert.equal(env.calls.length, before); releaseBody();
    while (!releaseSave) await tick();
    assert.equal(env.calls.filter(call => call.pathname.endsWith('/world')).length, 1);
    releaseSave(); await saving;
    assert.equal((await (await reading).json()).entries.value, 'new');
});

test('a newer draft survives an older save acknowledgement and stale in-flight reads are retried', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { value: 'old' } });
    let releaseRead;
    env.after(async pathname => { if (pathname.endsWith('/world') && !releaseRead) await new Promise(resolve => { releaseRead = resolve; }); });
    const reading = read(globals, 'a'); while (!releaseRead) await tick();
    runtime.markWorldDraft('a');
    let releaseSave;
    env.after(async pathname => { if (pathname === '/api/worldinfo/edit') await new Promise(resolve => { releaseSave = resolve; }); });
    const saving = globals.fetch('/api/worldinfo/edit', { method: 'POST', body: JSON.stringify({ name: 'a', data: { entries: { value: 'saved' } } }) });
    while (!releaseSave) await tick(); runtime.markWorldDraft('a'); releaseSave(); await saving;
    assert.equal(runtime.hasWorldDraft('a'), true);
    releaseRead(); assert.equal((await (await reading).json()).entries.value, 'saved');
});

test('persistent preset bodies use revision checks and retain the original entity response contract', async t => {
    const env = await environment(t); await fs.writeFile(path.join(env.user.directories.openAI_Settings, 'preset.json'), '{"prompt":"preset"}');
    let { globals, runtime } = env.install();
    const get = () => globals.fetch('/api/plugins/tavern-sprint/catalog/entities/openai/get', { method: 'POST', body: JSON.stringify({ id: 'preset.json' }) });
    const first = await (await get()).json(); assert.equal(first.body, '{"prompt":"preset"}'); await runtime.stats(); await runtime.dispose();
    ({ globals, runtime } = env.install());
    assert.deepEqual(await (await get()).json(), first); assert.equal(runtime.snapshot().persistentHits, 1);
    await fs.writeFile(path.join(env.user.directories.openAI_Settings, 'preset.json'), '{"prompt":"new"}');
    assert.equal((await (await get()).json()).body, '{"prompt":"new"}');
});

test('independent cancellations share one transfer and the last abort cancels the real request', async t => {
    const env = await environment(t), { globals } = env.install(); await env.write('a', { entries: {} });
    let networkSignal, release;
    env.before(async (pathname, _body, signal) => { if (pathname.endsWith('/world')) { networkSignal = signal; await new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }); } });
    const a = new AbortController(), b = new AbortController();
    const first = read(globals, 'a', a.signal), second = read(globals, 'a', b.signal);
    while (!release) await tick();
    const rejectedA = assert.rejects(first, error => error.name === 'AbortError'); a.abort(); await rejectedA; assert.equal(networkSignal.aborted, false);
    const rejectedB = assert.rejects(second, error => error.name === 'AbortError'); b.abort(); await rejectedB; assert.equal(networkSignal.aborted, true);
    assert.equal(env.calls.length, 1);
});

test('logout purges only the active account and identity-mismatched responses never reveal local data', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { secret: 'alice' } });
    await read(globals, 'a'); await runtime.stats();
    const other = createPrivateStore({ indexedDB: env.indexedDB });
    await other.put('bob-scope', 'world:b', { text: 'bob', revision: '1' });
    await globals.fetch('/api/users/logout', { method: 'POST', body: '{}' });
    await runtime.dispose();
    assert.equal(runtime.snapshot().active, false); assert.equal((await other.stats(env.scope)).entries, 0);
    assert.equal((await other.get('bob-scope', 'world:b')).text, 'bob'); await other.close();
    const next = env.install(); env.user.profile = { handle: 'bob', created: 2 };
    await assert.rejects(read(next.globals, 'a'), error => error.status === 409 && error.code === 'PRIVATE_CACHE_IDENTITY_CHANGED');
});

test('successful writes invalidate other tabs before generation while unsaved drafts stay local', async t => {
    const env = await environment(t), channels = new Set();
    class Channel extends EventTarget {
        constructor() { super(); channels.add(this); }
        postMessage(data) { for (const peer of channels) if (peer !== this) peer.dispatchEvent(new MessageEvent('message', { data })); }
        close() { channels.delete(this); }
    }
    const a = env.install({ BroadcastChannel: Channel }), b = env.install({ BroadcastChannel: Channel });
    await env.write('world', { entries: { value: 'initial' } });
    await env.write('untouched', { entries: { value: 'retained' } });
    const cache = new Map([['world', await (await read(b.globals, 'world')).json()], ['untouched', await (await read(b.globals, 'untouched')).json()]]);
    await b.runtime.beforeWorldPhase(cache, {});
    await a.globals.fetch('/api/worldinfo/edit', { method: 'POST', body: JSON.stringify({ name: 'world', data: { entries: { value: 'other tab' } } }) });
    assert.equal(cache.has('world'), false);
    assert.equal(cache.get('untouched').entries.value, 'retained');
    const hits = b.runtime.snapshot().persistentHits; await read(b.globals, 'untouched'); assert.equal(b.runtime.snapshot().persistentHits, hits + 1);
    assert.equal((await (await read(b.globals, 'world')).json()).entries.value, 'other tab');
    b.runtime.markWorldDraft('world'); cache.set('world', { entries: { value: 'local draft' } });
    await a.globals.fetch('/api/worldinfo/edit', { method: 'POST', body: JSON.stringify({ name: 'world', data: { entries: { value: 'second edit' } } }) });
    assert.equal(cache.get('world').entries.value, 'local draft');
    await a.globals.fetch('/api/users/logout', { method: 'POST', body: '{}' });
    await b.runtime.dispose();
    assert.equal(cache.size, 0); assert.equal(b.runtime.snapshot().active, false);
});

test('storage failure preserves network reads and does not skip logout purging', async t => {
    const env = await environment(t); await env.write('world', { entries: { value: 'fresh' } });
    let cleared = 0;
    const store = { inspect: async () => { throw new Error('QuotaExceededError'); }, put: async () => {}, clear: async () => { cleared++; }, close: async () => {} };
    const globals = { location: { origin: 'https://tavern.test' }, fetch: env.install().globals.fetch };
    const runtime = installPrivateDataCache({ globals, store, plan: { providers: { worldCache: 'tavern' }, capabilities: { worldCache: { supported: true } }, privateData: { scope: env.scope } }, onNotice: message => env.notices.push(message) });
    t.after(() => runtime.dispose());
    assert.equal((await (await read(globals, 'world')).json()).entries.value, 'fresh');
    assert.equal(runtime.snapshot().storageError, 'QuotaExceededError');
    assert.equal(env.notices.length, 1);
    await globals.fetch('/api/users/logout', { method: 'POST', body: '{}' });
    await runtime.dispose();
    assert.equal(cleared, 1);
});


test('only WORLD_CHANGED retries; persistent failures reject actual native loadWorldInfo instead of omitting lore', async t => {
    const env = await environment(t), { globals } = env.install(); await env.write('world', { entries: { value: 'fresh' } });
    const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/private-world-native.json.gz', import.meta.url))))['public/scripts/world-info.js'];
    const start = native.indexOf('export async function loadWorldInfo(');
    const source = native.slice(start, native.indexOf('\n}', start) + 2).replace('export ', '');
    const load = new Function('worldInfoCache', 'getRequestHeaders', 'fetch', `${source};return loadWorldInfo;`)(new Map(), () => ({}), globals.fetch);
    const original = env.service.world; let attempts = 0;
    env.service.world = async (...args) => { if (++attempts < 3) throw Object.assign(new Error('changed'), { status: 409, code: 'WORLD_CHANGED' }); return original(...args); };
    assert.equal((await load('world')).entries.value, 'fresh'); assert.equal(attempts, 3);
    for (const [code, status, expected] of [['WORLD_CHANGED', 409, 3], ['PRIVATE_CACHE_IDENTITY_CHANGED', 409, 1], ['WORLD_QUEUE_FULL', 429, 1], ['PRIVATE_CACHE_FAILED', 500, 1]]) {
        attempts = 0; env.service.world = async () => { attempts++; throw Object.assign(new Error(code), { status, code }); };
        await assert.rejects(load('another'), error => error.code === code && error.status === status);
        assert.equal(attempts, expected);
    }
});


test('actual prompt/check/sorted/chat/load chain rejects private failures while preserving unrelated native fallback', async t => {
    const env = await environment(t), { globals } = env.install();
    const fixture = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/private-world-native.json.gz', import.meta.url))));
    const target = path.join(env.root, 'public/scripts/world-info.js');
    await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, fixture['public/scripts/world-info.js']);
    assert.equal((await installPrivateDataPatch(env.root)).supported, true);
    const native = await fs.readFile(target, 'utf8');
    const extract = name => { const start = native.indexOf(`async function ${name}(`); return native.slice(start, native.indexOf('\n}', start) + 2); };
    const source = ['loadWorldInfo', 'getChatLore', 'getSortedEntries', 'checkWorldInfo', 'getWorldInfoPrompt'].map(extract).join('\n');
    const api = new Function('fetch', `const worldInfoCache=new Map(),getRequestHeaders=()=>({}),chat_metadata={world:'world'},METADATA_KEY='world',selected_world_info=[];
        const getGlobalLore=async()=>[],getCharacterLore=async()=>[],getPersonaLore=async()=>[],getContext=()=>({extensionPrompts:{}});
        class WorldInfoBuffer{}; class WorldInfoTimedEffects{checkTimedEffects(){}};
        const scan_state={INITIAL:1},world_info_budget=25,world_info_budget_cap=0,defaultGlobalScanData={};
        const console={debug(){},error(){}};
        ${source};return {getWorldInfoPrompt,getSortedEntries};`)(globals.fetch);
    for (const [code, status, expected] of [['WORLD_CHANGED',409,3], ['WORLD_QUEUE_FULL',429,1], ['PRIVATE_CACHE_IDENTITY_CHANGED',409,1]]) {
        let attempts=0;env.service.world=async()=>{attempts++;throw Object.assign(new Error(code),{status,code});};
        await assert.rejects(api.getWorldInfoPrompt([],2048,true,{trigger:'normal'}), error=>error.code===code&&error.tavernSprintWorldReadFailure===true);
        assert.equal(attempts,expected);
    }
    // Unrelated native errors retain the original empty-list contract.
    const sorted = new Function('getGlobalLore', `const getCharacterLore=async()=>[],getChatLore=async()=>[],getPersonaLore=async()=>[],console={error(){}};${extract('getSortedEntries')};return getSortedEntries;`)(async()=>{throw new Error('native extension error');});
    assert.deepEqual(await sorted(),[]);
});


test('successful logout returns despite a hanging older save, and the late save cannot reanimate storage', async t => {
    const env=await environment(t), {globals,runtime}=env.install(); await env.write('world',{entries:{}});
    await read(globals,'world'); await runtime.stats();
    let finishSave;env.after(async pathname=>{if(pathname==='/api/worldinfo/edit')await new Promise(resolve=>{finishSave=resolve;});});
    const saving=globals.fetch('/api/worldinfo/edit',{method:'POST',body:JSON.stringify({name:'world',data:{entries:{new:true}}})});
    while(!finishSave)await tick();
    const response=await globals.fetch('/api/users/logout',{method:'POST',body:'{}'});
    assert.equal(response.status,200);assert.equal(runtime.snapshot().active,false);
    await runtime.dispose();finishSave();await saving;
    const store=createPrivateStore({indexedDB:env.indexedDB});assert.equal((await store.stats(env.scope)).entries,0);await store.close();
});

test('preset persistence is unavailable without the corresponding supported lazy provider',()=>{
    for(const presetLazy of ['native','tavern']) {
        const runtime=installPrivateDataCache({globals:{},plan:{providers:{presetCache:'tavern',presetLazy},capabilities:{presetCache:{supported:true},presetLazy:{supported:false}},privateData:{scope:'a'}}});
        assert.equal(runtime,null);
    }
});

test('management removal prevents an in-flight private response from repopulating storage without failing its consumer', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { value: 'valid' } });
    let release, entered; const paused = new Promise(resolve => { entered = resolve; });
    env.after(async pathname => { if (pathname.endsWith('/world')) { entered(); await new Promise(resolve => { release = resolve; }); } });
    const readJob = read(globals, 'a'); await paused;
    const management = createPrivateStore({ indexedDB: env.indexedDB });
    await management.remove(env.scope, 'world:a'); release();
    assert.equal((await (await readJob).json()).entries.value, 'valid'); await tick();
    assert.equal((await management.stats(env.scope)).entries, 0); await management.close();
    assert.equal(typeof runtime.refreshItem, 'function');
});

test('manual refresh verifies and writes new private bytes but leaves unsaved world objects untouched', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { value: 'old' } });
    await read(globals, 'a');
    const cache = new Map([['a', { entries: { value: 'draft' } }]]); await runtime.beforeWorldPhase(cache, {}); runtime.markWorldDraft('a');
    await env.write('a', { entries: { value: 'new' } });
    assert.equal(typeof runtime.refreshItem, 'function');
    const result = await runtime.refreshItem(JSON.stringify(['world', 'a']), { 'Content-Type': 'application/json' });
    assert.equal(result.updatedEntries, 1); assert.equal(cache.get('a').entries.value, 'draft');
    const management = createPrivateStore({ indexedDB: env.indexedDB });
    assert.equal(JSON.parse((await management.get(env.scope, 'world:a')).text).entries.value, 'new'); await management.close();
});

test('management refresh invalidates a resident world even when filesystem metadata has not changed', async t => {
    const env = await environment(t), { globals, runtime } = env.install(); await env.write('a', { entries: { value: 'old' } });
    // An in-place, same-size write can share a filesystem timestamp with the original.
    env.after((pathname, body, result) => {
        if (pathname.endsWith('/world') && result.revision) {
            result.revision = 'same-stamp';
            result.unchanged = body.cachedRevision === result.revision;
        }
        if (pathname.endsWith('/versions')) result.text = JSON.stringify({ versions: body.names.map(name => ({ name, revision: 'same-stamp' })) });
    });
    const cache = new Map([['a', await (await read(globals, 'a')).json()]]); await runtime.beforeWorldPhase(cache, {});
    assert.equal(cache.get('a').entries.value, 'old');
    await env.write('a', { entries: { value: 'new' } });
    const refresh = await runtime.refreshItem(JSON.stringify(['world', 'a']), { 'Content-Type': 'application/json' });
    assert.equal(refresh.updatedEntries, 1);
    assert.equal(cache.get('a').entries.value, 'old');
    await runtime.beforeWorldPhase(cache, {}); assert.equal(cache.has('a'), false);
    assert.equal((await (await read(globals, 'a')).json()).entries.value, 'new');
});

test('editing one world preserves another world body, revision, TTL timestamp and persistent hit', async t => {
    const env = await environment(t), { globals, runtime } = env.install();
    await env.write('a', { entries: { value: 'old' } }); await env.write('b', { entries: { value: 'unchanged' } });
    await read(globals, 'a'); await read(globals, 'b');
    const store = createPrivateStore({ indexedDB: env.indexedDB }); t.after(() => store.close());
    await store.setPolicy(env.scope, { level: 'category', id: 'worlds' }, { ttlMs: 2592000000 });
    const previous = await store.get(env.scope, 'world:b'), item = (await store.list(env.scope, { categoryId: 'worlds' })).items.find(item => item.label === 'b');
    await globals.fetch('/api/worldinfo/edit', { method: 'POST', body: JSON.stringify({ name: 'a', data: { entries: { value: 'new' } } }) });
    assert.deepEqual(await store.get(env.scope, 'world:b'), previous);
    assert.equal((await store.list(env.scope, { categoryId: 'worlds' })).items.find(item => item.label === 'b').storedAt, item.storedAt);
    const before = runtime.snapshot(); await read(globals, 'b');
    assert.equal(runtime.snapshot().downloadedBodies, before.downloadedBodies);
    assert.equal(runtime.snapshot().persistentHits, before.persistentHits + 1);
    assert.equal((await (await read(globals, 'a')).json()).entries.value, 'new');
});


test('named deletion invalidates one world, while an import invalidates every cached world', async t => {
    const env = await environment(t), { globals } = env.install();
    await env.write('a', { entries: { value: 'a' } }); await env.write('b', { entries: { value: 'b' } });
    await read(globals, 'a'); await read(globals, 'b');
    const store = createPrivateStore({ indexedDB: env.indexedDB }); t.after(() => store.close());
    const kept = await store.get(env.scope, 'world:b');
    await globals.fetch('/api/worldinfo/delete', { method: 'POST', body: JSON.stringify({ name: 'a' }) });
    assert.equal(await store.get(env.scope, 'world:a'), null); assert.deepEqual(await store.get(env.scope, 'world:b'), kept);
    await globals.fetch('/api/worldinfo/import', { method: 'POST', body: JSON.stringify({ name: 'a', data: { entries: { value: 'imported' } } }) });
    assert.equal(await store.get(env.scope, 'world:b'), null);
    assert.equal((await (await read(globals, 'a')).json()).entries.value, 'imported');
});

test('extension saved-world snapshot validates persistent data but never assigns a new revision to the old native resident', async t => {
    const env = await environment(t);
    const {globals,runtime} = env.install({
        __tavernSprintConsent:{}, __tavernSprintConsentAccepted:true,
        [Symbol.for('tavern-sprint.runtime')]:{configurationSignal:new AbortController().signal},
        SillyTavern:{getContext:()=>({getRequestHeaders:()=>({'Content-Type':'application/json'})})},
    });
    const {installExtensionApi} = await import('../frontend/consent.js');
    const api = installExtensionApi(globals);
    await env.write('Book', {entries:{value:'A'}});
    const cache = new Map([['Book', await (await read(globals,'Book')).json()]]);
    await runtime.beforeWorldPhase(cache,{});
    await env.write('Book', {entries:{value:'B on disk'}});
    assert.equal((await api.readWorldBook('Book')).entries.value, 'B on disk');
    assert.equal((await api.readWorldBook('Book')).entries.value, 'B on disk');
    assert.ok(env.calls.at(-1).body.cachedRevision);
    assert.equal(cache.get('Book').entries.value, 'A');
    await runtime.beforeWorldPhase(cache,{});
    assert.equal(cache.has('Book'), false);
    assert.equal((await (await read(globals,'Book')).json()).entries.value,'B on disk');
});

test('existing cross-tab private cache identity notice prevents a stale in-memory preset snapshot before first read', async t => {
    const env = await environment(t);
    let notify;
    class Channel { addEventListener(_type,handler){notify=handler;} close(){} }
    const {globals} = env.install({BroadcastChannel:Channel, __tavernSprintConsent:{}, __tavernSprintConsentAccepted:true,
        [Symbol.for('tavern-sprint.runtime')]:{configurationSignal:new AbortController().signal},
        SillyTavern:{getContext:()=>({getPresetManager:()=>({getCompletionPresetByName:()=>({old:true})})})}});
    const {installExtensionApi}=await import('../frontend/consent.js');
    const api=installExtensionApi(globals);
    notify({data:{type:'identity-change'}});
    await assert.rejects(api.readPreset('openai','old'),{code:'UNSUPPORTED'});
});

test('server-confirmed identity change retires old public reads and task handles without a broadcast', async t => {
    const {installExtensionApi} = await import('../frontend/consent.js');
    const {createExtensionInitApi} = await import('../frontend/extension-init-tasks.js');
    const identity = error => error.code === 'PRIVATE_CACHE_IDENTITY_CHANGED' && error.status === 409 && /用户身份已变化/.test(error.message);
    for (const source of ['world','entity','versions']) await t.test(source,async t => {
        const env = await environment(t);
        const headers = () => ({'Content-Type':'application/json'});
        const {globals,runtime} = env.install({__tavernSprintConsent:{},__tavernSprintConsentAccepted:true,
            SillyTavern:{getContext:()=>({getRequestHeaders:headers,getPresetManager:()=>({getCompletionPresetByName:()=>({name:'resident preset'})})})},
            quickReplyApi:{loadSet(){}},__tavernSprintQuickReplies:{readNamedSnapshot:()=>({name:'resident QR'})},
            [Symbol.for('tavern-sprint.runtime')]:{configurationSignal:new AbortController().signal},
            [Symbol.for('tavern-sprint.extension-status')]:()=>({state:'active'}),
        });
        globals.tavernSprintInit = createExtensionInitApi({planPromise:{providers:{extensionInitTasks:'tavern'},capabilities:{extensionInitTasks:{supported:true}}}});
        const api = installExtensionApi(globals);
        assert.equal((await api.readPreset('openai','P')).name,'resident preset');
        assert.equal((await api.readQuickReplySet('Q')).name,'resident QR');
        const task = api.registerPanel({id:'old',mount:()=>assert.fail('old panel mounted')});
        await env.write('in-flight',{entries:{private:'old account'}});
        let ready, release;
        const started = new Promise(resolve=>{ready=resolve;});
        const paused = new Promise(resolve=>{release=resolve;});
        env.after(async (path,body)=>{if(path.endsWith('/world') && body.name==='in-flight'){ready();await paused;}});
        const pending = api.readWorldBook('in-flight'); const rejected = assert.rejects(pending);
        await started;
        env.user.profile = {handle:'bob',created:2};
        try {
            if (source === 'world') await assert.rejects(api.readWorldBook('trigger'),identity);
            if (source === 'entity') {
                const response = await globals.fetch('/api/plugins/tavern-sprint/catalog/entities/openai/get',{method:'POST',headers:headers(),body:'{"id":"P.json"}'});
                assert.equal(response.status,409); assert.equal((await response.json()).code,'PRIVATE_CACHE_IDENTITY_CHANGED');
            }
            if (source === 'versions') await assert.rejects(runtime.beforeWorldPhase(new Map([['book',{}]]),headers()), error=>error.code==='PRIVATE_CACHE_IDENTITY_CHANGED' && error.status===409);
        } finally { release(); }
        await rejected;
        await assert.rejects(api.readPreset('openai','P'),{code:'UNSUPPORTED'});
        await assert.rejects(api.readQuickReplySet('Q'),{code:'UNSUPPORTED'});
        assert.equal((await api.getStatus('worldCache')).state,'unknown');
        await assert.rejects(task.open(),{name:'AbortError'});
    });
});
