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
