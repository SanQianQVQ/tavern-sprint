import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installStartupPatches, removeStartupPatches } from '../server/startup-patch.js';

const native = await fs.readFile(new URL('./fixtures/native-save-settings.js', import.meta.url), 'utf8');
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-save-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'public'));
    const file = path.join(root, 'public/script.js');
    await fs.writeFile(file, native);
    await installStartupPatches(root);
    return { root, file, source: await fs.readFile(file, 'utf8') };
}
function load(source, overrides = {}) {
    const calls = [], debounced = [], emitted = [], errors = [], state = { settings: null };
    const scope = {
        settingsReady: true, TempResponseLength: { isCustomized: () => false, restore: () => {} },
        saveSettingsDebounced: (...args) => debounced.push(args),
        firstRun: false, accountStorage: { getState: () => ({ unsaved: 'account' }) }, currentVersion: '1.19.1',
        name1: 'Unsaved name', active_character: 0, active_group: null, user_avatar: 'avatar', amount_gen: 100,
        max_context: 2048, main_api: 'openai', getWorldInfoSettings: () => ({ unsaved: 'world' }),
        textgen_settings: {}, swipes: true, horde_settings: {}, power_user: {}, extension_settings: { tavernSprint: { providers: { quickReplyRead: 'tavern' } }, anotherExtension: { unsaved: true } },
        tags: [], tag_map: {}, nai_settings: {}, kai_settings: {}, oai_settings: {}, background_settings: {}, proxies: [], selected_proxy: null,
        compressRequest: async options => options, getRequestHeaders: () => ({ 'X-CSRF-Token': 'real-header' }),
        fetch: async (url, options) => { calls.push({ url, options }); return Response.json({ result: 'ok' }); },
        eventSource: { emit: async name => emitted.push(name) }, event_types: { SETTINGS_UPDATED: 'updated' },
        console: { warn() {}, error() {} }, toastr: { error: (...args) => errors.push(args) }, t: chunks => chunks.join(''),
        ...overrides,
    };
    const module = new Function(...Object.keys(scope), 'state', `let settings; ${source.replaceAll('export ', '')}\nreturn { saveSettings, confirmed: typeof tavernSprintSaveSettingsConfirmed === 'function' ? tavernSprintSaveSettingsConfirmed : undefined, getSettings:()=>settings };`)(...Object.values(scope), state);
    return { ...module, scope, calls, debounced, emitted, errors };
}
test('confirmed native adapter awaits its exact response and retains the full current native payload', async t => {
    const f = await fixture(t); let release;
    const h = load(f.source, { fetch: (url, options) => { h.calls.push({ url, options }); return new Promise(resolve => { release = resolve; }); } });
    assert.equal(typeof h.confirmed, 'function');
    const controller = new AbortController(); let finished = false;
    const saved = h.confirmed(controller.signal).then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false); assert.equal(h.emitted.length, 0);
    assert.equal(h.calls[0].options.signal, controller.signal);
    assert.equal(h.calls[0].options.headers['X-CSRF-Token'], 'real-header');
    const payload = JSON.parse(h.calls[0].options.body);
    assert.equal(payload.username, 'Unsaved name');
    assert.deepEqual(payload.extension_settings.anotherExtension, { unsaved: true });
    release(Response.json({ result: 'ok' })); await saved;
    assert.equal(finished, true); assert.deepEqual(h.emitted, ['updated']);
});
test('confirmed failures throw while native save keeps its original toast and debounce semantics', async t => {
    const { source } = await fixture(t);
    for (const response of [() => Promise.resolve(new Response('', { status: 500 })), () => Promise.reject(new Error('offline'))]) {
        const h = load(source, { fetch: response });
        assert.equal(typeof h.confirmed, 'function');
        await assert.rejects(h.confirmed(), /Failed to save|offline/); assert.equal(h.errors.length, 0);
        await h.saveSettings(); assert.equal(h.errors.length, 1);
    }
    const notReady = load(source, { settingsReady: false });
    await assert.rejects(notReady.confirmed(), /尚未加载/);
    assert.equal(notReady.debounced.length, 0); await notReady.saveSettings(); assert.deepEqual(notReady.debounced, [[]]);
    let restored = 0;
    const custom = load(source, { TempResponseLength: { isCustomized: () => true, restore: () => restored++ } });
    await assert.rejects(custom.confirmed(), /临时生成长度/); assert.equal(restored, 0);
    await custom.saveSettings(1); assert.deepEqual(custom.debounced, [[2]]);
    await custom.saveSettings(3); assert.equal(restored, 1); assert.equal(custom.calls.length, 1);
});
test('confirmed save rejects late cancellation without publishing success or a settings update', async t => {
    const { source } = await fixture(t); let release;
    const h = load(source, { fetch: () => new Promise(resolve => { release = resolve; }) });
    assert.equal(typeof h.confirmed, 'function');
    const controller = new AbortController(); const pending = h.confirmed(controller.signal);
    await new Promise(resolve => setImmediate(resolve)); controller.abort(); release(Response.json({ result: 'ok' }));
    await assert.rejects(pending, { name: 'AbortError' }); assert.equal(h.emitted.length, 0); assert.equal(h.getSettings(), undefined);
});
test('save adapter installs and uninstalls exactly, preserves unrelated edits and rejects modified fragments', async t => {
    const f = await fixture(t);
    assert.notEqual(f.source, native);
    await installStartupPatches(f.root); assert.equal(await fs.readFile(f.file, 'utf8'), f.source);
    await fs.appendFile(f.file, '\n// unrelated\n'); await removeStartupPatches(f.root);
    assert.equal(await fs.readFile(f.file, 'utf8'), native + '\n// unrelated\n');
    await installStartupPatches(f.root);
    await fs.writeFile(f.file, (await fs.readFile(f.file, 'utf8')).replace('return tavernSprintSaveSettings(0, { signal });', 'return tavernSprintSaveSettings(1, { signal });'));
    await assert.rejects(removeStartupPatches(f.root), /Modified.*save/);
});

test('confirmed adapter rejects HTTP 200 write errors and malformed bodies before updating settings or emitting events', async t => {
    const { source } = await fixture(t);
    for (const body of ['{"code":"ENOSPC"}', '{}', '', 'not-json']) {
        const response = new Response(body, { status: 200 });
        const h = load(source, { fetch: async () => response });
        await assert.rejects(h.confirmed(), /未确认.*保存|JSON/);
        assert.equal(h.getSettings(), undefined);
        assert.deepEqual(h.emitted, []);
        assert.equal(response.bodyUsed, false);
    }
    const legacy = load(source, { fetch: async () => Response.json({ code: 'ENOSPC' }) });
    await legacy.saveSettings();
    assert.deepEqual(legacy.emitted, ['updated']);
});

test('confirmed adapter rejects both BaiBaoKu cached and merged responses before updating native state', async t => {
    const { source } = await fixture(t);
    for (const cache of ['hit', 'pending']) {
        const h = load(source, { fetch: async () => Response.json({ result: 'ok' }, { headers: { 'x-baibaoku-frontend-save-cache': cache } }) });
        await assert.rejects(h.confirmed(), /缓存/);
        assert.equal(h.getSettings(), undefined);
        assert.deepEqual(h.emitted, []);
    }
});
