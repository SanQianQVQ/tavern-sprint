const DATABASE = 'tavern-sprint-private-v1';
const LIMIT_BYTES = 64 * 1024 * 1024;
const LIMIT_ENTRIES = 128;
const requestValue = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});
const completed = transaction => new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('本地缓存事务已取消'));
    transaction.onerror = () => {};
});

/** Separate metadata prevents eviction and accounting from reading every document body. */
export function createPrivateStore({ indexedDB = globalThis.indexedDB, name = DATABASE, maxBytes = LIMIT_BYTES, maxEntries = LIMIT_ENTRIES } = {}) {
    let database, blocked = false;
    const opening = new Promise((resolve, reject) => {
        if (!indexedDB) { reject(new Error('浏览器未提供 IndexedDB')); return; }
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore('bodies');
            const metadata = db.createObjectStore('metadata', { keyPath: 'key' });
            metadata.createIndex('used', 'used');
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => { blocked = true; reject(new Error('其他页面阻止本地缓存打开，请刷新酒馆页面')); };
        request.onsuccess = () => {
            database = request.result;
            if (blocked) { database.close(); return; }
            database.onversionchange = () => database.close();
            resolve(database);
        };
    });
    // Opening can fail before the first world is requested.
    opening.catch(() => {});
    const keyFor = (scope, key) => JSON.stringify([scope, key]);
    async function transaction(mode) {
        const db = await opening;
        const tx = db.transaction(['metadata', 'bodies'], mode);
        const done = completed(tx); done.catch(() => {});
        return { tx, done, metadata: tx.objectStore('metadata'), bodies: tx.objectStore('bodies') };
    }
    return {
        async get(scope, key) {
            const { done, metadata, bodies } = await transaction('readwrite');
            const id = keyFor(scope, key);
            const meta = await requestValue(metadata.get(id));
            if (!meta) { await done; return null; }
            const text = await requestValue(bodies.get(id));
            if (typeof text !== 'string') { metadata.delete(id); bodies.delete(id); await done; return null; }
            metadata.put({ ...meta, used: Date.now() });
            await done;
            return { text, revision: meta.revision };
        },
        async put(scope, key, { text, revision }) {
            const bytes = new TextEncoder().encode(text).byteLength;
            const { done, metadata, bodies } = await transaction('readwrite');
            const id = keyFor(scope, key);
            metadata.delete(id); bodies.delete(id);
            if (bytes <= maxBytes) {
                metadata.put({ key: id, scope, revision, bytes, used: Date.now() });
                bodies.put(text, id);
            }
            // Metadata only; at most maxEntries + the newly admitted item.
            const rows = await requestValue(metadata.index('used').getAll());
            let total = rows.reduce((sum, row) => sum + row.bytes, 0), count = rows.length;
            for (const row of rows) {
                if (total <= maxBytes && count <= maxEntries) break;
                metadata.delete(row.key); bodies.delete(row.key);
                total -= row.bytes; count--;
            }
            await done;
        },
        async remove(scope, key) {
            const { done, metadata, bodies } = await transaction('readwrite');
            const id = keyFor(scope, key); metadata.delete(id); bodies.delete(id); await done;
        },
        async clear(scope, prefix = '') {
            const { done, metadata, bodies } = await transaction('readwrite');
            if (scope === undefined) { metadata.clear(); bodies.clear(); }
            else {
                const rows = await requestValue(metadata.getAll());
                for (const row of rows) if (row.scope === scope && JSON.parse(row.key)[1].startsWith(prefix)) { metadata.delete(row.key); bodies.delete(row.key); }
            }
            await done;
        },
        async stats(scope) {
            const { done, metadata } = await transaction('readonly');
            const rows = (await requestValue(metadata.getAll())).filter(row => scope === undefined || row.scope === scope);
            await done;
            return { entries: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0), maxBytes, maxEntries };
        },
        async close() { (await opening).close(); },
    };
}
