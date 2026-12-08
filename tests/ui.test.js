import { installDebugLog } from '../frontend/debug-log.js';
import * as workbench from '../frontend/workbench.js';
import { installChatProgressPreference } from '../frontend/chat-progress-preference.js';
import { createI18n, LANGUAGES } from '../frontend/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import * as features from '../shared/features.js';
import { TERMS_VERSION } from '../shared/terms.js';
import { hasCurrentConsent } from '../frontend/consent.js';
import * as config from '../frontend/config.js';
import * as runtime from '../frontend/runtime.js';
import * as updates from '../frontend/updates.js';
import { installResourceProvenance } from '../frontend/resource-provenance.js';
import { createCachePanel } from '../frontend/cache-panel.js';
import { createCdnPanel } from '../frontend/cdn-panel.js';
import { createDiagnostics } from '../frontend/diagnostics.js';
import { cacheCapability } from '../frontend/cache-capabilities.js';
import { assetCacheRequested, installAssetCache } from '../frontend/asset-cache.js';
import { createConnectionMonitor } from '../frontend/connection.js';
import { installTransferPanel, transferPanelMarkup } from '../frontend/transfer-panel.js';
import { createChatUploadOwnership, chatUploadCompanion } from '../frontend/companion-upload.js';
import { browserUploadEncodings } from '../frontend/upload-compression.js';
import { applyStartupOwnership, reconcileCharacterOwnership, reconcileSettingsOwnership, reconcileToolkitOwnership, captureCompanionOwnership, settingsOwnershipTarget, validateCharacterOwnership } from '../frontend/startup.js';

async function mount({ indexedDB, browserCache = false, frontendVersion = null, serverVersion, language = 'zh-CN', preference, compression, providers = {}, configuredProviders, bridge, early = true, launcherConsent, fastConfigResponse, requestResponse, nativeSave, nativeAvailable = true, legacyNative = false, appReady = false, appReadyAlready = false, core = [], assetRuntime, earlyWork, extensionSettings = {} } = {}) {
    const dom = new JSDOM('<head></head><body><div id="extensions_settings2"></div><div id="chat"></div><div id="character_template"><img></div><div id="user_avatar_template"><img></div><div id="inline_avatar_template"><img></div></body>', {url:'http://localhost/',runScripts:'outside-only'});
    if (bridge && typeof bridge.settingsAccelerationEnabled === 'boolean' && !bridge.setSettingsAccelerationEnabled) bridge.setSettingsAccelerationEnabled = function (enabled) { this.settingsAccelerationEnabled = enabled; if (!enabled) this.lazyThemeLoadingEnabled = false; };
    dom.window.localStorage.setItem('language', language);
    if (preference) dom.window.localStorage.setItem('tavernSprint.language', preference);
    const localization = createI18n({globals:dom.window,loadLocale:async code=>JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url),'utf8'))});
    const w = dom.window, calls = [], listeners = new Map(), toasts = [], idle = [];
    if (appReady) { w.requestIdleCallback = callback => { idle.push(callback); return idle.length; }; w.cancelIdleCallback = () => {}; }
    Object.assign(w,{Request,Response,Headers,structuredClone,indexedDB,CSS:{supports:()=>true},__baibaokuEarlyBridge:bridge});
    Object.defineProperty(w.HTMLImageElement.prototype,'loading',{configurable:true,value:'eager'});
    if (browserCache) { Object.assign(w,{isSecureContext:true,caches:{}}); Object.defineProperty(w.navigator,'serviceWorker',{value:browserCache.service || {},configurable:true}); if (browserCache.MessageChannel) w.MessageChannel=browserCache.MessageChannel; }
    const payload = {version:serverVersion,compression,core,...(configuredProviders?{configuredProviders}:{}),providers:{...features.defaultProviders(),...providers},baseline:'1.19.1',capabilities:Object.fromEntries(Object.entries(features.FEATURES).filter(([,v])=>v.server).map(([k])=>[k,{supported:true,reason:''}]))};
    w.fetch=async (url, options) => { if (url instanceof Request) { options = { method: url.method, headers: Object.fromEntries(url.headers), body: await url.clone().text(), signal: url.signal }; url = new URL(url.url).pathname; } calls.push({url,options}); if (requestResponse) { const result = requestResponse(url, options); if (result) return result; } if (url.endsWith('/updates/status')) return Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.1'},capabilities:{canCheck:true,canStage:true}}); if (url.endsWith('/updates/policy')) return Response.json({policy:JSON.parse(options.body),isAdmin:true,server:{currentVersion:'0.1.1'},capabilities:{canCheck:true,canStage:true}}); return url.includes('fast-config') && fastConfigResponse ? fastConfigResponse() : Response.json(url.includes('fast-config') ? {ok:true,data:JSON.parse(options.body)} : url.endsWith('/config') && options?.method === 'POST' ? {...payload,providers:JSON.parse(options.body).providers} : url === '/api/settings/save' ? {result:'ok'} : payload); };
    if(early) w.__tavernSprintPlan=Promise.resolve(payload);
    w.__tavernSprintAssetCache=assetRuntime?{snapshot:()=>({active:true,sourceTracking:false}),...assetRuntime}:undefined;w.__tavernSprintEarly=earlyWork;
    const context={extensionSettings,eventTypes:{EXTENSION_SETTINGS_LOADED:'settled',...(appReady?{APP_READY:'ready'}:{})},eventSource:{once:(name,callback)=>{listeners.set(name,callback);if(appReadyAlready&&name==='ready')callback();}},getRequestHeaders:()=>({'Content-Type':'application/json','X-CSRF-Token':'test'}),saveSettingsDebounced:()=>{}};
    w.SillyTavern={getContext:()=>context};
    // index.js is reached only after the separate consent bootstrap has verified acceptance.
    w.__tavernSprintConsentAccepted = true;
    w.__tavernSprintConsent = launcherConsent;
    w.toastr = { info: message => toasts.push({ type: 'info', message }), warning: message => toasts.push({ type: 'warning', message }), success: message => toasts.push({ type: 'success', message }), error: message => toasts.push({ type: 'error', message }) };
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
    w.__testDeps={installDebugLog:()=>installDebugLog(w),...workbench,installChatProgressPreference:options=>installChatProgressPreference({...options,globals:w,i18n:localization}),installTheme:options=>workbench.installTheme({...options,globals:w}),installLayout:options=>workbench.installLayout({...options,globals:w}),installResourceProvenance:options=>installResourceProvenance({...options,globals:w}),getI18n:()=>localization,LANGUAGES,createCachePanel,createCdnPanel,createCacheManager:()=>({summary:async()=>({categories:[],entries:0,bytes:0}),dispose(){}}),createDiagnostics: options => createDiagnostics({...options,globals:w}),cacheCapability:(name,capability)=>cacheCapability(name,capability,w),createConnectionMonitor,assetCacheRequested,installAssetCache:options=>installAssetCache({...options,globals:w}),...features,...config,...runtime,...updates,applyStartupOwnership,reconcileCharacterOwnership,reconcileSettingsOwnership,captureCompanionOwnership:providers=>captureCompanionOwnership(providers,{globals:w}),reconcileToolkitOwnership:providers=>reconcileToolkitOwnership(providers,{globals:w}),settingsOwnershipTarget,validateCharacterOwnership,installRuntime: options => runtime.installRuntime({...options,globals:w,document:w.document})};
    Object.assign(w.__testDeps,{installTransferPanel,transferPanelMarkup,createChatUploadOwnership,chatUploadCompanion,browserUploadEncodings,hasCurrentConsent});
    w.__registry={findExtension:()=>null,getExtensionManifest:()=>frontendVersion ? {version:frontendVersion} : null,extensionTypes:{'third-party/tavern-sprint':'local'}};
    let source=await fs.readFile(new URL('../frontend/index.js',import.meta.url),'utf8');
    source=source.replace(/^import .+;\n/gm,'').replace("await import('/scripts/extensions.js')",'globalThis.__registry').replace("await import('/script.js')", 'globalThis.__native').replaceAll('import.meta.url', '"http://localhost/scripts/extensions/third-party/tavern-sprint/frontend/index.js"');
    await w.eval(`(async()=>{const {installDebugLog,installChatProgressPreference,compactStatus,createSectionNavigation,installTheme,installLayout,iconMarkup,installResourceProvenance,getI18n,LANGUAGES,createCachePanel,createCdnPanel,createCacheManager,createDiagnostics,statusTone,cacheCapability,createConnectionMonitor,assetCacheRequested,installAssetCache,ASSET_CACHE_FEATURES,FEATURES,defaultProviders,normalizeProviders,providerOptions,featureStatus,extensionUpdateTarget,createUpdateClient,waitForUpdateReadiness,detectCapabilities,installRuntime,installCompanionControls,applyStartupOwnership,reconcileCharacterOwnership,reconcileSettingsOwnership,reconcileToolkitOwnership,captureCompanionOwnership,settingsOwnershipTarget,validateCharacterOwnership,installTransferPanel,transferPanelMarkup,createChatUploadOwnership,chatUploadCompanion,browserUploadEncodings,hasCurrentConsent}=globalThis.__testDeps;\n${source}\nawait languageInitialization;\n})()`).catch(error=>{dom.window.close();throw error;});
    return {w,calls,listeners,context,toasts,localization,runIdle:()=>idle.shift()?.(),dispose:()=>dom.window.close()};
}
const flush = () => new Promise(resolve=>setImmediate(resolve));

const previewRelease = { id: 42, tag: 'v0.1.31-beta.1', version: '0.1.31-beta.1', channel: 'preview', commit: 'a'.repeat(40) };
const stableRelease = { id: 41, tag: 'v0.1.30', version: '0.1.30', channel: 'stable', commit: 'b'.repeat(40) };
const pairedRestartGuide = '暂存更新不会改变当前正在运行的版本。请保存聊天后重启酒馆，再刷新页面。请在全过程中保持互联网连接。';
function pairedStatus({ channel = 'stable', release = null, pending, message, admin = true, state = pending ? 'staged' : 'idle', policy = { checkEnabled: true, autoUpdate: false } } = {}) {
    return {
        policy, isAdmin: admin, server: { currentVersion: '0.1.27' },
        capabilities: { canPair: admin, canCheck: true, canStage: false, frontend: { canCheck: false, canUpdate: false } },
        paired: { channel, release, state, pending, message },
    };
}

function selectUpdateChannel(document, value) {
    const input = document.querySelector(`#ts-update-channel input[value="${value}"]`);
    input.checked = true;
    input.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
}
const currentUpdateChannel = document => document.querySelector('#ts-update-channel input:checked')?.value;

