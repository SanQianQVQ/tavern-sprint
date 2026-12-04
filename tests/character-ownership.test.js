import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installRuntime } from '../frontend/runtime.js';
import { readCharacterCatalog } from '../frontend/character-catalog.js';
import { readStartup, applyStartupOwnership, reconcileCharacterOwnership } from '../frontend/startup.js';

const init = { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }, body: '{}' };
const plan = providers => ({ providers, capabilities: { characterCatalog: { supported: true }, characterStreaming: { supported: true } } });
function bridge(enabled = true) {
    return { installed: true, settingsAccelerationEnabled: true, lazyThemeLoadingEnabled: true, characterListAccelerationEnabled: enabled,
        setCharacterListAccelerationEnabled(value) { this.characterListAccelerationEnabled = Boolean(value); return this.characterListAccelerationEnabled; } };
}
function setup(providers, external = bridge(), update = Response.json({ ok: true, data: { characterListAccelerationEnabled: false } })) {
    const calls = [], globals = { __baibaokuEarlyBridge: external };
    return { calls, external, options: { globals, planPromise: Promise.resolve(plan(providers)), fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/fast-config')) return update;
        if (url.endsWith('/query')) return Response.json({ generation: 'g', total: 0, items: [], nextCursor: null });
        if (url.endsWith('/startup/characters')) return new Response('{"type":"start","protocol":1,"kind":"characters","shape":"array"}\n{"type":"end","fields":0,"items":0,"arrays":{}}\n', { headers: { 'content-type': 'text/x-ndjson' } });
        if (url === '/api/characters/all') return Response.json([]);
        throw Error('Unexpected read ' + url);
    } } };
}
test('persisted TavernSprint catalog intent hands over before the first character read', async () => {
    const h = setup({ characterCatalog: 'tavern' });
    const result = await readCharacterCatalog(init, h.options);
    assert.deepEqual(result?.data, []);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/plugins/baibaoku/v1/fast-config', '/api/plugins/tavern-sprint/catalog/characters/query']);
    assert.deepEqual(JSON.parse(h.calls[0].options.body), { characterListAccelerationEnabled: false });
    assert.equal(h.calls[0].options.headers['X-CSRF-Token'], 'test');
    assert.equal(h.external.characterListAccelerationEnabled, false);
    assert.equal(h.external.settingsAccelerationEnabled, true);
    assert.equal(h.external.lazyThemeLoadingEnabled, true);
});
test('character streaming uses the same verified handover rather than the native full reader', async () => {
    const h = setup({ characterStreaming: 'tavern' });
    assert.deepEqual((await readStartup('characters', init, h.options)).data, []);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/plugins/baibaoku/v1/fast-config', '/api/plugins/tavern-sprint/startup/characters']);
});
test('native choice is read-only and missing BaiBaoKu leaves the existing TavernSprint fast path unchanged', async () => {
    const native = setup({ characterCatalog: 'native', characterStreaming: 'native' });
    assert.equal(await readCharacterCatalog(init, native.options), null);
    await readStartup('characters', init, native.options);
    assert.deepEqual(native.calls.map(call => call.url), ['/api/characters/all']);
    assert.equal(native.external.characterListAccelerationEnabled, true);
    const absent = setup({ characterCatalog: 'tavern' }, null);
    await readCharacterCatalog(init, absent.options);
    assert.deepEqual(absent.calls.map(call => call.url), ['/api/plugins/tavern-sprint/catalog/characters/query']);
});
test('failed or mismatched persisted handover cannot trigger a full native character read', async () => {
    for (const update of [new Response('', { status: 403 }), Response.json({ ok: false }), Response.json({ ok: true, data: { characterListAccelerationEnabled: true } })]) {
        const h = setup({ characterCatalog: 'tavern' }, bridge(), update);
        await assert.rejects(readCharacterCatalog(init, h.options), /柏宝库/);
        assert.equal(h.calls.length, 1);
        assert.equal(h.external.characterListAccelerationEnabled, true);
    }
});
test('unavailable or non-mutating installed bridge blocks explicit handover without claiming success', async () => {
    for (const external of [{ installed: true, characterListAccelerationEnabled: true }, { ...bridge(), setCharacterListAccelerationEnabled() {} }]) {
        const h = setup({ characterCatalog: 'tavern' }, external);
        await assert.rejects(readCharacterCatalog(init, h.options), /柏宝库/);
        assert.ok(h.calls.every(call => call.url.endsWith('/fast-config')));
    }
});
test('BaiBaoKu character choice enables its reader and cannot compete with TavernSprint streaming', async () => {
    const h = setup({ characterCatalog: 'baibaoku' }, bridge(false), Response.json({ ok: true, data: { characterListAccelerationEnabled: true } }));
    assert.equal(await readCharacterCatalog(init, h.options), null);
    await readStartup('characters', init, h.options);
    assert.equal(h.external.characterListAccelerationEnabled, true);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/plugins/baibaoku/v1/fast-config', '/api/characters/all']);
    const conflicting = setup({ characterCatalog: 'baibaoku', characterStreaming: 'tavern' });
    await assert.rejects(readCharacterCatalog(init, conflicting.options), /不能同时/);
    assert.equal(conflicting.calls.length, 0);
    const absent = setup({ characterCatalog: 'baibaoku' }, null);
    await assert.rejects(readStartup('characters', init, absent.options), /柏宝库/);
    assert.equal(absent.calls.length, 0);
});
test('character ownership capabilities expose only the actual bridge and allow explicit conflict resolution', () => {
    const caps = applyStartupOwnership(plan({}).capabilities, { __baibaokuEarlyBridge: bridge() });
    assert.equal(caps.characterCatalog.providerAvailability?.baibaoku.available, true);
    for (const name of ['characterCatalog', 'characterStreaming']) {
        assert.equal(caps[name].supported, false);
        assert.equal(caps[name].conflict, true);
        assert.equal(caps[name].underlyingSupported, true);
        assert.equal(caps[name].startupConflict, undefined);
    }
});

