import { effectivePolicy, applyPolicy, privateItem, privateKey, emptyOperation } from './cache-policy.js';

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
        const request = indexedDB.open(name, 2);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('bodies')) db.createObjectStore('bodies');
            if (!db.objectStoreNames.contains('metadata')) {
                const metadata = db.createObjectStore('metadata', { keyPath: 'key' });
                metadata.createIndex('used', 'used');
            }
            db.createObjectStore('controls');
            const cursor = request.transaction.objectStore('metadata').openCursor();
            cursor.onsuccess = () => { const item = cursor.result; if (!item) return; const row = item.value; if (row.storedAt == null && Number.isFinite(row.used)) item.update({ ...row, storedAt: row.used }); item.continue(); };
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
        const tx = db.transaction(['metadata', 'bodies', 'controls'], mode);
        const done = completed(tx); done.catch(() => {});
        return { tx, done, metadata: tx.objectStore('metadata'), bodies: tx.objectStore('bodies'), controls: tx.objectStore('controls') };
    }
    const control = async (controls, scope) => await requestValue(controls.get(scope)) || { generation: 0, inventory: 0, policies: {} };
    const bump = (controls, scope, state, mutation = false) => controls.put({ ...state, inventory: state.inventory + 1, generation: state.generation + Number(mutation) }, scope);
    function scan(metadata, visit) {
        return new Promise((resolve, reject) => {
            const cursor = metadata.openCursor();
            cursor.onerror = () => reject(cursor.error);
            cursor.onsuccess = () => { if (!cursor.result) return resolve(); visit(cursor.result.value); cursor.result.continue(); };
        });
    }
    const store = {
        async inspect(scope, key) {
            const { done, metadata, bodies, controls } = await transaction('readwrite');
            const state = await control(controls, scope), id = keyFor(scope, key), item = privateItem(key);
            const policy = effectivePolicy(state.policies, item.categoryId, item.id);
            const meta = await requestValue(metadata.get(id));
            let cached = null;
            if (meta && policy.behavior !== 'network-only' && (meta.storedAt != null && Date.now() - meta.storedAt < policy.ttlMs)) {
                const text = await requestValue(bodies.get(id));
                if (typeof text === 'string') { cached = { text, revision: meta.revision }; metadata.put({ ...meta, used: Date.now() }); }
            }
            await done;
            return { cached, token: state.generation, policy };
        },
        async get(scope, key) { return (await store.inspect(scope, key)).cached; },
        async put(scope, key, { text, revision, storedAt = Date.now() }, { token } = {}) {
            const bytes = new TextEncoder().encode(text).byteLength;
            const { done, metadata, bodies, controls } = await transaction('readwrite');
            const state = await control(controls, scope), item = privateItem(key);
            if ((token !== undefined && token !== state.generation) || effectivePolicy(state.policies, item.categoryId, item.id).behavior === 'network-only') { await done; return false; }
            if (bytes > maxBytes) { await done; return false; }
            const id = keyFor(scope, key);
            metadata.delete(id); bodies.delete(id);
            if (bytes <= maxBytes) {
                metadata.put({ key: id, scope, revision, bytes, storedAt, used: Date.now() });
                bodies.put(text, id);
            }
            const rows = await requestValue(metadata.index('used').getAll());
            let total = rows.reduce((sum, row) => sum + row.bytes, 0), count = rows.length;
            for (const row of rows) {
                if (total <= maxBytes && count <= maxEntries) break;
                metadata.delete(row.key); bodies.delete(row.key);
                total -= row.bytes; count--;
                if (row.scope !== scope) { const other = await control(controls, row.scope); bump(controls, row.scope, other); }
            }
            bump(controls, scope, state); await done; return bytes <= maxBytes;
        },
        async remove(scope, key) { return store.clear(scope, '', key); },
        async clear(scope, prefix = '', exactKey) {
            const { done, metadata, bodies, controls } = await transaction('readwrite');
            const result = emptyOperation(), scopes = new Set();
            await scan(metadata, row => {
                const key = JSON.parse(row.key)[1];
                if ((scope === undefined || row.scope === scope) && (exactKey === undefined ? key.startsWith(prefix) : key === exactKey)) {
                    metadata.delete(row.key); bodies.delete(row.key); scopes.add(row.scope); result.removedEntries++; result.removedBytes += row.bytes;
                }
            });
            if (scope !== undefined) scopes.add(scope);
            for (const owner of scopes) bump(controls, owner, await control(controls, owner), true);
            await done; return result;
        },
        async setPolicy(scope, target, patch) {
            const { done, controls } = await transaction('readwrite');
            const state = await control(controls, scope);
            let policies;
            try { policies = applyPolicy(state.policies, target, patch); } catch (error) { await done; throw error; }
            bump(controls, scope, { ...state, policies }, true); await done;
            return { ...emptyOperation(), policy: policies, effectivePolicy: effectivePolicy(policies, target.level === 'category' ? target.id : target.level === 'item' ? privateItem(privateKey(target.id)).categoryId : undefined, target.level === 'item' ? target.id : undefined) };
        },
        async fence(scope) { const { done, controls } = await transaction('readwrite'); const state = await control(controls, scope); bump(controls, scope, state, true); await done; },
        async policies(scope) { const { done, controls } = await transaction('readonly'); const state = await control(controls, scope); await done; return state.policies; },
        async list(scope, { categoryId, cursor = null, limit = 50 } = {}) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('每页项目数必须在 1 到 200 之间');
            const { done, metadata, controls } = await transaction('readonly'), state = await control(controls, scope);
            let after = '';
            if (cursor) { const parsed = JSON.parse(cursor); if (parsed.scope !== scope || parsed.categoryId !== categoryId || parsed.inventory !== state.inventory) { await done; throw new Error('inventory-changed：缓存库存已变化，请重新加载'); } after = parsed.after; }
            const items = []; let total = 0, bytes = 0;
            await scan(metadata, row => {
                if (row.scope !== scope) return;
                const item = privateItem(JSON.parse(row.key)[1]); if (categoryId && item.categoryId !== categoryId) return;
                total++; bytes += row.bytes;
                if (row.key <= after || items.length >= limit + 1) return;
                const policy = effectivePolicy(state.policies, item.categoryId, item.id);
                items.push({ ...item, key: row.key, bytes: row.bytes, storage: 'IndexedDB', revisionCount: 1, storedAt: row.storedAt ?? null,
                    expiresAt: row.storedAt == null ? null : row.storedAt + policy.ttlMs, behavior: policy.behavior, effectivePolicy: policy,
                    pinnedBytes: 0, requiresReload: false, capabilities: { remove: { allowed: true }, refresh: { allowed: true }, policy: { allowed: true } } });
            });
            await done;
            const more = items.length > limit; if (more) items.pop();
            const nextCursor = more ? JSON.stringify({ scope, categoryId, inventory: state.inventory, after: items.at(-1).key }) : null;
            return { items: items.map(({ key, ...item }) => item), total, bytes, nextCursor };
        },
        async stats(scope) {
            const { done, metadata } = await transaction('readonly'); let entries = 0, bytes = 0;
            await scan(metadata, row => { if (scope === undefined || row.scope === scope) { entries++; bytes += row.bytes; } });
            await done; return { entries, bytes, maxBytes, maxEntries };
        },
        async close() { (await opening).close(); },
    };
    return store;
}