test('paired maintenance reviews and prepares the preview, then cancels without changing either installed version', async t => {
    let pending;
    const env = await mount({ frontendVersion: '0.1.28', serverVersion: '0.1.27', requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(pairedStatus({ pending }));
        if (url.endsWith('/pair/check')) return Response.json({ candidate: previewRelease, current: false });
        if (url.endsWith('/pair/prepare')) { pending = previewRelease; return Response.json(pairedStatus({ pending })); }
        if (url.endsWith('/pair/cancel')) { pending = undefined; return Response.json(pairedStatus()); }
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    const channel = read('#ts-update-channel');
    assert.equal(currentUpdateChannel(env.w.document), 'stable');
    assert.equal(read('.ts-install-update').disabled, true);
    assert.equal(read('.ts-stage-update').disabled, true);
    selectUpdateChannel(env.w.document, 'preview'); await flush();
    assert.equal(read('.ts-pair-target-version').textContent, previewRelease.version);
    assert.equal(read('.ts-pair-install').textContent, '更新前后端');
    read('.ts-pair-install').click();
    assert.equal(read('.ts-pair-confirm').hidden, false);
    assert.equal(read('.ts-pair-target-version').textContent, previewRelease.version);
    assert.equal(env.w.document.activeElement, read('.ts-pair-prepare'));
    assert.equal(env.calls.some(call => call.url.endsWith('/pair/prepare')), false);
    read('.ts-pair-prepare').click(); await flush();
    assert.equal(read('.ts-maintenance-frontend-version').textContent, '0.1.28');
    assert.equal(read('.ts-maintenance-server-version').textContent, '0.1.27');
    assert.equal(read('.ts-running-channel-name').textContent, '正式版');
    const slot = read('.ts-pair-slot');
    assert.equal(slot.dataset.pairState, 'staged');
    assert.equal(slot.querySelector('.ts-pair-target-name').textContent, '待重启');
    assert.equal(slot.querySelector('.ts-pair-target-version').textContent, previewRelease.version);
    assert.equal(slot.querySelector('p.ts-pair-restart').textContent, pairedRestartGuide);
    assert.equal(slot.querySelector('.ts-pair-restart').hidden, false);
    assert.equal(read('.ts-update-check-enabled').disabled, true);
    assert.equal(channel.disabled, true);
    assert.equal(read('.ts-pair-cancel').hidden, false);
    const prepare = env.calls.find(call => call.url.endsWith('/pair/prepare'));
    assert.deepEqual(JSON.parse(prepare.options.body), { extensionName: 'tavern-sprint', global: false, channel: 'preview', releaseId: previewRelease.id, commit: previewRelease.commit });
    read('.ts-pair-cancel').click(); await flush();
    assert.equal(currentUpdateChannel(env.w.document), 'stable');
    assert.equal(read('.ts-pair-cancel').hidden, true);
    assert.equal(read('.ts-pair-target-name').textContent, '已取消暂存');
    assert.equal(read('.ts-pair-restart').hidden, true);
    assert.equal(read('.ts-pair-install').hidden, true);
    assert.equal(env.calls.some(call => /\/(frontend\/update|updates\/stage)$/.test(call.url)), false);
});

test('release notes open on demand, discard late responses, and keep running and staged identities separate', async t => {
    let finishStatus, finishFirstRead, pending;
    const stableCandidate = { id: 43, tag: 'v0.1.31', version: '0.1.31', channel: 'stable', commit: 'c'.repeat(40) };
    const reads = [];
    const status = () => {
        const value = pairedStatus({ release: stableRelease, pending });
        value.server = { currentVersion: stableRelease.version, currentCommit: stableRelease.commit };
        value.paired.candidate = stableCandidate;
        return value;
    };
    const env = await mount({ frontendVersion: stableRelease.version, serverVersion: stableRelease.version, requestResponse(url, options) {
        if (url.endsWith('/updates/status')) return new Promise(resolve => { finishStatus = resolve; });
        if (url.endsWith('/pair/check')) return Response.json({ candidate: previewRelease, current: false });
        if (url.endsWith('/pair/prepare')) { pending = previewRelease; return Response.json(status()); }
        if (url.endsWith('/pair/cancel')) { pending = undefined; return Response.json(status()); }
        if (url.includes('/release-notes?')) {
            reads.push(Object.fromEntries(new URL(url, 'http://localhost').searchParams));
            assert.equal(options.method, 'GET');
            if (reads.length === 1) return new Promise(resolve => { finishFirstRead = resolve; });
            if (reads.length === 2) return Response.json({ body: null });
            return Response.json({ error: 'Upstream unavailable', code: 'UPDATE_RELEASES_UNAVAILABLE' }, { status: 502 });
        }
    } });
    t.after(env.dispose);
    const doc = env.w.document, read = selector => doc.querySelector(selector);
    const running = read('[aria-controls="ts-running-release-notes"]');
    const target = read('[aria-controls="ts-target-release-notes"]');
    read('#ts-tab-maintenance').click();
    assert.equal(running.disabled, true);
    assert.equal(target.hidden, true);
    running.click();
    assert.equal(read('#ts-running-release-notes').hidden, true);
    finishStatus(Response.json(status())); await flush();
    assert.equal(running.disabled, false);
    running.focus();
    assert.equal(doc.activeElement, running);
    const runningHeading = read('.ts-running-channel');
    assert.equal(running.parentElement, runningHeading);
    assert.ok(runningHeading.contains(read('.ts-running-channel-name')));
    assert.equal(running.getAttribute('aria-describedby'), 'ts-running-title ts-running-release-version');
    assert.equal(read('.ts-update-summary [data-component] button'), null);
    assert.equal(target.hidden, false);
    const title = read('.ts-pair-target-name');
    const announcement = read('.ts-pair-target-announcement');
    assert.ok(target.parentElement.contains(title));
    assert.equal(title.hasAttribute('role'), false);
    assert.equal(announcement.getAttribute('role'), 'status');
    assert.ok(announcement.classList.contains('sr-only'));
    assert.equal(announcement.closest('[hidden], [aria-hidden="true"]'), null);
    assert.equal(target.closest('[role="status"]'), null);
    assert.equal(announcement.textContent, `可安装版本 · 正式版 · ${stableCandidate.version}`);
    assert.equal(target.getAttribute('aria-describedby'), 'ts-pair-target-name ts-target-release-version');
    assert.equal(read('.ts-pair-release button'), null);
    assert.equal(read('.ts-release-tooltip, .ts-release-notes-toggle[title], .ts-release-notes-toggle[aria-label]'), null);
    for (const button of [running, target]) {
        assert.equal(button.textContent.trim(), '更新说明');
        assert.equal(button.querySelector('svg').getAttribute('aria-hidden'), 'true');
        assert.equal(button.getAttribute('aria-expanded'), 'false');
    }
    for (const [locale, label] of [['en', 'Release notes'], ['ar', 'ملاحظات الإصدار']]) {
        await env.localization.setLanguage(locale);
        assert.equal(running.textContent.trim(), label);
        assert.equal(target.textContent.trim(), label);
        assert.equal(announcement.textContent, [title.textContent, read('.ts-pair-target-channel').textContent, stableCandidate.version].join(' · '));
    }
    await env.localization.setLanguage('zh-CN');
    assert.deepEqual(reads, []);

    target.click();
    assert.equal(target.getAttribute('aria-expanded'), 'true');
    selectUpdateChannel(doc, 'preview');
    assert.equal(announcement.textContent, '正在检查更新…');
    await flush();
    assert.equal(announcement.textContent, `可安装版本 · 测试版 · ${previewRelease.version}`);
    assert.equal(target.getAttribute('aria-expanded'), 'false');
    assert.equal(read('#ts-target-release-notes').hidden, true);
    running.click(); await flush();
    assert.equal(read('#ts-running-release-notes').hidden, false);
    assert.match(read('#ts-running-release-notes').textContent, /暂无更新说明/);
    finishFirstRead(Response.json({ body: 'STALE' })); await flush();
    assert.doesNotMatch(read('.ts-updates').textContent, /STALE/);

    target.click(); await flush();
    assert.match(read('#ts-target-release-notes').textContent, /无法读取更新说明/);
    assert.equal(read('.ts-pair-install').disabled, false);
    read('.ts-pair-install').click(); read('.ts-pair-prepare').click(); await flush();
    assert.equal(title.textContent, '待重启');
    assert.equal(announcement.textContent, `待重启 · 测试版 · ${previewRelease.version}`);
    assert.equal(target.getAttribute('aria-expanded'), 'false');
    target.click(); await flush();
    assert.equal(read('#ts-target-release-notes').hidden, false);
    assert.ok(read('.ts-pair-restart').compareDocumentPosition(read('#ts-target-release-notes')) & env.w.Node.DOCUMENT_POSITION_FOLLOWING);
    read('.ts-pair-cancel').click(); await flush();
    assert.equal(read('#ts-target-release-notes').hidden, true);
    assert.equal(target.hidden, true);
    assert.equal(announcement.textContent, '已取消暂存');
    assert.deepEqual(reads, [['target', stableCandidate], ['running', stableRelease], ['target', previewRelease], ['staged', previewRelease]]
        .map(([role, { tag, commit, id }]) => ({ role, tag, commit, releaseId: String(id) })));
});

test('cancelling a staged pair announces the operation without repeating the old version', async t => {
    let finishCancel;
    const env = await mount({ requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(pairedStatus({ pending: previewRelease }));
        if (url.endsWith('/pair/cancel')) return new Promise(resolve => { finishCancel = resolve; });
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    const announcement = read('.ts-pair-target-announcement');
    const operation = read('.ts-pair-status');
    const cancel = read('.ts-pair-cancel');
    assert.equal(announcement.textContent, `待重启 · 测试版 · ${previewRelease.version}`);

    const targetMessages = [];
    const observer = new env.w.MutationObserver(records => {
        for (const record of records) {
            for (const node of record.addedNodes) targetMessages.push(node.textContent);
        }
    });
    observer.observe(announcement, { childList: true });
    t.after(() => observer.disconnect());
    cancel.click(); await flush();
    assert.equal(operation.hidden, false);
    assert.equal(operation.textContent, '正在取消暂存…');
    assert.deepEqual(targetMessages, []);

    await env.localization.setLanguage('en'); await flush();
    assert.equal(operation.textContent, env.localization.t('正在取消暂存…'));
    assert.deepEqual(targetMessages, []);
    finishCancel(Response.json({ error: 'Cancellation failed' }, { status: 503 })); await flush();
    assert.equal(operation.hidden, false);
    assert.equal(operation.textContent, env.localization.t('更新操作未完成'));
    assert.deepEqual(targetMessages, []);

    cancel.click(); await flush();
    finishCancel(Response.json(pairedStatus())); await flush();
    assert.equal(operation.hidden, true);
    assert.deepEqual(targetMessages, [env.localization.t('已取消暂存')]);
});

test('the running release notes entry works without a confirmed channel or a connection', async t => {
    for (const offline of [false, true]) {
        const env = await mount({ frontendVersion: stableRelease.version, serverVersion: stableRelease.version });
        t.after(env.dispose);
        if (offline) Object.defineProperty(env.w.navigator, 'onLine', { value: false });
        const read = selector => env.w.document.querySelector(selector);
        read('#ts-tab-maintenance').click(); await flush();
        const button = read('[data-release-notes="running"]');
        assert.equal(button.closest('[hidden]'), null);
        assert.equal(button.disabled, false);
        assert.equal(read('.ts-running-channel-name').hidden, true);
        assert.equal(read('.ts-running-channel-name').textContent, '');
        button.click(); await flush();
        assert.equal(button.getAttribute('aria-expanded'), 'true');
        assert.equal(read('#ts-running-release-notes').hidden, false);
        assert.match(read('#ts-running-release-notes').textContent, offline ? /当前离线/ : /无法确认此版本的官方发布/);
        assert.equal(env.calls.some(call => call.url.includes('/release-notes?')), false);
    }
});

const zipRunningRelease = { tag: stableRelease.tag, version: stableRelease.version, commit: 'd'.repeat(40) };
function zipNotesStatus(options) {
    const status = pairedStatus(options);
    status.server = { currentVersion: zipRunningRelease.version, currentCommit: '' };
    status.capabilities.canPairSchedule = false;
    return status;
}

for (const leaveBeforeStatus of [false, true]) {
    test(`running ZIP release notes use the existing background status${leaveBeforeStatus ? ' without starting after leaving' : ' on first Maintenance entry'}`, async t => {
        let finishStatus, finishIdentity, statusReads = 0, pending = previewRelease;
        const env = await mount({ appReady: true, frontendVersion: zipRunningRelease.version, serverVersion: zipRunningRelease.version, requestResponse(url) {
            if (url.endsWith('/updates/status')) {
                if (++statusReads === 1) return new Promise(resolve => { finishStatus = resolve; });
                return Response.json(zipNotesStatus({ pending, release: stableRelease }));
            }
            if (url.endsWith('/pair/running-zip-identity')) return new Promise(resolve => { finishIdentity = resolve; });
            if (url.endsWith('/pair/cancel')) {
                pending = undefined;
                return Response.json(zipNotesStatus({ release: stableRelease }));
            }
            if (url.includes('/updates/release-notes?')) return Response.json({ body: null });
        } });
        t.after(env.dispose);
        const read = selector => env.w.document.querySelector(selector);
        const identityCalls = () => env.calls.filter(call => call.url.endsWith('/pair/running-zip-identity'));
        const bodyCalls = () => env.calls.filter(call => call.url.includes('/updates/release-notes?'));
        const running = read('[data-release-notes="running"]');
        const maintenance = read('#ts-tab-maintenance');
        env.listeners.get('ready')(); await flush(); env.runIdle(); await flush();
        assert.equal(statusReads, 1);
        assert.equal(identityCalls().length, 0);
        maintenance.click(); await flush();
        assert.equal(running.disabled, true);
        assert.equal(statusReads, 1);
        assert.equal(identityCalls().length, 0);
        if (leaveBeforeStatus) read('#ts-tab-performance').click();
        finishStatus(Response.json(zipNotesStatus({ pending, release: stableRelease }))); await flush();
        if (leaveBeforeStatus) {
            assert.equal(identityCalls().length, 0);
            maintenance.click(); await flush();
            assert.equal(statusReads, 2);
        } else assert.equal(statusReads, 1);
        assert.equal(identityCalls().length, 1);
        assert.deepEqual(JSON.parse(identityCalls()[0].options.body), {
            extensionName: 'tavern-sprint', global: false, frontendVersion: zipRunningRelease.version,
        });
        assert.equal(running.disabled, true);
        assert.equal(bodyCalls().length, 0);
        read('#ts-tab-performance').click();
        finishIdentity(Response.json(zipRunningRelease)); await flush();
        assert.equal(read('#ts-running-release-notes').hidden, true);
        maintenance.click(); await flush();
        assert.equal(identityCalls().length, 1);
        assert.equal(running.disabled, false);
        read('[data-release-notes="target"]').click(); await flush();
        read('.ts-pair-cancel').click(); await flush();
        running.click(); await flush();
        assert.equal(read('#ts-target-release-notes').hidden, true);
        assert.match(read('#ts-running-release-notes').textContent, /暂无更新说明/);
        assert.deepEqual(bodyCalls().map(call => Object.fromEntries(new URL(call.url, 'http://localhost').searchParams)), [
            { role: 'staged', tag: previewRelease.tag, commit: previewRelease.commit, releaseId: String(previewRelease.id) },
            { role: 'running', tag: zipRunningRelease.tag, commit: zipRunningRelease.commit },
        ]);
        assert.equal(identityCalls().length, 1);
    });
}

for (const outcome of ['identified', 'status failed', 'left Maintenance']) {
    test(`running ZIP notes resume Maintenance after a transfer-only save: ${outcome}`, async t => {
        const policy = { mode: 'native', gzipLevel: 6, brotliQuality: 4 };
        const initial = { supported: true, isAdmin: true, policy, active: policy };
        let finishSave, statusReads = 0, identityReads = 0;
        const env = await mount({
            compression: initial, nativeAvailable: false,
            frontendVersion: zipRunningRelease.version, serverVersion: zipRunningRelease.version,
            requestResponse(url, options) {
                if (url.endsWith('/compression')) {
                    const saved = JSON.parse(options.body);
                    return new Promise(resolve => { finishSave = () => resolve(Response.json({ ...initial, policy: saved, active: saved })); });
                }
                if (url.endsWith('/updates/status')) {
                    if (++statusReads > 1) return new Promise(() => {});
                    return outcome === 'status failed' ? Response.json({ error: 'Status unavailable' }, { status: 503 }) : Response.json(zipNotesStatus());
                }
                if (url.endsWith('/pair/running-zip-identity')) {
                    identityReads++;
                    return Response.json(zipRunningRelease);
                }
                if (url.includes('/updates/release-notes?')) return Response.json({ body: null });
            },
        });
        t.after(env.dispose);
        const read = selector => env.w.document.querySelector(selector);
        const mode = read('.ts-compression-mode');
        mode.value = 'gzip';
        mode.dispatchEvent(new env.w.Event('change', { bubbles: true }));
        read('.ts-save').click(); await flush();
        assert.equal(typeof finishSave, 'function');
        read('#ts-tab-maintenance').click(); await flush();
        const running = read('[data-release-notes="running"]');
        assert.equal(running.disabled, true);
        assert.equal(statusReads, 0);
        if (outcome === 'left Maintenance') read('#ts-tab-performance').click();
        finishSave(); await flush(); await flush();
        assert.equal(statusReads, outcome === 'left Maintenance' ? 0 : 1);
        assert.equal(identityReads, outcome === 'identified' ? 1 : 0);
        assert.equal(env.calls.some(call => call.url === '/api/settings/save'), false);
        if (outcome !== 'left Maintenance') {
            assert.equal(running.disabled, false);
            running.click(); await flush();
            assert.match(read('#ts-running-release-notes').textContent, outcome === 'identified' ? /暂无更新说明/ : /无法确认此版本的官方发布/);
        }
    });
}

for (const phase of ['companion preflight', 'configuration save']) {
    test(`an account scope mismatch during ${phase} discards the deferred ZIP Maintenance entry`, async t => {
        const initial = { version: zipRunningRelease.version, providers: features.defaultProviders(),
            capabilities: capabilitySet(), consent: consentFor('account-a') };
        const preflight = phase === 'companion preflight';
        let finishSave;
        const env = await mount({ early: false, bridge: preflight ? characterBridge(true) : undefined,
            frontendVersion: initial.version, requestResponse(url, options) {
                if (url.endsWith('/config')) {
                    if (options?.method === 'POST' || new Headers(options?.headers).get('X-TavernSprint-Config-Scope') === 'account-a') {
                        return new Promise(resolve => { finishSave = resolve; });
                    }
                    return Response.json(initial);
                }
                if (url.endsWith('/updates/status')) return Response.json(zipNotesStatus());
                if (url.endsWith('/pair/running-zip-identity')) return Response.json(zipRunningRelease);
            },
        });
        t.after(env.dispose);
        const read = selector => env.w.document.querySelector(selector);
        const updatePaths = () => env.calls.map(call => call.url).filter(url => url.includes('/updates/'));
        const existingSaveReads = preflight ? [] : ['/api/plugins/tavern-sprint/updates/status'];
        assert.deepEqual(updatePaths(), []);
        read(preflight ? '#ts-characterStreaming' : '#ts-readCoalescing').value = preflight ? 'tavern' : 'native';
        read('.ts-save').click(); await flush();
        assert.equal(typeof finishSave, 'function');
        read('#ts-tab-maintenance').click(); await flush();
        assert.deepEqual(updatePaths(), existingSaveReads);

        finishSave(preflight ? Response.json({ ...initial, consent: consentFor('account-b') })
            : Response.json({ error: 'Configuration account changed', code: 'CONFIG_SCOPE_CHANGED' }, { status: 409 }));
        await flush();
        assert.deepEqual(updatePaths(), existingSaveReads);
        assert.match(env.toasts.at(-1)?.message, /账号已改变/);
        read('#ts-tab-performance').click();
        read('#ts-tab-maintenance').click(); await flush();
        assert.deepEqual(updatePaths(), existingSaveReads);
    });
}

test('an invalidated page closes in-flight notes and cannot read its known running or target releases again', async t => {
    const initial = { version: stableRelease.version, providers: features.defaultProviders(),
        capabilities: capabilitySet(), consent: consentFor('account-a') };
    const status = pairedStatus({ release: stableRelease });
    status.server = { currentVersion: stableRelease.version, currentCommit: stableRelease.commit };
    status.paired.candidate = { id: 43, tag: 'v0.1.31', version: '0.1.31', channel: 'stable', commit: 'c'.repeat(40) };
    let finishSave, finishNotes, noteSignal;
    const noteRoles = [];
    const env = await mount({ early: false, frontendVersion: initial.version, requestResponse(url, options) {
        if (url.endsWith('/config')) {
            if (options?.method === 'POST') return new Promise(resolve => { finishSave = resolve; });
            return Response.json(initial);
        }
        if (url.endsWith('/updates/status')) return Response.json(status);
        if (url.includes('/updates/release-notes?')) {
            const role = new URL(url, 'http://localhost').searchParams.get('role');
            noteRoles.push(role);
            if (role === 'target') return Response.json({ body: null });
            noteSignal = options.signal;
            return new Promise(resolve => { finishNotes = resolve; });
        }
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    const running = read('[data-release-notes="running"]');
    const target = read('[data-release-notes="target"]');
    const maintenance = read('#ts-tab-maintenance');
    const runningNotes = read('#ts-running-release-notes');
    const targetNotes = read('#ts-target-release-notes');
    maintenance.click(); await flush();
    target.click(); await flush();
    assert.match(targetNotes.textContent, /暂无更新说明/);
    assert.deepEqual(noteRoles, ['target']);

    read('#ts-tab-performance').click();
    read('#ts-readCoalescing').value = 'native';
    read('.ts-save').click(); await flush();
    assert.equal(typeof finishSave, 'function');
    maintenance.click(); await flush();
    running.click(); await flush();
    assert.equal(runningNotes.hidden, false);
    assert.equal(noteSignal.aborted, false);
    assert.deepEqual(noteRoles, ['target', 'running']);

    finishSave(Response.json({ code: 'CONFIG_SCOPE_CHANGED' }, { status: 409 })); await flush();
    assert.equal(running.getAttribute('aria-expanded'), 'false');
    assert.equal(runningNotes.hidden, true);
    assert.equal(noteSignal.aborted, true);
    finishNotes(Response.json({ body: 'STALE NOTES' })); await flush();
    assert.equal(runningNotes.textContent, '');

    for (const [button, region] of [[running, runningNotes], [target, targetNotes]]) {
        button.click(); await flush();
        assert.equal(region.hidden, false);
        assert.match(region.textContent, /页面或账号已改变.*请刷新后重试/);
    }
    assert.deepEqual(noteRoles, ['target', 'running']);
});

test('leaving the page cancels a deferred ZIP Maintenance entry after transfer confirmation', async t => {
    const policy = { mode: 'native', gzipLevel: 6, brotliQuality: 4 };
    const initial = { supported: true, isAdmin: true, policy, active: policy };
    let finishSave;
    const env = await mount({ compression: initial, nativeAvailable: false,
        frontendVersion: zipRunningRelease.version, serverVersion: zipRunningRelease.version, requestResponse(url, options) {
            if (url.endsWith('/compression')) {
                const saved = JSON.parse(options.body);
                return new Promise(resolve => { finishSave = () => resolve(Response.json({ ...initial, policy: saved, active: saved })); });
            }
            if (url.endsWith('/updates/status')) return Response.json(zipNotesStatus());
            if (url.endsWith('/pair/running-zip-identity')) return Response.json(zipRunningRelease);
        },
    });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    const mode = read('.ts-compression-mode');
    mode.value = 'gzip';
    mode.dispatchEvent(new env.w.Event('change', { bubbles: true }));
    read('.ts-save').click(); await flush();
    assert.equal(typeof finishSave, 'function');
    read('#ts-tab-maintenance').click(); await flush();
    assert.equal(read('[data-release-notes="running"]').disabled, true);
    env.w.dispatchEvent(new env.w.Event('pagehide'));
    assert.equal(env.w.__tavernSprintConsentAccepted, false);
    finishSave(); await flush();
    assert.equal(env.calls.some(call => call.url.includes('/updates/')), false);
    assert.equal(read('.ts-update-status').textContent, '尚未检查远端');
});

test('a failed ZIP identity read leaves the running notes unknown and preserves update controls', async t => {
    let checks = 0, identityReads = 0;
    const env = await mount({ frontendVersion: zipRunningRelease.version, serverVersion: zipRunningRelease.version, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(zipNotesStatus({ admin: false }));
        if (url.endsWith('/pair/running-zip-identity')) {
            identityReads++;
            return Response.json({ error: 'Identity unavailable' }, { status: 503 });
        }
        if (url.endsWith('/pair/check')) {
            checks++;
            return Response.json({ candidate: previewRelease, current: false });
        }
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    const running = read('[data-release-notes="running"]');
    assert.equal(identityReads, 1);
    assert.equal(running.disabled, false);
    running.click(); await flush();
    assert.match(read('#ts-running-release-notes').textContent, /无法确认此版本的官方发布/);
    assert.equal(env.calls.some(call => call.url.includes('/updates/release-notes?')), false);
    assert.equal(read('#ts-update-channel').disabled, true);
    assert.equal(read('.ts-check-update').disabled, false);
    read('.ts-check-update').click(); await flush();
    assert.equal(checks, 1);
    assert.equal(identityReads, 1);
    assert.equal(env.toasts.some(toast => toast.type === 'error'), false);
});

test('a non-admin can view the actual pair without changing channels or update policy', async t => {
    const env = await mount({ frontendVersion: previewRelease.version, serverVersion: previewRelease.version, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(pairedStatus({ admin: false, channel: 'preview', release: previewRelease }));
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    const channel = read('#ts-update-channel');
    assert.equal(currentUpdateChannel(env.w.document), 'preview');
    assert.equal(read('.ts-running-channel-name').textContent, '测试版');
    assert.equal(channel.disabled, true);
    assert.equal(read('.ts-pair-install').hidden, true);
    assert.equal(read('.ts-update-check-enabled').disabled, true);
    assert.equal(read('.ts-check-update').disabled, true);
    selectUpdateChannel(env.w.document, 'stable');
    read('.ts-check-update').click(); await flush();
    assert.equal(currentUpdateChannel(env.w.document), 'preview');
    assert.equal(env.calls.some(call => call.url.includes('/pair/')), false);
});

test('a restored preview shows its active versions and can retry returning to stable', async t => {
    let prepareAttempts = 0;
    const failed = pairedStatus({ channel: 'preview', release: previewRelease, state: 'failed', message: 'Release install failed: restored working pair' });
    const env = await mount({ language: 'en', frontendVersion: previewRelease.version, serverVersion: previewRelease.version, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(failed);
        if (url.endsWith('/pair/check')) return Response.json({ candidate: stableRelease, current: false });
        if (url.endsWith('/pair/prepare')) return ++prepareAttempts === 1
            ? Response.json({ error: 'Release not available', code: 'TEMPORARY_FAILURE' }, { status: 409 })
            : Response.json(pairedStatus({ channel: 'preview', release: previewRelease, pending: stableRelease }));
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    assert.match(read('.ts-pair-slot').textContent, /previous versions[\s\S]*Release install failed/);
    const channel = read('#ts-update-channel');
    selectUpdateChannel(env.w.document, 'stable'); await flush();
    assert.equal(read('.ts-pair-install').textContent, 'Return to stable');
    read('.ts-pair-install').click(); read('.ts-pair-prepare').click(); await flush();
    assert.match(read('.ts-pair-target-note').textContent, /Release not available/);
    read('.ts-check-update').click(); await flush();
    read('.ts-pair-install').click(); read('.ts-pair-prepare').click(); await flush();
    assert.equal(prepareAttempts, 2);
    assert.equal(read('.ts-pair-target-version').textContent, stableRelease.version);
    assert.equal(read('.ts-maintenance-frontend-version').textContent, previewRelease.version);
    assert.equal(read('.ts-running-channel-name').textContent, 'Preview');
    assert.match(read('p.ts-pair-restart').textContent, /does not change.*Save your chats.*Stay connected to the internet/);
    assert.equal(env.calls.some(call => /\/(frontend\/update|updates\/stage)$/.test(call.url)), false);
});

test('checking a manually restored stable pair clears the old preview channel without an error', async t => {
    let active = pairedStatus({ channel: 'preview', release: previewRelease });
    const env = await mount({ frontendVersion: stableRelease.version, serverVersion: stableRelease.version, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(active);
        if (url.endsWith('/pair/check')) {
            active = pairedStatus({ channel: 'stable', release: stableRelease });
            return Response.json({ candidate: stableRelease, current: true });
        }
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    assert.equal(currentUpdateChannel(env.w.document), 'preview');
    selectUpdateChannel(env.w.document, 'stable'); await flush();
    assert.equal(read('.ts-running-channel-name').textContent, '正式版');
    assert.equal(read('.ts-pair-target-name').textContent, '已是最新正式版');
    assert.equal(read('.ts-pair-status').hidden, true);
});

test('paired automatic checks stay on stable and never use split frontend writes', async t => {
    const policy = { checkEnabled: true, autoUpdate: true };
    const env = await mount({ appReady: true, extensionSettings: { tavernSprint: { updates: policy } }, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(pairedStatus({ policy }));
        if (url.endsWith('/pair/check')) return Response.json({ candidate: stableRelease, current: false });
    } });
    t.after(env.dispose);
    env.listeners.get('ready')(); await flush(); env.runIdle(); await flush();
    const checks = env.calls.filter(call => call.url.endsWith('/pair/check'));
    assert.equal(checks.length, 1);
    assert.equal(JSON.parse(checks[0].options.body).channel, 'stable');
    assert.equal(env.calls.some(call => /\/(frontend\/(check|update)|updates\/stage|pair\/prepare)$/.test(call.url)), false);
});

test('ZIP maintenance disables automatic updates without blocking the manual check', async t => {
    const status = pairedStatus({ policy: { checkEnabled: true, autoUpdate: true } });
    status.capabilities.canPairSchedule = false;
    const env = await mount({ appReady: true, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(status);
        if (url.endsWith('/pair/check')) return Response.json({ candidate: stableRelease, current: false });
    } });
    t.after(env.dispose);
    env.listeners.get('ready')(); await flush(); env.runIdle(); await flush();
    const doc = env.w.document;
    doc.querySelector('#ts-tab-maintenance').click(); await flush();
    const check = doc.querySelector('.ts-check-update');
    assert.equal(doc.querySelector('.ts-update-check-enabled').disabled, true);
    assert.equal(doc.querySelector('.ts-update-auto-enabled').disabled, true);
    assert.match(doc.querySelector('.ts-update-policy').textContent, /ZIP 安装只支持手动检查和更新/);
    assert.equal(env.calls.filter(call => call.url.endsWith('/pair/check')).length, 0);
    assert.equal(check.disabled, false);
    check.click(); await flush();
    assert.equal(env.calls.filter(call => call.url.endsWith('/pair/check')).length, 1);
    assert.equal(doc.querySelector('.ts-pair-target-version').textContent, stableRelease.version);
});

test('ZIP maintenance distinguishes a result, a pending restart, and a restart that did not apply', async t => {
    let paired = pairedStatus();
    const env = await mount({ requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json({
            ...paired, capabilities: { ...paired.capabilities, canPairSchedule: false },
        });
        if (url.endsWith('/pair/check')) return Response.json({ candidate: stableRelease, current: false });
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    read('.ts-check-update').click(); await flush();
    assert.equal(read('.ts-pair-target-name').textContent, '发现版本');
    read('.ts-pair-install').click();
    assert.match(read('.ts-pair-confirm').textContent, /暂存时核对宿主和运行环境的兼容性/);

    async function refresh(state) {
        paired = state;
        read('#ts-tab-performance').click();
        read('#ts-tab-maintenance').click(); await flush();
    }
    await refresh(pairedStatus({ pending: stableRelease }));
    assert.equal(read('.ts-pair-target-name').textContent, '待重启');
    assert.equal(read('p.ts-pair-restart').textContent, pairedRestartGuide);

    const message = '前后端继续运行原版本。请查看服务器日志，联网后重新检查并暂存。';
    const notApplied = pairedStatus({ state: 'failed', message });
    notApplied.paired.failedBeforeSwap = true;
    await refresh(notApplied);
    assert.equal(read('.ts-pair-target-name').textContent, '更新未应用');
    assert.equal(read('.ts-pair-target-note').textContent, message);
    assert.equal(read('.ts-check-update').disabled, false);
});

test('ZIP keeps the online restart guidance when the staging response is lost', async t => {
    let pending;
    const env = await mount({ requestResponse(url) {
        if (url.endsWith('/updates/status')) {
            const status = pairedStatus({ pending });
            status.capabilities.canPairSchedule = false;
            return Response.json(status);
        }
        if (url.endsWith('/pair/check')) return Response.json({ candidate: stableRelease, current: false });
        if (url.endsWith('/pair/prepare')) {
            pending = stableRelease;
            throw new TypeError('Connection lost');
        }
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-tab-maintenance').click(); await flush();
    read('.ts-check-update').click(); await flush();
    read('.ts-pair-install').click();
    read('.ts-pair-prepare').click(); await flush();
    assert.equal(read('.ts-pair-target-name').textContent, '待重启');
    assert.equal(read('.ts-pair-target-version').textContent, stableRelease.version);
    assert.match(read('.ts-pair-target-note').textContent, /Connection lost/);
    assert.equal(read('.ts-pair-restart').hidden, false);
    assert.equal(read('p.ts-pair-restart').textContent, pairedRestartGuide);
});

test('the paired dashboard uses a scheduled stable result and reports a server-confirmed install', async t => {
    const current = pairedStatus({ message: 'Installed after restart' });
    current.paired.candidate = stableRelease;
    const env = await mount({ language: 'en', frontendVersion: '0.1.28', serverVersion: '0.1.28', appReady: true, requestResponse(url) {
        if (url.endsWith('/updates/status')) return Response.json(current);
    } });
    t.after(env.dispose);
    env.listeners.get('ready')(); await flush(); env.runIdle(); await flush();
    const doc = env.w.document;
    doc.querySelector('#ts-tab-maintenance').click(); await flush();
    assert.equal(doc.querySelector('.ts-pair-target-version').textContent, stableRelease.version);
    assert.match(doc.querySelector('.ts-pair-status').textContent, /Frontend and server update installed.*Installed after restart/);
    assert.equal(env.calls.some(call => call.url.includes('/pair/')), false);
    current.capabilities.canPair = false;
    current.capabilities.canPairReason = 'Startup adapter not installed';
    doc.querySelector('#ts-tab-performance').click();
    doc.querySelector('#ts-tab-maintenance').click(); await flush();
    assert.equal(doc.querySelector('.ts-pair-install').hidden, true);
    assert.equal(doc.querySelector('.ts-pair-target-note').textContent, 'Startup adapter not installed');
});

test('UI reuses early configuration without adding initialization requests',async()=>{
    const env=await mount();
    assert.equal(env.calls.length,0);
    await env.listeners.get('settled')();
    assert.equal(env.w.document.querySelectorAll('#tavern-sprint-settings select[data-feature]').length,Object.keys(features.FEATURES).length);
    env.dispose();
});
test('UI without early bootstrap obtains configuration in one request',async()=>{
    const env=await mount({early:false});
    assert.deepEqual(env.calls.map(c=>c.url),['/api/plugins/tavern-sprint/config']);
    env.dispose();
});
test('saving an unchanged external intent leaves the bridge alone until an explicit switch',async()=>{
    const env=await mount({providers:{saveQueue:'baibaoku',quickReplyRead:'native'},bridge:{installed:true,settingsAccelerationEnabled:false}});
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.calls.filter(c=>c.url.includes('fast-config')).length,0);
    for (const owner of ['tavern','baibaoku']) {
        env.w.document.querySelector('#ts-saveQueue').value=owner;
        env.w.document.querySelector('.ts-save').click(); await flush();
        assert.equal(env.toasts.at(-1).type,'success');
    }
    const updates=env.calls.filter(c=>c.url.includes('fast-config'));
    assert.deepEqual(updates.map(call=>JSON.parse(call.options.body).settingsAccelerationEnabled),[false,true]);
    env.dispose();
});
test('an unrelated save does not overwrite another panel’s choice for the BaiBaoKu bridge',async()=>{
    const bridge={installed:true,settingsAccelerationEnabled:true};
    const env=await mount({providers:{saveQueue:'baibaoku',quickReplyRead:'native'},bridge});
    await env.listeners.get('settled')();
    bridge.settingsAccelerationEnabled=false;
    env.w.document.querySelector('#ts-chatIndex').value='tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1).type,'success');
    assert.equal(env.calls.filter(c=>c.url.includes('fast-config')).length,0);
    assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.equal(JSON.parse(env.calls.find(c=>c.url.endsWith('/config')&&c.options?.method==='POST').options.body).providers.saveQueue,'baibaoku');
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

test('loading descriptions distinguish compatibility, on-demand and two-stage character startup',async t=>{
    const {w:window,dispose}=await mount({providers:{presetLazy:'tavern',quickReplyLazy:'tavern'}});
    t.after(dispose);
    const description=window.document.querySelector('#ts-settingsStreaming').parentElement.textContent;
    assert.match(description,/完整兼容模式/);
    assert.match(description,/按需模式/);
    const characters=window.document.querySelector('#ts-characterCatalog').parentElement.textContent;
    assert.match(characters,/首次.*全部卡片/);
    assert.match(characters,/后台.*当前角色与群成员优先/);
    assert.match(characters,/目录完整后自动初始化扩展/);
    assert.match(characters,/依赖同步完整正文.*酒馆默认/);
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

test('explicit save confirms the configured choice even while a disabled capability stays native', async t => {
    const configuredProviders = { ...features.defaultProviders(), characterStreaming: 'tavern' };
    const providers = { ...configuredProviders, characterStreaming: 'native' };
    const capabilities = Object.fromEntries(Object.keys(features.FEATURES).map(name => [name, { supported: true }]));
    capabilities.characterStreaming = { supported: false, reason: 'Source adapter unavailable', requiresRestart: true };
    const response = { providers, configuredProviders, capabilities };
    const env = await mount({ early: false, requestResponse(url) {
        if (url.endsWith('/config')) return Response.json(response);
    } });
    t.after(env.dispose);
    const field = env.w.document.querySelector('#ts-characterStreaming');
    assert.equal(field.value, 'tavern');
    assert.equal(field.querySelector('option[value=tavern]').disabled, false);
    assert.equal(field.closest('.ts-feature').querySelector('.ts-feature-status').dataset.state,'restart');
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type, 'success');
    const saved = env.calls.find(call => call.url.endsWith('/config') && call.options?.method === 'POST');
    assert.equal(JSON.parse(saved.options.body).providers.characterStreaming, 'tavern');
    const native = env.calls.find(call => call.url === '/api/settings/save');
    assert.equal(JSON.parse(native.options.body).extension_settings.tavernSprint.providers.characterStreaming, 'tavern');
    assert.equal(field.value, 'tavern');
    assert.match(field.parentElement.querySelector('.ts-feature-help').textContent, /Source adapter unavailable/);
});

const capabilitySet = () => Object.fromEntries(Object.keys(features.FEATURES).map(name => [name, { supported:true }]));
const adapterMismatch = { supported:false, confirmedIncompatible:true, reason:'The installed source does not match this adapter.' };
const consentFor = scope => ({ version:TERMS_VERSION, scope, accepted:true, deploymentAccepted:true, activation:{state:'active'} });

for (const scope of ['account-a','account-b']) test(`workbench fallback only uses configuration for the launcher’s scope (${scope})`, async t => {
    const calls=[];
    const opened = mount({early:false,launcherConsent:consentFor('account-a'),requestResponse(url, options) {
        calls.push([url,new Headers(options.headers).get('X-TavernSprint-Config-Scope')]);
        return Response.json({providers:features.defaultProviders(),capabilities:capabilitySet(),consent:consentFor(scope)});
    } });
    if (scope==='account-a') t.after((await opened).dispose);
    else await assert.rejects(opened,{code:'CONFIG_SCOPE_CHANGED'});
    assert.deepEqual(calls,[['/api/plugins/tavern-sprint/config','account-a']]);
});

for (const status of [401,403,409]) test(`workbench fallback does not activate after a scoped HTTP ${status}`, async t => {
    const calls=[];
    const opened=mount({early:false,launcherConsent:consentFor('account-a'),requestResponse(url,options) {
        calls.push([url,new Headers(options.headers).get('X-TavernSprint-Config-Scope')]);
        return new Response(null,{status});
    } });
    t.after(async()=>{(await opened.catch(()=>null))?.dispose();});
    await assert.rejects(opened,{code:'CONFIG_SCOPE_CHANGED'});
    assert.deepEqual(calls,[['/api/plugins/tavern-sprint/config','account-a']]);
});

for (const { name, capability, status } of [
    { name:'characterStreaming', capability:{supported:false,requiresRestart:true,reason:'Restart required'}, status:'restart' },
    { name:'thumbnailCache', capability:{supported:true} },
]) test(`a user can save ${name} while it cannot run on this page`, async t => {
    const initial = {providers:features.defaultProviders(),capabilities:{...capabilitySet(),[name]:capability}};
    const env = await mount({ early:false, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        if (options?.method !== 'POST') return Response.json(initial);
        const configuredProviders = JSON.parse(options.body).providers;
        return Response.json({...initial,configuredProviders,
            providers:capability.supported ? configuredProviders : {...configuredProviders,[name]:'native'}});
    } });
    t.after(env.dispose);
    const field = env.w.document.querySelector('#ts-'+name);
    assert.equal(field.value,'native');
    assert.equal(field.disabled,false);
    assert.equal(field.querySelector('option[value=tavern]').disabled,false);
    field.value='tavern';
    field.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type,'success');
    assert.equal(env.context.extensionSettings.tavernSprint.providers[name],'tavern');
    if (status) assert.equal(field.closest('.ts-feature').querySelector('.ts-feature-status').dataset.state,status);
    else assert.equal(env.w.tavernSprint.snapshot().providers.thumbnailCache,'native');
});

test('a confirmed fallback explains the changed choice; compatibility recovery only unlocks it', async t => {
    for (const restored of [false,true]) {
        const state = {
            providers:features.defaultProviders(),
            capabilities:{...capabilitySet(),backgroundGalleryLazy:restored ? {supported:true} : adapterMismatch},
            providerFallbacks:{backgroundGalleryLazy:adapterMismatch.reason},
        };
        const env = await mount({early:false, requestResponse(url, options) {
            if (!url.endsWith('/config')) return;
            if (options?.method !== 'POST') return Response.json(state);
            const body = JSON.parse(options.body);
            return Response.json(body.providers.backgroundGalleryLazy === 'tavern' && body.reenableProviders?.includes('backgroundGalleryLazy')
                ? { providers:body.providers, capabilities:state.capabilities }
                : { ...state, providers:{...body.providers,backgroundGalleryLazy:'native'} });
        } });
        t.after(env.dispose);
        const field = env.w.document.querySelector('#ts-backgroundGalleryLazy');
        assert.equal(field.value,'native');
        assert.equal(field.querySelector('option[value=tavern]').disabled,!restored);
        const row = field.closest('.ts-feature');
        assert.equal(row.querySelector('.ts-feature-status').textContent,'已切回酒馆默认');
        assert.equal(row.querySelector('.ts-feature-description').hidden,false);
        assert.equal(row.querySelector('.ts-feature-help').textContent,adapterMismatch.reason);
        if (restored) {
            const save = env.w.document.querySelector('.ts-save');
            const writes = () => env.calls.filter(call=>call.url.endsWith('/config')&&call.options?.method==='POST');
            env.w.document.querySelector('#ts-readCoalescing').value='native';
            save.click(); await flush();
            assert.equal(env.toasts.at(-1)?.type,'success');
            assert.equal(JSON.parse(writes().at(-1).options.body).reenableProviders,undefined);
            field.value='tavern';
            save.click(); await flush();
            assert.deepEqual(JSON.parse(writes().at(-1).options.body).reenableProviders,['backgroundGalleryLazy']);
            assert.equal(env.toasts.at(-1)?.type,'success');
            const saved = env.w.document.querySelector('#ts-backgroundGalleryLazy');
            assert.equal(saved.value,'tavern');
            assert.notEqual(saved.closest('.ts-feature').querySelector('.ts-feature-status').dataset.state,'fallback');
        }
    }
});

for (const confirmed of [true,false]) test(`a stale provider save ${confirmed?'accepts only the confirmed fallback':'does not accept an unmarked fallback'}`, async t => {
    const initial = {providers:features.defaultProviders(),capabilities:capabilitySet()};
    const env = await mount({early:false, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        if (options?.method !== 'POST') return Response.json(initial);
        const selected = JSON.parse(options.body).providers;
        return Response.json({
            providers:{...selected, backgroundGalleryLazy:'native'},
            capabilities:{...initial.capabilities,backgroundGalleryLazy:confirmed ? adapterMismatch : {supported:false,reason:'Temporarily unavailable'}},
        });
    } });
    t.after(env.dispose);
    const read = selector => env.w.document.querySelector(selector);
    read('#ts-backgroundGalleryLazy').value='tavern';
    read('#ts-readCoalescing').value='native';
    read('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type,confirmed?'success':'error');
    const native = env.calls.find(call=>call.url==='/api/settings/save');
    if (!confirmed) { assert.equal(native,undefined); return; }
    const preferences = JSON.parse(native.options.body).extension_settings.tavernSprint.providers;
    assert.equal(preferences.backgroundGalleryLazy,'native');
    assert.equal(preferences.readCoalescing,'native');
    assert.equal(read('#ts-backgroundGalleryLazy').value,'native');
    assert.equal(read('#ts-backgroundGalleryLazy option[value=tavern]').disabled,true);
    assert.equal(read('#ts-backgroundGalleryLazy').closest('.ts-feature').querySelector('.ts-feature-status').textContent,'已切回酒馆默认');
});

test('an unrelated save in an old tab cannot re-enable a reverted setting after compatibility recovers', async t => {
    const initial = {providers:{...features.defaultProviders(),backgroundGalleryLazy:'tavern'},capabilities:capabilitySet()};
    const env = await mount({early:false, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        if (options?.method !== 'POST') return Response.json(initial);
        return Response.json({...initial,
            providers:{...JSON.parse(options.body).providers,backgroundGalleryLazy:'native'},
            providerFallbacks:{backgroundGalleryLazy:adapterMismatch.reason}});
    } });
    t.after(env.dispose);
    env.w.document.querySelector('#ts-readCoalescing').value='native';
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type,'success');
    const saved = env.calls.find(call=>call.url.endsWith('/config')&&call.options?.method==='POST');
    assert.equal(JSON.parse(saved.options.body).providers.backgroundGalleryLazy,'tavern');
    assert.equal(JSON.parse(saved.options.body).reenableProviders,undefined);
    assert.equal(env.w.document.querySelector('#ts-backgroundGalleryLazy').value,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.providers.backgroundGalleryLazy,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.providers.readCoalescing,'native');
});

test('a recovered feature can explicitly switch from BaiBaoKu back to TavernSprint', async t => {
    const bridge = characterBridge(true);
    const state = {
        providers:{...features.defaultProviders(),characterCatalog:'baibaoku'},
        capabilities:capabilitySet(), consent:consentFor('account-a'),
        providerFallbacks:{characterCatalog:adapterMismatch.reason},
    };
    const env = await mount({early:false, bridge, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        if (options?.method !== 'POST') return Response.json(state);
        const body = JSON.parse(options.body);
        if (body.reenableProviders?.includes('characterCatalog')) {
            return Response.json({providers:body.providers,capabilities:state.capabilities,consent:state.consent});
        }
        return Response.json({...state,providers:{...body.providers,characterCatalog:'native'}});
    } });
    t.after(env.dispose);
    const field = env.w.document.querySelector('#ts-characterCatalog');
    assert.equal(field.value,'baibaoku');
    assert.equal(field.querySelector('option[value=tavern]').disabled,false);
    field.value='tavern';
    field.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click(); await flush();
    const saved = env.calls.find(call=>call.url.endsWith('/config')&&call.options?.method==='POST');
    assert.deepEqual(JSON.parse(saved.options.body).reenableProviders,['characterCatalog']);
    const companion = env.calls.find(call=>call.url.includes('fast-config'));
    assert.deepEqual(JSON.parse(companion.options.body),{characterListAccelerationEnabled:false});
    assert.equal(bridge.characterListAccelerationEnabled,false);
    assert.equal(env.context.extensionSettings.tavernSprint.providers.characterCatalog,'tavern');
    assert.equal(env.w.document.querySelector('#ts-characterCatalog').value,'tavern');
    assert.equal(env.toasts.at(-1)?.type,'success');
});

for (const mode of ['incompatible','held','wrong-scope','scope-conflict']) test(`stale character ownership preflights ${mode} before any companion writes`, async t => {
    const bridge = characterBridge(true);
    const initial = {providers:features.defaultProviders(),capabilities:capabilitySet(),consent:consentFor('account-a')};
    const latest = mode === 'held' ? {...initial,providerFallbacks:{characterStreaming:adapterMismatch.reason}}
        : {...initial,capabilities:{...initial.capabilities,characterStreaming:adapterMismatch},
            consent:consentFor(mode==='wrong-scope'?'account-b':'account-a')};
    let reads=0;
    const env = await mount({early:false, bridge, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        if (options?.method !== 'POST') {
            if (reads++ === 0) return Response.json(initial);
            return mode==='scope-conflict'
                ? Response.json({code:'CONFIG_SCOPE_CHANGED'},{status:409})
                : Response.json(latest);
        }
        const selected = JSON.parse(options.body).providers;
        return Response.json({...latest,providers:{...selected,characterStreaming:'native'}});
    } });
    t.after(env.dispose);
    env.w.document.querySelector('#ts-characterStreaming').value='tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(reads,2);
    const preflight = env.calls.filter(call=>call.url.endsWith('/config')&&call.options?.method!=='POST')[1];
    assert.equal(new Headers(preflight.options.headers).get('X-TavernSprint-Config-Scope'),'account-a');
    assert.equal(bridge.characterListAccelerationEnabled,true);
    assert.equal(env.calls.some(call=>call.url.includes('fast-config')),false);
    if (mode==='wrong-scope' || mode==='scope-conflict') {
        assert.equal(env.toasts.at(-1)?.type,'error');
        assert.match(env.toasts.at(-1).message,/账号已改变/);
        assert.equal(env.calls.some(call=>call.options?.method==='POST'),false);
        return;
    }
    assert.equal(env.toasts.at(-1)?.type,'success');
    const saved = env.calls.find(call=>call.url.endsWith('/config')&&call.options?.method==='POST');
    assert.equal(JSON.parse(saved.options.body).expectedScope,'account-a');
    assert.equal(JSON.parse(saved.options.body).reenableProviders,undefined);
    assert.equal(env.w.document.querySelector('#ts-characterStreaming').value,'native');
});

async function mountWithUnavailableProviders(t, choices, unavailable) {
    const configuredProviders = { ...features.defaultProviders(), quickReplyRead:'native', ...choices };
    const capabilities = Object.fromEntries(Object.keys(features.FEATURES).map(name => [name, { supported:true }]));
    for (const name of unavailable) capabilities[name] = { supported:false, reason:'Source adapter unavailable' };
    const bridge = characterBridge(false);
    const env = await mount({ early:false, bridge, requestResponse(url, options) {
        if (!url.endsWith('/config')) return;
        const configured = options?.method === 'POST' ? JSON.parse(options.body).providers : configuredProviders;
        const providers = { ...configured, ...Object.fromEntries(unavailable.map(name=>[name,'native'])) };
        return Response.json({ providers, configuredProviders:configured, capabilities });
    } });
    t.after(env.dispose);
    return { env, bridge };
}

for (const { unavailable, external, flag } of [
    { unavailable:'characterStreaming', external:'characterCatalog', flag:'characterListAccelerationEnabled' },
    { unavailable:'settingsStreaming', external:'saveQueue', flag:'settingsAccelerationEnabled' },
]) {
    test(`cannot save competing ownership while ${unavailable} is temporarily unavailable`, async t => {
        const { env, bridge } = await mountWithUnavailableProviders(t,{[unavailable]:'tavern'},[unavailable]);
        const read = selector => env.w.document.querySelector(selector);
        const writes = () => env.calls.filter(call=>call.options?.method==='POST');
        read('#ts-'+external).value='baibaoku';
        read('.ts-save').click(); await flush();
        assert.equal(env.toasts.at(-1)?.type,'error');
        assert.match(read('.ts-feedback').textContent,/不能同时/);
        assert.equal(bridge[flag],false);
        assert.deepEqual(writes(),[]);
        assert.equal(read('#ts-'+unavailable).value,'tavern');

        read('#ts-'+unavailable).value='native';
        read('.ts-save').click(); await flush();
        assert.equal(env.toasts.at(-1)?.type,'success');
        assert.equal(bridge[flag],true);
        const saved = JSON.parse(writes().find(call=>call.url.endsWith('/config')).options.body).providers;
        assert.equal(saved[unavailable],'native');
        assert.equal(saved[external],'baibaoku');
    });
}

test('saving an unrelated feature leaves existing competing ownership choices untouched', async t => {
    const choices = { characterStreaming:'tavern', characterCatalog:'baibaoku', settingsStreaming:'tavern', saveQueue:'baibaoku' };
    const { env, bridge } = await mountWithUnavailableProviders(t, choices, ['characterStreaming','settingsStreaming']);
    env.w.document.querySelector('#ts-chatIndex').value='tavern';
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type,'success');
    assert.equal(env.calls.some(call=>call.url.includes('fast-config')),false);
    assert.equal(bridge.characterListAccelerationEnabled,false);
    assert.equal(bridge.settingsAccelerationEnabled,false);
    const saved = JSON.parse(env.calls.find(call=>call.url.endsWith('/config')&&call.options?.method==='POST').options.body).providers;
    for (const [name,value] of Object.entries(choices)) assert.equal(saved[name],value);
});

test('frontend-only installations keep native saving and confirm separate requests on consecutive saves', async t => {
    const env = await mount({ early: false, legacyNative: true, requestResponse: (url, options) => url.endsWith('/config') && options?.method !== 'POST' ? new Response('', { status: 404 }) : undefined }); t.after(env.dispose);
    assert.equal(new Headers(env.calls[0].options.headers).has('X-TavernSprint-Config-Scope'),false);
    assert.equal(env.w.tavernSprint.snapshot().active,true);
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
    env.w.document.querySelector('#ts-settingsStreaming').value='tavern';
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


test('grouped settings expose actual state and keep pending saved changes distinct', async t => {
    const env=await mount(); t.after(env.dispose);
    assert.equal(env.w.document.querySelector('#ts-panel-performance').querySelectorAll('.ts-feature-group').length,5);
    const select=env.w.document.querySelector('#ts-readCoalescing');
    assert.match(select.parentElement.textContent,/本页已启用/);
    select.value='native'; select.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    assert.match(select.parentElement.textContent,/尚未保存/);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.match(select.parentElement.textContent,/待刷新/);
    assert.equal(env.w.tavernSprint.snapshot().providers.readCoalescing,'tavern');
});

test('update switches are separate and persist through a confirmed native save', async t => {
    const env=await mount(); t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click(); await flush();
    const check=env.w.document.querySelector('.ts-update-check-enabled');
    const automatic=env.w.document.querySelector('.ts-update-auto-enabled');
    assert.equal(check.checked,true); assert.equal(automatic.checked,false);
    automatic.checked=true;
    check.checked=false; check.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    assert.equal(automatic.checked,false); assert.equal(automatic.disabled,true);
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.ok(env.context.extensionSettings.tavernSprint,env.w.document.querySelector('.ts-feedback').textContent);
    assert.deepEqual(JSON.parse(JSON.stringify(env.context.extensionSettings.tavernSprint.updates)),{checkEnabled:false,autoUpdate:false});
    assert.equal(env.w.document.querySelector('.ts-feedback').textContent,'策略已保存');
    assert.equal(env.w.document.querySelector('.ts-feedback').dataset.tone,'running');
    assert.ok(env.toasts.some(toast=>toast.type==='success'));
});

test('saving maintenance policy does not write providers or switch either BaiBaoKu reader', async t => {
    const bridge=characterBridge(false);
    const savedProviders={...features.defaultProviders(),saveQueue:'baibaoku',quickReplyRead:'native',characterCatalog:'baibaoku'};
    const env=await mount({ providers:savedProviders, bridge, extensionSettings:{tavernSprint:{providers:savedProviders}} });
    t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click(); await flush();
    const check=env.w.document.querySelector('.ts-update-check-enabled');
    check.checked=false; check.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.equal(env.toasts.at(-1)?.type,'success');
    assert.equal(env.calls.filter(call=>call.url.endsWith('/updates/policy')).length,1);
    assert.equal(env.calls.filter(call=>call.url.endsWith('/config')&&call.options?.method==='POST'||call.url.includes('fast-config')).length,0);
    assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.equal(bridge.characterListAccelerationEnabled,false);
    const native=env.calls.find(call=>call.url==='/api/settings/save');
    const nativeSettings=JSON.parse(native.options.body).extension_settings.tavernSprint;
    assert.deepEqual(nativeSettings.providers,savedProviders);
    assert.deepEqual(nativeSettings.updates,{checkEnabled:false,autoUpdate:false});
});

test('update policy rejection keeps choices and cannot emit a successful settings toast', async t => {
    const env=await mount({requestResponse:url=>url.endsWith('/updates/policy')?Response.json({error:'管理员策略写入被拒绝'},{status:403}):undefined});t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click(); await flush();
    const check=env.w.document.querySelector('.ts-update-check-enabled');
    check.checked=false;check.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.filter(toast=>toast.type==='success').length,0);
    assert.match(env.w.document.querySelector('.ts-feedback').textContent,/写入被拒绝/);
    assert.equal(check.checked,false);
    assert.equal(env.context.extensionSettings.tavernSprint,undefined);
});

test('saving waits for initial update policy and a late status cannot overwrite acknowledged choices', async t => {
    const statuses=[];let releaseSave,nativeStarted=false;
    const env=await mount({requestResponse:url=>url.endsWith('/updates/status')?new Promise(resolve=>statuses.push(resolve)):undefined,nativeSave:()=>{nativeStarted=true;return new Promise(resolve=>{releaseSave=resolve;});}});t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click();await flush();
    assert.equal(env.w.document.querySelector('.ts-save').disabled,true);
    env.w.document.querySelector('#ts-tab-performance').click();
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(nativeStarted,false);
    assert.equal(statuses.length,2);
    const status=checkEnabled=>({policy:{checkEnabled,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.2'},capabilities:{canCheck:true,canStage:true}});
    statuses[1](Response.json(status(false)));await flush();
    assert.equal(nativeStarted,true);
    assert.equal(env.w.document.querySelector('.ts-update-check-enabled').checked,false);
    releaseSave();await flush();
    statuses[0](Response.json(status(true)));await flush();
    assert.equal(env.w.document.querySelector('.ts-update-check-enabled').checked,false);
    assert.equal(env.context.extensionSettings.tavernSprint.updates.checkEnabled,false);
    assert.equal(env.toasts.filter(toast=>toast.type==='success').length,1);
});

test('non-admin users can update their local frontend without staging the server', async t => {
    let updated=false;
    const official='https://github.com/SanQianQVQ/tavern-sprint.git';
    const env=await mount({requestResponse:url=>{
        if(url.endsWith('/updates/status'))return Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:false,server:{updateAvailable:true},capabilities:{canCheck:true,canStage:false}});
        if(url.endsWith('/frontend/check'))return Response.json({originVerified:true,remoteUrl:official,currentBranchName:'main',currentCommitHash:(updated?'b':'a').repeat(40),isUpToDate:updated});
        if(url.endsWith('/frontend/update')){updated=true;return Response.json({originVerified:true,remoteUrl:official,shortCommitHash:'bbbbbbb',updated:true,isUpToDate:false});}
    }});t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click();await flush();
    env.w.document.querySelector('.ts-install-update').click();await flush();
    assert.equal(updated,true);
    assert.equal(env.calls.filter(call=>call.url.endsWith('/updates/stage')).length,0);
    assert.ok(env.toasts.some(toast=>toast.type==='success'));
});

test('frontend-only mode disables controlled update actions before and after saving', async t => {
    const env = await mount({ early: false, requestResponse: url => url === '/api/plugins/tavern-sprint/config' ? Response.json({}, { status: 404 }) : undefined });
    t.after(env.dispose);
    const buttons = [...env.w.document.querySelectorAll('.ts-check-update,.ts-install-update,.ts-stage-update')];
    assert.ok(buttons.every(button => button.disabled));
    env.w.document.querySelector('.ts-save').click(); await flush();
    assert.ok(buttons.every(button => button.disabled));
    assert.equal(env.calls.filter(call => call.url.includes('/updates/')).length, 0);
});

test('missing Git disables update actions and skips background frontend requests without an error toast',async t=>{
    const reason='未找到 Git，请管理员在运行酒馆的环境中安装 Git，重启酒馆后再试';
    const env=await mount({appReady:true,requestResponse:url=>url.endsWith('/updates/status')?Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.2',message:reason},capabilities:{canCheck:false,canStage:false,reason,frontend:{canCheck:false,canUpdate:false,reason}}}):undefined});t.after(env.dispose);
    env.listeners.get('ready')();await flush();env.runIdle();await flush();
    assert.equal(env.calls.filter(call=>call.url.includes('/updates/frontend/')).length,0);
    assert.equal(env.toasts.filter(toast=>toast.type==='error').length,0);
    assert.ok([...env.w.document.querySelectorAll('.ts-check-update,.ts-install-update,.ts-stage-update')].every(button=>button.disabled));
    assert.match(env.w.document.querySelector('.ts-update-status').textContent,/安装 Git/);
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.ok([...env.w.document.querySelectorAll('.ts-check-update,.ts-install-update,.ts-stage-update')].every(button=>button.disabled));
});

test('server nongit availability does not disable a separately valid frontend in the UI',async t=>{
    const env=await mount({requestResponse:url=>{
        if(url.endsWith('/updates/status'))return Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.2'},capabilities:{canCheck:false,canStage:false,reason:'服务器插件不是 Git 安装',frontend:{canCheck:true,canUpdate:true,reason:''}}});
        if(url.endsWith('/frontend/check'))return Response.json({originVerified:true,remoteUrl:'https://github.com/SanQianQVQ/tavern-sprint.git',currentBranchName:'main',currentCommitHash:'a'.repeat(40),isUpToDate:true});
    }});t.after(env.dispose);
    env.w.document.querySelector('#ts-tab-maintenance').click();await flush();
    assert.equal(env.w.document.querySelector('.ts-check-update').disabled,false);assert.equal(env.w.document.querySelector('.ts-install-update').disabled,false);assert.equal(env.w.document.querySelector('.ts-stage-update').disabled,true);
    env.w.document.querySelector('.ts-check-update').click();await flush();
    assert.equal(env.calls.filter(call=>call.url.endsWith('/frontend/check')).length,1);assert.equal(env.calls.filter(call=>call.url.endsWith('/updates/check')).length,0);
});

test('a missing Git error discovered during manual checking refreshes availability and disables actions',async t=>{
    const reason='未找到 Git，请管理员安装 Git 并重启酒馆';let missing=false;
    const env=await mount({requestResponse:url=>{
        if(url.endsWith('/updates/status'))return Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.2'},capabilities:{canCheck:!missing,canStage:!missing,reason:missing?reason:'',frontend:{canCheck:!missing,canUpdate:!missing,reason:missing?reason:''}}});
        if(url.endsWith('/frontend/check')||url.endsWith('/updates/check')){missing=true;return Response.json({error:reason,code:'GIT_UNAVAILABLE'},{status:503});}
    }});t.after(env.dispose);
    env.w.document.querySelector('.ts-check-update').click();await flush();
    assert.ok([...env.w.document.querySelectorAll('.ts-check-update,.ts-install-update,.ts-stage-update')].every(button=>button.disabled));
    assert.match(env.w.document.querySelector('.ts-update-status').textContent,/安装 Git/);
    assert.equal(env.toasts.filter(toast=>toast.type==='error').length,0);
});


test('section navigation preserves unsaved provider choices and supports keyboard focus', async t => {
    const env = await mount(); t.after(env.dispose);
    const tabs = [...env.w.document.querySelectorAll('.ts-tabs [role="tab"]')];
    assert.equal(tabs.length, 5);
    const select = env.w.document.querySelector('#ts-readCoalescing'); select.value = 'native';
    tabs[1].click();
    assert.equal(env.w.document.querySelector('#ts-panel-cache').hidden, false);
    assert.equal(env.w.document.querySelector('#ts-panel-performance').hidden, true);
    tabs[1].dispatchEvent(new env.w.KeyboardEvent('keydown', {key:'ArrowRight',bubbles:true}));
    assert.equal(tabs[2].getAttribute('aria-selected'),'true');
    tabs[0].click(); assert.equal(select.value,'native');
});

test('connection chip rechecks the actual server without overwriting drafts', async t => {
    let online = false;
    const env = await mount({requestResponse:url=>url.endsWith('/health') ? online ? Response.json({id:'tavern-sprint',version:'0.1.3',ready:true}) : Response.json({}, {status:503}) : undefined}); t.after(env.dispose);
    const select = env.w.document.querySelector('#ts-readCoalescing'); select.value = 'native';
    env.w.document.querySelector('.ts-refresh-status').click(); await flush();
    assert.equal(env.w.document.querySelector('.ts-status').dataset.state,'offline');
    online = true; env.w.document.querySelector('.ts-refresh-status').click(); await flush();
    assert.equal(env.w.document.querySelector('.ts-status').dataset.state,'online');
    assert.equal(select.value,'native');
    assert.doesNotMatch(env.w.document.querySelector('.ts-overview').textContent,/Early Bridge/);
});

test('compression-only save waits for its own confirmation without rewriting SillyTavern settings',async t=>{
    const initial={supported:true,isAdmin:true,policy:{mode:'native',gzipLevel:6,brotliQuality:4},active:{mode:'native',gzipLevel:6,brotliQuality:4}};
    let ack;const env=await mount({compression:initial,nativeAvailable:false,requestResponse:(url,options)=>url.endsWith('/compression')?new Promise(resolve=>{ack=()=>resolve(Response.json({...initial,policy:JSON.parse(options.body),active:JSON.parse(options.body)}));}):null});
    t.after(env.dispose);
    const select=env.w.document.querySelector('.ts-compression-mode');assert.ok(select);select.value='gzip';select.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click();await flush();assert.equal(env.toasts.length,0);assert.ok(ack);ack();await flush();
    assert.equal(env.toasts.at(-1).type,'success');
    assert.deepEqual(env.calls.map(call=>call.url),['/api/plugins/tavern-sprint/compression']);
    assert.equal(env.context.extensionSettings.tavernSprint,undefined);
});
test('combined optimization and transfer changes still confirm the native save first',async t=>{
    const policy={mode:'native',gzipLevel:6,brotliQuality:4};
    const initial={supported:true,isAdmin:true,policy,active:policy};
    let releaseNative;
    const env=await mount({
        compression:initial, nativeSave:()=>new Promise(resolve=>{releaseNative=resolve;}),
        requestResponse:(url,options)=>{
            if (!url.endsWith('/compression')) return;
            const policy=JSON.parse(options.body);
            return Response.json({...initial,policy,active:policy});
        },
    });
    t.after(env.dispose);
    env.w.document.querySelector('#ts-activeApiStatus').value='tavern';
    const mode=env.w.document.querySelector('.ts-compression-mode');mode.value='gzip';mode.dispatchEvent(new env.w.Event('change'));
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(typeof releaseNative,'function');
    assert.ok(!env.calls.some(call=>call.url.endsWith('/compression')));
    releaseNative();await flush();
    const writes=env.calls.filter(call=>call.options?.method==='POST').map(call=>call.url);
    assert.deepEqual(writes,['/api/plugins/tavern-sprint/config','/api/settings/save','/api/plugins/tavern-sprint/compression']);
    assert.equal(env.toasts.at(-1).type,'success');
});
test('compression is read-only for non-admin users',async()=>{
    const env=await mount({compression:{supported:true,isAdmin:false,policy:{mode:'auto',gzipLevel:6,brotliQuality:4},active:{mode:'auto',gzipLevel:6,brotliQuality:4}}});
    assert.equal(env.w.document.querySelector('.ts-compression-mode').disabled,true);assert.match(env.w.document.querySelector('.ts-compression-status').textContent,/管理员/);env.dispose();
});

test('saving transfer options alone does not take over an unrelated BaiBaoKu feature', async t => {
    const bridge = {installed:true,settingsAccelerationEnabled:true,lazyThemeLoadingEnabled:true};
    const policy = {mode:'auto',gzipLevel:6,brotliQuality:4,zstdLevel:6};
    const initial = {supported:true,isAdmin:true,policy,active:policy};
    const env = await mount({bridge,compression:initial,providers:{quickReplyRead:'tavern'},requestResponse:(url,init)=>{
        if (!url.endsWith('/compression') || init?.method !== 'POST') return;
        const policy = JSON.parse(init.body);
        return Response.json({...initial,policy,active:policy});
    }});
    t.after(env.dispose);
    const mode = env.w.document.querySelector('.ts-compression-mode');
    mode.value = 'gzip';
    mode.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    env.w.document.querySelector('.ts-save').click();
    await flush();
    assert.equal(env.toasts.at(-1)?.type,'success');
    assert.equal(bridge.settingsAccelerationEnabled,true);
    assert.equal(bridge.lazyThemeLoadingEnabled,true);
    assert.equal(env.calls.some(call=>call.url.endsWith('/fast-config')),false);
});

test('first compression installation explains required server restart',async()=>{
    const env=await mount({compression:{supported:false,requiresRestart:true,isAdmin:true,reason:'首次启用需要重启酒馆服务器'}});
    assert.equal(env.w.document.querySelector('.ts-restart').hidden,false);assert.match(env.w.document.querySelector('.ts-restart').textContent,/全局压缩/);
    env.w.document.querySelector('.ts-save').click();await flush();assert.equal(env.toasts.at(-1).type,'success');assert.doesNotMatch(env.toasts.at(-1).message,/无需重启/);env.dispose();
});
test('frontend-only installations cannot configure server cache features',async()=>{
    const env=await mount({early:false,requestResponse:url=>url.endsWith('/config') ? new Response('',{status:404}) : undefined});
    for(const name of ['worldCache','presetCache','assetCache','silencePreload','characterResourceCache'])assert.equal(env.w.document.querySelector(`#ts-${name} option[value=tavern]`).disabled,true);
    env.dispose();
});

test('asynchronous worker failure explains the local limit without blocking preferences or dropping drafts',async()=>{
    const env=await mount();const w=env.w;
    Object.assign(w,{isSecureContext:true,caches:{}});Object.defineProperty(w.navigator,'serviceWorker',{value:{},configurable:true});
    w.__tavernSprintAssetCache={snapshot:()=>({supported:true,active:true})};await env.listeners.get('settled')();
    const select=w.document.querySelector('#ts-assetCache');select.value='tavern';w.document.querySelector('#ts-corePreload').value='native';
    w.__tavernSprintAssetCache.snapshot=()=>({supported:false,active:false,reason:'Other Service Worker'});w.dispatchEvent(new w.Event('tavern-sprint:asset-cache-status'));
    assert.equal(select.querySelector('option[value=tavern]').disabled,false);
    assert.match(select.closest('.ts-feature').querySelector('.ts-feature-help').textContent,/Other Service Worker/);
    assert.equal(select.value,'tavern');assert.equal(w.document.querySelector('#ts-corePreload').value,'native');env.dispose();
});


test('plugin locale follows host and switching preserves unsaved controls and active tab', async t => {
    const env=await mount({language:'en-US'}); t.after(env.dispose);
    const doc=env.w.document;
    assert.equal(doc.querySelector('.ts-save').textContent,'Save settings');
    const provider=doc.querySelector('#ts-readCoalescing'); provider.value='native';
    doc.querySelector('#ts-tab-cache').click();
    await env.localization.setLanguage('zh-CN',{persist:true});
    assert.equal(doc.querySelector('.ts-save').textContent,'保存设置');
    assert.equal(doc.querySelector('#ts-readCoalescing'),provider);
    assert.equal(provider.value,'native');
    assert.equal(doc.querySelector('#ts-panel-cache').hidden,false);
    assert.equal(doc.querySelector('#tavern-sprint-settings').lang,'zh-CN');
    assert.equal(env.calls.filter(call=>call.options?.method==='POST').length,0);
});

test('all locales render and the language control persists independently of provider saves', async t => {
    const env=await mount({language:'zh-CN'}); t.after(env.dispose);
    const doc=env.w.document, select=doc.querySelector('#ts-language'), panel=doc.querySelector('#tavern-sprint-settings');
    const provider=doc.querySelector('#ts-readCoalescing'); provider.value='native';
    const cacheTab=doc.querySelector('#ts-tab-cache'); cacheTab.click();
    for(const code of Object.keys(LANGUAGES)) {
        select.value=code;
        const changed=new Promise(resolve=>{const unsubscribe=env.localization.subscribe(()=>{unsubscribe();resolve();});});
        select.dispatchEvent(new env.w.Event('change',{bubbles:true})); await changed;
        assert.equal(panel.lang,code);
        assert.equal(panel.dir,['ar','ur'].includes(code)?'rtl':'ltr');
        assert.equal(provider.value,'native');
        assert.equal(cacheTab.getAttribute('aria-selected'),'true');
        assert.equal(env.w.localStorage.getItem('tavernSprint.language'),code);
        assert.equal(env.w.localStorage.getItem('language'),'zh-CN');
        assert.equal(env.calls.filter(call=>call.options?.method==='POST').length,0);
        if (!code.startsWith('zh')) {
            const translated=panel.cloneNode(true); translated.querySelector('#ts-language').remove();
            const text=translated.textContent.replaceAll('小白X','').replaceAll('柏宝库','').replaceAll('柏宝箱','');
            assert.doesNotMatch(text,/[\u3400-\u9fff]/u,code);
        }
    }
    select.value='auto';
    const changed=new Promise(resolve=>{const unsubscribe=env.localization.subscribe(()=>{unsubscribe();resolve();});});
    select.dispatchEvent(new env.w.Event('change',{bubbles:true})); await changed;
    assert.equal(panel.lang,'zh-CN');
});

test('successful server staging produces a string toast and retains restart instructions', async t => {
    const env=await mount({language:'en',requestResponse:url=>url.endsWith('/updates/stage')?Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.5',state:'staged',requiresRestart:true},capabilities:{canCheck:true,canStage:true}}):undefined}); t.after(env.dispose);
    env.w.document.querySelector('.ts-stage-update').click(); await flush();
    assert.equal(typeof env.toasts.at(-1)?.message,'string');
    assert.match(env.toasts.at(-1).message,/restart/i);
    assert.equal(env.toasts.at(-1).type,'success');
});

test('runtime details have a dedicated page with all console sections visible', async () => {
    const env = await mount();
    const doc = env.w.document;
    assert.equal(doc.querySelector('#ts-tab-cache').textContent.trim(),'缓存管理');
    assert.ok(doc.querySelector('#ts-tab-runtime'));
    doc.querySelector('#ts-tab-runtime').click(); await flush();
    assert.equal(doc.querySelector('#ts-panel-runtime').hidden,false);
    assert.ok(doc.querySelector('.ts-diagnostic-overview dl'));
    assert.equal(doc.querySelector('[data-diagnostic-view]'),null);
    assert.equal(doc.querySelector('.ts-diagnostic-json').hidden,false);
    env.dispose();
});

test('draft changes do not replace the current runtime state', async () => {
    const env = await mount();
    const select = env.w.document.querySelector('#ts-readCoalescing');
    select.value = 'native'; select.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    assert.match(select.parentElement.querySelector('.ts-feature-draft').textContent,/尚未保存/);
    assert.doesNotMatch(select.parentElement.querySelector('.ts-feature-detail-status').textContent,/尚未保存/);
    assert.equal(env.w.tavernSprint.snapshot().providers.readCoalescing,'tavern');
    env.dispose();
});

test('cache resources, feature switches and CDN are peer views with resources selected first',async t=>{
    const env=await mount();t.after(env.dispose);const doc=env.w.document;
    const area=doc.querySelector('#ts-panel-cache');
    assert.equal(area.querySelector('#ts-group-5').hidden,true);
    assert.equal(area.querySelector('.ts-cdn').hidden,true);
    assert.ok(area.querySelector('.ts-cache-features'));
    assert.equal(area.querySelectorAll(':scope>.ts-module-nav button').length,4);
    doc.querySelector('#ts-tab-cache').click();await flush();
    assert.ok(area.querySelector('.ts-cache-inventory-summary'));
    doc.querySelector('#ts-group-5-tab').click();
    assert.equal(area.querySelector('#ts-group-5').hidden,false);
    assert.equal(doc.querySelector('.ts-actions').hidden,false);
});

test('predictive MVU stays available without helper and preserves unrelated drafts', async t => {
    const env = await mount({providers:{mvuPreload:'tavern'},appReady:true});
    t.after(env.dispose);
    await env.listeners.get('settled')();
    const doc = env.w.document;
    const mvu = doc.querySelector('select[data-feature=mvuPreload]');
    assert.equal(mvu.disabled, false);
    const other = doc.querySelector('select[data-feature=readCoalescing]');
    other.value = 'native';
    env.w.TavernHelper = {getScriptTrees:()=>[]};
    env.listeners.get('ready')();
    assert.equal(mvu.disabled, false);
    assert.equal(mvu.querySelector('option[value=tavern]').disabled, false);
    assert.equal(mvu.value, 'tavern');
    assert.equal(other.value, 'native');
});

test('experiments are grouped and remain off for existing users', async () => {
    const env = await mount();
    try {
        const names = Object.keys(features.FEATURES).filter(name=>features.FEATURES[name].experimental);
        for (const name of names) {
            const select = env.w.document.querySelector(`select[data-feature="${name}"]`);
            assert.ok(select, name);
            assert.equal(select.value, 'native', name);
            assert.equal(select.closest('.ts-feature-group').dataset.group, '实验性功能');
        }
    } finally { env.dispose(); }
});

test('diagnostic feature statuses switch locale while raw JSON retains source values',async t=>{
    const env=await mount({language:'en'});t.after(env.dispose);
    const doc=env.w.document;doc.querySelector('#ts-tab-runtime').click();await flush();
    const json=doc.querySelector('.ts-diagnostic-json').textContent;
    assert.ok(JSON.parse(json).features.every(item=>!Object.hasOwn(item,'renderStatus')));
    await env.localization.setLanguage('fr');
    const section=doc.querySelector('.ts-diagnostic-features');
    assert.ok(section);assert.doesNotMatch(section.textContent,/Not handled|Enabled on|Ready/);
    assert.equal(doc.querySelector('.ts-diagnostic-json').textContent,json);
    assert.equal(doc.querySelector('#ts-tab-runtime').getAttribute('aria-selected'),'true');
});

test('late helper help remains localized and updates without resetting unrelated drafts',async t=>{
    const env=await mount({language:'fr',providers:{mvuPreload:'tavern'},appReady:true});t.after(env.dispose);
    await env.listeners.get('settled')();
    const doc=env.w.document,other=doc.querySelector('#ts-readCoalescing');other.value='native';
    env.w.TavernHelper={getScriptTrees:()=>[]};env.listeners.get('ready')();
    const help=doc.querySelector('#ts-mvuPreload').parentElement.querySelector('.ts-feature-help');
    assert.equal(help.textContent,env.localization.t(features.FEATURES.mvuPreload.description));
    assert.doesNotMatch(help.textContent,/[\u3400-\u9fff]/);assert.equal(other.value,'native');
});

test('active API status uses localized label and description in all languages without resetting its draft',async t=>{
    const env=await mount({language:'en'});t.after(env.dispose);
    const doc=env.w.document,select=doc.querySelector('#ts-activeApiStatus');
    assert.equal(select.value,'native');select.value='tavern';select.dispatchEvent(new env.w.Event('change',{bubbles:true}));
    for(const code of Object.keys(LANGUAGES)) {
        await env.localization.setLanguage(code);
        const dictionary=JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url),'utf8'));
        assert.equal(doc.querySelector('label[for="ts-activeApiStatus"]').textContent,dictionary[features.FEATURES.activeApiStatus.label],code);
        assert.equal(doc.querySelector('#ts-help-activeApiStatus').textContent,dictionary[features.FEATURES.activeApiStatus.description],code);
        assert.equal(doc.querySelector('#ts-activeApiStatus'),select);assert.equal(select.value,'tavern');
    }
});


test('About shows real versions, attribution and official links without starting updates', async t => {
    const env = await mount({frontendVersion:'0.1.8-test',serverVersion:'0.1.7-test'}); t.after(env.dispose);
    const doc=env.w.document, about=doc.querySelector('#ts-panel-about');
    assert.ok(about); doc.querySelector('#ts-tab-about').click();
    assert.equal(about.hidden,false);
    assert.equal(doc.querySelector('.ts-actions').hidden,true);
    assert.equal(doc.querySelector('.ts-feedback').closest('.ts-actions').hidden,true);
    assert.equal(about.querySelector('.ts-about-author').textContent,'Sanqian');
    assert.equal(about.querySelector('.ts-about-frontend-version').textContent,'0.1.8-test');
    assert.equal(about.querySelector('.ts-about-server-version').textContent,'0.1.7-test');
    assert.equal(about.querySelector('.ts-about-repository').href,'https://github.com/SanQianQVQ/tavern-sprint');
    assert.equal(about.querySelector('.ts-about-license').textContent,'AGPL-3.0-only');
    assert.match(about.querySelector('.ts-about-license').href,/\/blob\/main\/LICENSE$/);
    assert.match(about.querySelector('.ts-about-notice').href,/\/blob\/main\/NOTICE$/);
    for(const link of about.querySelectorAll('a')) { assert.equal(link.target,'_blank'); assert.match(link.rel,/noopener/); }
    assert.match(about.textContent,/免费获取/); assert.match(about.textContent,/冒充/);
    assert.doesNotMatch(about.textContent,/禁止商用/);
    assert.match(about.textContent,/使用本插件的风险由用户自行承担/);
    assert.match(about.textContent,/在适用法律允许的范围内，作者不对因使用或无法使用本插件造成的损失承担责任/);
    assert.match(about.textContent,/若适用法律不允许完全免责，作者仅在法律强制要求的最低范围内承担责任/);
    assert.equal(env.calls.length,0);
    about.querySelector('.ts-about-updates').click(); await flush();
    assert.equal(doc.querySelector('#ts-tab-maintenance').getAttribute('aria-selected'),'true');
    assert.equal(doc.querySelector('#ts-panel-maintenance').hidden,false);
    assert.equal(doc.activeElement,doc.querySelector('.ts-page-head h3'));
    assert.equal(doc.querySelector('.ts-actions').hidden,false);
    assert.equal(env.calls.some(call=>call.options?.method==='POST'),false);
});

test('About follows connection state and preserves drafts in every language', async t => {
    const env=await mount({requestResponse:url=>url.endsWith('/health')?Response.json({id:'tavern-sprint',version:'0.1.9',ready:true}):undefined}); t.after(env.dispose);
    const doc=env.w.document,about=doc.querySelector('#ts-panel-about'),draft=doc.querySelector('#ts-readCoalescing');
    draft.value='native';doc.querySelector('#ts-tab-about').click();
    assert.equal(about.querySelector('.ts-about-frontend-version').textContent,'未知');
    doc.querySelector('.ts-refresh-status').click();await flush();
    assert.equal(about.querySelector('.ts-about-server-version').textContent,'0.1.9');
    for(const code of Object.keys(LANGUAGES)) {
        await env.localization.setLanguage(code);
        assert.equal(doc.querySelector('#ts-tab-about').textContent.trim(),env.localization.t('关于'));
        assert.equal(draft.value,'native');assert.equal(about.hidden,false);
        assert.equal(about.querySelector('.ts-about-author').textContent,'Sanqian');
        if(!code.startsWith('zh'))assert.doesNotMatch(about.textContent,/[\u3400-\u9fff]/u,code);
    }
});

test('About clears the server version after a failed connection check', async t => {
    const env = await mount({serverVersion:'0.1.8',requestResponse:url=>url.endsWith('/health')?new Response('',{status:404}):undefined}); t.after(env.dispose);
    const doc=env.w.document;
    assert.equal(doc.querySelector('.ts-about-server-version').textContent,'0.1.8');
    doc.querySelector('.ts-refresh-status').click(); await flush();
    assert.equal(doc.querySelector('.ts-about-server-version').textContent,'未连接');
});

test('compact workbench keeps every feature, peer groups, theme and concise observed states',async t=>{
    const env=await mount({frontendVersion:'0.1.11',serverVersion:'0.1.11'});t.after(env.dispose);const doc=env.w.document;
    assert.equal(doc.querySelector('#tavern-sprint-settings').dataset.theme,'host');
    assert.equal(doc.querySelectorAll('select[data-feature]').length,Object.keys(features.FEATURES).length);
    assert.ok(doc.querySelector('#ts-panel-performance .ts-module-nav'));
    const row=doc.querySelector('#ts-characterCatalog').parentElement;
    assert.equal(row.querySelector('.ts-feature-status').textContent,'未启用');
    assert.equal(row.querySelector('.ts-feature-description').hidden,true);
    row.querySelector('.ts-feature-info').click();assert.equal(row.querySelector('.ts-feature-description').hidden,false);
    assert.equal(doc.querySelector('.ts-frontend-version').textContent,'0.1.11');
    doc.querySelector('#ts-tab-runtime').click();assert.equal(doc.querySelector('.ts-actions').hidden,true);
});
test('saving current settings page retains other page drafts without committing them',async t=>{
    const env=await mount();t.after(env.dispose);const doc=env.w.document;
    const original=features.defaultProviders();
    doc.querySelector('#ts-saveQueue').value='tavern';
    doc.querySelector('.ts-update-check-enabled').checked=false;
    doc.querySelector('.ts-update-check-enabled').dispatchEvent(new env.w.Event('change',{bubbles:true}));
    doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.providers.saveQueue,'tavern');
    assert.equal(env.context.extensionSettings.tavernSprint.updates.checkEnabled,true);
    assert.equal(doc.querySelector('.ts-update-check-enabled').checked,false);
    doc.querySelector('#ts-saveQueue').value='native';
    doc.querySelector('#ts-tab-maintenance').click();await flush();
    doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.providers.saveQueue,'tavern');
    assert.equal(doc.querySelector('#ts-saveQueue').value,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.updates.checkEnabled,false);
});
test('save feedback stays with its page when navigation continues during a save',async()=>{
    let finish;const pending=new Promise(resolve=>finish=resolve);
    const env=await mount({nativeSave:()=>pending});const d=env.w.document;
    d.querySelector('.ts-save').click();await flush();
    assert.equal(d.querySelector('.ts-feedback').dataset.tone,'processing');
    d.querySelector('#ts-tab-maintenance').click();await flush();
    assert.equal(d.querySelector('.ts-feedback').textContent,'');
    finish();await flush();await flush();
    assert.equal(d.querySelector('.ts-feedback').textContent,'');
    d.querySelector('#ts-tab-performance').click();
    assert.match(d.querySelector('.ts-feedback').textContent,/配置已保存/);
    assert.equal(d.querySelector('.ts-feedback').dataset.tone,'warning');env.dispose();
});

test('MVU refresh choice persists with Save, retains drafts, and applies only on a new launch', async t => {
    const env=await mount({providers:{mvuPreload:'tavern'},appReady:true});t.after(env.dispose);
    const doc=env.w.document, control=()=>doc.querySelector('#ts-mvu-refresh-mode');
    assert.ok(control());assert.equal(control().value,'auto');
    control().value='reload';control().dispatchEvent(new env.w.Event('change',{bubbles:true}));
    assert.equal(doc.querySelector('#ts-mvu-refresh-status').textContent,'尚未保存');
    await env.listeners.get('settled')();assert.equal(control().value,'reload');
    assert.equal(env.w[Symbol.for('tavern-sprint.runtime')].snapshot().mvu.refreshMode,'auto');
    doc.querySelector('#ts-tab-cache').click();
    doc.querySelector('#ts-group-6-tab').click();
    doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'reload');
    assert.equal(doc.querySelector('#ts-mvu-refresh-status').textContent,'待刷新');
    const saved=env.calls.find(call=>call.url==='/api/settings/save');
    assert.equal(JSON.parse(saved.options.body).extension_settings.tavernSprint.mvuRefreshMode,'reload');
    const next=await mount({providers:{mvuPreload:'tavern'},appReady:true,extensionSettings:structuredClone(env.context.extensionSettings)});t.after(next.dispose);
    assert.equal(next.w.document.querySelector('#ts-mvu-refresh-mode').value,'reload');
    assert.equal(next.w[Symbol.for('tavern-sprint.runtime')].snapshot().mvu.refreshMode,'reload');
    await next.listeners.get('settled')();
    assert.equal(next.w[Symbol.for('tavern-sprint.runtime')].snapshot().mvu.refreshMode,'reload');
    for (const locale of Object.keys(LANGUAGES)) {
        await next.localization.setLanguage(locale);
        const row=next.w.document.querySelector('#ts-mvu-refresh-mode').parentElement;
        assert.equal(row.querySelector('select').value,'reload');
        if(!locale.startsWith('zh'))assert.doesNotMatch(row.textContent,/[\u3400-\u9fff]/,locale);
    }
});

test('MVU mode is owned by the cache page and its draft survives other saves and locales',async t=>{
    const env=await mount();t.after(env.dispose);const doc=env.w.document;
    const changeMode=value=>{const control=doc.querySelector('#ts-mvu-refresh-mode');control.value=value;control.dispatchEvent(new env.w.Event('change',{bubbles:true}));};
    changeMode('reload');doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'auto');
    doc.querySelector('#ts-tab-maintenance').click();await flush();
    const check=doc.querySelector('.ts-update-check-enabled');check.checked=false;check.dispatchEvent(new env.w.Event('change',{bubbles:true}));doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'auto');
    for(const locale of ['ar','en','zh-CN']){await env.localization.setLanguage(locale);assert.equal(doc.querySelector('#ts-mvu-refresh-mode').value,'reload');}
    doc.querySelector('#ts-tab-cache').click();doc.querySelector('#ts-group-6-tab').click();
    assert.equal(doc.querySelector('#ts-mvu-refresh-mode').parentElement.querySelector('.ts-feature-description').hidden,true);
    doc.querySelector('#ts-mvu-refresh-mode').parentElement.querySelector('.ts-feature-info').click();
    assert.equal(doc.querySelector('#ts-mvu-refresh-help').closest('[hidden]')?.className,undefined);
    doc.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'reload');
    assert.equal(doc.querySelector('#ts-mvu-refresh-status').textContent,'待刷新');
    assert.equal(doc.querySelector('#ts-mvu-refresh-status').dataset.tone,'warning');
});

test('B module navigation keeps six performance and four flat cache entries without picker navigation',async t=>{
    const env=await mount();t.after(env.dispose);const d=env.w.document;
    const performance=d.querySelector('#ts-panel-performance');
    assert.equal(performance.querySelectorAll('.ts-module-nav button').length,6);
    assert.equal(performance.querySelector('.ts-group-picker'),null);
    assert.deepEqual([...performance.querySelectorAll('.ts-module-nav button')].map(button=>button.getAttribute('aria-controls')),['ts-group-1','ts-group-2','ts-group-3','ts-group-4','ts-compression','ts-group-0']);
    assert.equal(performance.querySelectorAll('.ts-module-nav svg').length,6);
    d.querySelector('#ts-tab-cache').click();await flush();const cache=d.querySelector('#ts-panel-cache');
    assert.deepEqual([...cache.querySelectorAll(':scope > .ts-module-nav button')].map(button=>button.getAttribute('aria-controls')),['ts-cache-resources','ts-group-5','ts-group-6','ts-cache-cdn']);
    assert.equal(cache.querySelector('.ts-group-picker'),null);
    d.querySelector('#ts-group-5-tab').click();assert.equal(d.querySelector('.ts-actions').hidden,false);
    assert.equal(d.querySelector('#ts-group-5').hidden,false);assert.equal(d.querySelector('#ts-group-6').hidden,true);
    d.querySelector('#ts-group-6-tab').click();assert.equal(d.querySelector('#ts-group-5').hidden,true);assert.equal(d.querySelector('#ts-group-6').hidden,false);
    assert.equal(d.querySelectorAll('select[data-feature]').length,Object.keys(features.FEATURES).length);
    for(const name of Object.keys(features.FEATURES))assert.equal(d.querySelectorAll(`select[data-feature="${name}"]`).length,1,name);
    assert.equal(d.querySelector('#ts-group-0-tab small').textContent,'默认关闭 · 按需试用');
});

test('maintenance action workspace keeps running versions and separates downloaded and staged status',async t=>{
    let updated=false, fail=false;
    const state={policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.15',checkedAt:1,updateAvailable:true},capabilities:{canCheck:true,canStage:true}};
    const env=await mount({frontendVersion:'0.1.14',serverVersion:'0.1.15',requestResponse:url=>{
        if(fail && !url.endsWith('/updates/status') && url.includes('/updates/'))return Response.json({error:'Remote operation failed'},{status:500});
        if(url.endsWith('/updates/status')||url.endsWith('/updates/check'))return Response.json(state);
        if(url.endsWith('/frontend/check'))return Response.json({originVerified:true,remoteUrl:'https://github.com/SanQianQVQ/tavern-sprint.git',currentBranchName:'main',currentCommitHash:(updated?'b':'a').repeat(40),isUpToDate:updated});
        if(url.endsWith('/frontend/update')){updated=true;return Response.json({originVerified:true,remoteUrl:'https://github.com/SanQianQVQ/tavern-sprint.git',shortCommitHash:'bbbbbbb'});}
        if(url.endsWith('/updates/stage')){state.server={...state.server,state:'staged',requiresRestart:true};return Response.json(state);}
    }});t.after(env.dispose);const d=env.w.document;
    d.querySelector('#ts-tab-maintenance').click();await flush();
    assert.equal(d.querySelector('.ts-updates .ts-page-head h3').textContent,'版本与更新');
    assert.equal(d.querySelectorAll('.ts-update-operation').length,2);
    assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'尚未检查远端');
    assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'有更新');
    d.querySelector('.ts-check-update').click();await flush();await flush();
    assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'有更新');
    d.querySelector('.ts-install-update').click();await flush();await flush();
    assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'待刷新');
    assert.equal(d.querySelector('.ts-maintenance-frontend-state').dataset.tone,'warning');
    assert.equal(d.querySelector('.ts-maintenance-frontend-version').textContent,'0.1.14');
    d.querySelector('.ts-stage-update').click();await flush();await flush();
    assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'待重启');
    assert.equal(d.querySelector('.ts-maintenance-server-version').textContent,'0.1.15');
    d.querySelector('.ts-check-update').click();await flush();await flush();
    assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'待刷新');
    fail=true;
    for(const action of ['.ts-check-update','.ts-install-update','.ts-stage-update']){
        d.querySelector(action).click();await flush();await flush();
        assert.match(d.querySelector('.ts-update-status').textContent,/Remote operation failed/);
        assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'待刷新');
        assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'待重启');
        assert.equal(d.querySelector('.ts-maintenance-frontend-version').textContent,'0.1.14');
        assert.equal(d.querySelector('.ts-maintenance-server-version').textContent,'0.1.15');
    }
});

test('flat cache modules retain selection and drafts across capabilities and save together without performance drafts',async t=>{
    const env=await mount({indexedDB:new IDBFactory()});t.after(env.dispose);const d=env.w.document;
    d.querySelector('#ts-tab-cache').click();d.querySelector('#ts-group-5-tab').click();
    d.querySelector('#ts-worldCache').value='tavern';
    d.querySelector('#ts-saveQueue').value='tavern';
    d.querySelector('#ts-group-6-tab').click();d.querySelector('#ts-mvu-refresh-mode').value='reload';d.querySelector('#ts-mvu-refresh-mode').dispatchEvent(new env.w.Event('change',{bubbles:true}));
    await env.listeners.get('settled')();
    assert.equal(d.querySelector('#ts-group-6-tab').getAttribute('aria-selected'),'true');
    assert.equal(d.querySelector('#ts-worldCache').value,'tavern');
    for(const locale of ['en','ar','ur','zh-CN']){
        const tab=d.querySelector('#ts-group-6-tab');await env.localization.setLanguage(locale);
        assert.equal(d.querySelector('#ts-group-6-tab'),tab);assert.equal(tab.getAttribute('aria-selected'),'true');
        assert.equal(d.querySelector('#ts-mvu-refresh-mode').value,'reload');
    }
    d.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.providers.worldCache,'tavern');
    assert.equal(env.context.extensionSettings.tavernSprint.providers.saveQueue,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'reload');
    assert.equal(d.querySelector('#ts-saveQueue').value,'tavern');
});

test('maintenance actions show unavailable reasons without hiding update policy',async t=>{
    const reason='服务端更新需要管理员和可用的更新适配';
    const env=await mount({requestResponse:url=>url.endsWith('/updates/status')?Response.json({policy:{checkEnabled:true,autoUpdate:false},isAdmin:false,server:{},capabilities:{canCheck:false,canStage:false,reason,frontend:{canCheck:false,canUpdate:false,reason:'前端更新当前不可用，请检查服务器运行环境'}}}):undefined});t.after(env.dispose);const d=env.w.document;
    d.querySelector('#ts-tab-maintenance').click();await flush();
    assert.equal(d.querySelector('.ts-server-update-reason').textContent,reason);
    assert.equal(d.querySelector('.ts-server-update-reason').hidden,false);
    assert.equal(d.querySelector('.ts-frontend-update-reason').hidden,false);
    assert.equal(d.querySelector('.ts-stage-update').disabled,true);
    assert.equal(d.querySelector('.ts-update-check-enabled').disabled,false);
    await env.localization.setLanguage('en');
    const translated = d.querySelector('#ts-panel-maintenance').cloneNode(true);
    translated.querySelector('#ts-language').remove(); // Language names intentionally remain native.
    assert.doesNotMatch(translated.textContent,/[\u3400-\u9fff]/u);
});

test('maintenance does not retain a green server result after a later check or staging failure',async t=>{
    for(const action of ['check','stage'])await t.test(action,async t=>{
        let fail=false;
        const state={policy:{checkEnabled:true,autoUpdate:false},isAdmin:true,server:{currentVersion:'0.1.15',checkedAt:1,updateAvailable:false},capabilities:{canCheck:true,canStage:true}};
        const env=await mount({serverVersion:'0.1.15',requestResponse:url=>{
            if(url.endsWith('/updates/status'))return Response.json(state);
            if(url.endsWith('/updates/check')||url.endsWith('/updates/stage'))return fail?Response.json({error:'Remote operation failed'},{status:500}):Response.json(state);
            if(url.endsWith('/frontend/check'))return Response.json({originVerified:true,remoteUrl:'https://github.com/SanQianQVQ/tavern-sprint.git',currentBranchName:'main',currentCommitHash:'a'.repeat(40),isUpToDate:true});
        }});t.after(env.dispose);const d=env.w.document;
        d.querySelector('#ts-tab-maintenance').click();await flush();
        assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'已是最新');
        fail=true;d.querySelector(action==='check'?'.ts-check-update':'.ts-stage-update').click();await flush();await flush();
        assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'失败');
        assert.equal(d.querySelector('.ts-maintenance-server-state').dataset.tone,'error');
        assert.match(d.querySelector('.ts-update-status').textContent,/Remote operation failed/);
        fail=false;d.querySelector('.ts-check-update').click();await flush();await flush();
        assert.equal(d.querySelector('.ts-maintenance-server-state').textContent,'已是最新');
        assert.equal(d.querySelector('.ts-maintenance-server-state').dataset.tone,'running');
    });
});

