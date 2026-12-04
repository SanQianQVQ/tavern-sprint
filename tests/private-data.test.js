import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { createPrivateDataService, privateDataScope, mountPrivateDataRoutes } from '../server/private-data.js';
import { EntityCatalogRegistry } from '../server/entity-catalog.js';
import { installPrivateDataPatch, removePrivateDataPatch, privateDataPatchStatus } from '../server/private-data-patch.js';

async function setup(t, options = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'private-data-'));
    const user = { profile: { handle: 'alice', created: 123 }, directories: { root, worlds: path.join(root, 'worlds'), openAI_Settings: path.join(root, 'OpenAI Settings') } };
    await fs.mkdir(user.directories.worlds); await fs.mkdir(user.directories.openAI_Settings);
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'private-index-'));
    const registry = new EntityCatalogRegistry({ cacheRoot });
    let bytes = 0;
    const service = createPrivateDataService({ worldId: name => `${name}.json`, entityCatalog: (u, c) => registry.forUser(u, c), onBodyRead: value => { bytes += value; options.onBodyRead?.(value); }, beforeBodyRead: options.beforeBodyRead });
    t.after(async () => { await registry.dispose(); await fs.rm(root, { recursive: true, force: true }); await fs.rm(cacheRoot, { recursive: true, force: true }); });
    return { root, user, service, scope: await privateDataScope(user), bytes: () => bytes };
}

test('5 MiB and 8 MiB worlds return identical bodies, unchanged reads and version batches read no body', async t => {
    const f = await setup(t);
    for (const size of [5, 8]) await fs.writeFile(path.join(f.user.directories.worlds, `world${size}.json`), JSON.stringify({ entries: { 0: { content: 'w'.repeat(size * 1024 * 1024) } } }));
    const first = await f.service.world(f.user, { scope: f.scope, name: 'world5' });
    const large = await f.service.world(f.user, { scope: f.scope, name: 'world8' });
    assert.equal(JSON.parse(first.text).entries[0].content.length, 5 * 1024 * 1024);
    assert.equal(JSON.parse(large.text).entries[0].content.length, 8 * 1024 * 1024);
    const before = f.bytes();
    assert.equal((await f.service.world(f.user, { scope: f.scope, name: 'world5', cachedRevision: first.revision })).unchanged, true);
    const versions = JSON.parse((await f.service.versions(f.user, { scope: f.scope, names: ['world5', 'world8'] })).text);
    assert.deepEqual(versions.versions.map(item => item.revision), [first.revision, large.revision]);
    assert.equal(f.bytes(), before);
    await fs.writeFile(path.join(f.user.directories.worlds, 'world5.json'), JSON.stringify({ entries: { 0: { content: 'external edit' } } }));
    const changed = await f.service.world(f.user, { scope: f.scope, name: 'world5', cachedRevision: first.revision });
    assert.equal(JSON.parse(changed.text).entries[0].content, 'external edit'); assert.notEqual(changed.revision, first.revision);
    await fs.unlink(path.join(f.user.directories.worlds, 'world5.json'));
    assert.deepEqual(await f.service.world(f.user, { scope: f.scope, name: 'world5', cachedRevision: first.revision }), { scope: f.scope, revision: null, text: '{"entries":{}}' });
});

test('scope changes and unsafe world paths cannot return private bodies', async t => {
    const f = await setup(t);
    await fs.writeFile(path.join(f.root, 'private.json'), '{"secret":true}');
    await fs.symlink(path.join(f.root, 'private.json'), path.join(f.user.directories.worlds, 'link.json'));
    await assert.rejects(f.service.world(f.user, { scope: f.scope, name: 'link' }), error => error.code === 'UNSAFE_WORLD_PATH');
    await assert.rejects(f.service.world(f.user, { scope: f.scope, name: '../private' }), error => error.code === 'INVALID_WORLD_NAME');
    await assert.rejects(f.service.world({ ...f.user, profile: { handle: 'bob', created: 124 } }, { scope: f.scope, name: 'anything' }), error => error.code === 'PRIVATE_CACHE_IDENTITY_CHANGED');
});

