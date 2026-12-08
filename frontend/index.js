import { installDebugLog } from './debug-log.js';
import { compactStatus, createSectionNavigation, installTheme, installLayout, iconMarkup } from './workbench.js';
import { installChatProgressPreference } from './chat-progress-preference.js';
import { getI18n, LANGUAGES } from './i18n.js';
import { installResourceProvenance } from './resource-provenance.js';
import { createCacheManager } from './cache-manager.js';
import { createCachePanel } from './cache-panel.js';
import { createCdnPanel } from './cdn-panel.js';
import { createDiagnostics } from './diagnostics.js';
import { cacheCapability } from './cache-capabilities.js';
import { applyStartupOwnership, reconcileCharacterOwnership, reconcileSettingsOwnership, reconcileToolkitOwnership, captureCompanionOwnership, settingsOwnershipTarget, validateCharacterOwnership } from './startup.js';
import { assetCacheRequested, installAssetCache } from './asset-cache.js';
import { createConnectionMonitor } from './connection.js';
import { ASSET_CACHE_FEATURES, FEATURES, defaultProviders } from '../shared/features.js';
import { normalizeProviders, providerOptions, featureStatus, statusTone } from './config.js';
import { detectCapabilities, installRuntime, installCompanionControls } from './runtime.js';
import { createChatUploadOwnership, chatUploadCompanion } from './companion-upload.js';
import { transferPanelMarkup, installTransferPanel } from './transfer-panel.js';
import { browserUploadEncodings } from './upload-compression.js';
import { hasCurrentConsent } from './consent.js';

import { createUpdateClient, extensionUpdateTarget, waitForUpdateReadiness } from './updates.js';

function releaseNoteButton(kind, describedBy) {
    return `<button type="button" class="ts-release-notes-toggle" data-release-notes="${kind}" aria-describedby="${describedBy}" aria-expanded="false" aria-controls="ts-${kind}-release-notes"${kind === 'target' ? ' hidden' : ''}>${iconMarkup('notes')}<span>更新说明</span></button>`;
}
function releaseNoteRegion(kind) {
    return `<div id="ts-${kind}-release-notes" class="ts-release-notes" hidden><p class="ts-note ts-release-note-feedback" role="status"></p><div class="ts-release-note-markdown" dir="auto"></div></div>`;
}

const context = SillyTavern.getContext();
const debugLog = installDebugLog(globalThis);
const registry = await import('/scripts/extensions.js');
const key = 'tavernSprint';
const i18n = getI18n();
const t = i18n.t;
const onCompanionReload = () => globalThis.toastr.warning(`${t('柏宝库设置切换待刷新；本页保留按需读取')} ${t('保存成功后刷新，应用新的优化方式。')}`, 'TavernSprint');
// Locale downloads overlap startup and never gate extension activation.
const languageInitialization = i18n.setLanguage(i18n.preference).catch(error => ({ error }));
const api = '/api/plugins/tavern-sprint';
const configurationScopeChangedMessage = '页面或账号已改变，配置提交已取消，请刷新后重试';
const configurationScopeChanged = () => Object.assign(new Error(t(configurationScopeChangedMessage)), { code:'CONFIG_SCOPE_CHANGED' });
function verifyConfigurationScope(configuration, expectedScope) {
    if (expectedScope && (!hasCurrentConsent(configuration?.consent) || configuration.consent.scope !== expectedScope)) {
        throw configurationScopeChanged();
    }
}
let server = null;
let providers = { ...defaultProviders(), ...context.extensionSettings[key]?.providers };
let providerFallbackReasons = {};
let savedMvuRefreshMode = context.extensionSettings[key]?.mvuRefreshMode === 'reload' ? 'reload' : 'auto';
const bootMvuRefreshMode = savedMvuRefreshMode;
let draftMvuRefreshMode = savedMvuRefreshMode;
try {
    const consent = globalThis.__tavernSprintConsent;
    const expectedScope = hasCurrentConsent(consent) ? consent.scope : undefined;
    let config = await globalThis.__tavernSprintPlan?.catch(() => null);
    if (!config) {
        const response = await fetch(`${api}/config`, {
            cache: 'no-store', ...(expectedScope ? { headers:{'X-TavernSprint-Config-Scope':expectedScope} } : {}),
        });
        if (expectedScope && [401, 403, 409].includes(response.status)) throw configurationScopeChanged();
        if (response.ok) config = await response.json();
    }
    if (config) {
        verifyConfigurationScope(config, expectedScope);
        server = config;
        providers = config.configuredProviders ?? config.providers;
        providerFallbackReasons = config.providerFallbacks ?? {};
    }
} catch (error) {
    if (error.code === 'CONFIG_SCOPE_CHANGED') { debugLog.dispose(); throw error; }
    debugLog.record('configuration-read',error); console.warn('[TavernSprint]', error);
}
function readCapabilities(activationSettled = false, configuration = server) {
    const result = detectCapabilities(document, globalThis, registry, { activationSettled });
    for (const [name, feature] of Object.entries(FEATURES)) {
        if (feature.server) result[name] = cacheCapability(name, configuration?.capabilities?.[name] || { supported: false, reason: '需要安装并启用 TavernSprint 服务器插件' });
    }
    return applyStartupOwnership(result, globalThis);
}
const bootProviders = { ...providers };
const bootEffectiveProviders = server?.providers ?? bootProviders;
const bootCore = server?.core || [];
let activationSettled = false;
let replacingRuntime = false;
const managementLifetime = new AbortController();
managementLifetime.signal.addEventListener('abort',()=>debugLog.dispose(),{once:true});
installResourceProvenance({ signal: managementLifetime.signal });
let cacheManager, cachePanel, cdnPanel, companionControls;
managementLifetime.signal.addEventListener('abort', () => companionControls?.dispose(), { once: true });
let saving = false;
let preloadMetrics;
let capabilities = readCapabilities();
if (server && assetCacheRequested(bootEffectiveProviders)) {
    const earlyCache = globalThis.__tavernSprintAssetCache;
    if (!earlyCache) installAssetCache();
    else void Promise.resolve(earlyCache.ready).then(() => {
        if (!earlyCache.snapshot().closed || managementLifetime.signal.aborted || globalThis.__tavernSprintConsentAccepted !== true || globalThis.__tavernSprintAssetCache !== earlyCache) return;
        // Retry an interrupted early connection once at the authorized workbench boundary.
        // It has its own bounded wait and never holds extension activation or repeats.
        const connection = new AbortController();
        const cancel = () => connection.abort(managementLifetime.signal.reason);
        managementLifetime.signal.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(() => connection.abort(new DOMException('资源缓存注册超时，请刷新后重试', 'TimeoutError')), 15000);
        const cache = installAssetCache({ signal: connection.signal });
        void cache.ready.finally(() => { clearTimeout(timer); managementLifetime.signal.removeEventListener('abort', cancel); });
    });
}
let runtime = installRuntime({ providers: bootEffectiveProviders, capabilities, registry, configurationWrites: true, mvuRefreshMode: bootMvuRefreshMode, onCompanionReload });
let activeUpload = server?.uploadCompression;
const chatUploadOwnership = createChatUploadOwnership({globals:globalThis,registry});
managementLifetime.signal.addEventListener('abort',chatUploadOwnership.release,{once:true});
function syncUploadRuntime() {
    const encodings = browserUploadEncodings(activeUpload?.encodings,globalThis);
    const policy = !managementLifetime.signal.aborted && !runtime.configurationSignal.aborted
        && activeUpload?.configured && activeUpload.clientSupported && encodings.includes('gzip')
        ? activeUpload.policy : undefined;
    const owner = chatUploadOwnership.sync(Boolean(policy?.takeOverChat && policy.mode !== 'native'));
    runtime.configureUploadCompression({
        policy, encodings,
        companionOwnsChat:owner.installed && !owner.owned,
        companionOwnsSettings:globalThis.__baibaokuEarlyBridge?.settingsAccelerationEnabled === true,
    });
    return owner;
}
syncUploadRuntime();
function watchManagementIdentity() {
    runtime.configurationSignal.addEventListener('abort', () => { if (!replacingRuntime) { managementLifetime.abort(); cacheManager?.dispose(); } }, { once:true });
}
watchManagementIdentity();
// Diagnostics contain counters only, never chat messages, settings payloads or secrets.
globalThis.tavernSprint = { snapshot: () => runtime.snapshot(), early: () => globalThis.__tavernSprintEarly };
const panel = document.createElement('section');
panel.id = 'tavern-sprint-settings';
panel.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>酒馆性能优化 · TavernSprint</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content ts-content">
    <div class="ts-overview"><b>TavernSprint</b><span class="ts-status" role="status"></span><button type="button" class="menu_button ts-refresh-status" title="重新检测服务器连接">检测连接</button></div>
    <div class="ts-versions"><span class="ts-version-pair"><span>前端版本</span><bdi class="ts-frontend-version"></bdi></span><span class="ts-version-pair"><span>服务端版本</span><bdi class="ts-server-version"></bdi></span></div>
    <p class="ts-connection-help ts-note" hidden></p><p class="ts-restart" hidden></p>
    <div class="ts-tabs" role="tablist" aria-label="TavernSprint 设置分区">
      <button type="button" id="ts-tab-performance" role="tab" aria-selected="true" aria-controls="ts-panel-performance" tabindex="0"><i class="fa-solid fa-gauge-high" aria-hidden="true"></i> 性能优化</button>
      <button type="button" id="ts-tab-cache" role="tab" aria-selected="false" aria-controls="ts-panel-cache" tabindex="-1"><i class="fa-solid fa-hard-drive" aria-hidden="true"></i> 缓存管理</button>
      <button type="button" id="ts-tab-maintenance" role="tab" aria-selected="false" aria-controls="ts-panel-maintenance" tabindex="-1"><i class="fa-solid fa-wrench" aria-hidden="true"></i> 维护</button>
      <button type="button" id="ts-tab-runtime" role="tab" aria-selected="false" aria-controls="ts-panel-runtime" tabindex="-1"><i class="fa-solid fa-chart-simple" aria-hidden="true"></i> 运行详情</button>
      <button type="button" id="ts-tab-about" role="tab" aria-selected="false" aria-controls="ts-panel-about" tabindex="-1"><i class="fa-solid fa-circle-info" aria-hidden="true"></i> 关于</button>
    </div>
    <section id="ts-panel-performance" role="tabpanel" aria-labelledby="ts-tab-performance"><div class="ts-performance-groups"><div class="ts-features"></div>${transferPanelMarkup}</div></section>
    <section id="ts-panel-cache" role="tabpanel" aria-labelledby="ts-tab-cache" hidden><section class="ts-flat-region"><h3 class="ts-flat-title ts-flat-only">缓存资源</h3><div class="ts-cache-inventory" id="ts-cache-resources"></div></section><section class="ts-flat-region ts-cache-settings-region"><h3 class="ts-flat-title ts-flat-only">缓存功能开关</h3><div class="ts-cache-features"></div></section><section class="ts-cdn ts-flat-region" id="ts-cache-cdn"><h3 class="ts-flat-title ts-flat-only">CDN 与公共资源</h3><div class="ts-cdn-content"></div></section></section>
    <section id="ts-panel-maintenance" role="tabpanel" aria-labelledby="ts-tab-maintenance" hidden><section class="ts-interface-settings"><h3>界面设置</h3>
      <div class="ts-layout-preference"><div><label for="ts-layout">界面布局</label><p class="ts-note">即时切换，仅保存在当前浏览器；不提交功能设置。</p></div><select id="ts-layout" class="text_pole"></select></div><p class="ts-layout-feedback ts-note" role="status"></p>
    <div class="ts-preferences"><div class="ts-language-row"><label for="ts-language">插件语言</label><select id="ts-language" class="text_pole"></select></div><div class="ts-language-row"><label for="ts-theme">界面主题</label><select id="ts-theme" class="text_pole"></select></div></div>
    <p class="ts-note ts-language-help" role="status"></p><p class="ts-note ts-theme-help" role="status"></p>
    <div class="ts-chat-progress-preference"><label for="ts-chat-progress-style">角色切换进度</label><select id="ts-chat-progress-style" class="text_pole"></select></div>
    <p class="ts-note">启用聊天历史分批加载后生效。即时切换，仅保存在当前浏览器。</p><p class="ts-note ts-chat-progress-feedback" role="status"></p>
    </section><section class="ts-updates">
      <div class="ts-page-head"><h3 tabindex="-1">版本与更新</h3><button type="button" class="menu_button ts-check-update">检查更新</button></div>
      <div class="ts-update-summary">
        <div class="ts-running-channel">
          <div class="ts-running-title"><h4 id="ts-running-title">正在运行</h4><strong class="ts-running-channel-name" hidden></strong></div>
          ${releaseNoteButton('running', 'ts-running-title ts-running-release-version')}
        </div>
        <div data-component="frontend"><strong class="ts-component-name">${iconMarkup('frontend')}<span>前端</span></strong><bdi class="ts-maintenance-frontend-version"></bdi><span class="ts-maintenance-frontend-state" role="status"></span></div>
        <div data-component="server"><strong class="ts-component-name">${iconMarkup('server')}<span>服务端</span></strong><bdi class="ts-maintenance-server-version" id="ts-running-release-version"></bdi><span class="ts-maintenance-server-state" role="status"></span></div>
      </div>
      ${releaseNoteRegion('running')}
      <div class="ts-pair-updates" hidden>
        <div class="ts-pair-selection"><h4 id="ts-update-channel-title">更新通道</h4>
          <fieldset id="ts-update-channel" aria-labelledby="ts-update-channel-title" aria-describedby="ts-update-channel-impact">
            <label><input name="ts-update-channel" type="radio" value="stable" checked><span>正式版</span></label>
            <label><input name="ts-update-channel" type="radio" value="preview"><span>测试版</span></label>
          </fieldset>
        </div>
        <p class="ts-note" id="ts-update-channel-impact"></p>
        <div class="ts-pair-slot">
          <span class="sr-only ts-pair-target-announcement" role="status"></span>
          <div class="ts-pair-target">
            <div class="ts-pair-target-heading">
              <strong class="ts-pair-target-name" id="ts-pair-target-name"></strong>
              ${releaseNoteButton('target', 'ts-pair-target-name ts-target-release-version')}
            </div>
            <div class="ts-pair-target-actions">
              <div class="ts-pair-release" hidden><strong class="ts-pair-target-channel"></strong><bdi class="ts-pair-target-version" id="ts-target-release-version"></bdi></div>
              <button type="button" class="menu_button ts-pair-primary ts-pair-install" aria-controls="ts-pair-confirm" hidden></button>
              <button type="button" class="menu_button ts-pair-cancel" hidden>取消暂存</button>
            </div>
          </div>
          <p class="ts-note ts-pair-target-note"></p>
          <section id="ts-pair-confirm" class="ts-pair-confirm" aria-labelledby="ts-pair-target-name" hidden>
            <p class="ts-note">前端和服务端将一起准备并在下次重启时安装。这会影响此酒馆部署。</p>
            <div class="ts-update-actions"><button type="button" class="menu_button ts-pair-dismiss">取消</button><button type="button" class="menu_button ts-pair-primary ts-pair-prepare">确认并暂存</button></div>
          </section>
          <p class="ts-pair-restart" hidden>暂存更新不会改变当前正在运行的版本。请保存聊天后重启酒馆，再刷新页面。请在全过程中保持互联网连接。</p>
          <p class="ts-note ts-pair-status" role="status" hidden></p>
          ${releaseNoteRegion('target')}
        </div>
      </div>
      <p class="ts-update-status" role="status" aria-live="polite">尚未检查远端</p>
      <div class="ts-update-operation"><div><h4>更新前端</h4><p class="ts-note">下载后刷新页面生效。</p><p class="ts-note ts-frontend-update-reason" hidden></p></div><button type="button" class="menu_button ts-install-update">更新前端</button></div>
      <div class="ts-update-operation"><div><h4>准备服务端更新</h4><p class="ts-note">准备完成后，重启酒馆安装。</p><p class="ts-note ts-server-update-reason" hidden></p></div><button type="button" class="menu_button ts-stage-update">准备服务端更新</button></div>
      <section class="ts-update-policy"><div class="ts-update-policy-line"><h4>自动更新</h4><div class="ts-update-policy-controls">
      <label class="checkbox_label"><input type="checkbox" class="ts-update-check-enabled">自动检测更新</label>
      <label class="checkbox_label"><input type="checkbox" class="ts-update-auto-enabled"><span class="ts-update-auto-label"></span></label>
      </div></div><p class="ts-note ts-update-policy-note">不会自动刷新页面或重启酒馆；关闭检测时也会关闭自动下载。</p></section>

    </section></section>
    <section id="ts-panel-runtime" role="tabpanel" aria-labelledby="ts-tab-runtime" hidden></section>
    <section id="ts-panel-about" role="tabpanel" aria-labelledby="ts-tab-about" hidden>
      <h3 class="ts-about-title"><bdi>TavernSprint</bdi></h3>
      <dl class="ts-about-meta">
        <dt>作者</dt><dd><bdi class="ts-about-author">Sanqian</bdi></dd>
        <dt>前端版本</dt><dd><bdi class="ts-about-frontend-version"></bdi></dd>
        <dt>服务端版本</dt><dd><bdi class="ts-about-server-version"></bdi></dd>
        <dt>官方仓库</dt><dd><a class="ts-about-repository" dir="ltr" href="https://github.com/SanQianQVQ/tavern-sprint" target="_blank" rel="noopener noreferrer">github.com/SanQianQVQ/tavern-sprint</a></dd>
        <dt>开源协议</dt><dd><a class="ts-about-license" dir="ltr" href="https://github.com/SanQianQVQ/tavern-sprint/blob/main/LICENSE" target="_blank" rel="noopener noreferrer">AGPL-3.0-only</a> · <a class="ts-about-notice" href="https://github.com/SanQianQVQ/tavern-sprint/blob/main/NOTICE" target="_blank" rel="noopener noreferrer">第三方声明</a></dd>
      </dl>
      <button type="button" class="menu_button ts-about-terms">阅读使用条款</button>
      <button type="button" class="menu_button ts-about-updates">打开更新管理</button>
      <h4>免费开源与官方来源</h4>
      <p>本项目免费开源，可从官方 GitHub 仓库免费获取。请警惕冒充作者或官方的收费分发与服务；第三方收费不代表作者授权、合作或背书。使用、修改和再分发的权利以 AGPL-3.0-only 为准。</p>
      <h4>免责说明</h4>
      <p>本软件按“现状”提供，不提供任何担保。使用本插件的风险由用户自行承担；在适用法律允许的范围内，作者不对因使用或无法使用本插件造成的损失承担责任。若适用法律不允许完全免责，作者仅在法律强制要求的最低范围内承担责任。具体以许可证及适用法律为准。</p>
      <h4>风险提示</h4>
      <ul class="ts-about-risks">
        <li>更新或启用实验性功能前，请备份角色卡、聊天记录和设置。</li>
        <li>缓存、源码适配及第三方扩展可能发生兼容问题；遇到异常请关闭相关功能，必要时恢复备份。</li>
        <li>外部图片、脚本和内置前端可能连接第三方服务；仅使用可信来源，并留意隐私与费用。</li>
      </ul>
    </section>
    <div class="ts-actions"><p class="ts-feedback" role="status" aria-live="polite"></p><button type="button" class="menu_button ts-save">保存设置</button></div>