test('manual and automatic frontend failures replace an old successful result',async t=>{
    for(const automatic of [false,true])await t.test(automatic?'automatic':'manual',async t=>{
        let fail=false;
        const env=await mount({appReady:true,requestResponse:url=>{
            if(url.endsWith('/frontend/check')){
                if(fail)throw new TypeError('Network unavailable');
                return Response.json({originVerified:true,remoteUrl:'https://github.com/SanQianQVQ/tavern-sprint.git',currentBranchName:'main',currentCommitHash:'a'.repeat(40),isUpToDate:true});
            }
        }});t.after(env.dispose);const d=env.w.document;
        d.querySelector('.ts-check-update').click();await flush();await flush();
        assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'已是最新');
        fail=true;
        if(automatic){env.listeners.get('ready')();await flush();env.runIdle();}else d.querySelector('.ts-install-update').click();
        await flush();await flush();
        assert.equal(d.querySelector('.ts-maintenance-frontend-state').textContent,'失败');
        assert.equal(d.querySelector('.ts-maintenance-frontend-state').dataset.tone,'error');
        assert.match(d.querySelector('.ts-update-status').textContent,/Network unavailable/);
    });
});

test('layout expands only performance/cache, retains drafts, and keeps fixed consoles',async()=>{
    const env=await mount();const d=env.w.document, select=d.querySelector('#ts-layout');
    assert.ok(select);assert.equal(select.value,'cards');assert.equal(d.querySelector('#tavern-sprint-settings').dataset.layout,'cards');
    const feature=d.querySelector('#ts-readCoalescing');feature.value='tavern';
    d.querySelector('#ts-tab-maintenance').click();await flush();
    select.value='flat';select.dispatchEvent(new env.w.Event('change'));
    assert.equal(env.w.localStorage.getItem('tavernSprint.layout'),'flat');
    assert.equal(d.querySelectorAll('.ts-tabs [aria-selected=true]').length,1);
    assert.equal(d.querySelector('#ts-panel-performance').hidden,true);
    d.querySelector('#ts-tab-performance').click();
    assert.ok([...d.querySelectorAll('#ts-panel-performance .ts-feature-group,.ts-compression')].every(node=>!node.hidden));
    assert.equal(feature.value,'tavern');
    d.querySelector('#ts-tab-cache').click();await flush();
    assert.ok([...d.querySelectorAll('#ts-group-5,#ts-group-6,#ts-cache-resources,#ts-cache-cdn')].every(node=>!node.hidden));
    assert.equal(d.querySelector('.ts-save').closest('.ts-cache-settings-region')!==null,true);
    assert.ok(env.calls.some(call=>call.url==='/api/plugins/tavern-sprint/cdn'));
    d.querySelector('#ts-tab-runtime').click();
    assert.equal(d.querySelector('#ts-panel-cache').hidden,true);assert.equal(d.querySelector('#ts-panel-runtime [role=tablist]'),null);
    assert.equal(d.querySelector('.ts-diagnostic-json').hidden,false);
    d.querySelector('#ts-tab-maintenance').click();select.value='cards';select.dispatchEvent(new env.w.Event('change'));
    d.querySelector('#ts-tab-performance').click();assert.equal(d.querySelector('#ts-readCoalescing').value,'tavern');
    assert.equal(d.querySelector('.ts-module-nav').hidden,false);assert.equal(d.querySelector('.ts-save').closest('.ts-cache-settings-region'),null);
    assert.equal(env.calls.filter(call=>call.options?.method==='POST').length,0);
    env.dispose();
});

