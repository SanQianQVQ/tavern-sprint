import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { createAssetWorker } from '../frontend/asset-worker.js';
import { installAssetCache } from '../frontend/asset-cache.js';
import { TERMS_VERSION } from '../shared/terms.js';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 200 && !predicate(); i++) await tick(); assert.ok(predicate(), 'operation did not reach expected checkpoint'); }
function storage() {
 const caches = new Map(); return { async keys() { return [...caches.keys()]; }, async delete(name) { return caches.delete(name); }, async open(name) {
  if (!caches.has(name)) { const rows = new Map(); caches.set(name, { async keys() { return [...rows.keys()].map(url => new Request(url)); }, async match(key) { return rows.get(key.url || key)?.clone(); }, async put(key, response) { rows.set(key.url || key, response.clone()); }, async delete(key) { return rows.delete(key.url || key); } }); } return caches.get(name);
 } };
}
async function fixture(t) {
 const caches = storage(), timers = new Map(), jobs = [], reads = [], listeners = new Map(); let time = 0, sequence = 0, paused = false, revision = 'v1';
 const assets = [1, 2, 3].map(i => ({ url: `/scripts/image${i}.png`, kind: 'image', revision, bytes: 4 }));
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/', postMessage: data => listeners.get('message')?.({ data }) }; } }, fetchImpl: async input => {
  const url = String(input?.url || input); if (url.includes('/plan')) return Response.json({ version: 1, namespace: 'alice', enabled: true, consent: { version: TERMS_VERSION, accepted: true, deploymentAccepted: true, scope: 'alice', activation: { state: 'active' } }, assets: assets.map(item => ({ ...item, revision })) });
  if (url.includes('/logout')) return new Response('logout');
  if (paused) await new Promise(resolve => reads.push({ url, release: resolve }));
  return new Response(revision === 'v1' ? 'old!' : 'new!');
 } });
 for (const item of assets) await worker.handle({ clientId: 'one', request: new Request('https://st.test' + item.url) });
 const controller = { scriptURL: 'https://st.test/api/plugins/tavern-sprint/asset-worker.js', postMessage(data, ports = []) { jobs.push(worker.message({ source: { id: 'one' }, data, ports })); } };
 const registration = { scope: 'https://st.test/', active: controller };
 const service = { controller, getRegistrations: async () => [registration], register: async () => registration, addEventListener: (type, handler) => listeners.set(type, handler), removeEventListener: type => listeners.delete(type) };
 const globals = { location: { href: 'https://st.test/' }, isSecureContext: true, navigator: { serviceWorker: service }, caches, MessageChannel, CustomEvent: class {}, dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, setTimeout(fn, ms) { const id = ++sequence; timers.set(id, { fn, at: time + ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
 const client = installAssetCache({ globals }); await client.ready; revision = 'v2'; paused = true;
 t.after(async () => { client.dispose(); paused = false; for (const read of reads) read.release(); await Promise.all(jobs); });
 return { client, worker, reads, timers, async advance(ms) { time += ms; for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); } await tick(); }, async release(index) { reads[index].release(); await tick(); await tick(); }, async logout() { const pending = []; await worker.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: task => pending.push(task) }); await Promise.all(pending); } };
}
const target = { level: 'category', id: 'static' };
test('a real multi-item worker request stays pending beyond 120 seconds while items keep progressing', async t => {
 const f = await fixture(t), progress = []; let settled = false;
 const pending = f.client.manage('refresh', { target, onProgress: value => progress.push(value) }); pending.then(() => { settled = true; }, () => { settled = true; });
 await until(() => f.reads.length === 1); await f.advance(60000); await f.release(0);
 await until(() => f.reads.length === 2); await f.advance(60000); assert.equal(settled, false);
 await f.release(1); await until(() => f.reads.length === 3); await f.advance(60000); assert.equal(settled, false);
 await f.release(2); const result = await pending; assert.equal(result.updatedEntries, 3); assert.equal(result.failures.length, 0);
 assert.deepEqual(progress.map(value => value.completed), [1,2,3]);
 assert.deepEqual(Object.keys(progress[0]).sort(), ['completed','failedEntries','total','updatedEntries']);
});
test('stalled refresh reports unconfirmed background work and disposal removes timers', async t => {
 const f = await fixture(t); const pending = f.client.manage('refresh', { target });
 const rejected = assert.rejects(pending, /结果未确认.*后台可能仍在更新/);
 await until(() => f.reads.length === 1); await f.advance(120000); await rejected;
 f.client.dispose(); assert.equal(f.timers.size, 0); await f.release(0); assert.equal(f.timers.size, 0);
});
test('account changes stop progress delivery and cancel pending client confirmations', async t => {
 const f = await fixture(t), progress = [];
 const pending = f.client.manage('refresh', { target, onProgress: value => progress.push(value) });
 const rejected = assert.rejects(pending, /身份/);
 await until(() => f.reads.length === 1); await f.logout(); await rejected;
 await f.release(0); assert.equal(f.reads.length, 1); assert.equal(progress.length, 0);
 f.client.dispose(); assert.equal(f.timers.size, 0);
});
for (const action of ['remove', 'setPolicy']) test(`a newer ${action} stops the old refresh batch before its remaining reads`, async t => {
 const f = await fixture(t); const pending = f.client.manage('refresh', { target });
 await until(() => f.reads.length === 1);
 await f.client.manage(action, { target, ...(action === 'setPolicy' ? { patch: { ttlMs: 60000 } } : {}) });
 let done = false; pending.then(() => { done = true; }, () => { done = true; }); await f.release(0);
 await until(() => done || f.reads.length > 1); assert.equal(f.reads.length, 1);
 const result = await pending; assert.equal(result.updatedEntries, 0); assert.equal(result.failures.length, 3);
});