</div></div>`;
i18n.translateTree(panel);
const themeController = installTheme({panel,select:panel.querySelector('#ts-theme'),feedback:panel.querySelector('.ts-theme-help'),i18n});
const layoutController = installLayout({panel,select:panel.querySelector('#ts-layout'),feedback:panel.querySelector('.ts-layout-feedback'),i18n,onChange:applyLayout});
const chatProgressController = installChatProgressPreference({select:panel.querySelector('#ts-chat-progress-style'),feedback:panel.querySelector('.ts-chat-progress-feedback'),i18n});
const actions = panel.querySelector('.ts-actions');
function applyLayout() {
    const expanded = layoutController.value === 'flat';
    performanceNavigation?.setExpanded(expanded);
    cacheNavigation?.setExpanded(expanded);
    cdnPanel?.setExpanded(expanded);
    updateSaveVisibility();
    if (activeTab === 'ts-tab-cache') activateCacheView(cacheView);
}

let activeTab = 'ts-tab-performance';
let openReleaseNotes, runningZipIdentity;
let maintenanceStatusRead = null, maintenanceScopeChanged = false, checkingRunningZip = false;
const pageFeedback = new Map();
function showPageFeedback() {
    const feedback = panel.querySelector('.ts-feedback');
    const value = pageFeedback.get(activeTab);
    feedback.dataset.tone = value?.tone || 'off';
    i18n.bindText(feedback, value?.render || (() => ''));
}
function setPageFeedback(page, render, tone) {
    pageFeedback.set(page, {render,tone});
    if (activeTab === page) showPageFeedback();
}
let cacheView = 'ts-cache-resources';
let performanceNavigation, cacheNavigation;
function showConnection(value) {
    const labels = { online: '服务端在线', checking: '正在检测', missing: '服务端需安装或升级', auth: '需要登录', offline: '连接中断', unknown: '尚未检测' };
    const chip = panel.querySelector('.ts-status'); chip.dataset.state = value.state; chip.dataset.tone = statusTone(value.state); i18n.bindText(chip, () => t(labels[value.state]));
    i18n.bindText(panel.querySelector('.ts-server-version'), () => value.version || t('未连接'));
    i18n.bindText(panel.querySelector('.ts-maintenance-server-version'), () => value.version || t('未连接'));
    i18n.bindText(panel.querySelector('.ts-about-server-version'), () => value.version || t(value.state === 'online' ? '未知' : '未连接'));
    const help = panel.querySelector('.ts-connection-help'); i18n.bindText(help, () => t(value.message) || ''); help.hidden = !value.message;
    panel.querySelector('.ts-refresh-status').disabled = value.state === 'checking';
    syncReleaseNotes();
}
const connection = createConnectionMonitor({ fetchImpl: (...args) => fetch(...args), onChange: showConnection,
    initial: server ? { state: 'online', version: server.version, checkedAt: Date.now() } : { state: 'unknown' } });
showConnection(connection.snapshot());
const tabs = [...panel.querySelectorAll('.ts-tabs [role="tab"]')];
function selectTab(selected) {
    activeTab = selected.id;
    for (const tab of tabs) {
        const active = tab === selected; tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
        panel.querySelector(`#${tab.getAttribute('aria-controls')}`).hidden = !active;
    }
    selected.scrollIntoView?.({block:'nearest',inline:'nearest'});
    updateSaveVisibility();
    showPageFeedback();
    if (selected.id === 'ts-tab-runtime') diagnostics.refresh();
    if (selected.id === 'ts-tab-cache') activateCacheView(cacheView);
    else { cachePanel?.close(); cdnPanel?.close(); }
    if (selected.id === 'ts-tab-maintenance') void loadUpdateStatus();
    else { maintenanceStatusRead = null; closeReleaseNotes(); }

}
for (const tab of tabs) {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', event => {
        const index = tabs.indexOf(tab);
        const next = event.key === 'ArrowRight' ? (index + (i18n.direction === 'rtl' ? tabs.length - 1 : 1)) % tabs.length : event.key === 'ArrowLeft' ? (index + (i18n.direction === 'rtl' ? 1 : tabs.length - 1)) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault(); selectTab(tabs[next]); tabs[next].focus();
    });
}

