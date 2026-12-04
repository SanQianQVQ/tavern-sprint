import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import * as features from '../shared/features.js';
import * as config from '../frontend/config.js';
import * as runtime from '../frontend/runtime.js';
import { applyStartupOwnership, reconcileCharacterOwnership, reconcileSettingsOwnership, settingsOwnershipTarget } from '../frontend/startup.js';

async function mount({ providers = {}, bridge, early = true, fastConfigResponse, requestResponse, nativeSave, nativeAvailable = true, legacyNative = false } = {}) {
    const dom = new JSDOM('<head></head><body><div id="extensions_settings2"></div><div id="chat"></div><div id="character_template"><img></div><div id="user_avatar_template"><img></div><div id="inline_avatar_template"><img></div></body>', {url:'http://localhost/',runScripts:'outside-only'});
    if (bridge && typeof bridge.settingsAccelerationEnabled === 'boolean' && !bridge.setSettingsAccelerationEnabled) bridge.setSettingsAccelerationEnabled = function (enabled) { this.settingsAccelerationEnabled = enabled; if (!enabled) this.lazyThemeLoadingEnabled = false; };
    const w = dom.window, calls = [], listeners = new Map(), toasts = [];
    Object.assign(w,{Request,Response,Headers,structuredClone,CSS:{supports:()=>true},__baibaokuEarlyBridge:bridge});
    Object.defineProperty(w.HTMLImageElement.prototype,'loading',{configurable:true,value:'eager'});
    const payload = {providers:{...features.defaultProviders(),...providers},baseline:'1.19.1',capabilities:Object.fromEntries(Object.entries(features.FEATURES).filter(([,v])=>v.server).map(([k])=>[k,{supported:true,reason:''}]))};
    w.fetch=async (url, options) => { if (url instanceof Request) { options = { method: url.method, headers: Object.fromEntries(url.headers), body: await url.clone().text(), signal: url.signal }; url = new URL(url.url).pathname; } calls.push({url,options}); if (requestResponse) { const result = requestResponse(url, options); if (result) return result; } return url.includes('fast-config') && fastConfigResponse ? fastConfigResponse() : Response.json(url.includes('fast-config') ? {ok:true,data:JSON.parse(options.body)} : url.endsWith('/config') && options?.method === 'POST' ? {...payload,providers:JSON.parse(options.body).providers} : url === '/api/settings/save' ? {result:'ok'} : payload); };
    if(early) w.__tavernSprintPlan=Promise.resolve(payload);
    const context={extensionSettings:{},eventTypes:{EXTENSION_SETTINGS_LOADED:'settled'},eventSource:{once:(name,callback)=>listeners.set(name,callback)},getRequestHeaders:()=>({'Content-Type':'application/json','X-CSRF-Token':'test'}),saveSettingsDebounced:()=>{}};
    w.SillyTavern={getContext:()=>context};
    w.toastr = { success: message => toasts.push({ type: 'success', message }), error: message => toasts.push({ type: 'error', message }) };
    w.__native = nativeAvailable ? { tavernSprintSaveSettingsConfirmed: async signal => {
        if (nativeSave) await nativeSave({ signal, context, w });
        const response = await w.fetch('/api/settings/save', { method: 'POST', headers: context.getRequestHeaders(), body: JSON.stringify({ extension_settings: context.extensionSettings }), signal });
        signal.throwIfAborted(); if (!response.ok) throw new Error(`Native save failed (${response.status})`);
        if (!legacyNative) {
            if (response.headers.has('x-baibaoku-frontend-save-cache')) throw new Error('缓存响应未确认新的保存');
            if ((await response.clone().json().catch(() => null))?.result !== 'ok') throw new Error('酒馆未确认本次设置保存成功');
        }
    } } : {};
    if (legacyNative) { w.__native.saveSettings = () => w.__nativeSave(); w.__nativeSave = w.__native.tavernSprintSaveSettingsConfirmed.bind(null, new AbortController().signal); delete w.__native.tavernSprintSaveSettingsConfirmed; }
    w.__testDeps={...features,...config,...runtime,applyStartupOwnership,reconcileCharacterOwnership,reconcileSettingsOwnership,settingsOwnershipTarget,installRuntime: options => runtime.installRuntime({...options,globals:w,document:w.document})};
    w.__registry={findExtension:()=>null,getExtensionManifest:()=>null};
    let source=await fs.readFile(new URL('../frontend/index.js',import.meta.url),'utf8');
    source=source.replace(/^import .+;\n/gm,'').replace("await import('/scripts/extensions.js')",'globalThis.__registry').replace("await import('/script.js')", 'globalThis.__native');
    await w.eval(`(async()=>{const {FEATURES,defaultProviders,normalizeProviders,providerOptions,detectCapabilities,installRuntime,applyStartupOwnership,reconcileCharacterOwnership,reconcileSettingsOwnership,settingsOwnershipTarget}=globalThis.__testDeps;\n${source}\n})()`);
    return {w,calls,listeners,context,toasts,dispose:()=>dom.window.close()};
}
const flush = () => new Promise(resolve=>setImmediate(resolve));
test('UI reuses early configuration without adding initialization requests',async()=>{
    const env=await mount();
    assert.equal(env.calls.length,0);
    await env.listeners.get('settled')();
    assert.equal(env.w.document.querySelectorAll('#tavern-sprint-settings select').length,Object.keys(features.FEATURES).length);
    env.dispose();
});
test('UI without early bootstrap obtains configuration in one request',async()=>{
    const env=await mount({early:false});
    assert.deepEqual(env.calls.map(c=>c.url),['/api/plugins/tavern-sprint/config']);
    env.dispose();
});
test('saved external intent is synchronized with disabled actual bridge on save and on a second switch',async()=>{
    const env=await mount({providers:{saveQueue:'baibaoku',quickReplyRead:'native'},bridge:{installed:true,settingsAccelerationEnabled:false}});
    env.w.document.querySelector('.ts-save').click(); await flush();
    let updates=env.calls.filter(c=>c.url.includes('fast-config'));
    assert.equal(updates.length,1); assert.equal(JSON.parse(updates[0].options.body).settingsAccelerationEnabled,true);
    env.w.document.querySelector('#ts-saveQueue').value='tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    updates=env.calls.filter(c=>c.url.includes('fast-config'));
    assert.equal(updates.length,2); assert.equal(JSON.parse(updates[1].options.body).settingsAccelerationEnabled,false);
    env.dispose();
});
test('saving ownership resynchronizes after another panel changes the bridge',async()=>{
    const bridge={installed:true,settingsAccelerationEnabled:true};
    const env=await mount({providers:{saveQueue:'baibaoku',quickReplyRead:'native'},bridge});
    await env.listeners.get('settled')();
    bridge.settingsAccelerationEnabled=false;
    env.w.document.querySelector('.ts-save').click(); await flush();
    const updates=env.calls.filter(c=>c.url.includes('fast-config'));
    assert.equal(updates.length,1); assert.equal(JSON.parse(updates[0].options.body).settingsAccelerationEnabled,true);
    env.dispose();
});
test('taking settings ownership disables the dependent BaiBaoKu lazy-theme optimization',async()=>{
    const env=await mount({providers:{saveQueue:'baibaoku',quickReplyRead:'native'},bridge:{installed:true,settingsAccelerationEnabled:true}});
    env.w.document.querySelector('#ts-saveQueue').value='tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    const update=env.calls.find(c=>c.url.includes('fast-config'));
    assert.equal(JSON.parse(update.options.body).lazyThemeLoadingEnabled,false);
    env.dispose();
});