test('preset revision checks reuse native catalog revisions without reading bodies', async t => {
    const f = await setup(t);
    const text = JSON.stringify({ name: 'large', prompt: 'p'.repeat(8 * 1024 * 1024) });
    await fs.writeFile(path.join(f.user.directories.openAI_Settings, 'large.json'), text);
    const first = await f.service.entity(f.user, { scope: f.scope, collection: 'openai', id: 'large.json' });
    assert.equal(JSON.parse(first.text).body, text);
    const second = await f.service.entity(f.user, { scope: f.scope, collection: 'openai', id: 'large.json', revision: first.revision, cachedRevision: first.revision });
    assert.equal(second.unchanged, true);
    await fs.writeFile(path.join(f.user.directories.openAI_Settings, 'large.json'), '{"new":true}');
    await assert.rejects(f.service.entity(f.user, { scope: f.scope, collection: 'openai', id: 'large.json', revision: first.revision, cachedRevision: first.revision }), error => error.code === 'ENTITY_CHANGED');
    const changed = await f.service.entity(f.user, { scope: f.scope, collection: 'openai', id: 'large.json', cachedRevision: first.revision });
    assert.equal(JSON.parse(changed.text).body, '{"new":true}');
});

test('actual world consumers retain hot cache and debounced drafts; native source round-trip is exact', async t => {
    const f = await setup(t);
    const fixture = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/private-world-native.json.gz', import.meta.url))));
    for (const [name, source] of Object.entries(fixture)) { await fs.mkdir(path.dirname(path.join(f.root, name)), { recursive: true }); await fs.writeFile(path.join(f.root, name), source); }
    assert.equal((await installPrivateDataPatch(f.root)).supported, true);
    assert.equal((await privateDataPatchStatus(f.root)).supported, true);
    const modified = await fs.readFile(path.join(f.root, 'public/scripts/world-info.js'), 'utf8');
    const extract = name => { const start = modified.indexOf(`export async function ${name}(`); return modified.slice(start, modified.indexOf('\n}', start) + 2).replace('export ', ''); };
    const cache = new Map([['hot', { entries: { value: 'original' } }]]);
    let requests = 0, draft = false, boundary = 0;
    const previous = globalThis.__tavernSprintPrivateData;
    globalThis.__tavernSprintPrivateData = { markWorldDraft: () => { draft = true; }, hasWorldDraft: () => draft, beforeWorldPhase: async () => { boundary++; } };
    t.after(() => { globalThis.__tavernSprintPrivateData = previous; });
    const api = new Function('worldInfoCache', 'getRequestHeaders', 'fetch', 'saveWorldDebounced', '_save', `${extract('loadWorldInfo')}\n${extract('saveWorldInfo')}\nreturn {loadWorldInfo,saveWorldInfo};`)(cache, () => ({}), async () => { requests++; return Response.json({ entries: {} }); }, () => {}, async () => {});
    assert.equal((await api.loadWorldInfo('hot')).entries.value, 'original'); assert.equal(requests, 0);
    const edited = { entries: { value: 'draft' } }; await api.saveWorldInfo('hot', edited);
    assert.equal(draft, true); assert.equal(await api.loadWorldInfo('hot'), edited); assert.equal(requests, 0);
    assert.match(extract('getWorldInfoPrompt'), /await globalThis\.__tavernSprintPrivateData\?\.beforeWorldPhase/);
    assert.match(extract('showWorldEditor'), /await globalThis\.__tavernSprintPrivateData\?\.beforeWorldPhase/);
    assert.equal(boundary, 0);
    await removePrivateDataPatch(f.root);
    assert.equal(await fs.readFile(path.join(f.root, 'public/scripts/world-info.js'), 'utf8'), fixture['public/scripts/world-info.js']);
});


test('routes enforce feature state, private response headers, conditional bodies and final account identity', async t => {
    const f = await setup(t), handlers = new Map();
    let enabled = true, supported = true;
    const service = { ...f.service };
    mountPrivateDataRoutes({ post: (route, handler) => handlers.set(route, handler) }, { service,
        getConfig: async () => ({ providers: { worldCache: enabled ? 'tavern' : 'native' }, capabilities: { worldCache: { supported } } }) });
    const request = async body => {
        const req = Object.assign(new EventEmitter(), { user: f.user, body, aborted: false });
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, destroyed: false, writableEnded: false,
            set(key, value) { this.headers[key] = value; return this; }, status(value) { this.statusCode = value; return this; },
            type(value) { this.headers['Content-Type'] = value; return this; }, send(value) { this.body = value; this.writableEnded = true; return this; },
            json(value) { return this.send(value); }, end() { this.writableEnded = true; return this; } });
        await handlers.get('/private-data/world')(req, res); return res;
    };
    await fs.writeFile(path.join(f.user.directories.worlds, 'route.json'), '{"entries":{"fresh":true}}');
    const first = await request({ scope: f.scope, name: 'route' });
    assert.equal(first.statusCode, 200); assert.equal(first.headers['Cache-Control'], 'private, no-store');
    assert.equal(first.headers['X-TavernSprint-Scope'], f.scope);
    const cached = await request({ scope: f.scope, name: 'route', cachedRevision: first.headers['X-TavernSprint-Revision'] });
    assert.equal(cached.statusCode, 204); assert.equal(cached.body, undefined);
    enabled = false; assert.equal((await request({ scope: f.scope, name: 'route' })).statusCode, 503);
    enabled = true; supported = false; assert.equal((await request({ scope: f.scope, name: 'route' })).statusCode, 503);
    supported = true;
    service.world = async (...args) => { const result = await f.service.world(...args); f.user.profile.handle = 'another-account'; return result; };
    const changed = await request({ scope: f.scope, name: 'route' });
    assert.equal(changed.statusCode, 409); assert.equal(changed.body.code, 'PRIVATE_CACHE_IDENTITY_CHANGED');
});