test('inactive bridge placeholder does not block TavernSprint or add startup requests', async () => {
    const h = setup({ characterCatalog: 'tavern' }, { installed: false });
    assert.deepEqual((await readCharacterCatalog(init, h.options)).data, []);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/plugins/tavern-sprint/catalog/characters/query']);
});


test('caller cancellation after real JSON fulfillment prevents live character handover', async () => {
    const controller = new AbortController(), external = bridge();
    const response = Response.json({ ok: true, data: { characterListAccelerationEnabled: false } });
    const nativeJson = response.json.bind(response);
    response.json = () => { const parsed = nativeJson(); parsed.then(() => controller.abort()); return parsed; };
    await assert.rejects(reconcileCharacterOwnership(plan({ characterCatalog: 'tavern' }), { ...init, signal: controller.signal }, { globals: { __baibaokuEarlyBridge: external }, fetchImpl: async () => response }), { name: 'AbortError' });
    assert.equal(external.characterListAccelerationEnabled, true);
});
test('an already cancelled ownership transaction never sends configuration writes', async () => {
    const controller = new AbortController(); controller.abort(); let writes = 0;
    await assert.rejects(reconcileCharacterOwnership(plan({ characterCatalog: 'tavern' }), { ...init, signal: controller.signal }, { globals: { __baibaokuEarlyBridge: bridge() }, fetchImpl: async () => { writes++; } }), { name: 'AbortError' });
    assert.equal(writes, 0);
});
test('already-disabled BaiBaoKu needs no setter or configuration write for TavernSprint reads', async () => {
    const h = setup({ characterCatalog: 'tavern' }, { installed: true, characterListAccelerationEnabled: false });
    assert.deepEqual((await readCharacterCatalog(init, h.options)).data, []);
    assert.equal(h.calls.length, 1);
    assert.ok(h.calls[0].url.endsWith('/query'));
});
test('unavailable explicit character routes fail without falling back to complete native cards', async () => {
    for (const status of [404, 503]) {
        for (const feature of ['characterCatalog', 'characterStreaming']) {
            const h = setup({ [feature]: 'tavern' });
            const original = h.options.fetchImpl;
            h.options.fetchImpl = async (url, options) => url.endsWith('/fast-config') ? original(url, options) : (h.calls.push({ url, options }), new Response('', { status }));
            await assert.rejects(feature === 'characterCatalog' ? readCharacterCatalog(init, h.options) : readStartup('characters', init, h.options));
            assert.ok(h.calls.every(call => call.url !== '/api/characters/all'));
            assert.equal(h.calls.length, 2);
        }
    }
});