test('flat cache save retains page scope and independent CDN drafts across layout/language changes',async()=>{
    const env=await mount({providers:{readCoalescing:'native'},requestResponse:(url)=>url==='/api/plugins/tavern-sprint/cdn'?Response.json({config:{enabled:false,provider:'cloudflare',publicOrigin:'https://example.test',publicPaths:[],edgeTtl:3600},credentials:{configured:false},capabilities:{canConfigure:true}}):undefined});
    const d=env.w.document;d.querySelector('#ts-layout').value='flat';d.querySelector('#ts-layout').dispatchEvent(new env.w.Event('change'));
    d.querySelector('#ts-readCoalescing').value='tavern';
    d.querySelector('#ts-tab-cache').click();await flush();
    const origin=d.querySelector('[name=publicOrigin]');origin.value='https://draft.example.test';origin.dispatchEvent(new env.w.Event('input',{bubbles:true}));
    d.querySelector('#ts-worldCache').value='tavern';d.querySelector('#ts-mvu-refresh-mode').value='reload';d.querySelector('#ts-mvu-refresh-mode').dispatchEvent(new env.w.Event('change'));
    d.querySelector('.ts-save').click();await flush();await flush();
    const saved=env.calls.find(call=>call.url.endsWith('/config')&&call.options?.method==='POST');assert.ok(saved);
    const providers=JSON.parse(saved.options.body).providers;assert.equal(providers.worldCache,'tavern');assert.equal(providers.readCoalescing,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.mvuRefreshMode,'reload');
    assert.equal(env.calls.some(call=>call.url==='/api/plugins/tavern-sprint/cdn/config'),false);
    d.querySelector('#ts-layout').value='cards';d.querySelector('#ts-layout').dispatchEvent(new env.w.Event('change'));
    await env.localization.setLanguage('ar');
    d.querySelector('#ts-layout').value='flat';d.querySelector('#ts-layout').dispatchEvent(new env.w.Event('change'));await flush();
    assert.equal(origin.value,'https://draft.example.test');assert.equal(d.querySelector('#ts-readCoalescing').value,'tavern');
    env.dispose();
});