test('explicit lazy mode takes only overlapping BaiBaoKu settings ownership',async()=>{
    const env=await mount({bridge:{installed:true,settingsAccelerationEnabled:true}});
    env.w.document.querySelector('#ts-saveQueue').value='native';
    env.w.document.querySelector('#ts-presetLazy').value='tavern';
    env.w.document.querySelector('.ts-save').click();await flush();
    const update=env.calls.find(c=>c.url.includes('fast-config'));
    assert.ok(update);
    assert.deepEqual(JSON.parse(update.options.body),{settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false});
    env.dispose();
});

test('mutually incompatible lazy and BaiBaoKu settings choices cause no writes',async()=>{
    const env=await mount({bridge:{installed:true,settingsAccelerationEnabled:true}});
    env.w.document.querySelector('#ts-saveQueue').value='baibaoku';
    env.w.document.querySelector('#ts-quickReplyLazy').value='tavern';
    const before=env.calls.length;
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.calls.length,before);
    assert.match(env.w.document.querySelector('.ts-feedback').textContent,/不能同时/);
    env.dispose();
});

test('loading descriptions distinguish compatibility and on-demand modes without promising an unrendered progress indicator',async t=>{
    const {w:window,dispose}=await mount({providers:{presetLazy:'tavern',quickReplyLazy:'tavern'}});
    t.after(dispose);
    const description=window.document.querySelector('#ts-settingsStreaming').parentElement.textContent;
    assert.match(description,/完整兼容模式/);
    assert.match(description,/按需模式/);
    const characters=window.document.querySelector('#ts-characterCatalog').parentElement.textContent;
    assert.match(characters,/首次.*全部卡片/);
    assert.doesNotMatch(characters,/显示进度/);
});

