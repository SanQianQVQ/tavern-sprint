import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EntityCatalogRegistry, ENTITY_COLLECTIONS } from '../server/entity-catalog.js';

async function fixture(t, options = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'entity-catalog-'));
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'entity-service-cache-'));
    const user = { directories: { root } };
    for (const item of Object.values(ENTITY_COLLECTIONS)) {
        user.directories[item.directory] = path.join(root, item.directory);
        await fs.mkdir(user.directories[item.directory], { recursive: true });
    }
    const registry = new EntityCatalogRegistry({cacheRoot,...options});
    t.after(async() => {
        await registry.dispose();await fs.rm(root, { recursive: true, force: true });await fs.rm(cacheRoot, { recursive: true, force: true });
    });
    return { root, cacheRoot, user, registry, write: async(collection, id, body) => fs.writeFile(path.join(user.directories[ENTITY_COLLECTIONS[collection].directory], id), typeof body === 'string' ? body : JSON.stringify(body)) };
}
async function ready(catalog, input = {}) {
    for (let i = 0;i < 200;i++) {
        const result = await catalog.query(input);
        if (result.status !== 202) return result;
        await catalog.waitForIdle();
    }
    throw Error('build did not settle');
}

test('native types/order, paginated descriptors and warm restart read no bodies', async t => {
    let reads = 0;
    const f = await fixture(t, { onBodyRead: () => reads++ });
    await f.write('openai', 'z.json', ' {"temperature":0.8} ');
    await f.write('openai', 'a.json', 'null');
    const cat = await f.registry.forUser(f.user, 'openai');
    const first = await ready(cat, { limit: 1 });
    assert.equal(first.status, 200);assert.equal(first.body.total, 2);
    assert.equal(first.body.items[0].name, 'a');assert.equal(reads, 2);
    assert.equal((await cat.get({ id: 'z.json' })).body, ' {"temperature":0.8} ');
    const second = await cat.query({ limit: 1, cursor: first.body.nextCursor });
    assert.equal(second.body.items[0].id, 'z.json');
    await f.registry.dispose();reads = 0;
    const restart = new EntityCatalogRegistry({ cacheRoot:f.cacheRoot, onBodyRead: () => reads++ });t.after(() => restart.dispose());
    const warm = await ready(await restart.forUser(f.user, 'openai'));
    assert.equal(warm.body.total, 2);assert.equal(reads, 0);
    await f.write('instruct', 'a.json', { name: 'Actual name', input_sequence: 'secret' });
    const advanced = await ready(await restart.forUser(f.user, 'instruct'));
    assert.equal(advanced.body.items[0].name, 'Actual name');
    assert.ok(!JSON.stringify(advanced).includes('secret'));
});

test('QR descriptors preserve behavior and context references without message; legacy projection', async t => {
    const f = await fixture(t);
    await f.write('quickreplies', 'v2.json', { version: 2, name: 'Set', color: 'red', qrList: [{ id: 7, label: 'Go', message: 'PRIVATE BODY', executeOnStartup: true, contextList: [{ set: 'Other', isChained: true }] }] });
    await f.write('quickreplies', 'old.json', { name: 'Old', quickActionEnabled: true, quickReplySlots: [{ label: 'Old label', mes: 'LEGACY BODY', autoExecute_chatLoad: true, contextMenu: [{ preset: 'Set', chain: true }] }] });
    const cat = await f.registry.forUser(f.user, 'quickreplies');const { body } = await ready(cat);
    assert.ok(!JSON.stringify(body).includes('PRIVATE BODY'));assert.ok(!JSON.stringify(body).includes('LEGACY BODY'));
    const modern = body.items.find(x => x.id === 'v2.json').metadata;
    assert.equal(modern.version, 1);assert.equal(modern.qrList[0].executeOnStartup, true);
    assert.equal(modern.qrList[0].preventAutoExecute, true);
    assert.deepEqual(modern.qrList[0].contextList, [{ set: 'Other', isChained: true }]);
    const old = body.items.find(x => x.id === 'old.json').metadata;
    assert.equal(old.disableSend, true);assert.equal(old.qrList[0].executeOnChatChange, true);
    assert.deepEqual(old.qrList[0].contextList, [{ set: 'Set', isChained: true }]);
    assert.equal((await cat.get({ id: 'old.json' })).body.quickReplySlots[0].mes, 'LEGACY BODY');
});