test('core cache fill starts only after APP_READY and completed preloads without blocking the event',async()=>{
 let release;const earlyWork=new Promise(resolve=>{release=resolve;}),prepared=[];
 const f=await mount({appReady:true,core:['/script.js'],providers:{assetCache:'tavern'},earlyWork,assetRuntime:{prepare:async value=>prepared.push(value)}});
 try{
  assert.equal(prepared.length,0);assert.equal(f.listeners.get('ready')(),undefined);
  await new Promise(resolve=>setImmediate(resolve));assert.equal(prepared.length,0);
  release();await f.w.__tavernSprintCoreCacheWarmup;
  assert.equal(prepared.length,1);assert.deepEqual(prepared[0].core,['/script.js']);
 }finally{release();f.dispose();}
});

test('an inactive asset cache plan does not register or warm up despite the saved choice', async t=>{
    for (const closed of [false,true]) {
        let connections=0, registrations=0, prepared=0;
        const core=['/script.js'];
        const service={
            getRegistrations:async()=>{connections++;return [];},
            register:async()=>{registrations++;return {};},
        };
        const env=await mount({
            appReady:true, browserCache:{service}, core, providers:{assetCache:'native'},
            configuredProviders:{...features.defaultProviders(),assetCache:'tavern'},
            assetRuntime:closed ? {ready:Promise.resolve(false),snapshot:()=>({supported:false,closed:true,reason:'Closed'}),prepare:()=>{prepared++;}} : undefined,
        });
        t.after(env.dispose);
        assert.deepEqual((await env.w.__tavernSprintPlan).core,core);
        assert.equal(env.w.document.querySelector('#ts-assetCache').value,'tavern');
        env.listeners.get('ready')(); await flush();
        assert.equal(env.w.__tavernSprintCoreCacheWarmup,undefined);
        assert.deepEqual({connections,registrations,prepared},{connections:0,registrations:0,prepared:0});
    }
});
test('replayed APP_READY starts late-loaded core cache fill, but disabled or revoked caching does not',async()=>{
 for(const mode of ['late','disabled','revoked']){
  let prepared=0;
  const f=await mount({appReady:true,appReadyAlready:mode==='late',core:['/script.js'],providers:{assetCache:mode==='disabled'?'native':'tavern'},assetRuntime:{prepare:async()=>{prepared++;}}});
  try{
   if(mode==='revoked')f.w.__tavernSprintConsentAccepted=false;
   if(mode!=='late')f.listeners.get('ready')();
   await f.w.__tavernSprintCoreCacheWarmup;
   assert.equal(prepared,mode==='late'?1:0);
  }finally{f.dispose();}
 }
});