panel.querySelector('.ts-about-terms').addEventListener('click', () => globalThis.__tavernSprintShowTerms?.());

panel.querySelector('.ts-about-updates').addEventListener('click', () => {
    selectTab(panel.querySelector('#ts-tab-maintenance'));
    panel.querySelector('.ts-page-head h3').focus();
});

const transferPanel = installTransferPanel({panel,i18n,globals:globalThis,fetchImpl:(...args)=>fetch(...args),getHeaders:()=>context.getRequestHeaders(),
    getCompanion:()=>chatUploadCompanion({globals:globalThis,registry})});
managementLifetime.signal.addEventListener('abort',transferPanel.dispose,{once:true});
transferPanel.set(server);

function updateSaveVisibility() {
    panel.querySelector('.ts-save').disabled = saving || (activeTab === 'ts-tab-maintenance' && (!updatePolicyDirty || pairedPolicyLocked()));
    const flatCache = activeTab === 'ts-tab-cache' && layoutController.value === 'flat';
    const parent = panel.querySelector(flatCache ? '.ts-cache-settings-region' : '.ts-content');
    if (actions.parentElement !== parent) parent.append(actions);
    i18n.bindText(panel.querySelector('.ts-save'),()=>flatCache ? t('保存设置')+' · '+t('缓存功能开关') : t('保存设置'));
    actions.hidden = !['ts-tab-performance','ts-tab-maintenance'].includes(activeTab) && !(activeTab === 'ts-tab-cache' && (flatCache || ['ts-group-5','ts-group-6'].includes(cacheView)));
}
function activateCacheView(id) {
    cacheView = id; updateSaveVisibility();
    if (activeTab !== 'ts-tab-cache') return;
    const expanded = layoutController.value === 'flat';
    if (expanded || id === 'ts-cache-resources') {
        if (!cachePanel) { cacheManager = createCacheManager({i18n,globals:globalThis,getHeaders:()=>context.getRequestHeaders()}); cachePanel = createCachePanel({i18n,container:panel.querySelector('.ts-cache-inventory'),manager:cacheManager,toastr:globalThis.toastr,signal:managementLifetime.signal}); }
        void cachePanel.open();
    } else cachePanel?.close();
    if (expanded || id === 'ts-cache-cdn') {
        cdnPanel ||= createCdnPanel({i18n,expanded,container:panel.querySelector('.ts-cdn-content'),fetchImpl:(...args)=>fetch(...args),getHeaders:()=>context.getRequestHeaders(),toastr:globalThis.toastr,signal:managementLifetime.signal});
        cdnPanel.setExpanded(expanded); void cdnPanel.open();
    } else cdnPanel?.close();
}
const cacheStatusChanged = () => {
    const observed = readCapabilities(activationSettled);
    runtime.updateThumbnailCache(observed.thumbnailCache);
    for (const name of ASSET_CACHE_FEATURES) {
        const select = panel.querySelector(`select[data-feature="${name}"]`);
        const tavern = choicesFor(name, observed[name]).find(option => option.value === 'tavern');
        select.querySelector('option[value="tavern"]').disabled = tavern.disabled;
        select.disabled = tavern.disabled && select.value === 'native';
        i18n.bindText(select.parentElement.querySelector('.ts-feature-help'), () => t(providerHelp(name, observed[name])));
    }
    updateStatuses();
};
globalThis.addEventListener('tavern-sprint:asset-cache-status', cacheStatusChanged);
globalThis.addEventListener('tavern-sprint:runtime-status', updateStatuses);
globalThis.addEventListener('tavern-sprint:mvu-status', updateStatuses);
globalThis.addEventListener('tavern-sprint:character-catalog-progress', updateCharacterLock, { signal: managementLifetime.signal });