test('same-size writes, restored mtime, atomic replacement and deletion invalidate', async t => {
    const f = await fixture(t);await f.write('context', 'a.json', { name: 'AAA' });await f.write('context', 'b.json', { name: 'BBB' });
    const cat = await f.registry.forUser(f.user, 'context');const initial = (await ready(cat, { limit: 1 })).body;
    const file = path.join(f.user.directories.context, 'b.json'), old = await fs.stat(file);
    await f.write('context', 'b.json', { name: 'CCC' });await fs.utimes(file, old.atime, old.mtime);
    await assert.rejects(cat.query({ limit: 1, cursor: initial.nextCursor }), { code: 'ENTITY_CATALOG_CHANGED' });
    const updated = (await ready(cat)).body;assert.equal(updated.items[1].name, 'CCC');
    await assert.rejects(cat.get({ id: 'a.json', revision: 'stale' }), { code: 'ENTITY_CHANGED' });
    await f.write('context', 'new.tmp', { name: 'DDD' });await fs.rename(path.join(f.user.directories.context, 'new.tmp'), file);
    assert.equal((await cat.get({ id: 'b.json' })).body.name, 'DDD');
    await fs.rm(file);assert.equal((await ready(cat)).body.total, 1);
});

test('invalid JSON is persisted but transient EIO is retried, with bounded concurrent initialization', async t => {
    let active = 0, peak = 0, fail = true;
    const f = await fixture(t, { concurrency: 1, beforeBodyRead: async() => {
        active++;peak = Math.max(peak, active);await new Promise(r => setTimeout(r, 2));active--;if (fail) {
            fail = false;throw Object.assign(Error('temporary'), { code: 'EIO' });
        }
    } });
    await f.write('instruct', 'a.json', { name: 'A' });await f.write('instruct', 'bad.json', '{bad');
    const [a, b] = await Promise.all([f.registry.forUser(f.user, 'instruct'), f.registry.forUser(f.user, 'instruct')]);assert.equal(a, b);
    await a.query();await a.waitForIdle();assert.equal((await a.status()).state, 'error');
    const result = await ready(a);assert.equal(result.body.total, 1);assert.equal(result.body.failed[0].code, 'INVALID_JSON');assert.equal(peak, 1);
});

test('user isolation and runtime source/cache symlink swaps fail closed', async t => {
    const f = await fixture(t), other = await fixture(t);await f.write('context', 'a.json', { name: 'A' });await other.write('context', 'a.json', { name: 'B' });
    const a = await f.registry.forUser(f.user, 'context'), b = await f.registry.forUser(other.user, 'context');
    assert.equal((await ready(a)).body.items[0].name, 'A');assert.equal((await ready(b)).body.items[0].name, 'B');
    await assert.rejects(a.get({ id: '../a.json' }), { code: 'INVALID_ENTITY_ID' });
    const cache = a.cache.directory;await fs.rename(cache, cache + '.old');await fs.symlink(other.root, cache);
    await assert.rejects(a.query(), { code: 'UNSAFE_ENTITY_PATH' });
    assert.deepEqual(await fs.readdir(other.root), Object.keys(other.user.directories).filter(x => x !== 'root').sort());
});