test('chat progress selector keeps default C and changes presentation without saving optimizations', async t => {
    const env = await mount({ providers: { chatRenderBatch: 'tavern', helperHtml: 'tavern', helperEvents: 'tavern' } });
    t.after(env.dispose);
    await env.listeners.get('settled')();
    const select = env.w.document.querySelector('#ts-chat-progress-style');
    assert.equal(select.value, 'overlay');
    const settings = select.closest('.ts-interface-settings');
    assert.ok(settings);
    assert.equal(settings.closest('[role=tabpanel]').id, 'ts-panel-maintenance');
    for (const id of ['ts-layout', 'ts-theme', 'ts-language']) assert.ok(settings.querySelector(`#${id}`));
    assert.equal(settings.querySelector('#ts-layout').value, 'cards');
    const before = env.calls.length;
    const choices = [...env.w.document.querySelectorAll('select[data-feature]')].map(node => node.value);
    select.value = 'toast';
    select.dispatchEvent(new env.w.Event('change'));
    assert.equal(env.w.localStorage.getItem('tavernSprint.chatProgressStyle'), 'toast');
    select.value = 'off'; select.dispatchEvent(new env.w.Event('change'));
    assert.equal(env.w.localStorage.getItem('tavernSprint.chatProgressStyle'), 'off');
    assert.equal(env.calls.length, before);
    assert.deepEqual([...env.w.document.querySelectorAll('select[data-feature]')].map(node => node.value), choices);
});