const restartFeatures = Object.entries({ ...server?.capabilities, compression:server?.compression || {} }).filter(([, capability]) => capability.requiresRestart);
if (restartFeatures.length) {
    const notice = panel.querySelector('.ts-restart'); notice.hidden = false;
    i18n.bindText(notice, () => t`${restartFeatures.map(([name]) => t(FEATURES[name]?.label.replace('（原生 shallow 契约）', '')) || (name === 'compression' ? t('全局压缩') : name)).join('、')}需要重启酒馆服务器后启用。请在原启动终端或托管面板重启，再刷新页面。`);
}
function ownersFor(name) {
    return Object.fromEntries(Object.entries(capabilities[name]?.providerAvailability || {}).map(([provider, state]) => [provider, state.available]));
}
function choicesFor(name, capability) {
    return providerOptions(name, capability, ownersFor(name), {
        serverCapability: server?.capabilities?.[name], fallbackReason: server?.providerFallbacks?.[name],
    });
}
const groups = [
    {id:'ts-group-1',title:'内容按需读取',description:'角色、预设与快速回复',icon:'read',names:['characterCatalog','presetLazy','quickReplyLazy','chatIndex','worldNames']},
    {id:'ts-group-2',title:'启动与请求',description:'模块预加载与请求调度',icon:'start',names:['activeApiStatus','corePreload','extensionPreload','startupParallel','parallelBackgrounds','readCoalescing','saveQueue']},
    {id:'ts-group-3',title:'界面与内存',description:'头像、消息与资源回收',icon:'ui',names:['lazyAvatars','thumbnailCache','chatRendering','presetMemoryCleanup']},
    {id:'ts-group-4',title:'完整兼容读取',description:'保留完整内容与原生行为',icon:'compat',names:['settingsStreaming','characterStreaming','quickReplyRead']},
    {id:'ts-group-0',title:'实验性功能',description:'默认关闭 · 按需试用',icon:'lab',names:Object.keys(FEATURES).filter(name=>FEATURES[name].experimental)},
    {id:'ts-group-5',title:'私人正文缓存',description:'世界书与预设',icon:'lock',area:'cache',names:['worldCache','presetCache']},
    {id:'ts-group-6',title:'扩展资源缓存',description:'静态资源与 MVU 预热',icon:'ui',area:'cache',names:[...ASSET_CACHE_FEATURES.filter(name=>name!=='thumbnailCache'&&!FEATURES[name].experimental),'mvuPreload']},
];
let diagnosticFeatures = [], companionOwners = {}, characterReadActive = false, companionSwitching = {};
const characterProviders = ['characterCatalog', 'characterStreaming'];
const settingsProviders = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'];
const companionFamilies = [characterProviders, settingsProviders, ['lazyAvatars'], ['chatRendering']];
function providerHelp(name, capability) {
    return (providers[name] === 'native' && providerFallbackReasons[name])
        || (capability?.supported === false ? capability.reason : FEATURES[name].description);
}
function companionTargetsForSave(selected, reenableProviders, configuration = server) {
    const changed = companionFamilies.filter(family => family.some(name => selected[name] !== providers[name]));
    if (!changed.length) return {};
    // A temporarily unavailable provider is still part of the saved choice.
    if (changed.includes(characterProviders)) validateCharacterOwnership(selected);
    if (changed.includes(settingsProviders)) settingsOwnershipTarget(selected);
    const observed = readCapabilities(activationSettled, configuration);
    function availableProvider(name, choice) {
        if (choice === 'native') return choice;
        const capability = observed[name];
        if (choice === 'tavern') {
            const serverCapability = configuration?.capabilities?.[name];
            if (configuration?.providerFallbacks?.[name] && (!reenableProviders.includes(name) || serverCapability?.requiresRestart)) return 'native';
            const switchable = capability?.conflict && capability.underlyingSupported;
            return serverCapability?.supported === false || (capability?.supported === false && !switchable) ? 'native' : choice;
        }
        return capability?.providerAvailability?.[choice]?.available === true ? choice : 'native';
    }
    const targets = {};
    for (const family of changed) {
        const next = family.map(name => availableProvider(name, selected[name]));
        // Test availability before comparing, so choosing an unavailable option
        // cannot make a previously saved choice switch the companion.
        if (family.some((name, index) => next[index] !== availableProvider(name, providers[name]))) {
            family.forEach((name, index) => { targets[name] = next[index]; });
        }
    }
    return targets;
}
function updateCharacterLock() {
    const bridge = globalThis.__baibaokuEarlyBridge;
    const background = globalThis.__tavernSprintCharacterBackground?.snapshot?.();
    const catalogActive = bootEffectiveProviders.characterCatalog === 'tavern' && (background
        ? !background.error && (background.complete || ['indexing', 'interactive'].includes(background.phase))
        : globalThis.__tavernSprintCharacterSearch?.snapshot?.().active);
    const owned = Boolean(runtime.snapshot().active && bridge?.installed === true && bridge.characterListAccelerationEnabled === false && (characterReadActive || catalogActive));
    const pending = ['characterCatalog', 'characterStreaming'].some(name => bootProviders[name] === 'tavern' && providers[name] !== 'tavern');
    if (companionOwners.characters?.owned === owned && companionOwners.characters.pending === pending && companionOwners.characters.switching === companionSwitching.characters) return;
    companionOwners = { ...companionOwners, characters: { owned, pending, switching: companionSwitching.characters } };
    companionControls?.update(companionOwners);
}
function updateStatuses() {
    const refreshStatus = panel.querySelector('#ts-mvu-refresh-status');
    if (refreshStatus) {
        i18n.bindText(refreshStatus, () => draftMvuRefreshMode !== savedMvuRefreshMode ? t('尚未保存') : savedMvuRefreshMode !== bootMvuRefreshMode ? t('待刷新') : '');
        refreshStatus.hidden = !refreshStatus.textContent;
    }
    diagnosticFeatures = [];
    const observed = readCapabilities(activationSettled);
    const current = runtime.snapshot();
    if (current.companionReloadRequired) {
        for (const name of ['saveQueue', 'settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy']) observed[name] = { ...observed[name], companionReloadRequired: true };
    }
    const resources = globalThis.performance?.getEntriesByType?.('resource') || [];
    for (const select of panel.querySelectorAll('select[data-feature]')) {
        const name = select.dataset.feature;
        const options = { name, saved: providers[name], boot: bootProviders[name], capability: observed[name],
            fallbackReason: providerFallbackReasons[name], runtime: current, globals: globalThis, resources, preload: preloadMetrics, translate: t };
        const status = featureStatus({ ...options, draft: select.value });
        const label = select.parentElement.querySelector('.ts-feature-status');
        const currentOptions = { name, draft: bootProviders[name], saved: bootProviders[name], boot: bootProviders[name], capability: observed[name], runtime: current, globals: globalThis, resources, preload: preloadMetrics };
        const currentStatus = featureStatus({ ...currentOptions, translate: t });
        const presentation = compactStatus(status,t);
        label.dataset.state = status.state; label.dataset.tone = presentation.tone;
        i18n.bindText(label, () => compactStatus(featureStatus({ ...options, draft: select.value }),t).label);
        const fullStatus = select.parentElement.querySelector('.ts-feature-detail-status');
        i18n.bindText(fullStatus, () => t('当前：{0}',featureStatus({...currentOptions,translate:t}).label));
        diagnosticFeatures.push({ id:name, provider:bootProviders[name], savedProvider:providers[name], externalProviders:Object.entries(observed[name]?.providerAvailability || {}).filter(([,value])=>value.active).map(([name])=>name), label: FEATURES[name].label.replace('（原生 shallow 契约）',''), status:featureStatus(currentOptions), tone:compactStatus(currentStatus,t).tone, renderStatus:()=>compactStatus(featureStatus({...currentOptions,translate:t}),t).label });
        const draft = select.parentElement.querySelector('.ts-feature-draft');
        i18n.bindText(draft, () => ['unsaved','reload','restart'].includes(status.state) ? status.label : ''); draft.hidden = !draft.textContent;

    }
    const actual = name => featureStatus({ name, draft: bootEffectiveProviders[name], saved: bootEffectiveProviders[name], boot: bootEffectiveProviders[name], capability: { ...observed[name], companionReloadRequired: false }, runtime: current, globals: globalThis, resources }).state === 'active';
    const settingsFeatures = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'].filter(name => name === 'saveQueue' ? current.providers.saveQueue === 'tavern' : actual(name));
    const bridge = globalThis.__baibaokuEarlyBridge;
    const settingsOwned = current.active && bridge?.installed === true && bridge.settingsAccelerationEnabled === false && settingsFeatures.length > 0;
    const uploadOwner = syncUploadRuntime();
    characterReadActive = actual('characterStreaming');
    companionOwners = {
        ...companionOwners,
        lazyAvatars: { switching: companionSwitching.lazyAvatars, owned: current.active && current.providers.lazyAvatars === 'tavern' },
        chatRendering: { switching: companionSwitching.chatRendering, owned: current.active && current.providers.chatRendering === 'tavern' },
        chatUpload: { owned:current.active && uploadOwner.owned },
        settings: { switching: companionSwitching.settings, owned: settingsOwned, features: settingsFeatures.map(name => FEATURES[name].label),
            pending: current.companionReloadRequired || settingsFeatures.some(name => providers[name] !== 'tavern') },
    };
    updateCharacterLock();
    companionControls?.update(companionOwners);
}
function renderControls() {
    const compression = panel.querySelector('.ts-compression');
    panel.querySelector('.ts-performance-groups').append(compression);
    const containers = [...panel.querySelectorAll('.ts-features, .ts-cache-features')];
    const drafts = new Map([...panel.querySelectorAll('select[data-feature]')].map(select=>[select.dataset.feature,select.value]));
    const perfSelected = performanceNavigation?.selected;
    performanceNavigation?.dispose(); cacheNavigation?.dispose();
    const performancePanes = [], cachePanes = [];
    for (const container of containers) { i18n.releaseTree(container); container.replaceChildren(); }
    const selected = normalizeProviders(providers, capabilities);
    for (const {id,title,description,icon,names,area} of groups) {
        const container = panel.querySelector(area === 'cache' ? '.ts-cache-features' : '.ts-features');
        const section = document.createElement('section'); section.className = 'ts-feature-group'; section.dataset.group = title;
        (area === 'cache' ? cachePanes : performancePanes).push({id,label:title,description,icon,element:section});
        const heading = document.createElement('h3'); heading.className = 'ts-module-title'; i18n.bindText(heading,()=>t(title)); section.append(heading);
        for (const name of names) {
            const feature = FEATURES[name];
            const row = document.createElement('div'); row.className = 'ts-feature';
            const label = document.createElement('label'); label.htmlFor = `ts-${name}`; i18n.bindText(label, () => t(feature.label.replace('（原生 shallow 契约）', '')));
            const state = document.createElement('span'); state.className = 'ts-feature-status';
            const draft = document.createElement('span'); draft.className = 'ts-feature-draft'; draft.dataset.tone = 'warning';
            const select = document.createElement('select'); select.id = label.htmlFor; select.dataset.feature = name; select.className = 'text_pole';
            for (const item of choicesFor(name, capabilities[name])) {
                const option = document.createElement('option'); option.value = item.value; i18n.bindText(option, () => t(item.label)); option.disabled = item.disabled; select.append(option);
            }
            const explicitChoice = [...select.options].some(option => option.value === providers[name]);
            select.value = drafts.has(name) && [...select.options].some(option=>option.value === drafts.get(name)) ? drafts.get(name) : explicitChoice ? providers[name] : selected[name];
            select.disabled = select.value === 'native' && [...select.options].filter(option => !option.disabled).length === 1;
            const detail = document.createElement('small'); detail.className = 'ts-feature-help'; detail.id = `ts-help-${name}`;
            select.setAttribute('aria-describedby', detail.id);
            i18n.bindText(detail, () => t(providerHelp(name, capabilities[name]))
                + (['saveQueue', 'settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy'].includes(name) && ownersFor('saveQueue').baibaoku
                    ? ' ' + t('与柏宝库共享设置加速开关；切换时会一并处理主题懒加载依赖。') : ''));
            const help = document.createElement('div');
            help.className = 'ts-feature-description';
            help.hidden = providers[name] !== 'native' || !providerFallbackReasons[name];
            const fullStatus = document.createElement('small'); fullStatus.className = 'ts-feature-detail-status';
            help.append(detail,fullStatus,draft);
            const info = document.createElement('button'); info.type = 'button'; info.className = 'ts-feature-info'; info.textContent = 'i';
            help.id = `ts-description-${name}`; info.setAttribute('aria-controls',help.id); info.setAttribute('aria-expanded',String(!help.hidden));
            i18n.bindAttribute(info,'aria-label',()=>t('说明')+' · '+t(feature.label));
            info.addEventListener('click',()=>{help.hidden=!help.hidden;info.setAttribute('aria-expanded',String(!help.hidden));});
            row.append(label, select, state, info, help); section.append(row);
            if (name === 'mvuPreload') {
                const refreshRow = document.createElement('div'); refreshRow.className = 'ts-feature';
                const refreshLabel = document.createElement('label'); refreshLabel.htmlFor = 'ts-mvu-refresh-mode'; i18n.bindText(refreshLabel, () => t('MVU 启动刷新'));
                const refresh = document.createElement('select'); refresh.id = refreshLabel.htmlFor; refresh.className = 'text_pole';
                for (const [value, text] of [['auto', '自动（到期更新）'], ['reload', '每次启动完整下载']]) {
                    const option = document.createElement('option'); option.value = value; i18n.bindText(option, () => t(text)); refresh.append(option);
                }
                refresh.value = draftMvuRefreshMode;
                const refreshStatus = document.createElement('span'); refreshStatus.id = 'ts-mvu-refresh-status'; refreshStatus.className = 'ts-feature-status'; refreshStatus.dataset.tone = 'warning';
                const refreshHelp = document.createElement('small'); refreshHelp.id = 'ts-mvu-refresh-help'; refreshHelp.className = 'ts-feature-help';
                i18n.bindText(refreshHelp, () => t('有效期内复用插件缓存，到期校验更新；可在缓存资源中调整期限、立即更新或清理。完整下载模式每次启动重新获取。'));
                refresh.setAttribute('aria-describedby', refreshHelp.id);
                refresh.addEventListener('change', () => { draftMvuRefreshMode = refresh.value; updateStatuses(); });
                const description = document.createElement('div'); description.className = 'ts-feature-description'; description.hidden = true;
                description.id = 'ts-mvu-refresh-description'; description.append(refreshHelp);
                const info = document.createElement('button'); info.type = 'button'; info.className = 'ts-feature-info'; info.textContent = 'i';
                info.setAttribute('aria-controls',description.id); info.setAttribute('aria-expanded','false');
                i18n.bindAttribute(info,'aria-label',()=>t('说明')+' · '+t('MVU 启动刷新'));
                info.addEventListener('click',()=>{description.hidden=!description.hidden;info.setAttribute('aria-expanded',String(!description.hidden));});
                refreshRow.append(refreshLabel, refresh, refreshStatus, info, description); section.append(refreshRow);
            }
        }
        container.append(section);
    }
    performancePanes.at(-1).element.before(compression);
    performancePanes.splice(performancePanes.length-1,0,{id:'ts-compression',label:'传输压缩',description:'上传请求与下载响应',icon:'zip',element:panel.querySelector('.ts-compression')});
    performanceNavigation = createSectionNavigation({container:panel.querySelector('.ts-performance-groups'),panes:performancePanes,selected:perfSelected || 'ts-group-1',variant:'cards',expanded:layoutController.value === 'flat',i18n});
    cacheNavigation = createSectionNavigation({container:panel.querySelector('#ts-panel-cache'),i18n,variant:'cards',expanded:layoutController.value === 'flat',selected:cacheView,onSelect:activateCacheView,panes:[
        {id:'ts-cache-resources',label:'缓存资源',description:'查看、搜索与清理',icon:'cache',element:panel.querySelector('.ts-cache-inventory')},
        ...cachePanes,
        {id:'ts-cache-cdn',label:'CDN 与公共资源',description:'连接、凭据与缓存清理',icon:'net',element:panel.querySelector('.ts-cdn')},
    ]});
    updateStatuses();
}
panel.addEventListener('change', event => { if (event.target.matches('select[data-feature]')) updateStatuses(); });
panel.querySelector('.ts-refresh-status').addEventListener('click', () => { void connection.check(); updateStatuses(); });
panel.querySelector('.inline-drawer-toggle').addEventListener('click', () => { void connection.check({ maxAge: 30000 }); });
globalThis.__tavernSprintEarly?.then(result => { preloadMetrics = result; updateStatuses(); }).catch(() => {});
globalThis.addEventListener('tavern-sprint:chat-render-status', updateStatuses, { signal: managementLifetime.signal });
globalThis.addEventListener('tavern-sprint:onboarding-saved', event => {
    const saved = event.detail;
    if (!server || saved.scope !== globalThis.__tavernSprintConsent?.scope) return;
    const previous = providers;
    providers = saved.providers;
    server.providers = providers;
    if (saved.uploadCompression) server.uploadCompression = saved.uploadCompression;
    if (saved.compression) server.compression = saved.compression;
    if (saved.uploadCompression || saved.compression) transferPanel.set(server);
    capabilities = readCapabilities(activationSettled);
    for (const select of panel.querySelectorAll('select[data-feature]')) {
        const name = select.dataset.feature;
        if (select.value === previous[name]) select.value = providers[name];
    }
    renderControls();
}, { signal:managementLifetime.signal });
renderControls();
// Registry membership alone does not prove an extension actually activated.
// Resolve pending ownership after native extension activation settles.
context.eventSource?.once?.(context.eventTypes?.EXTENSION_SETTINGS_LOADED, async () => {
    if (runtime.configurationSignal.aborted || managementLifetime.signal.aborted || globalThis.__tavernSprintConsentAccepted !== true) return;
    const companionReloadRequired = runtime.snapshot().companionReloadRequired;
    replacingRuntime = true;
    await runtime.dispose({ preserveAvatarHints:true });
    replacingRuntime = false;
    if (managementLifetime.signal.aborted || globalThis.__tavernSprintConsentAccepted !== true) {
        managementLifetime.abort(); cacheManager?.dispose();
        return;
    }
    activationSettled = true;
    capabilities = readCapabilities(true);
    runtime = installRuntime({ providers: bootEffectiveProviders, capabilities, registry, activationSettled: true, configurationWrites: true, mvuRefreshMode: bootMvuRefreshMode, onCompanionReload, companionReloadRequired });
    watchManagementIdentity();
    transferPanel.render();
    renderControls();
});
panel.querySelector('.ts-save').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true; saving = true;
    const savingPage = activeTab;
    const savingPerformance = activeTab === 'ts-tab-performance';
    const savingMaintenance = activeTab === 'ts-tab-maintenance';
    const area = panel.querySelector(savingPerformance ? '.ts-features' : '.ts-cache-features');
    const selected = { ...providers, ...Object.fromEntries((savingMaintenance ? [] : [...area.querySelectorAll('select[data-feature]')]).map(select=>[select.dataset.feature,select.value])) };
    const signal = runtime.configurationSignal;
    const savingCache = activeTab === 'ts-tab-cache';
    const mvuRefreshMode = savingCache ? draftMvuRefreshMode : savedMvuRefreshMode;
    let updatePolicy = savingMaintenance ? selectedUpdatePolicy() : savedUpdatePolicy;
    const updatePolicyChanged = savingMaintenance && updatePolicyDirty;
    const controls = [...panel.querySelectorAll('select, input, .ts-updates button')].map(select => [select, select.disabled]);
    let remoteWritten = false, companionChange, refreshProviderControls = false;
    let confirmedProviders = selected;
    try {
        signal.throwIfAborted();
        const transfers = savingPerformance ? transferPanel.draft() : {};
        const transferOnly = Boolean(transfers.upload || transfers.download)
            && Object.entries(selected).every(([name,provider])=>provider === providers[name]);
        const processingMessage = transferOnly ? '正在保存优化设置…' : '正在保存配置和酒馆设置…';
        setPageFeedback(savingPage, () => t(processingMessage), 'processing');
        for (const [select] of controls) select.disabled = true;
        if (!transferOnly) {
            const reenableProviders = Object.keys(server?.providerFallbacks ?? {})
                .filter(name => providers[name] !== 'tavern' && selected[name] === 'tavern');
            let ownership = savingMaintenance ? null : companionTargetsForSave(selected, reenableProviders);
            let ownershipConfig = server;
            const expectedScope = server?.consent?.scope;
            if (ownership && expectedScope && globalThis.__baibaokuEarlyBridge?.installed === true
                && Object.entries(ownership).some(([name, owner]) => owner === 'tavern' && FEATURES[name].server)) {
                const response = await fetch(`${api}/config`, { cache:'no-store', signal,
                    headers:{'X-TavernSprint-Config-Scope':expectedScope} });
                signal.throwIfAborted();
                if (!response.ok && response.status !== 409) throw new Error(t('服务器未确认全部所选提供者；请检查功能兼容状态后重试'));
                ownershipConfig = response.ok ? await response.json() : null;
                signal.throwIfAborted();
                verifyConfigurationScope(ownershipConfig, expectedScope);
                ownership = companionTargetsForSave(selected, reenableProviders, ownershipConfig);
            }
            if (ownership && Object.keys(ownership).length) {
                const settingsTarget = settingsOwnershipTarget(ownership);
                companionChange = captureCompanionOwnership(ownership);
                companionSwitching = {
                    lazyAvatars: Boolean(ownership.lazyAvatars && ownership.lazyAvatars !== 'native'),
                    chatRendering: Boolean(ownership.chatRendering && ownership.chatRendering !== 'native'),
                    settings: settingsTarget !== undefined,
                    characters: ownership.characterCatalog === 'baibaoku' || characterProviders.some(name => ownership[name] === 'tavern'),
                };
                updateStatuses();
            }
            const native = await import('/script.js');
            signal.throwIfAborted();
            if (typeof native.tavernSprintSaveSettingsConfirmed !== 'function' && typeof native.saveSettings !== 'function') throw new Error(t('当前页面缺少酒馆保存确认接口。请先刷新；若仍不可用，请管理员安装最新版服务器插件，在原启动终端或托管面板重启酒馆服务器，再刷新本页。'));
            if (companionSwitching.characters) {
                remoteWritten = true;
                await reconcileCharacterOwnership({ providers: ownership, capabilities: ownershipConfig?.capabilities }, { headers: context.getRequestHeaders(), signal }, { globals: globalThis, fetchImpl: fetch, force: true });
                signal.throwIfAborted();
            }
            if (server && !updatePolicyInitialized && !updatePolicyDirty) {
                try { await readUpdateStatus(true); updatePolicy = savingMaintenance ? selectedUpdatePolicy() : savedUpdatePolicy; }
                catch (error) { if (error.status !== 404) throw error; }
                signal.throwIfAborted();
            }
            if (companionSwitching.settings) {
                remoteWritten = true;
                await reconcileSettingsOwnership(ownership, { headers: context.getRequestHeaders(), signal }, { globals: globalThis, fetchImpl: fetch });
                signal.throwIfAborted();
            }
            if (!savingMaintenance && server) {
                remoteWritten = true;
                const response = await fetch(`${api}/config`, { method: 'POST', headers: context.getRequestHeaders(),
                    body: JSON.stringify({ providers: selected, ...(expectedScope ? { expectedScope } : {}),
                        ...(reenableProviders.length ? { reenableProviders } : {}) }), signal });
                signal.throwIfAborted();
                if (!response.ok) {
                    if (response.status === 409) {
                        const failure = await response.json().catch(() => null);
                        signal.throwIfAborted();
                        if (failure?.code === 'CONFIG_SCOPE_CHANGED') throw configurationScopeChanged();
                    }
                    throw new Error(t`TavernSprint 配置保存失败 (${response.status})`);
                }
                const result = await response.json();
                signal.throwIfAborted();
                confirmedProviders = result?.configuredProviders ?? result?.providers;
                const fallbackReasons = { ...result?.providerFallbacks };
                const corrections = [];
                for (const name of Object.keys(FEATURES)) {
                    const capability = result?.capabilities?.[name];
                    if (confirmedProviders?.[name] !== selected[name]) {
                        const reason = fallbackReasons[name] ?? (capability?.confirmedIncompatible === true ? capability.reason : undefined);
                        if (selected[name] !== 'tavern' || confirmedProviders?.[name] !== 'native' || typeof reason !== 'string' || !reason) {
                            throw new Error(t('服务器未确认全部所选提供者；请检查功能兼容状态后重试'));
                        }
                        fallbackReasons[name] = reason;
                        corrections.push(name);
                    }
                    const previous = server.capabilities?.[name];
                    const changed = (previous?.confirmedIncompatible === true) !== (capability?.confirmedIncompatible === true)
                        || providerFallbackReasons[name] !== fallbackReasons[name]
                        || (Boolean(fallbackReasons[name]) && previous?.supported !== capability?.supported);
                    refreshProviderControls ||= changed;
                }
                if (refreshProviderControls || corrections.length) {
                    for (const select of panel.querySelectorAll('select[data-feature]')) {
                        const name = select.dataset.feature;
                        if (corrections.includes(name) || (select.value === 'tavern' && result.capabilities?.[name]?.confirmedIncompatible === true)) {
                            select.value = confirmedProviders[name];
                        }
                    }
                }
                for (const name of corrections) providers[name] = confirmedProviders[name];
                providerFallbackReasons = fallbackReasons;
                server = result;
            }
            signal.throwIfAborted();
            if (companionSwitching.lazyAvatars || companionSwitching.chatRendering) reconcileToolkitOwnership(ownership);
            if (server && updatePolicyChanged && !updateServer) {
                try { await readUpdateStatus(); } catch (error) { if (error.status !== 404) throw error; }
                signal.throwIfAborted();
            }
            if (updateServer?.isAdmin && updatePolicyChanged) {
                remoteWritten = true;
                updateServer = await updateClient().savePolicy(updatePolicy);
                signal.throwIfAborted();
                if (updateServer.policy?.checkEnabled !== updatePolicy.checkEnabled || updateServer.policy?.autoUpdate !== updatePolicy.autoUpdate) throw new Error(t('服务器未确认更新策略'));
            }
            signal.throwIfAborted();
            const saveRequestId = Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('');
            context.extensionSettings[key] = { ...context.extensionSettings[key],
                ...(savingMaintenance ? {} : { providers: confirmedProviders, mvuRefreshMode }), updates: updatePolicy, saveRequestId };
            if (typeof native.tavernSprintSaveSettingsConfirmed === 'function') await native.tavernSprintSaveSettingsConfirmed(signal);
            else await runtime.confirmSettingsSave(saveRequestId, () => native.saveSettings(), signal);
            signal.throwIfAborted();
        }
        if (transfers.upload) {
            server.uploadCompression = await transferPanel.saveUpload(transfers.upload,signal);
            activeUpload = server.uploadCompression;
            remoteWritten = true;
        }
        if (transfers.download) server.compression = await transferPanel.saveDownload(transfers.download,signal);
        if (!transferOnly && !savingMaintenance) {
            providers = { ...confirmedProviders };
            runtime.updateProviders(server?.providers ?? confirmedProviders);
        }
        if (savingCache) savedMvuRefreshMode = mvuRefreshMode;
        if (savingPerformance) transferPanel.set(server);
        if (savingMaintenance) { savedUpdatePolicy = updatePolicy; if (updatePolicyChanged) updatePolicyInitialized = true; updatePolicyDirty = false; }
        updateStatuses();
        const savedMessage = () => savingMaintenance || transferOnly ? t('策略已保存') : Object.values({
            ...server?.capabilities, compression:server?.compression || {}, uploadCompression:server?.uploadCompression || {},
        }).some(capability => capability.requiresRestart)
            ? t('配置已保存。刷新页面后应用已可用的选项；标记为需要重启的功能仍需管理员重启酒馆服务器后启用。')
            : t('配置已保存。刷新页面后启用新的接管方式，无需重启酒馆服务器。');
        setPageFeedback(savingPage, savedMessage, savingMaintenance || transferOnly ? 'running' : 'warning');
        globalThis.toastr.success(savedMessage(), 'TavernSprint');
    } catch (error) {
        if (error.code === 'CONFIG_SCOPE_CHANGED') {
            maintenanceScopeChanged = true;
            maintenanceStatusRead = null;
            closeReleaseNotes();
        }
        if (!signal.aborted && companionChange) {
            try { companionChange.restore({ signal }); }
            catch (restoreError) { error = new Error(`${error.message}; ${restoreError.message}`, { cause: error }); }
        }
        updateStatuses();
        debugLog.record('settings-save',error);
        const failureMessage = () => t`保存未完成：${t(error.message)}${remoteWritten && error.name !== 'AbortError' ? t('。部分服务器配置可能已保存，请在刷新前重试。') : ''}`;
        setPageFeedback(savingPage, failureMessage, 'error');
        globalThis.toastr.error(failureMessage(), 'TavernSprint', { escapeHtml: true });
    } finally {
        for (const [select, disabled] of controls) select.disabled = disabled;
        companionSwitching = {};
        saving = false;
        if (refreshProviderControls) { capabilities = readCapabilities(activationSettled); renderControls(); }
        else updateStatuses();
        updateSaveVisibility();
        void finishMaintenanceStatus();
        syncUpdateButtons(); transferPanel.render();
    }
});
const diagnostics = createDiagnostics({ i18n, retryMvu: url => runtime.retryMvu(url), log:debugLog, getContext:()=>SillyTavern.getContext(), signal:managementLifetime.signal, environment:()=>({frontendVersion,serverVersion:server?.version,hostVersion:server?.baseline,userAgent:navigator.userAgent}), container: panel.querySelector('#ts-panel-runtime'), read: () => {
    updateStatuses();
    return {runtime:runtime.snapshot(),preload:preloadMetrics,features:diagnosticFeatures};
} });
(document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings')).append(panel);
companionControls = installCompanionControls({ globals: globalThis, i18n, onHint: message => globalThis.toastr.info(message, 'TavernSprint', { escapeHtml: true }) });
updateStatuses();
themeController.refresh();

const updateTarget = extensionUpdateTarget(import.meta.url, registry);
const frontendVersion = updateTarget ? registry.getExtensionManifest?.(`third-party/${updateTarget.extensionName}`)?.version : null;
i18n.bindText(panel.querySelector('.ts-about-frontend-version'), () => frontendVersion || t('未知'));
for (const node of panel.querySelectorAll('.ts-frontend-version,.ts-maintenance-frontend-version')) i18n.bindText(node,()=>frontendVersion || t('未知'));
let savedUpdatePolicy = { checkEnabled: true, autoUpdate: false, ...context.extensionSettings[key]?.updates };
if (!savedUpdatePolicy.checkEnabled) savedUpdatePolicy.autoUpdate = false;
let updatePolicyDirty = false;
let updatePolicyInitialized = false;
let updateServer = null;
let updateBusy = false;
let frontendUpdateState = 'unchecked';
let frontendDownloaded = false;
let serverUpdateFailed = false;
let requestedChannel, checkedPair, reviewedPair, pairFeedback, targetReleaseNotes;
const channelChoices = panel.querySelector('#ts-update-channel');
const channelInputs = [...channelChoices.querySelectorAll('input')];
function showUpdateChannel(channel) {
    for (const input of channelInputs) input.checked = input.value === channel;
}
const checkToggle = panel.querySelector('.ts-update-check-enabled');
const autoToggle = panel.querySelector('.ts-update-auto-enabled');
const pairPanel = panel.querySelector('.ts-pair-updates');
const pairTargetAnnouncement = pairPanel.querySelector('.ts-pair-target-announcement');
let renderPairTargetAnnouncement;
const installPairButton = pairPanel.querySelector('.ts-pair-install');
const preparePairButton = pairPanel.querySelector('.ts-pair-prepare');
const cancelPairButton = pairPanel.querySelector('.ts-pair-cancel');
const channelName = channel => t(channel === 'preview' ? '测试版' : '正式版');
const selectedChannel = () => updateServer.paired.pending?.channel || (updateServer.isAdmin && requestedChannel) || updateServer.paired.channel;
const pairCheckAllowed = () => updateTarget && updateServer.paired.state !== 'staged' && (updateServer.isAdmin || selectedChannel() === 'stable');
const canSchedulePair = () => updateServer?.capabilities?.canPairSchedule !== false;
const pairedPolicyLocked = () => Boolean(updateServer?.paired && (!canSchedulePair() || saving || updateBusy || !server
    || !updateServer.isAdmin || updateServer.paired.state === 'staged'));

function visiblePairCheck() {
    if (checkedPair !== undefined) return checkedPair;
    if (selectedChannel() === 'stable' && Object.hasOwn(updateServer.paired, 'candidate')) return { candidate: updateServer.paired.candidate };
}
function installablePair() {
    if (!updateTarget || !updateServer?.paired || !updateServer.isAdmin || updateServer.capabilities?.canPair !== true || updateServer.paired.state === 'staged') return;
    const checked = visiblePairCheck();
    if (!checked?.current) return checked?.candidate;
}

function syncPairTargetAnnouncement() {
    const message = renderPairTargetAnnouncement?.() ?? '';
    if (pairTargetAnnouncement.textContent !== message) pairTargetAnnouncement.textContent = message;
}
function syncPairedUpdates(unavailable) {
    const paired = updateServer?.paired;
    const summary = panel.querySelector('.ts-update-summary');
    const runningName = summary.querySelector('.ts-running-channel-name');
    summary.toggleAttribute('data-paired', Boolean(paired));
    runningName.hidden = pairPanel.hidden = !paired;
    targetReleaseNotes = undefined;
    if (!paired) {
        renderPairTargetAnnouncement = undefined;
        syncPairTargetAnnouncement();
        return;
    }

    const channel = selectedChannel();
    const staged = paired.state === 'staged';
    const zip = !canSchedulePair();
    const returning = paired.channel === 'preview' && channel === 'stable';
    const checked = visiblePairCheck();
    const canInstall = Boolean(installablePair());
    const release = staged ? paired.pending : checked?.candidate;
    runningName.dataset.channel = paired.channel;
    i18n.bindText(runningName, () => channelName(paired.channel));
    showUpdateChannel(channel);
    channelChoices.disabled = unavailable || staged || !updateServer.isAdmin || !updateTarget;
    i18n.bindText(pairPanel.querySelector('#ts-update-channel-impact'), () => !updateServer.isAdmin
        ? t('只有管理员可以更改更新通道和策略。')
        : staged ? t('取消暂存后可切换通道。')
            : channel === 'preview' ? t('测试版仅手动安装。切换会影响整个酒馆部署。') : t('默认只检查正式版更新。'));

    const reviewing = Boolean(reviewedPair && canInstall);
    const feedback = pairFeedback || (paired.state === 'failed'
        ? { tone: 'error', title: paired.failedBeforeSwap ? '更新未应用' : '更新失败，前后端已恢复', note: paired.message }
        : paired.message ? { tone: 'running', title: '前后端更新已安装', note: paired.message } : null);
    const operation = pairFeedback?.tone === 'error' || pairFeedback?.tone === 'processing' ? pairFeedback : null;
    const primary = !staged && (operation || (!release && !checked?.current && feedback));
    const slot = pairPanel.querySelector('.ts-pair-slot');
    slot.dataset.pairState = staged ? 'staged' : primary?.tone || (checked?.current ? 'current' : '');
    const renderTargetTitle = () => {
        if (staged) return t('待重启');
        if (primary) return t(primary.title);
        if (reviewing) return t(returning ? '返回正式版' : '确认更新前后端');
        if (checked?.current) return t`已是最新${channelName(channel)}`;
        if (release) return t(zip ? '发现版本' : returning ? '返回正式版' : '可安装版本');
        return t(checked ? '没有可安装的版本' : '尚未检查远端');
    };
    const renderTargetChannel = () => release ? channelName(release.channel) : '';
    const releaseVisible = Boolean(release && !primary && (staged || checked?.current !== true));
    slot.querySelector('.ts-pair-release').hidden = slot.querySelector('[data-release-notes="target"]').hidden = !releaseVisible;
    if (releaseVisible) targetReleaseNotes = { role: staged ? 'staged' : 'target', channel, release };
    i18n.bindText(slot.querySelector('.ts-pair-target-name'), renderTargetTitle);
    i18n.bindText(slot.querySelector('.ts-pair-target-channel'), renderTargetChannel);
    slot.querySelector('.ts-pair-target-version').textContent = release?.version || '';
    i18n.bindText(slot.querySelector('.ts-pair-target-note'), () => {
        if (operation) return t(operation.note || '');
        if (staged) return '';
        if (!updateTarget) return t('无法确认前端安装目录，请通过酒馆扩展管理器检查更新');
        if (updateServer.isAdmin && updateServer.capabilities?.canPair !== true) {
            return t(updateServer.capabilities?.canPairReason || '当前部署无法准备前后端更新');
        }
        return primary?.note ? t(primary.note) : '';
    });
    installPairButton.hidden = !canInstall || reviewing || Boolean(operation);
    installPairButton.disabled = unavailable;
    i18n.bindText(installPairButton, () => t(returning ? '返回正式版' : '更新前后端'));
    const confirmation = slot.querySelector('.ts-pair-confirm');
    confirmation.hidden = !reviewing || Boolean(operation);
    i18n.bindText(confirmation.querySelector('.ts-note'), () => [
        t('前端和服务端将一起准备并在下次重启时安装。这会影响此酒馆部署。'),
        zip ? t('暂存时核对宿主和运行环境的兼容性。') : '',
    ].filter(Boolean).join(' '));
    preparePairButton.disabled = slot.querySelector('.ts-pair-dismiss').disabled = unavailable;
    slot.querySelector('.ts-pair-restart').hidden = !staged;

    const status = slot.querySelector('.ts-pair-status');
    const secondary = feedback && !primary && (staged ? operation : feedback);
    status.hidden = !secondary;
    status.dataset.statusTone = secondary?.tone || '';
    i18n.bindText(status, () => secondary ? [t(secondary.title), secondary === operation ? '' : t(secondary.note || '')].filter(Boolean).join(' · ') : '');
    renderPairTargetAnnouncement = staged && secondary ? undefined : () => releaseVisible
        ? [renderTargetTitle(), renderTargetChannel(), release.version].join(' · ')
        : renderTargetTitle();
    syncPairTargetAnnouncement();
    cancelPairButton.hidden = !staged || !updateServer.isAdmin;
    cancelPairButton.disabled = unavailable;
}
function syncUpdateSummary() {
    const frontendState = frontendDownloaded ? 'downloaded' : frontendUpdateState;
    const value = updateServer?.server;
    const serverState = !server ? 'offline' : value?.requiresRestart || value?.state === 'staged' ? 'staged'
        : serverUpdateFailed || value?.state === 'failed' ? 'failed' : value?.updateAvailable ? 'available' : value?.checkedAt ? 'current' : 'unchecked';
    const states = { unchecked:['尚未检查远端','off'], offline:['未连接','off'], downloaded:['待刷新','warning'], staged:['待重启','warning'], failed:['失败','error'], available:['有更新','warning'], current:['已是最新','running'] };
    for (const [component,state] of [['frontend',frontendState],['server',serverState]]) {
        const node = panel.querySelector(`.ts-maintenance-${component}-state`);
        const [label,tone] = states[state]; node.dataset.tone = tone; i18n.bindText(node,()=>t(label));
    }
    const frontendReason = !server ? '未连接服务器插件，请通过酒馆扩展管理器更新前端。'
        : !updateTarget ? '无法确认前端安装目录，请通过酒馆扩展管理器检查更新'
        : updateServer?.capabilities?.frontend?.canUpdate === false ? updateServer.capabilities.frontend.reason || '前端更新当前不可用，请检查服务器运行环境' : '';
    const serverReason = !server ? '未连接' : updateServer && !updateServer.capabilities?.canStage
        ? updateServer.capabilities?.reason || '服务端更新需要管理员和可用的更新适配' : '';
    for (const [component,reason] of [['frontend',frontendReason],['server',serverReason]]) {
        const node = panel.querySelector(`.ts-${component}-update-reason`);
        node.hidden = !reason; i18n.bindText(node,()=>t(reason));
    }
}
function syncUpdateButtons() {
    const unavailable = saving || updateBusy || !server;
    const paired = updateServer?.paired;
    const frontend = updateServer?.capabilities?.frontend;
    const canCheckFrontend = Boolean(updateTarget) && frontend?.canCheck !== false;
    const canCheckServer = !updateServer || updateServer.capabilities?.canCheck === true;
    panel.querySelector('.ts-updates').toggleAttribute('data-paired', Boolean(paired));
    panel.querySelector('.ts-check-update').disabled = unavailable || (paired ? !pairCheckAllowed() : !canCheckFrontend && !canCheckServer);
    panel.querySelector('.ts-install-update').disabled = Boolean(paired) || unavailable || !canCheckFrontend || frontend?.canUpdate === false;
    panel.querySelector('.ts-stage-update').disabled = Boolean(paired) || unavailable || Boolean(updateServer && !updateServer.capabilities?.canStage);
    for (const node of panel.querySelectorAll('.ts-update-operation,.ts-update-status')) node.hidden = Boolean(paired);
    checkToggle.disabled = pairedPolicyLocked();
    if (!canSchedulePair()) checkToggle.checked = autoToggle.checked = false;
    i18n.bindText(panel.querySelector('.ts-update-policy-note'), () => t(canSchedulePair()
        ? '不会自动刷新页面或重启酒馆；关闭检测时也会关闭自动下载。' : 'ZIP 安装只支持手动检查和更新'));
    autoToggle.disabled = checkToggle.disabled || !checkToggle.checked || Boolean(paired && (paired.channel === 'preview' || selectedChannel() === 'preview'));
    i18n.bindText(panel.querySelector('.ts-update-auto-label'), () => t(paired ? '自动下载正式版' : '自动下载更新'));
    syncUpdateSummary();
    syncPairedUpdates(unavailable);
    syncReleaseNotes();
}
checkToggle.checked = savedUpdatePolicy.checkEnabled;
autoToggle.checked = savedUpdatePolicy.autoUpdate;
syncUpdateButtons();
function selectedUpdatePolicy() { return { checkEnabled: checkToggle.checked, autoUpdate: checkToggle.checked && autoToggle.checked }; }
function updateClient() { return createUpdateClient({ target: updateTarget, fetchImpl: (...args) => fetch(...args), getHeaders: () => context.getRequestHeaders(), getFrontendCapabilities: () => updateServer?.capabilities?.frontend, signal: runtime.configurationSignal }); }
function runningReleaseVersion() {
    const version = updateServer?.server?.currentVersion;
    return version && version === frontendVersion && version === connection.snapshot().version ? version : null;
}
function runningRelease() {
    const version = runningReleaseVersion();
    if (!version) return null;
    const gitCommit = updateServer.server.currentCommit;
    const installed = gitCommit ? { tag: `v${version}`, commit: gitCommit } : runningZipIdentity;
    if (!installed || (!gitCommit && installed.version !== version)) return null;
    const active = updateServer.paired?.release;
    return active?.tag === installed.tag && active.commit === installed.commit ? active : installed;
}
function releaseNotesSelection(button) {
    const { role, channel, release } = button.dataset.releaseNotes === 'running'
        ? { role: 'running', release: runningRelease() }
        : targetReleaseNotes ?? { role: 'target' };
    return { release, role, key: JSON.stringify([role, channel, release?.tag, release?.id, release?.commit]) };
}
function syncReleaseNotes() {
    panel.querySelector('[data-release-notes="running"]').disabled =
        checkingRunningZip || Boolean(server && maintenanceStatusRead && !runningRelease());
    if (openReleaseNotes && openReleaseNotes.key !== releaseNotesSelection(openReleaseNotes.button).key) closeReleaseNotes();
}
function releaseNoteFeedback(view, message) {
    view.status.hidden = !message;
    i18n.bindText(view.status, () => t(message));
}
function closeReleaseNotes() {
    if (!openReleaseNotes) return;
    const view = openReleaseNotes;
    openReleaseNotes = undefined;
    view.controller.abort();
    view.button.setAttribute('aria-expanded', 'false');
    view.region.hidden = true;
    view.markdown.replaceChildren();
    releaseNoteFeedback(view, '');
}
function releaseNotesOffline() {
    return !server || connection.snapshot().state === 'offline' || navigator.onLine === false;
}
async function toggleReleaseNotes(button) {
    const togglingClosed = openReleaseNotes?.button === button;
    closeReleaseNotes();
    if (togglingClosed) return;
    const { release, role, key } = releaseNotesSelection(button);
    const region = panel.querySelector(`#${button.getAttribute('aria-controls')}`);
    const controller = new AbortController();
    const view = { button, key, region, controller, status: region.querySelector('.ts-release-note-feedback'), markdown: region.querySelector('.ts-release-note-markdown') };
    openReleaseNotes = view;
    button.setAttribute('aria-expanded', 'true');
    region.hidden = false;
    if (!canReadMaintenance()) return releaseNoteFeedback(view, configurationScopeChangedMessage);
    if (releaseNotesOffline()) return releaseNoteFeedback(view, '当前离线，无法读取更新说明。');
    if (!release?.tag || !release?.commit) return releaseNoteFeedback(view, '无法确认此版本的官方发布。');

    releaseNoteFeedback(view, '正在读取更新说明…');
    try {
        const { body } = await updateClient().releaseNotes({ ...release, role }, controller.signal);
        if (openReleaseNotes !== view) return;
        if (body === null) return releaseNoteFeedback(view, '暂无更新说明。');
        if (typeof body !== 'string') throw new Error('Invalid release notes');
        const [{ renderReleaseNotes }, libraries] = await Promise.all([import('./release-notes-markdown.js'), import('/lib.js')]);
        if (openReleaseNotes !== view) return;
        view.markdown.replaceChildren(renderReleaseNotes(body, release.tag, libraries));
        releaseNoteFeedback(view, '');
    } catch (error) {
        if (openReleaseNotes !== view) return;
        releaseNoteFeedback(view, error.code === 'UPDATE_RELEASE_CHANGED' || error.status === 400 ? '无法确认此版本的官方发布。'
            : releaseNotesOffline() ? '当前离线，无法读取更新说明。' : '无法读取更新说明，请重试。');
    }
}
for (const button of panel.querySelectorAll('.ts-release-notes-toggle')) {
    button.addEventListener('click', () => void toggleReleaseNotes(button), { signal: managementLifetime.signal });
    button.addEventListener('keydown', event => {
        if (event.key === 'Escape' && openReleaseNotes?.button === button) closeReleaseNotes();
    }, { signal: managementLifetime.signal });
}
managementLifetime.signal.addEventListener('abort', closeReleaseNotes, { once: true });

function updateMessage(message, error = false, tone = 'running') {
    i18n.bindText(panel.querySelector('.ts-update-status'), () => typeof message === 'function' ? message() : t(message));
    panel.querySelector('.ts-update-status').dataset.tone = error ? 'error' : tone;
    if (error) globalThis.toastr.error(panel.querySelector('.ts-update-status').textContent, t('TavernSprint 更新'), { escapeHtml: true });
}
for (const toggle of [checkToggle, autoToggle]) toggle.addEventListener('change', event => {
    if (event.currentTarget.disabled) return;
    if (!checkToggle.checked) autoToggle.checked = false;
    updatePolicyDirty = true;
    syncUpdateButtons();
    updateSaveVisibility();
    setPageFeedback('ts-tab-maintenance', () => t('更新选项尚未保存。'), 'warning');
});
async function readUpdateStatus(applyWhileSaving = false) {
    if (!server) return null;
    try {
        const status = await updateClient().serverStatus();
        if (!status?.server || !status?.policy) throw new Error(t('服务器更新接口不可用，请先按安装说明升级服务器插件'));
        const previous = updateServer?.paired;
        if (previous?.channel !== status.paired?.channel || previous?.release?.commit !== status.paired?.release?.commit
            || previous?.pending?.commit !== status.paired?.pending?.commit || previous?.state !== status.paired?.state) {
            requestedChannel = checkedPair = reviewedPair = pairFeedback = undefined;
        }
        updateServer = status;
        serverUpdateFailed = false;
    } catch (error) { serverUpdateFailed = true; throw error; }
    if (updateServer.isAdmin && !updatePolicyDirty && !updatePolicyInitialized && (!saving || applyWhileSaving)) {
        updatePolicyInitialized = true;
        savedUpdatePolicy = { ...updateServer.policy };
        checkToggle.checked = savedUpdatePolicy.checkEnabled;
        autoToggle.checked = savedUpdatePolicy.autoUpdate;
    } else if (updateServer.paired && !updateServer.isAdmin) {
        checkToggle.checked = updateServer.policy.checkEnabled;
        autoToggle.checked = updateServer.policy.autoUpdate;
    }
    syncUpdateButtons();
    return updateServer;
}
function serverUpdateMessage(status) {
    if (!status) return t('未连接服务器插件，请通过酒馆扩展管理器更新前端。');
    const value = status.server;
    if (status.capabilities?.frontend?.canCheck === false) {
        const reason = t(status.capabilities.frontend.reason) || t('前端更新当前不可用，请检查服务器运行环境');
        return value.requiresRestart ? t`${reason}；服务端更新仍已暂存，修复环境后再重启安装。` : reason;
    }
    if (value.requiresRestart || value.state === 'staged') return t('服务端更新已准备；请在原终端或托管面板重启酒馆，完成安装后再刷新本页。');
    if (value.message) return t(value.message);
    return value.updateAvailable ? t('服务器有更新可准备。') : t`服务器 ${value.currentVersion || server.version}，${value.checkedAt ? t('已完成检查') : t('尚未检查远端')}。`;
}
async function updateAction(action, component) {
    if (updateBusy || saving) return;
    updateBusy = true;
    syncUpdateButtons();
    if (updateServer?.paired && activeTab === 'ts-tab-maintenance') updateSaveVisibility();
    try { await action(); }
    catch (error) {
        debugLog.record('update-action',error);
        if (component === 'frontend') frontendUpdateState = 'failed';
        if (component === 'server') serverUpdateFailed = true;
        const unavailable = ['GIT_UNAVAILABLE', 'NPM_UNAVAILABLE', 'FRONTEND_UPDATE_UNAVAILABLE'].includes(error.code);
        if (unavailable && server) { try { await readUpdateStatus(); } catch {} }
        if (updateServer?.paired) {
            if (error.name !== 'AbortError') pairFeedback = { tone: 'error', title: '更新操作未完成', note: error.message };
        } else updateMessage(error.message, error.name !== 'AbortError' && !unavailable);
    }
    finally {
        updateBusy = false;
        void finishMaintenanceStatus();
        syncUpdateButtons();
        if (updateServer?.paired && activeTab === 'ts-tab-maintenance') updateSaveVisibility();
    }
}
function canReadMaintenance() {
    return !maintenanceScopeChanged && !managementLifetime.signal.aborted && !runtime.configurationSignal.aborted;
}
async function loadUpdateStatus() {
    if (!canReadMaintenance() || (updateServer && !updateServer.paired)) return;
    if (updateBusy || saving) {
        maintenanceStatusRead ??= 'deferred';
        syncReleaseNotes();
        return;
    }
    maintenanceStatusRead = 'reading';
    await updateAction(async()=>{ const status = await readUpdateStatus(); if (!status?.paired) updateMessage(()=>serverUpdateMessage(status)); });
}
async function finishMaintenanceStatus() {
    // Reuse a status produced by the work that deferred this explicit Maintenance entry.
    if (!maintenanceStatusRead || updateBusy || saving) return;
    const deferred = maintenanceStatusRead === 'deferred';
    maintenanceStatusRead = null;
    if (!canReadMaintenance()) return;
    if (deferred && !updateServer) return loadUpdateStatus();
    const version = runningReleaseVersion();
    if (runningZipIdentity !== undefined || !version || !updateTarget || !updateServer.paired
        || updateServer.server.currentCommit || canSchedulePair() || releaseNotesOffline()) return;

    runningZipIdentity = null; // At most one explicit ZIP identification per page.
    checkingRunningZip = true;
    syncReleaseNotes();
    try {
        runningZipIdentity = await updateClient().runningZipIdentity(version, managementLifetime.signal);
    } catch { /* An unconfirmed identity is reported only if the running notes are opened. */ }
    finally {
        checkingRunningZip = false;
        if (!managementLifetime.signal.aborted) syncReleaseNotes();
    }
}
async function checkSelectedPair() {
    if (!pairCheckAllowed()) return;
    checkedPair = null;
    reviewedPair = undefined;
    pairFeedback = { tone: 'processing', title: '正在检查更新…' };
    syncUpdateButtons();
    const checked = await updateClient().checkPair(selectedChannel());
    if (updateServer.isAdmin && checked.current && checked.candidate?.channel !== updateServer.paired.channel) {
        await readUpdateStatus();
    }
    checkedPair = checked;
    pairFeedback = undefined;
}
channelChoices.addEventListener('change', event => {
    if (!updateServer?.paired) return;
    if (channelChoices.disabled) { showUpdateChannel(selectedChannel()); return; }
    requestedChannel = event.target.value;
    void updateAction(checkSelectedPair).then(() => {
        if (document.activeElement === document.body && !channelChoices.disabled) {
            channelInputs.find(input => input.checked)?.focus();
        }
    });
});
installPairButton.addEventListener('click', () => {
    if (updateBusy || saving) return;
    const candidate = installablePair();
    if (!candidate) return;
    reviewedPair = candidate;
    pairFeedback = undefined;
    syncUpdateButtons();
    preparePairButton.focus();
});
pairPanel.querySelector('.ts-pair-dismiss').addEventListener('click', () => {
    reviewedPair = undefined;
    syncUpdateButtons();
    installPairButton.focus();
});
preparePairButton.addEventListener('click', () => {
    if (!reviewedPair || !installablePair()) return;
    void updateAction(async () => {
        const release = reviewedPair;
        pairFeedback = { tone: 'processing', title: '正在准备前后端更新…' };
        syncUpdateButtons();
        reviewedPair = undefined;
        checkedPair = null;
        try { updateServer = await updateClient().preparePair(release); }
        catch (error) {
            // A disconnected response does not mean the server failed to stage it.
            if (error.name !== 'AbortError') await readUpdateStatus().catch(() => {});
            throw error;
        }
        requestedChannel = pairFeedback = undefined;
    }).then(() => (cancelPairButton.hidden ? panel.querySelector('.ts-check-update') : cancelPairButton).focus());
});
cancelPairButton.addEventListener('click', () => {
    if (updateServer?.paired?.state !== 'staged' || !updateServer.isAdmin) return;
    void updateAction(async () => {
        pairFeedback = { tone: 'processing', title: '正在取消暂存…' };
        syncUpdateButtons();
        updateServer = await updateClient().cancelPair();
        requestedChannel = reviewedPair = undefined;
        checkedPair = null;
        pairFeedback = { tone: 'running', title: '已取消暂存', note: '前端和服务端继续运行原版本。' };
    }).then(() => (channelChoices.disabled ? cancelPairButton : channelInputs.find(input => input.checked))?.focus());
});
panel.querySelector('.ts-check-update').addEventListener('click', () => void updateAction(async () => {
    const state = !updateServer || updateServer.paired ? await readUpdateStatus() : updateServer;
    if (state?.paired) { await checkSelectedPair(); return; }
    updateMessage(() => t('正在检查更新…'), false, 'processing');
    const frontend = state?.capabilities?.frontend;
    const results = await Promise.allSettled([
        frontend?.canCheck === false || !updateTarget
            ? Promise.resolve({ unavailable: true, reason: frontend?.reason || '无法确认前端安装目录，请通过酒馆扩展管理器检查更新' })
            : updateClient().checkFrontend(),
        (async () => {
            if (state?.capabilities?.canCheck) updateServer = await updateClient().checkServer();
            return updateServer;
        })(),
    ]);
    const unavailable = results.some(result => result.status === 'rejected' && ['GIT_UNAVAILABLE', 'NPM_UNAVAILABLE', 'FRONTEND_UPDATE_UNAVAILABLE'].includes(result.reason.code));
    const frontendResult = results[0];
    frontendUpdateState = frontendResult.status === 'rejected' ? 'failed' : frontendResult.value.unavailable ? 'unchecked' : frontendResult.value.isUpToDate ? 'current' : 'available';
    serverUpdateFailed = results[1].status === 'rejected';
    if (unavailable) await readUpdateStatus();
    const messages = () => results.map((result, index) => result.status === 'rejected'
        ? t`${index === 0 ? t('前端') : t('服务器')}：${t(result.reason.message)}`
        : index === 0 ? result.value.unavailable ? t`前端：${t(result.value.reason)}` : t`前端 ${result.value.currentCommitHash.slice(0, 7)}：${result.value.isUpToDate ? t('已是最新') : t('有更新')}` : serverUpdateMessage(result.value));
    updateMessage(() => messages().join('; '), !unavailable && results.some(result => result.status === 'rejected'));
}));
panel.querySelector('.ts-install-update').addEventListener('click', () => void updateAction(async () => {
    if (!updateServer) await readUpdateStatus();
    if (updateServer?.paired) return;
    updateMessage(() => t('正在更新前端…'), false, 'processing');
    const result = await updateClient().updateFrontend();
    frontendDownloaded ||= result.updated === true;
    frontendUpdateState = result.isUpToDate ? 'current' : 'available';
    const message = () => result.updated ? t`前端 ${result.currentCommitHash.slice(0, 7)} 已下载。${updateServer?.server?.requiresRestart ? serverUpdateMessage(updateServer) : t('保存当前工作后刷新生效。')}` : t('前端已是最新版本。');
    updateMessage(message);
    globalThis.toastr.success(message(), t('TavernSprint 更新'), { escapeHtml: true });
}, 'frontend'));
panel.querySelector('.ts-stage-update').addEventListener('click', () => void updateAction(async () => {
    const state = await readUpdateStatus();
    if (state?.paired) return;
    if (!state?.isAdmin || !state.capabilities?.canStage) throw new Error(state?.capabilities?.reason || t('服务端更新需要管理员和可用的更新适配'), false, 'processing');
    updateMessage(() => t('正在准备服务端更新…'), false, 'processing');
    updateServer = await updateClient().stageServer();
    serverUpdateFailed = false;
    const message = () => serverUpdateMessage(updateServer);
    updateMessage(message);
    globalThis.toastr.success(message(), t('TavernSprint 更新'), { escapeHtml: true });
}, 'server'));

// Update checks run after application readiness, never on the module startup path.
let idleUpdate;
const scheduleUpdates = () => {
    const run = () => {
        if (runtime.configurationSignal.aborted) return;
        void updateAction(async () => {
            // The server schedules its own policy. Reading status does not contact GitHub.
            if (server) {
                try { await readUpdateStatus(); } catch (error) { updateMessage(() => t('自动更新不可用，请先按安装说明升级服务器插件。')); return; }
            }
            if (updateServer?.paired) {
                // The server owns stable auto-download. A browser never stages a background update.
                if (canSchedulePair() && updateServer.policy.checkEnabled && updateServer.paired.state === 'idle'
                    && updateServer.paired.channel === 'stable' && selectedChannel() === 'stable' && !visiblePairCheck()) await checkSelectedPair();
                return;
            }
            if (updateServer?.capabilities?.frontend?.canCheck === false) { updateMessage(() => serverUpdateMessage(updateServer)); return; }
            const result = await updateClient().automatic(savedUpdatePolicy, () => savedUpdatePolicy.checkEnabled && savedUpdatePolicy.autoUpdate);
            if (result && !result.unavailable) {
                frontendDownloaded ||= result.installed === true;
                frontendUpdateState = result.isUpToDate ? 'current' : 'available';
            }
            if (result?.unavailable) updateMessage(result.reason);
            else if (result?.installed) {
                updateMessage(() => t('前端更新已下载，保存当前工作后刷新生效。'));
                globalThis.toastr.success(t('前端更新已下载，刷新后生效。'), 'TavernSprint', { escapeHtml: true });
            } else if (result && !result.isUpToDate) updateMessage(() => t('发现前端更新，可点击“更新前端”。'));
            else if (updateServer) updateMessage(() => serverUpdateMessage(updateServer));
        }, 'frontend');
    };
    void (async () => {
        if (!server || !updateTarget) return;
        const ready = await waitForUpdateReadiness({ globals: globalThis, registry, signal: runtime.configurationSignal });
        if (!ready) { updateMessage(() => t('自动检查已暂缓：快速回复尚未确认完整就绪，可手动检查更新。')); return; }
        idleUpdate = typeof globalThis.requestIdleCallback === 'function' ? globalThis.requestIdleCallback(run, { timeout: 10000 }) : globalThis.setTimeout(run, 0);
    })().catch(error => { if (error.name !== 'AbortError') updateMessage(error.message); });
};
if (context.eventTypes?.APP_READY) context.eventSource?.once?.(context.eventTypes.APP_READY, () => {
    // The host replays APP_READY for late listeners. Keep this background fill out
    // of its awaited event handlers and behind all critical preload downloads.
    if (bootEffectiveProviders.assetCache === 'tavern' && bootCore.length) {
        globalThis.__tavernSprintCoreCacheWarmup = (async () => {
            await globalThis.__tavernSprintEarly;
            if (!globalThis.__tavernSprintConsentAccepted) return;
            await globalThis.__tavernSprintAssetCache?.prepare({ core: bootCore, providers: bootEffectiveProviders });
        })().catch(error => console.warn('[TavernSprint] Core cache preparation failed', error));
    }
    capabilities.mvuPreload = readCapabilities(true).mvuPreload;
    const select = panel.querySelector('select[data-feature="mvuPreload"]');
    const wasDisabled = select.disabled;
    select.querySelector('option[value="tavern"]').disabled = !capabilities.mvuPreload.supported;
    select.disabled = !capabilities.mvuPreload.supported;
    if (wasDisabled && !select.disabled) select.value = providers.mvuPreload;
    i18n.bindText(select.parentElement.querySelector('.ts-feature-help'), () => t(capabilities.mvuPreload.supported
        ? FEATURES.mvuPreload.description : capabilities.mvuPreload.reason));
    updateStatuses();
    scheduleUpdates();
});
globalThis.addEventListener('pagehide', () => {
    managementLifetime.abort(); cachePanel?.close(); cdnPanel?.close(); cacheManager?.dispose();
    connection.dispose();
    globalThis.removeEventListener('tavern-sprint:asset-cache-status', cacheStatusChanged);
    globalThis.removeEventListener('tavern-sprint:runtime-status', updateStatuses);
    globalThis.removeEventListener('tavern-sprint:mvu-status', updateStatuses);
    diagnostics.dispose(); debugLog.dispose(); themeController.dispose(); layoutController.dispose(); chatProgressController.dispose(); performanceNavigation?.dispose(); cacheNavigation?.dispose();
    if (typeof globalThis.cancelIdleCallback === 'function') globalThis.cancelIdleCallback(idleUpdate);
    else globalThis.clearTimeout(idleUpdate);
}, { once: true });

const languageSelect = panel.querySelector('#ts-language');
const automatic = document.createElement('option'); automatic.value = 'auto';
i18n.bindText(automatic, () => t('自动（跟随酒馆 / 浏览器）')); languageSelect.append(automatic);
for (const [code, label] of Object.entries(LANGUAGES)) {
    const option = document.createElement('option'); option.value = code; option.textContent = label; option.lang = code; option.dir = 'auto'; languageSelect.append(option);
}
function syncLanguage() {
    panel.lang = i18n.locale; panel.dir = i18n.direction;
    languageSelect.value = i18n.preference;
    panel.querySelector('.ts-tabs [aria-selected="true"]')?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    updateStatuses();
    syncPairTargetAnnouncement();
}
const unsubscribeLanguage = i18n.subscribe(syncLanguage);
syncLanguage();
void languageInitialization.then(async result => {
    if (!result.error) return;
    console.warn('[TavernSprint] Language pack unavailable', result.error);
    try { await i18n.setLanguage('en'); } catch { /* Keep source text usable offline. */ }
    i18n.bindText(panel.querySelector('.ts-language-help'), () => t('语言包加载失败，请重试。'));
});
languageSelect.addEventListener('change', async () => {
    const previous = i18n.preference;
    try {
        const result = await i18n.setLanguage(languageSelect.value, { persist: true });
        if (result.applied) i18n.bindText(panel.querySelector('.ts-language-help'), () => t(result.saved
            ? '语言选择立即生效，仅影响此浏览器中的 TavernSprint。'
            : '语言设置未能保存；当前页面已应用，刷新后将恢复原设置。'));
    } catch {
        languageSelect.value = previous;
        i18n.bindText(panel.querySelector('.ts-language-help'), () => t('语言包加载失败，请重试。'));
    }
});
const hostLanguageChanged = event => {
    if (i18n.preference !== 'auto' || (event.type === 'storage' && event.key !== 'language')) return;
    void i18n.setLanguage('auto').catch(() => {
        i18n.bindText(panel.querySelector('.ts-language-help'), () => t('语言包加载失败，请重试。'));
    });
};
globalThis.addEventListener('languagechange', hostLanguageChanged);
globalThis.addEventListener('storage', hostLanguageChanged);
globalThis.addEventListener('pagehide', () => {
    unsubscribeLanguage();
    globalThis.removeEventListener('languagechange', hostLanguageChanged);
    globalThis.removeEventListener('storage', hostLanguageChanged);
}, { once: true });