test('global build limit, cancellation and fresh single-entity reads', async t => {
    let active = 0, peak = 0, reads = 0;
    const f = await fixture(t, { concurrency: 2, beforeBodyRead: async() => {
        active++;peak = Math.max(peak, active);await new Promise(r => setTimeout(r, 3));active--;
    }, onBodyRead: () => reads++ });
    for (const collection of ['openai', 'context', 'quickreplies']) for (let i = 0;i < 5;i++) await f.write(collection, `${i}.json`, collection === 'quickreplies' ? { version: 2, name: String(i), qrList: [] } : { name: String(i) });
    const catalogs = await Promise.all(['openai', 'context', 'quickreplies'].map(key => f.registry.forUser(f.user, key)));
    await Promise.all(catalogs.map(cat => cat.query()));await Promise.all(catalogs.map(cat => cat.waitForIdle()));
    assert.equal(peak, 2);assert.equal(reads, 15);
    reads = 0;await catalogs[1].get({ id: '2.json' });assert.equal(reads, 1);
    for (let i = 5;i < 15;i++) await f.write('context', `${i}.json`, { name: String(i) });
    await catalogs[1].query();await f.registry.dispose();const ended = reads;
    await new Promise(r => setTimeout(r, 10));assert.equal(reads, ended);assert.ok(reads < 11);
    await assert.rejects(catalogs[1].get({ id: '2.json' }), { code: 'ENTITY_CATALOG_CLOSED' });
});

test('source symlink and cache replacement during build never read or write outside user root', async t => {
    let replace = false;
    const f = await fixture(t, { beforeBodyRead: async() => {
        if (!replace) return;replace = false;
        const directory = cat.cache.directory;await fs.rename(directory, directory + '.saved');await fs.symlink(outside, directory);
    } });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'entity-outside-'));t.after(() => fs.rm(outside, { recursive: true, force: true }));
    await f.write('context', 'a.json', { name: 'A' });const cat = await f.registry.forUser(f.user, 'context');
    replace = true;await cat.query();await cat.waitForIdle();
    assert.equal(cat.state, 'error');assert.equal(cat.failure.code, 'UNSAFE_ENTITY_PATH');assert.deepEqual(await fs.readdir(outside), []);
    const g = await fixture(t);const target = path.join(outside, 'secret.json');await fs.writeFile(target, '{"name":"secret"}');
    await fs.symlink(target, path.join(g.user.directories.context, 'link.json'));
    await assert.rejects((await g.registry.forUser(g.user, 'context')).get({ id: 'link.json' }), { code: 'UNSAFE_ENTITY_PATH' });
});

test('body revision fence detects edits during read and duplicate names remain distinct', async t => {
    let change = false;
    const f = await fixture(t, { beforeBodyRead: async({ id }) => {
        if (change) {
            change = false;await f.write('instruct', id, { name: 'After' });
        }
    } });
    await f.write('instruct', 'a.json', { name: 'Duplicate' });await f.write('instruct', 'b.json', { name: 'Duplicate' });
    const cat = await f.registry.forUser(f.user, 'instruct');const { body } = await ready(cat);
    assert.deepEqual(body.items.map(item => item.name), ['Duplicate', 'Duplicate']);
    change = true;await assert.rejects(cat.get({ id: 'a.json', revision: body.items[0].revision }), { code: 'ENTITY_CHANGED' });
    assert.equal((await cat.get({ id: 'a.json' })).body.name, 'After');
});

test('QR projection follows native absent versus explicit null and legacy ignored fields', async t => {
    const f = await fixture(t);
    await f.write('quickreplies', 'modern.json', { version: 2, name: 'M', disableSend: null, qrList: [{ id: 1, label: null, preventAutoExecute: null, executeOnStartup: null }] });
    await f.write('quickreplies', 'legacy.json', { name: 'L', quickReplySlots: [{ icon: 'ignored', showLabel: true, preventAutoExecute: false }] });
    const { body } = await ready(await f.registry.forUser(f.user, 'quickreplies'));
    const modern = body.items.find(item => item.id === 'modern.json').metadata;
    assert.equal(modern.disableSend, null);assert.equal(modern.qrList[0].label, null);assert.equal(modern.qrList[0].executeOnStartup, null);
    const legacy = body.items.find(item => item.id === 'legacy.json').metadata.qrList[0];
    assert.ok(!Object.hasOwn(legacy, 'icon'));assert.equal(legacy.showLabel, false);assert.equal(legacy.preventAutoExecute, true);
});

