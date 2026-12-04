import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { createPrivateStore } from '../frontend/private-store.js';

test('private IndexedDB persists exact 5 MiB/8 MiB strings across instances and isolates accounts', async t => {
    const indexedDB = new IDBFactory();
    let store = createPrivateStore({ indexedDB });
    const five = 'w'.repeat(5 * 1024 * 1024), eight = 'p'.repeat(8 * 1024 * 1024);
    await store.put('alice', 'world:a', { text: five, revision: '1' });
    await store.put('alice', 'preset:b', { text: eight, revision: '2' });
    assert.equal(await store.get('bob', 'world:a'), null); await store.close();
    store = createPrivateStore({ indexedDB }); t.after(() => store.close());
    assert.deepEqual(await store.get('alice', 'world:a'), { text: five, revision: '1' });
    assert.deepEqual(await store.get('alice', 'preset:b'), { text: eight, revision: '2' });
    assert.equal((await store.stats('alice')).bytes, 13 * 1024 * 1024);
    await store.clear('alice', 'world:'); assert.equal(await store.get('alice', 'world:a'), null);
    assert.equal((await store.get('alice', 'preset:b')).text, eight);
});

test('LRU bounds bytes and entries across tabs; scoped clear preserves the other account', async t => {
    const indexedDB = new IDBFactory(), a = createPrivateStore({ indexedDB, maxBytes: 10, maxEntries: 2 }), b = createPrivateStore({ indexedDB, maxBytes: 10, maxEntries: 2 });
    t.after(async () => { await a.close(); await b.close(); });
    await a.put('alice', 'a', { text: '12345', revision: '1' });
    await b.put('bob', 'b', { text: '12345', revision: '2' });
    await a.put('alice', 'c', { text: '12345', revision: '3' });
    assert.equal(await a.get('alice', 'a'), null); assert.equal((await b.stats()).bytes, 10);
    await a.put('alice', 'huge', { text: 'too large to retain', revision: '4' });
    assert.equal(await a.get('alice', 'huge'), null);
    await a.clear('alice'); assert.equal((await b.get('bob', 'b')).text, '12345');
    assert.equal((await b.stats()).entries, 1);
});

test('management policies persist with field inheritance, TTL expires bodies, and stale cross-tab writes cannot resurrect removal', async t => {
    const indexedDB = new IDBFactory(), a = createPrivateStore({ indexedDB }), b = createPrivateStore({ indexedDB });
    t.after(async () => { await a.close(); await b.close(); });
    assert.equal(typeof a.inspect, 'function');
    await a.setPolicy('alice', { level: 'category', id: 'worlds' }, { ttlMs: 60000 });
    await a.setPolicy('alice', { level: 'item', id: JSON.stringify(['world', 'a:b']) }, { behavior: 'network-only' });
    const inspection = await b.inspect('alice', 'world:a:b');
    assert.equal(inspection.policy.ttlMs, 60000); assert.equal(inspection.policy.behavior, 'network-only');
    assert.equal(inspection.policy.source.ttlMs, 'category');
    await a.setPolicy('alice', { level: 'item', id: JSON.stringify(['world', 'a:b']) }, { behavior: null });
    const token = (await b.inspect('alice', 'world:a:b')).token;
    await a.remove('alice', 'world:a:b');
    assert.equal(await b.put('alice', 'world:a:b', { text: 'stale', revision: '1' }, { token }), false);
    assert.equal(await b.get('alice', 'world:a:b'), null);
    await a.put('bob', 'world:a:b', { text: 'other account', revision: '1' });
    await a.put('alice', 'world:a:b', { text: 'current', revision: '2', storedAt: Date.now() - 60001 });
    assert.equal(await b.get('alice', 'world:a:b'), null);
    assert.equal((await b.get('bob', 'world:a:b')).text, 'other account');
    await assert.rejects(a.setPolicy('alice', { level: 'default' }, { ttlMs: 59999 }), /TTL/);
});

test('metadata pages never return bodies and reject an inventory changed between pages', async t => {
    const store = createPrivateStore({ indexedDB: new IDBFactory(), maxEntries: 1000 }); t.after(() => store.close());
    assert.equal(typeof store.list, 'function');
    for (let i = 0; i < 103; i++) await store.put('alice', `world:${String(i).padStart(3, '0')}`, { text: 'secret body', revision: 'v1' });
    const first = await store.list('alice', { categoryId: 'worlds', limit: 50 });
    assert.equal(first.total, 103); assert.equal(first.items.length, 50); assert.ok(first.nextCursor);
    assert.ok(first.items.every(item => !('text' in item))); assert.equal(first.bytes, 103 * 11);
    const second = await store.list('alice', { categoryId: 'worlds', limit: 50, cursor: first.nextCursor });
    assert.equal(second.items.length, 50); assert.notEqual(first.items[0].id, second.items[0].id);
    await store.remove('alice', 'world:102');
    await assert.rejects(store.list('alice', { categoryId: 'worlds', cursor: second.nextCursor }), /inventory-changed/);
});

test('item policy responses include the category inheritance and oversized replacement preserves the usable old value', async t => {
    const store = createPrivateStore({ indexedDB: new IDBFactory(), maxBytes: 10 }); t.after(() => store.close());
    await store.setPolicy('alice', { level: 'category', id: 'worlds' }, { ttlMs: 60000 });
    const result = await store.setPolicy('alice', { level: 'item', id: JSON.stringify(['world', 'a']) }, { cdnProvider: 'cloudflare' });
    assert.equal(result.effectivePolicy.ttlMs, 60000); assert.equal(result.effectivePolicy.source.ttlMs, 'category');
    await store.put('alice', 'world:a', { text: 'old', revision: '1' });
    assert.equal(await store.put('alice', 'world:a', { text: 'x'.repeat(11), revision: '2' }), false);
    assert.equal((await store.get('alice', 'world:a')).text, 'old');
});

test('v1 private metadata is migrated from used timestamps rather than remaining fresh forever', async t => {
    const indexedDB = new IDBFactory();
    const db = await new Promise((resolve, reject) => { const request = indexedDB.open('tavern-sprint-private-v1', 1); request.onupgradeneeded = () => { request.result.createObjectStore('bodies'); request.result.createObjectStore('metadata', { keyPath: 'key' }).createIndex('used', 'used'); }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const key = JSON.stringify(['alice', 'world:old']);
    await new Promise(resolve => { const tx = db.transaction(['metadata', 'bodies'], 'readwrite'); tx.objectStore('metadata').put({ key, scope: 'alice', bytes: 3, revision: '1', used: Date.now() - 2 * 86400000 }); tx.objectStore('bodies').put('old', key); tx.oncomplete = resolve; }); db.close();
    const store = createPrivateStore({ indexedDB }); t.after(() => store.close());
    assert.equal(await store.get('alice', 'world:old'), null);
    assert.ok((await store.list('alice', { categoryId: 'worlds' })).items[0].storedAt < Date.now() - 86400000);
});