test('large world bodies have two slots, metadata bypasses the queue, and queued cancellation releases capacity', async t => {
    const releases = []; let active = 0, peak = 0;
    const f = await setup(t, { beforeBodyRead: async ({ signal }) => {
        active++; peak = Math.max(peak, active);
        await new Promise((resolve, reject) => { releases.push(resolve); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    }, onBodyRead: () => { active--; } });
    const content = JSON.stringify({ entries: { 0: { content: 'w'.repeat(8 * 1024 * 1024) } } });
    await fs.writeFile(path.join(f.user.directories.worlds, 'large.json'), content);
    const read = signal => f.service.world(f.user, { scope: f.scope, name: 'large' }, { signal });
    const first = read(), second = read();
    while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController(), queued = read(controller.signal);
    const rejected = assert.rejects(queued, error => error.name === 'AbortError'); controller.abort(); await rejected;
    const versions = JSON.parse((await f.service.versions(f.user, { scope: f.scope, names: ['large'] })).text);
    assert.equal(versions.versions.length, 1);
    assert.equal((await f.service.world(f.user, { scope: f.scope, name: 'large', cachedRevision: versions.versions[0].revision })).unchanged, true);
    const rest = Array.from({ length: 14 }, () => read());
    let completed = false;
    const all = Promise.all([first, second, ...rest]).then(value => { completed = true; return value; });
    while (!completed) { for (const release of releases.splice(0)) release(); await new Promise(resolve => setImmediate(resolve)); }
    for (const result of await all) assert.equal(JSON.parse(result.text).entries[0].content.length, 8 * 1024 * 1024);
    assert.equal(peak, 2); await f.service.dispose();
});

test('world reads reject file growth beyond the admitted size and dispose cancels queued reads', async t => {
    let f, grow = true, release;
    f = await setup(t, { beforeBodyRead: async ({ signal }) => {
        if (grow) { grow = false; await fs.appendFile(path.join(f.user.directories.worlds, 'large.json'), 'x'.repeat(8 * 1024 * 1024)); return; }
        await new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    } });
    await fs.writeFile(path.join(f.user.directories.worlds, 'large.json'), '{"entries":{}}');
    await assert.rejects(f.service.world(f.user, { scope: f.scope, name: 'large' }), error => error.code === 'WORLD_CHANGED');
    await fs.writeFile(path.join(f.user.directories.worlds, 'large.json'), '{"entries":{}}');
    const requests = Array.from({ length: 4 }, () => f.service.world(f.user, { scope: f.scope, name: 'large' }));
    const outcomes = Promise.allSettled(requests);
    while (!release) await new Promise(resolve => setImmediate(resolve));
    await f.service.dispose();
    assert.ok((await outcomes).every(result => result.status === 'rejected' && result.reason.name === 'AbortError'));
});


test('world admission bounds waiting requests without rejecting metadata reads', async t => {
    let entered = 0;
    const f = await setup(t, { beforeBodyRead: ({ signal }) => new Promise((resolve, reject) => {
        entered++; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
    await fs.writeFile(path.join(f.user.directories.worlds, 'world.json'), '{"entries":{}}');
    const outcomes = [];
    const requests = Array.from({ length: 35 }, () => f.service.world(f.user, { scope: f.scope, name: 'world' }).then(value => { outcomes.push({ value }); }, error => { outcomes.push({ error }); }));
    while (!outcomes.length || entered < 2) await new Promise(resolve => setImmediate(resolve));
    assert.equal(entered, 2); assert.equal(outcomes.length, 1); assert.equal(outcomes[0].error.code, 'WORLD_QUEUE_FULL');
    assert.equal(JSON.parse((await f.service.versions(f.user, { scope: f.scope, names: ['world'] })).text).versions.length, 1);
    await f.service.dispose(); await Promise.all(requests);
    assert.equal(outcomes.filter(item => item.error?.name === 'AbortError').length, 34);
});