test('collection names are a closed allowlist, including prototype names', async t => {
    const f = await fixture(t);
    for (const collection of ['constructor', 'toString', '__proto__', '../context']) await assert.rejects(f.registry.forUser(f.user, collection), { code: 'INVALID_COLLECTION' });
});

test('instruct activation metadata survives warm restart without reading bodies', async t => {
    const f = await fixture(t);
    await f.write('instruct', 'match.json', { name: 'Model template', activation_regex: '^Qwen', input_sequence: 'BODY' });
    await f.write('instruct', 'null.json', { name: 'Null', activation_regex: null });
    await f.write('instruct', 'missing.json', { name: 23 });
    const original = await ready(await f.registry.forUser(f.user, 'instruct'));
    assert.equal(original.body.items.find(x => x.id === 'match.json').metadata.activation_regex, '^Qwen');
    await f.registry.dispose();let reads = 0;
    const registry = new EntityCatalogRegistry({ cacheRoot:f.cacheRoot, onBodyRead: () => reads++ });t.after(() => registry.dispose());
    const warm = (await ready(await registry.forUser(f.user, 'instruct'))).body;
    assert.equal(reads, 0);
    assert.equal(warm.items.find(x => x.id === 'null.json').metadata.activation_regex, null);
    const missing = warm.items.find(x => x.id === 'missing.json');assert.equal(missing.name, 23);assert.ok(!Object.hasOwn(missing.metadata, 'activation_regex'));
    assert.equal(warm.items.filter(x => x.metadata.activation_regex && new RegExp(x.metadata.activation_regex).test('Qwen3'))[0].name, 'Model template');
});

test('external queue is bounded, abort removes queued reads and builders retain admission', async t => {
    let release, entered;
    const started = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
    const f = await fixture(t, { concurrency: 1, maxQueuedRequests: 1 });
    assert.equal(f.registry.queuedRequests, 0);
    await f.write('context', 'a.json', { name: 'A' });await f.write('instruct', 'a.json', { name: 'B' });
    const cat = await f.registry.forUser(f.user, 'context');await ready(cat);
    let hold = true;
    f.registry.beforeBodyRead = async() => {
        if (hold) {
            hold = false;entered();await gate;
        }
    };
    const active = cat.get({ id: 'a.json' });await started;
    const abort = new AbortController();const queued = cat.get({ id: 'a.json' }, { signal: abort.signal });
    const rejected = assert.rejects(queued, { name: 'AbortError' });
    while (f.registry.queuedRequests !== 1) await new Promise(r => setImmediate(r));
    await assert.rejects(cat.get({ id: 'a.json' }), { status: 429, code: 'ENTITY_QUEUE_FULL' });
    const builder = await f.registry.forUser(f.user, 'instruct');await builder.query();
    abort.abort();await rejected;assert.equal(f.registry.queuedRequests, 0);
    release();await active;await builder.waitForIdle();assert.equal((await ready(builder)).body.total, 1);
});