test('runtime diagnostics manual retry reaches the current MVU runtime without repeating successful sources',async t=>{
    const requests=[];let recover=false;
    const env=await mount({providers:{mvuPreload:'tavern'},appReady:true,appReadyAlready:true,assetRuntime:{warmMvu:async url=>{
        requests.push(url);if(requests.length===1 || (url===requests[0]&&!recover))throw Object.assign(Error('HTTP 404'),{status:404});
        return {stored:true,bytes:512000,receivedBytes:512000,cacheHit:false};
    }}});t.after(env.dispose);
    await env.listeners.get('settled')();
    for(let turn=0;turn<12;turn++){env.runIdle();await flush();}
    const doc=env.w.document;doc.querySelector('#ts-tab-runtime').click();await flush();
    assert.equal(requests.length,9);const button=doc.querySelector('.ts-mvu-retry');assert.ok(button);assert.equal(button.disabled,false);
    recover=true;button.click();button.click();await flush();env.runIdle();await flush();
    assert.equal(requests.length,10);assert.equal(requests.at(-1),requests[0]);
    assert.equal(doc.querySelector('.ts-mvu-retry'),null);
    const rows=[...doc.querySelectorAll('.ts-mvu-resource')];assert.equal(rows.length,9);assert.ok(rows.every(row=>row.dataset.tone==='running'));
});

test('thumbnail optimization is enabled from performance, not cache feature settings',async()=>{
 const f=await mount();try{
  const select=f.w.document.querySelector('select[data-feature="thumbnailCache"]');
  assert.ok(select.closest('.ts-features'));assert.equal(select.closest('.ts-cache-features'),null);
 }finally{f.dispose();}
});

test('live companion ownership updates both workbench status and diagnostics without reopening the panel', async () => {
    const env=await mount({providers:{saveQueue:'tavern'},bridge:{installed:true,settingsAccelerationEnabled:false}});
    await env.listeners.get('settled')();
    env.w.__baibaokuEarlyBridge.setSettingsAccelerationEnabled(true);await flush();
    assert.equal(env.w.tavernSprint.snapshot().providers.saveQueue,'baibaoku');
    assert.match(env.w.document.querySelector('#ts-saveQueue').parentElement.textContent,/柏宝库运行中/);
    env.w.__baibaokuEarlyBridge.setSettingsAccelerationEnabled(false);await flush();
    assert.equal(env.w.tavernSprint.snapshot().providers.saveQueue,'tavern');
    assert.match(env.w.document.querySelector('#ts-saveQueue').parentElement.textContent,/本页已启用/);
    env.dispose();
});

test('lazy data handoff tells the user to refresh and saves the external choice for that refresh', async () => {
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false};
    const env=await mount({providers:{presetLazy:'tavern',saveQueue:'native',quickReplyRead:'native'},bridge});
    await env.listeners.get('settled')();
    env.w.__tavernSprintPresetCatalog={dispose(){throw new Error('Do not discard lazy data');}};
    bridge.setSettingsAccelerationEnabled(true);await flush();
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,true);
    assert.match(env.toasts.at(-1).message,/待刷新/);
    assert.match(env.w.document.querySelector('#ts-presetLazy').parentElement.textContent,/柏宝库设置切换待刷新/);
    env.w.document.querySelector('#ts-presetLazy').value='native';
    env.w.document.querySelector('#ts-saveQueue').value='baibaoku';
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.context.extensionSettings.tavernSprint.providers.presetLazy,'native');
    assert.equal(env.context.extensionSettings.tavernSprint.providers.saveQueue,'baibaoku');
    assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.equal(env.toasts.at(-1).type,'success');
    env.dispose();
});

test('companion reload warning and current status follow the selected plugin language', async () => {
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false};
    const env=await mount({preference:'en',providers:{presetLazy:'tavern'},bridge});
    await env.listeners.get('settled')();
    env.w.__tavernSprintPresetCatalog={};
    bridge.setSettingsAccelerationEnabled(true);await flush();
    const warning=env.toasts.at(-1);
    assert.equal(warning.type,'warning');
    assert.match(warning.message,/pending reload/);assert.doesNotMatch(warning.message,/[\u3400-\u9fff]/);
    assert.match(env.w.document.querySelector('#ts-presetLazy').parentElement.textContent,/pending reload/);
    env.dispose();
});