function characterBridge(enabled = true) {
    return { installed: true, settingsAccelerationEnabled: false, characterListAccelerationEnabled: enabled,
        setCharacterListAccelerationEnabled(value) { this.characterListAccelerationEnabled = value; return value; } };
}
test('character controls preserve explicit intent without startup writes and offer the real external owner', async t => {
    const env = await mount({ providers: { characterCatalog: 'tavern', characterStreaming: 'tavern' }, bridge: characterBridge() });
    t.after(env.dispose);
    assert.equal(env.calls.length, 0);
    for (const name of ['characterCatalog', 'characterStreaming']) assert.equal(env.w.document.querySelector('#ts-' + name).value, 'tavern');
    assert.equal(env.w.document.querySelector('#ts-characterCatalog option[value="baibaoku"]').disabled, false);
    assert.match(env.w.document.querySelector('#ts-characterCatalog').parentElement.textContent, /柏宝库正在读取/);
});
test('character owner can switch both directions while native never changes external flags', async t => {
    const external = characterBridge();
    const env = await mount({ providers: { quickReplyRead: 'native' }, bridge: external });
    t.after(env.dispose);
    const select = env.w.document.querySelector('#ts-characterCatalog');
    assert.equal(select.value, 'native');
    for (const owner of ['tavern', 'baibaoku', 'native']) {
        select.value = owner;
        env.w.document.querySelector('.ts-save').click(); await flush();
        assert.match(env.w.document.querySelector('.ts-feedback').textContent, /配置已保存/);
    }
    const updates = env.calls.filter(call => call.url.includes('fast-config'));
    assert.deepEqual(updates.map(call => JSON.parse(call.options.body)), [{ characterListAccelerationEnabled: false }, { characterListAccelerationEnabled: true }]);
    assert.equal(external.characterListAccelerationEnabled, true);
    assert.equal(external.settingsAccelerationEnabled, false);
});
test('UI rejects competing character readers before any writes and disables unavailable BaiBaoKu', async t => {
    const env = await mount({ bridge: characterBridge() }); t.after(env.dispose);
    env.w.document.querySelector('#ts-characterCatalog').value = 'baibaoku';
    env.w.document.querySelector('#ts-characterStreaming').value = 'tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.calls.length, 0);
    assert.match(env.w.document.querySelector('.ts-feedback').textContent, /不能同时/);
    const absent = await mount(); t.after(absent.dispose);
    assert.equal(absent.w.document.querySelector('#ts-characterCatalog option[value="baibaoku"]').disabled, true);
});
test('UI does not persist claimed character ownership when external update is denied or mismatched', async t => {
    for (const fastConfigResponse of [() => new Response('', { status: 403 }), () => Response.json({ ok: true, data: { characterListAccelerationEnabled: true } })]) {
        const env = await mount({ bridge: characterBridge(), fastConfigResponse }); t.after(env.dispose);
        env.w.document.querySelector('#ts-characterCatalog').value = 'tavern';
        env.w.document.querySelector('.ts-save').click(); await flush();
        assert.match(env.w.document.querySelector('.ts-feedback').textContent, /柏宝库角色接管失败/);
        assert.equal(env.calls.filter(call => call.url === '/api/plugins/tavern-sprint/config').length, 0);
        assert.equal(env.context.extensionSettings.tavernSprint, undefined);
    }
});

