import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { TERMS_VERSION } from '../shared/terms.js';
import { createPrivateStore } from '../frontend/private-store.js';
import * as management from '../frontend/cache-manager.js';

test('manager reports true private inventory and unavailable SW without claiming zero storage, and isolates identity', async t => {
    assert.equal(typeof management.createCacheManager, 'function');
    const indexedDB = new IDBFactory(), store = createPrivateStore({ indexedDB });
    await store.put('alice', 'world:a:b', { text: '12345', revision: '1' });
    await store.put('bob', 'world:secret', { text: 'private', revision: '1' });
    let scope = 'alice';
    const requests = [];
    const globals = { indexedDB, fetch: async (url, options) => {
        requests.push([url,new Headers(options.headers).get('X-TavernSprint-Config-Scope')]);
        return Response.json({ privateData: { scope }, providers: {} });
    } };
    const manager = management.createCacheManager({ globals }); t.after(async () => { await manager.dispose(); await store.close(); });
    const summary = await manager.summary();
    assert.equal(summary.categories.find(c => c.id === 'worlds').bytes, 5);
    assert.equal(summary.categories.find(c => c.id === 'static').bytes, null);
    const list = await manager.list({ categoryId: 'worlds' }); assert.equal(list.items[0].id, JSON.stringify(['world', 'a:b']));
    const removed = await manager.remove({ target: { level: 'item', id: list.items[0].id } });
    assert.equal(removed.removedBytes, 5); assert.equal((await store.get('bob', 'world:secret')).text, 'private');
    scope = 'bob';
    await assert.rejects(manager.remove({target:{level:'category',id:'worlds'}}), /身份/);
    assert.equal((await store.get('bob','world:secret')).text,'private');
    assert.deepEqual(requests.map(([,scope])=>scope),[null,'alice','alice','alice']);
    assert.ok(requests.every(([url])=>url==='/api/plugins/tavern-sprint/config'));
});

test('cache management binds its first request to confirmed consent and cannot mutate another scope', async t => {
    const indexedDB = new IDBFactory(), store = createPrivateStore({ indexedDB });
    await store.put('bob','world:secret',{text:'private',revision:'1'});
    const requests=[];
    const globals={
        indexedDB,
        __tavernSprintConsent:{version:TERMS_VERSION,accepted:true,deploymentAccepted:true,scope:'alice',activation:{state:'active'}},
        fetch:async (url, options)=>{
            requests.push(new Headers(options.headers).get('X-TavernSprint-Config-Scope'));
            return Response.json({privateData:{scope:'bob'}});
        },
    };
    const manager=management.createCacheManager({globals});
    t.after(async()=>{await manager.dispose();await store.close();});
    await assert.rejects(manager.remove({target:{level:'category',id:'worlds'}}),/身份/);
    assert.deepEqual(requests,['alice']);
    assert.equal((await store.get('bob','world:secret')).text,'private');
});

test('a parallel first read cannot replace the scope another cache request has bound', async t => {
    const responses=[];
    const globals={indexedDB:new IDBFactory(),fetch:()=>new Promise(resolve=>responses.push(resolve))};
    const manager=management.createCacheManager({globals});
    t.after(()=>manager.dispose());
    const first=manager.summary();
    const second=manager.list({categoryId:'worlds'});
    responses[0](Response.json({privateData:{scope:'alice'}}));
    await first;
    responses[1](Response.json({privateData:{scope:'bob'}}));
    await assert.rejects(second,/身份/);
});

test('manager exposes category policy overrides, field sources and validates CDN labels', async t => {
    const indexedDB = new IDBFactory();
    const manager = management.createCacheManager({ globals: { indexedDB, fetch: async () => Response.json({ privateData: { scope: 'alice' }, providers: {} }) } });
    t.after(() => manager.dispose());
    await manager.setPolicy({ target: { level: 'category', id: 'worlds' }, patch: { ttlMs: 60000, cdnProvider: 'custom', customLabel: 'Personal edge' } });
    const category = (await manager.summary()).categories.find(c => c.id === 'worlds');
    assert.equal(category.policy.ttlMs, 60000); assert.equal(category.effectivePolicy.source.ttlMs, 'category');
    assert.equal(category.effectivePolicy.customLabel, 'Personal edge');
    await manager.setPolicy({ target: { level: 'category', id: 'worlds' }, patch: { ttlMs: null } });
    assert.equal((await manager.summary()).categories[0].effectivePolicy.ttlMs, 86400000);
    await assert.rejects(manager.setPolicy({ target: { level: 'default' }, patch: { cdnProvider: 'public' } }), /CDN/);
});

test('opening cache management never registers a worker when resource caching has not been started', async t => {
    let registrations = 0;
    const globals = { indexedDB: new IDBFactory(), navigator: { serviceWorker: { getRegistrations: async () => [], register: async () => { registrations++; throw Error('unexpected registration'); } } }, fetch: async () => Response.json({ privateData: { scope: 'alice' }, providers: { assetCache: 'native' } }) };
    const manager = management.createCacheManager({ globals }); t.after(() => manager.dispose());
    const result = await manager.summary(); assert.equal(registrations, 0);
    assert.match(result.categories.find(item => item.id === 'static').reason, /未启用|未连接/);
    assert.equal(result.defaultPolicyPartial, true);
});

test('manager preserves unreadable external sizes in mixed totals and removal results', async t => {
    const indexedDB=new IDBFactory(),store=createPrivateStore({indexedDB});await store.put('alice','world:known',{text:'12345',revision:'1'});
    const external={id:'external',bytes:null,knownBytes:12,unknownSizeEntries:2,entries:3,available:true};
    const globals={indexedDB,fetch:async()=>Response.json({privateData:{scope:'alice'}}),__tavernSprintAssetCache:{manage:async action=>action==='summary'?{policies:{},categories:[external]}:action==='remove'?{removedEntries:3,removedBytes:12,removedUnknownSizeEntries:2}: {items:[],bytes:null,knownBytes:12,unknownSizeEntries:2,total:3}}};
    const manager=management.createCacheManager({globals});t.after(async()=>{await manager.dispose();await store.close();});
    const summary=await manager.summary();assert.equal(summary.bytes,null);assert.equal(summary.knownBytes,17);assert.equal(summary.unknownSizeEntries,2);assert.equal(summary.entries,4);
    const page=await manager.list({categoryId:'external'});assert.equal(page.bytes,null);assert.equal(page.unknownSizeEntries,2);
    const removed=await manager.remove({target:{level:'default'}});assert.equal(removed.removedBytes,17);assert.equal(removed.removedUnknownSizeEntries,2);
});

test('thumbnail inventory is hidden until its optimization is enabled',async t=>{
 let enabled=false;const globals={indexedDB:new IDBFactory(),fetch:async()=>Response.json({privateData:{scope:'one'},providers:{thumbnailCache:enabled?'tavern':'native'}}),__tavernSprintAssetCache:{manage:async()=>({policies:{},categories:[{id:'thumbnails',entries:1,bytes:4,available:true}]})}};
 const manager=management.createCacheManager({globals});t.after(()=>manager.dispose());
 assert.equal((await manager.summary()).categories.some(c=>c.id==='thumbnails'),false);enabled=true;assert.equal((await manager.summary()).categories.some(c=>c.id==='thumbnails'),true);
});