test('a newer refresh supersedes the old batch without admitting its remaining downloads', async t => {
 const f = await fixture(t); const old = f.client.manage('refresh', { target });
 await until(() => f.reads.length === 1);
 const newer = f.client.manage('refresh', { target: { level: 'item', id: JSON.stringify(['asset', '/scripts/image3.png']) } });
 await until(() => f.reads.length === 2); await f.release(0);
 const result = await old; assert.equal(result.updatedEntries, 0); assert.equal(result.failures.length, 3); assert.equal(f.reads.length, 2);
 await f.release(1); assert.equal((await newer).updatedEntries, 1);
});

test('disposing a client ignores later worker progress and clears request timers', async t => {
 const f = await fixture(t), progress = [];
 const pending = f.client.manage('refresh', { target, onProgress: value => progress.push(value) });
 const rejected = assert.rejects(pending, error => error.name === 'AbortError');
 await until(() => f.reads.length === 1); await f.release(0); await until(() => f.reads.length === 2 && progress.length === 1);
 f.client.dispose(); await rejected; assert.equal(f.timers.size, 0);
 await f.release(1); assert.equal(progress.length, 1); assert.equal(f.timers.size, 0);
});

test('batch progress includes failed items while final confirmation aggregates partial success', async t => {
 const f = await fixture(t), progress = [];
 await f.client.manage('setPolicy', { target: { level: 'item', id: JSON.stringify(['asset', '/scripts/image2.png']) }, patch: { behavior: 'network-only' } });
 const pending = f.client.manage('refresh', { target, onProgress: value => progress.push(value) });
 await until(() => f.reads.length === 1); await f.release(0); await until(() => f.reads.length === 2); await f.release(1);
 const result = await pending; assert.equal(result.updatedEntries, 2); assert.equal(result.failures.length, 1);
 assert.deepEqual(progress.map(value => [value.completed,value.failedEntries]), [[1,0],[2,1],[3,1]]);
});