test('active character bridge without a setter disables both unavailable handover choices', async t => {
    const env = await mount({ bridge: { installed: true, characterListAccelerationEnabled: true } }); t.after(env.dispose);
    for (const name of ['characterCatalog', 'characterStreaming']) {
        assert.equal(env.w.document.querySelector(`#ts-${name} option[value="tavern"]`).disabled, true);
    }
    assert.equal(env.w.document.querySelector('#ts-characterCatalog option[value="baibaoku"]').disabled, true);
    assert.match(env.w.document.querySelector('#ts-characterCatalog').parentElement.textContent, /缺少可切换接口/);
});

test('successful identity change or page exit cancels a pending ownership save without later writes', async t => {
    for (const end of ['logout', 'login', 'pagehide', 'dispose']) {
        let release;
        const external = characterBridge();
        const env = await mount({ providers: { quickReplyRead: 'native' }, bridge: external, fastConfigResponse: () => new Promise(resolve => { release = resolve; }) }); t.after(env.dispose);
        env.w.document.querySelector('#ts-characterCatalog').value = 'tavern';
        env.w.document.querySelector('.ts-save').click(); await flush();
        if (end === 'pagehide') env.w.dispatchEvent(new env.w.Event('pagehide'));
        else if (end === 'dispose') await env.listeners.get('settled')();
        else await env.w.fetch(`/api/users/${end}`, { method: 'POST' });
        release(Response.json({ ok: true, data: { characterListAccelerationEnabled: false } })); await flush();
        assert.equal(external.characterListAccelerationEnabled, true, end);
        assert.equal(env.calls.filter(call => call.url === '/api/plugins/tavern-sprint/config').length, 0, end);
        assert.equal(env.context.extensionSettings.tavernSprint, undefined, end);
        assert.doesNotMatch(env.w.document.querySelector('.ts-feedback').textContent, /配置已保存/, end);
    }
});
test('configuration-only UI observes logout even when every optimization is native', async t => {
    const providers = Object.fromEntries(Object.keys(features.FEATURES).map(name => [name, 'native']));
    let release;
    const env = await mount({ providers, requestResponse: url => url === '/api/plugins/tavern-sprint/config' ? new Promise(resolve => { release = resolve; }) : undefined }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    await env.w.fetch('/api/users/logout', { method: 'POST' });
    release(Response.json({})); await flush();
    assert.equal(env.context.extensionSettings.tavernSprint, undefined);
    assert.doesNotMatch(env.w.document.querySelector('.ts-feedback').textContent, /配置已保存/);
});
test('settings fast-config body fulfillment after page exit cannot continue the save transaction', async t => {
    let release;
    const response = Response.json({ ok: true, data: { settingsAccelerationEnabled: true } });
    const originalJson = response.json.bind(response);
    response.json = async () => { await new Promise(resolve => { release = resolve; }); return originalJson(); };
    const env = await mount({ providers: { quickReplyRead: 'native' }, bridge: { installed: true, settingsAccelerationEnabled: false }, fastConfigResponse: () => response }); t.after(env.dispose);
    env.w.document.querySelector('#ts-saveQueue').value = 'baibaoku';
    env.w.document.querySelector('.ts-save').click(); await flush();
    env.w.dispatchEvent(new env.w.Event('pagehide')); release(); await flush();
    assert.equal(env.calls.filter(call => call.url === '/api/plugins/tavern-sprint/config').length, 0);
    assert.equal(env.context.extensionSettings.tavernSprint, undefined);
});
test('a failed logout leaves the pending user configuration transaction valid', async t => {
    let release;
    const external = characterBridge();
    const env = await mount({ providers: { quickReplyRead: 'native' }, bridge: external, fastConfigResponse: () => new Promise(resolve => { release = resolve; }), requestResponse: url => url === '/api/users/logout' ? new Response('', { status: 403 }) : undefined }); t.after(env.dispose);
    env.w.document.querySelector('#ts-characterCatalog').value = 'tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    await env.w.fetch('/api/users/logout', { method: 'POST' });
    release(Response.json({ ok: true, data: { characterListAccelerationEnabled: false } })); await flush();
    assert.equal(external.characterListAccelerationEnabled, false);
    assert.match(env.w.document.querySelector('.ts-feedback').textContent, /配置已保存/);
});

test('settings read choices stay selectable without startup writes when BaiBaoKu owns settings', async t => {
    const env = await mount({ bridge: { installed: true, settingsAccelerationEnabled: true,
        setSettingsAccelerationEnabled(value) { this.settingsAccelerationEnabled = value; this.lazyThemeLoadingEnabled = false; } } });
    t.after(env.dispose);
    assert.equal(env.calls.length, 0);
    for (const name of ['settingsStreaming', 'quickReplyRead']) {
        assert.equal(env.w.document.querySelector(`#ts-${name} option[value="tavern"]`).disabled, false, name);
    }
    assert.equal(env.w.document.querySelector('#ts-quickReplyRead').value, 'tavern');
});

test('settings read takeover confirms both persisted BaiBaoKu flags and the live bridge', async t => {
    for (const feature of ['settingsStreaming', 'quickReplyRead']) {
        const bridge = { installed: true, settingsAccelerationEnabled: true, lazyThemeLoadingEnabled: true,
            setSettingsAccelerationEnabled(value) { this.settingsAccelerationEnabled = value; if (!value) this.lazyThemeLoadingEnabled = false; } };
        const env = await mount({ providers: { quickReplyRead: 'native' }, bridge }); t.after(env.dispose);
        env.w.document.querySelector('#ts-saveQueue').value = 'native';
        env.w.document.querySelector('#ts-' + feature).value = 'tavern';
        env.w.document.querySelector('.ts-save').click(); await flush();
        const update = env.calls.find(call => call.url.includes('fast-config'));
        assert.ok(update, feature);
        assert.deepEqual(JSON.parse(update.options.body), { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: false });
        assert.equal(bridge.settingsAccelerationEnabled, false);
        assert.equal(bridge.lazyThemeLoadingEnabled, false);
    }
});

test('success toast waits for the current native persistence response, not the queued save or an older event', async t => {
    let release;
    const env = await mount({ nativeSave: () => new Promise(resolve => { release = resolve; }) }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.length, 0);
    assert.equal(env.w.document.querySelector('.ts-save').disabled, true);
    assert.doesNotMatch(env.w.document.querySelector('.ts-feedback').textContent, /已保存|已提交/);
    release(); await flush();
    assert.deepEqual(env.toasts.map(value => value.type), ['success']);
    assert.match(env.toasts[0].message, /刷新/);
    assert.equal(env.w.document.querySelector('.ts-save').disabled, false);
});
test('native failure and late logout report errors without any success toast and allow a new save', async t => {
    let attempt = 0;
    const env = await mount({ nativeSave: async () => { if (++attempt === 1) throw new Error('native failed'); } }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.deepEqual(env.toasts.map(value => value.type), ['error']);
    assert.match(env.toasts[0].message, /native failed/);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.deepEqual(env.toasts.map(value => value.type), ['error', 'success']);
    let release;
    const ended = await mount({ nativeSave: () => new Promise(resolve => { release = resolve; }) }); t.after(ended.dispose);
    ended.w.document.querySelector('.ts-save').click(); await flush();
    await ended.w.fetch('/api/users/logout', { method: 'POST' });
    release(); await flush();
    assert.deepEqual(ended.toasts.map(value => value.type), ['error']);
    assert.doesNotMatch(ended.w.document.querySelector('.ts-feedback').textContent, /已保存/);
});
test('missing confirmation adapter stops before writes and explains server restart versus page refresh', async t => {
    const env = await mount({ nativeAvailable: false }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.calls.length, 0);
    assert.deepEqual(env.toasts.map(value => value.type), ['error']);
    assert.match(env.toasts[0].message, /服务器/);
    assert.match(env.toasts[0].message, /刷新/);
});
test('a successful HTTP response with different TavernSprint providers is not full configuration success', async t => {
    const env = await mount({ requestResponse: (url, options) => url.endsWith('/config') && options?.method === 'POST' ? Response.json({ providers: {} }) : undefined }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.deepEqual(env.toasts.map(value => value.type), ['error']);
    assert.equal(env.calls.filter(call => call.url === '/api/settings/save').length, 0);
});

test('frontend-only installations keep native saving and confirm separate requests on consecutive saves', async t => {
    const env = await mount({ early: false, legacyNative: true, requestResponse: (url, options) => url.endsWith('/config') && options?.method !== 'POST' ? new Response('', { status: 404 }) : undefined }); t.after(env.dispose);
    env.context.extensionSettings.otherUnsaved = { preserved: true };
    for (let index = 0; index < 2; index++) {
        env.w.document.querySelector('.ts-save').click(); await flush();
        assert.equal(env.toasts.at(-1).type, 'success');
    }
    const saves = env.calls.filter(call => call.url === '/api/settings/save').map(call => JSON.parse(call.options.body));
    assert.equal(saves.length, 2);
    assert.notEqual(saves[0].extension_settings.tavernSprint.saveRequestId, saves[1].extension_settings.tavernSprint.saveRequestId);
    assert.deepEqual(saves[1].extension_settings.otherUnsaved, { preserved: true });
    assert.equal(env.calls.filter(call => call.url.endsWith('/config') && call.options?.method === 'POST').length, 0);
});
test('BaiBaoKu dependency mismatch fails before native persistence and raises an error toast', async t => {
    const env = await mount({ bridge: { installed: true, settingsAccelerationEnabled: true }, fastConfigResponse: () => Response.json({ ok: true, data: { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: true } }) }); t.after(env.dispose);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.deepEqual(env.toasts.map(value => value.type), ['error']);
    assert.match(env.toasts[0].message, /主题/);
    assert.equal(env.calls.filter(call => call.url === '/api/settings/save').length, 0);
});

test('native HTTP 200 disk failure cannot produce a success toast in either save path', async t => {
    for (const legacyNative of [false, true]) {
        const env = await mount({ legacyNative, requestResponse: url => url === '/api/settings/save' ? Response.json({ code: 'ENOSPC' }) : undefined }); t.after(env.dispose);
        env.w.document.querySelector('.ts-save').click(); await flush();
        assert.deepEqual(env.toasts.map(value => value.type), ['error']);
        assert.match(env.toasts[0].message, /未确认.*保存/);
        assert.equal(env.w.document.querySelector('.ts-save').disabled, false);
    }
});