test('registry exit aborts active and queued entity requests and settles all jobs', async t => {
    const f = await fixture(t, { concurrency: 1, maxQueuedRequests: 2 });assert.equal(f.registry.queuedRequests, 0);await f.write('context', 'a.json', { name: 'A' });
    const cat = await f.registry.forUser(f.user, 'context');await ready(cat);
    let entered;const started = new Promise(resolve => entered = resolve);
    f.registry.beforeBodyRead = ({ signal }) => new Promise((resolve, reject) => {
        entered();signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const active = cat.get({ id: 'a.json' });const activeError = assert.rejects(active, { code: 'ENTITY_CATALOG_CLOSED' });await started;
    const queued = cat.get({ id: 'a.json' });const queuedError = assert.rejects(queued, { code: 'ENTITY_CATALOG_CLOSED' });
    while (f.registry.queuedRequests !== 1) await new Promise(r => setImmediate(r));
    await f.registry.dispose();await Promise.all([activeError, queuedError]);
    assert.equal(f.registry.active, 0);assert.equal(f.registry.queuedRequests, 0);assert.equal(f.registry.jobs.size, 0);
});

test('dispose waits for a query already inside validation and prevents late cache mutation',async t=>{
    const f=await fixture(t);await f.write('context','a.json',{name:'A'});
    const catalog=await f.registry.forUser(f.user,'context');await ready(catalog);
    await fs.rm(path.join(f.user.directories.context,'a.json'));
    let entered,release;const blocked=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
    const validate=catalog.cache.validate.bind(catalog.cache);let once=true,mutations=0;
    catalog.cache.validate=async(...args)=>{await validate(...args);if(once){once=false;entered();await gate;}};
    const remove=catalog.cache.remove.bind(catalog.cache),write=catalog.cache.write.bind(catalog.cache);
    catalog.cache.remove=async(...args)=>{mutations++;return remove(...args);};
    catalog.cache.write=async(...args)=>{mutations++;return write(...args);};
    const query=catalog.query();const rejected=assert.rejects(query,{code:'ENTITY_CATALOG_CLOSED'});await blocked;
    let completed=false;const disposal=f.registry.dispose().then(()=>completed=true);
    await new Promise(resolve=>setImmediate(resolve));const returnedEarly=completed;
    release();await Promise.all([disposal,rejected]);assert.equal(returnedEarly,false);assert.equal(mutations,0);
});

test('trusted cacheRoot is required and cannot be placed under a user root',async t=>{
    assert.throws(()=>new EntityCatalogRegistry(),{code:'TRUSTED_CACHE_ROOT_REQUIRED'});
    const f=await fixture(t);await fs.mkdir(path.join(f.root,'cache'));const unsafe=new EntityCatalogRegistry({cacheRoot:path.join(f.root,'cache')});t.after(()=>unsafe.dispose());
    await assert.rejects(unsafe.forUser(f.user,'context'),{code:'UNSAFE_ENTITY_CACHE_ROOT'});
});

test('a user-controlled legacy cache symlink cannot redirect any entity index write or deletion',async t=>{
    const f=await fixture(t),outside=await fixture(t);await f.write('context','a.json',{name:'A'});
    const catalog=await f.registry.forUser(f.user,'context');await ready(catalog);
    const legacy=path.join(f.root,'tavern-sprint-index');await fs.symlink(outside.root,legacy);
    const names=await fs.readdir(catalog.cache.directory);
    for(const name of names)await fs.writeFile(path.join(outside.root,name),'sentinel');
    await fs.rm(path.join(f.user.directories.context,'a.json'));assert.equal((await ready(catalog)).body.total,0);
    await f.write('context','b.json',{name:'B'});assert.equal((await ready(catalog)).body.total,1);
    for(const name of names)assert.equal(await fs.readFile(path.join(outside.root,name),'utf8'),'sentinel');
    assert.ok(!catalog.cache.directory.startsWith((await fs.realpath(f.root))+path.sep));
});

test('QR native save identity uses injected projection and invalidates old metadata',async t=>{
    const f=await fixture(t,{qrSaveId:name=>`native-${name}.json`,projectionRevision:'native-projection-1'});
    await f.write('quickreplies','original.json',{version:2,name:'Different',qrList:[]});
    const first=(await ready(await f.registry.forUser(f.user,'quickreplies'))).body.items[0];
    assert.equal(first.id,'original.json');assert.equal(first.metadata.nativeSaveId,'native-Different.json');
    await f.registry.dispose();let reads=0;
    const next=new EntityCatalogRegistry({cacheRoot:f.cacheRoot,qrSaveId:name=>`changed-${name}.json`,projectionRevision:'native-projection-2',onBodyRead:()=>reads++});t.after(()=>next.dispose());
    const item=(await ready(await next.forUser(f.user,'quickreplies'))).body.items[0];
    assert.equal(item.metadata.nativeSaveId,'changed-Different.json');assert.equal(reads,1);
});