test('activation completion keeps a pending companion reload within the same page', async () => {
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false};
    const env=await mount({providers:{presetLazy:'tavern'},bridge});
    env.w.__tavernSprintPresetCatalog={dispose(){}};
    bridge.setSettingsAccelerationEnabled(true);await flush();
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,true);
    const warnings=env.toasts.filter(value=>value.type==='warning').length;
    await env.listeners.get('settled')();
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,true);
    assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.match(env.w.document.querySelector('#ts-presetLazy').parentElement.textContent,/柏宝库设置切换待刷新/);
    assert.equal(env.toasts.filter(value=>value.type==='warning').length,warnings);
    env.dispose();
});

test('revoked consent clears pending companion reload and late activation cannot restore it', async () => {
    const {stopConsentFeatures}=await import('../frontend/consent.js');
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false};
    const env=await mount({providers:{presetLazy:'tavern'},bridge});
    env.w.__tavernSprintPresetCatalog={dispose(){}};
    bridge.setSettingsAccelerationEnabled(true);await flush();
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,true);
    await stopConsentFeatures(env.w);
    await env.listeners.get('settled')();
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,false);
    assert.equal(env.w.tavernSprint.snapshot().active,false);
    assert.equal(env.w[Symbol.for('tavern-sprint.runtime')],undefined);
    env.dispose();
});

test('consent revoked while activation replacement drains writes prevents restoring pending ownership', async () => {
    const {stopConsentFeatures}=await import('../frontend/consent.js');
    let finishSave;
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false};
    const env=await mount({providers:{presetLazy:'tavern',saveQueue:'tavern'},bridge,requestResponse:(url)=>url==='/api/settings/save'?new Promise(resolve=>{finishSave=resolve;}):undefined});
    env.w.__tavernSprintPresetCatalog={dispose(){}};
    bridge.setSettingsAccelerationEnabled(true);await flush();
    const save=env.w.fetch('/api/settings/save',{method:'POST',body:'accepted snapshot'});await flush();
    const settling=env.listeners.get('settled')();
    const revoking=stopConsentFeatures(env.w);
    finishSave(Response.json({result:'ok'}));
    await Promise.all([save,settling,revoking]);
    assert.equal(env.w.tavernSprint.snapshot().active,false);
    assert.equal(env.w.tavernSprint.snapshot().companionReloadRequired,false);
    assert.equal(env.w[Symbol.for('tavern-sprint.runtime')],undefined);
    env.dispose();
});

test('temporary cache failure preserves saved optimizations through rendering and a failed-save retry', async () => {
    for (const failedAtBoot of [false,true]) {
        let failed=failedAtBoot,attempts=0;
        const env=await mount({browserCache:true,providers:{thumbnailCache:'tavern',characterResourceCache:'tavern'},assetRuntime:{snapshot:()=>({supported:!failed,active:!failed,reason:failed?'Resource cache closed':''})},nativeSave:()=>{if(++attempts===1)throw new Error('blocked save');}});
        await env.listeners.get('settled')();
        failed=true;env.w.dispatchEvent(new env.w.Event('tavern-sprint:asset-cache-status'));
        for(const name of ['thumbnailCache','characterResourceCache']) {
            const select=env.w.document.querySelector(`#ts-${name}`);
            assert.equal(select.value,'tavern');
            assert.equal(select.querySelector('option[value=tavern]').disabled,false);
        }
        env.w.document.querySelector('.ts-save').click();await flush();
        assert.equal(env.toasts.at(-1).type,'error');
        env.w.document.querySelector('.ts-save').click();await flush();
        assert.equal(env.toasts.at(-1).type,'success');
        for(const name of ['thumbnailCache','characterResourceCache']) {
            assert.equal(env.context.extensionSettings.tavernSprint.providers[name],'tavern');
            for(const request of env.calls.filter(item=>item.url==='/api/plugins/tavern-sprint/config'&&item.options?.method==='POST')) assert.equal(JSON.parse(request.options.body).providers[name],'tavern');
        }
        env.dispose();
    }
});

test('the authorized workbench replaces an early closed cache once and restores cache availability', async () => {
    const {MessageChannel}=await import('node:worker_threads');
    let registrations=0;
    const worker={scriptURL:'http://localhost/api/plugins/tavern-sprint/asset-worker.js',postMessage(message,ports){ports?.[0].postMessage({ok:true,enabled:true,hits:2,misses:0,bytes:100});}};
    const service={controller:worker,getRegistrations:async()=>[],register:async()=>{registrations++;return {active:worker};},addEventListener(){},removeEventListener(){}};
    const env=await mount({browserCache:{service,MessageChannel},providers:{thumbnailCache:'tavern',characterResourceCache:'tavern'},assetRuntime:{ready:Promise.resolve(false),snapshot:()=>({supported:false,active:false,closed:true,reason:'Resource cache closed'})}});
    const cache=env.w.__tavernSprintAssetCache;
    try {
        assert.equal(await cache.ready,true);
        await flush();
        assert.equal(registrations,1);
        assert.equal(cache.snapshot().active,true);assert.equal(cache.snapshot().hits,2);
        assert.equal(env.w.tavernSprint.snapshot().providers.thumbnailCache,'tavern');
        for(const name of ['thumbnailCache','characterResourceCache']) {
            const select=env.w.document.querySelector(`#ts-${name}`);
            assert.equal(select.value,'tavern');assert.equal(select.querySelector('option[value=tavern]').disabled,false);
        }
    } finally {cache.dispose();env.dispose();}
});

test('early effective fallback does not replace saved provider intent in the workbench', async () => {
    const configuredProviders={...features.defaultProviders(),thumbnailCache:'tavern',characterResourceCache:'tavern'};
    const env=await mount({browserCache:true,providers:{thumbnailCache:'native',characterResourceCache:'native'},configuredProviders,assetRuntime:{ready:Promise.resolve(false),snapshot:()=>({supported:false,active:false,reason:'Temporary failure'})}});
    try {
        env.w.document.querySelector('.ts-save').click();await flush();
        for(const name of ['thumbnailCache','characterResourceCache']) assert.equal(env.context.extensionSettings.tavernSprint.providers[name],'tavern');
    } finally {env.dispose();}
});

test('workbench cache recovery stops after its bounded attempt and never restarts after revocation', async () => {
    const {MessageChannel}=await import('node:worker_threads');
    const {stopConsentFeatures}=await import('../frontend/consent.js');
    for(const mode of ['timeout','revocation']) {
        let releaseEarly,connections=0,deadline;
        const ready=new Promise(resolve=>{releaseEarly=resolve;});
        const service={getRegistrations:()=>{connections++;return new Promise(()=>{});},addEventListener(){},removeEventListener(){}};
        const env=await mount({browserCache:{service,MessageChannel},providers:{thumbnailCache:'tavern'},assetRuntime:{ready,snapshot:()=>({supported:false,active:false,closed:true,reason:'Resource cache closed'})}});
        const set=env.w.setTimeout.bind(env.w),clear=env.w.clearTimeout.bind(env.w);
        env.w.setTimeout=(callback,delay,...args)=>{if(delay===15000){deadline=callback;return -1;}return set(callback,delay,...args);};
        env.w.clearTimeout=id=>{if(id===-1)deadline=undefined;else clear(id);};
        releaseEarly(false);await flush();
        assert.equal(connections,1);assert.equal(typeof deadline,'function');
        const cache=env.w.__tavernSprintAssetCache;
        if(mode==='timeout')deadline();else await stopConsentFeatures(env.w);
        assert.equal(await cache.ready,false);await flush();
        assert.equal(cache.snapshot().closed,true);assert.equal(connections,1);assert.equal(deadline,undefined);
        if(mode==='timeout')assert.match(cache.snapshot().reason,/超时.*刷新/);
        env.dispose();
    }
});

test('cache recovery restores feature help instead of retaining a stale failure across locale changes', async () => {
    let failed=false;
    const env=await mount({browserCache:true,providers:{thumbnailCache:'tavern'},assetRuntime:{snapshot:()=>({supported:!failed,active:!failed,reason:failed?'Temporary cache connection failure':''})}});
    const help=env.w.document.querySelector('#ts-thumbnailCache').parentElement.querySelector('.ts-feature-help');
    failed=true;env.w.dispatchEvent(new env.w.Event('tavern-sprint:asset-cache-status'));
    assert.match(help.textContent,/Temporary cache connection failure/);
    failed=false;env.w.dispatchEvent(new env.w.Event('tavern-sprint:asset-cache-status'));
    assert.doesNotMatch(help.textContent,/Temporary cache connection failure/);
    assert.match(help.textContent,/缩略图/);
    await env.localization.setLanguage('en',{persist:true});
    assert.doesNotMatch(help.textContent,/Temporary cache connection failure/);
    assert.match(help.textContent,/thumbnail/i);
    env.dispose();
});

function addCompanionPanel(env) {
    const ids={lazyAvatars:'bai_bai_toolkit_character_list_avatar_lazy_load_enabled',chatRendering:'bai_bai_toolkit_long_chat_dom_render_optimization_enabled',settings:'bai_bai_toolkit_baibaoku_settings_acceleration_enabled',themes:'bai_bai_toolkit_baibaoku_lazy_theme_loading_enabled',characters:'bai_bai_toolkit_fast_character_list_enabled'};
    const container=env.w.document.createElement('div');container.id='bai_bai_toolkit_container';
    for(const [name,id] of Object.entries(ids))container.insertAdjacentHTML('beforeend',`<label for="${id}"><input id="${id}" type="checkbox"><span>${name}</span></label>`);
    env.w.document.querySelector('#extensions_settings2').append(container);
    const settings={characterListAvatarLazyLoadEnabled:false,longChatDomRenderOptimizationEnabled:false};
    env.context.extensionSettings.baiBaiToolkit={...settings};
    const live=env.w.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:false},longChatDomRenderOptimization:{installed:false}};
    for(const [feature,key,state,flag] of [['lazyAvatars','characterListAvatarLazyLoadEnabled',live.__baiBaiToolkitCharacterListAvatarLazyLoad,'enabled'],['chatRendering','longChatDomRenderOptimizationEnabled',live.longChatDomRenderOptimization,'installed']]) {
        const input=container.querySelector(`#${ids[feature]}`);
        input.addEventListener('input',()=>{settings[key]=input.checked;Object.assign(env.context.extensionSettings.baiBaiToolkit,settings);state[flag]=input.checked;});
    }
    return {ids,settings,live,container};
}
test('actual Sprint ownership locks companion controls without new requests and unlocks through confirmed saves',async()=>{
    const env=await mount({providers:{lazyAvatars:'tavern',chatRendering:'tavern'}}),companion=addCompanionPanel(env);
    await env.listeners.get('settled')();await flush();
    const input=companion.container.querySelector(`#${companion.ids.lazyAvatars}`),row=input.closest('label');
    const calls=env.calls.length;
    assert.equal(input.hidden,true);assert.equal(input.checked,false);
    row.click();assert.equal(env.calls.length,calls);assert.equal(companion.settings.characterListAvatarLazyLoadEnabled,false);
    assert.equal(env.toasts.at(-1).type,'info');
    env.w.document.querySelector('#ts-lazyAvatars').value='baibaixiang';env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'success');assert.equal(input.hidden,false);assert.equal(input.checked,true);assert.equal(companion.live.__baiBaiToolkitCharacterListAvatarLazyLoad.enabled,true);
    env.w.document.querySelector('#ts-lazyAvatars').value='tavern';env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'success');assert.equal(input.hidden,true);assert.equal(input.checked,false);assert.equal(companion.settings.characterListAvatarLazyLoadEnabled,false);
    env.dispose();
});
test('failed companion switch restores actual ownership and retry alone unlocks the managed display',async()=>{
    let fail=true;
    const env=await mount({providers:{chatRendering:'tavern'},nativeSave:()=>{if(fail)throw new Error('save failed');}}),companion=addCompanionPanel(env);
    await env.listeners.get('settled')();await flush();
    const input=companion.container.querySelector(`#${companion.ids.chatRendering}`);
    env.w.document.querySelector('#ts-chatRendering').value='baibaixiang';env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'error');assert.equal(companion.live.longChatDomRenderOptimization.installed,false);assert.equal(input.hidden,true);assert.equal(companion.settings.longChatDomRenderOptimizationEnabled,false);
    assert.equal(env.w.tavernSprint.snapshot().providers.chatRendering,'tavern');
    fail=false;env.w.document.querySelector('#ts-chatRendering').value='baibaixiang';env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(input.hidden,false);assert.equal(companion.settings.longChatDomRenderOptimizationEnabled,true);
    env.dispose();
});
test('settings dependency locks identify every actual reader and keep refresh-pending ownership honest',async()=>{
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false,characterListAccelerationEnabled:false,setCharacterListAccelerationEnabled(value){this.characterListAccelerationEnabled=value;}};
    const env=await mount({providers:{saveQueue:'tavern',presetLazy:'tavern',characterCatalog:'tavern'},bridge}),companion=addCompanionPanel(env);
    env.w.__tavernSprintPresetCatalog={assertActive(){},dispose(){}};
    env.w.__tavernSprintCharacterSearch={snapshot:()=>({active:true}),dispose(){}};
    await env.listeners.get('settled')();await flush();
    for(const key of ['settings','themes','characters'])assert.equal(companion.container.querySelector(`#${companion.ids[key]}`).hidden,true);
    companion.container.querySelector(`#${companion.ids.settings}`).closest('label').click();
    assert.match(env.toasts.at(-1).message,/设置保存队列/);assert.match(env.toasts.at(-1).message,/预设正文按需/);
    env.w.document.querySelector('#ts-saveQueue').value='baibaoku';env.w.document.querySelector('#ts-presetLazy').value='native';env.w.document.querySelector('#ts-quickReplyRead').value='native';env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'success');assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.match(companion.container.querySelector(`#${companion.ids.settings}`).closest('label').textContent,/待刷新/);
    const {stopConsentFeatures}=await import('../frontend/consent.js');await stopConsentFeatures(env.w);
    assert.equal(companion.container.querySelector('[data-tavern-sprint-managed]'),null);
    assert.equal(companion.container.querySelector(`#${companion.ids.settings}`).checked,false);
    env.dispose();
});

test('character progress updates ownership without rereading resource entries or repainting feature statuses',async()=>{
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false,characterListAccelerationEnabled:false,setCharacterListAccelerationEnabled(value){this.characterListAccelerationEnabled=value;}};
    const env=await mount({providers:{characterCatalog:'tavern'},bridge}),companion=addCompanionPanel(env);
    let phase='indexing',reads=0;
    env.w.__tavernSprintCharacterBackground={snapshot:()=>({phase,complete:phase==='complete'})};
    env.w.performance.getEntriesByType=()=>{reads++;return [];};
    for(let i=0;i<3;i++)env.w.dispatchEvent(new env.w.Event('tavern-sprint:character-catalog-progress'));
    assert.equal(reads,0);assert.equal(companion.container.querySelector(`#${companion.ids.characters}`).hidden,true);
    phase='complete';env.w.dispatchEvent(new env.w.Event('tavern-sprint:character-catalog-progress'));
    assert.equal(reads,0);assert.equal(companion.container.querySelector(`#${companion.ids.characters}`).hidden,true);
    env.dispose();
});

test('failed save restores BK live settings and character owners without an extra request',async()=>{
    let fail=true;
    const bridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false,characterListAccelerationEnabled:false,setCharacterListAccelerationEnabled(value){this.characterListAccelerationEnabled=value;}};
    const env=await mount({providers:{saveQueue:'tavern',characterCatalog:'tavern'},bridge,nativeSave:()=>{if(fail)throw new Error('blocked');}}),companion=addCompanionPanel(env);
    env.w.__tavernSprintCharacterSearch={snapshot:()=>({active:true}),dispose(){}};
    await env.listeners.get('settled')();await flush();
    env.w.document.querySelector('#ts-saveQueue').value='baibaoku';env.w.document.querySelector('#ts-characterCatalog').value='baibaoku';env.w.document.querySelector('#ts-quickReplyRead').value='native';
    env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'error');assert.equal(bridge.settingsAccelerationEnabled,false);assert.equal(bridge.characterListAccelerationEnabled,false);
    assert.equal(companion.container.querySelector(`#${companion.ids.settings}`).hidden,true);assert.equal(companion.container.querySelector(`#${companion.ids.characters}`).hidden,true);
    assert.equal(env.calls.filter(call=>call.url.includes('fast-config')).length,2);
    fail=false;env.w.document.querySelector('.ts-save').click();await flush();
    assert.equal(env.toasts.at(-1).type,'success');assert.equal(bridge.settingsAccelerationEnabled,true);assert.equal(bridge.characterListAccelerationEnabled,true);
    assert.equal(companion.container.querySelector(`#${companion.ids.settings}`).hidden,false);assert.equal(companion.container.querySelector(`#${companion.ids.characters}`).hidden,false);
    env.dispose();
});

test('deferred confirmation keeps the changing companion locked with an honest saving label',async()=>{
    let release,started;
    const ready=new Promise(resolve=>{started=resolve;});
    const env=await mount({providers:{chatRendering:'tavern'},nativeSave:()=>{started();return new Promise(resolve=>{release=resolve;});}}),companion=addCompanionPanel(env);
    await env.listeners.get('settled')();await flush();
    const input=companion.container.querySelector(`#${companion.ids.chatRendering}`),row=input.closest('label');
    env.w.document.querySelector('#ts-chatRendering').value='baibaixiang';env.w.document.querySelector('.ts-save').click();await ready;await flush();
    assert.equal(input.hidden,true);assert.equal(input.checked,true);assert.equal(companion.live.longChatDomRenderOptimization.installed,true);
    assert.match(row.querySelector('.ts-companion-owner').textContent,/正在保存/);assert.doesNotMatch(row.querySelector('.ts-companion-owner').textContent,/由 TavernSprint 提供/);
    row.click();assert.equal(companion.live.longChatDomRenderOptimization.installed,true);
    release();await flush();assert.equal(env.toasts.at(-1).type,'success');assert.equal(input.hidden,false);assert.equal(input.checked,true);
    env.dispose();
});