function runtimeRead(t, feature) {
    const h = setup({ [feature]: 'tavern' });
    const dom = new JSDOM('', { url: 'http://localhost/' });
    t.after(() => dom.window.close());
    const globals = dom.window;
    Object.assign(globals, { Request, Response, Headers, fetch: h.options.fetchImpl, __baibaokuEarlyBridge: h.external });
    const runtime = installRuntime({ globals, configurationWrites: true });
    t.after(() => runtime.dispose());
    const exit = () => globals.dispatchEvent(new globals.Event('pagehide'));
    const options = { ...h.options, globals, fetchImpl: globals.fetch };
    return { ...h, globals, runtime, exit, options, read: () => feature === 'characterCatalog' ? readCharacterCatalog(init, options) : readStartup('characters', init, options) };
}
test('native character readers do not issue reads when the page closes between handover and reader resumption', async t => {
    for (const feature of ['characterCatalog', 'characterStreaming']) {
        const h = runtimeRead(t, feature);
        h.external.setCharacterListAccelerationEnabled = value => { h.external.characterListAccelerationEnabled = value; queueMicrotask(h.exit); };
        await assert.rejects(h.read(), { name: 'AbortError' });
        assert.deepEqual(h.calls.map(call => call.url), ['/api/plugins/baibaoku/v1/fast-config']);
        assert.equal(h.globals.__tavernSprintCharacterSearch, undefined);
    }
});
test('character readers retain their entry lifetime across a pending plan and a replacement runtime', async t => {
    for (const feature of ['characterCatalog', 'characterStreaming']) {
        const h = runtimeRead(t, feature);
        let release; h.options.planPromise = new Promise(resolve => { release = resolve; });
        const reading = h.read();
        await h.runtime.dispose();
        const replacement = installRuntime({ globals: h.globals, configurationWrites: true });
        t.after(() => replacement.dispose());
        release(plan({ [feature]: 'tavern' }));
        await assert.rejects(reading, { name: 'AbortError' });
        assert.equal(h.calls.length, 0);
    }
});
test('character result parsing and index polling cannot publish or continue after page exit', async t => {
    for (const phase of ['catalog-result', 'index-status', 'stream-result']) {
        const h = runtimeRead(t, phase === 'stream-result' ? 'characterStreaming' : 'characterCatalog');
        h.external.characterListAccelerationEnabled = false;
        h.options.wait = async () => {};
        const requests = [];
        h.options.fetchImpl = async url => {
            requests.push(url);
            if (phase === 'stream-result') {
                const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"type":"start","protocol":1,"kind":"characters","shape":"array"}\n{"type":"end","fields":0,"items":0,"arrays":{}}\n')); controller.close(); queueMicrotask(h.exit); } });
                return new Response(body, { headers: { 'content-type': 'text/x-ndjson' } });
            }
            if (phase === 'index-status' && url.endsWith('/query')) return Response.json({ state: 'building' }, { status: 202 });
            const response = Response.json(phase === 'index-status' ? { state: 'ready' } : { generation: 'g', total: 0, items: [], nextCursor: null });
            const nativeJson = response.json.bind(response);
            response.json = () => { const parsed = nativeJson(); parsed.then(h.exit); return parsed; };
            return response;
        };
        await assert.rejects(h.read(), { name: 'AbortError' });
        assert.equal(h.globals.__tavernSprintCharacterSearch, undefined);
        assert.equal(requests.length, phase === 'index-status' ? 2 : 1);
    }
});
