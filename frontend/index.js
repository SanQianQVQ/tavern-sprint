import { applyStartupOwnership, reconcileCharacterOwnership, reconcileSettingsOwnership, settingsOwnershipTarget } from './startup.js';
import { FEATURES, defaultProviders } from '../shared/features.js';
import { normalizeProviders, providerOptions, featureStatus } from './config.js';
import { detectCapabilities, installRuntime } from './runtime.js';

import { createUpdateClient, extensionUpdateTarget, waitForUpdateReadiness } from './updates.js';

const context = SillyTavern.getContext();
const registry = await import('/scripts/extensions.js');
const key = 'tavernSprint';
const api = '/api/plugins/tavern-sprint';
let server = null;
let providers = { ...defaultProviders(), ...context.extensionSettings[key]?.providers };
try {
    let config = await globalThis.__tavernSprintPlan?.catch(() => null);
    if (!config) {
        const response = await fetch(`${api}/config`, { cache: 'no-store' });
        if (response.ok) config = await response.json();
    }
    if (config) { server = config; providers = config.providers; }
} catch (error) { console.warn('[TavernSprint]', error); }
function readCapabilities(activationSettled = false) {
    const result = detectCapabilities(document, globalThis, registry, { activationSettled });
    for (const [name, feature] of Object.entries(FEATURES)) {
        if (feature.server) result[name] = server?.capabilities[name] || { supported: false, reason: '需要安装并启用 TavernSprint 服务器插件' };
    }
    return applyStartupOwnership(result, globalThis);
}
const bootProviders = { ...providers };
let activationSettled = false;
let saving = false;
let preloadMetrics;
let capabilities = readCapabilities();
let runtime = installRuntime({ providers: normalizeProviders(providers, capabilities), capabilities, registry, configurationWrites: true });
// Diagnostics contain counters only, never chat messages, settings payloads or secrets.
globalThis.tavernSprint = { snapshot: () => runtime.snapshot(), early: () => globalThis.__tavernSprintEarly };
const panel = document.createElement('section');
panel.id = 'tavern-sprint-settings';
panel.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>酒馆性能优化 · TavernSprint</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content ts-content">
    <div class="ts-overview"><p class="ts-status"></p><button type="button" class="menu_button ts-refresh-status" title="读取本页实际运行状态">刷新状态</button></div>
    <p class="ts-restart" hidden></p><div class="ts-features"></div>
    <details class="ts-updates"><summary>版本与更新 <span class="ts-version"></span></summary>
      <p class="ts-update-status" role="status" aria-live="polite">展开后查看两端版本；更新检查不会阻塞酒馆启动。</p>
      <label class="checkbox_label"><input type="checkbox" class="ts-update-check-enabled">自动检测更新</label>
      <label class="checkbox_label"><input type="checkbox" class="ts-update-auto-enabled">自动下载更新</label>
      <p class="ts-note">前端更新下载后需刷新；服务端更新准备完成后，重启酒馆才会安装。不会自动刷新页面或中断聊天。服务器更新由管理员管理。只装前端时请通过酒馆扩展管理器更新。</p>
      <div class="ts-update-actions"><button type="button" class="menu_button ts-check-update">检查更新</button><button type="button" class="menu_button ts-install-update">更新前端</button><button type="button" class="menu_button ts-stage-update">准备服务端更新</button></div>
    </details>
    <div class="ts-actions"><button type="button" class="menu_button ts-save">保存设置</button><button type="button" class="menu_button ts-diagnostics">运行详情</button></div>
    <p class="ts-feedback" role="status" aria-live="polite">保存成功后刷新，应用新的优化方式。</p><pre class="ts-metrics" hidden></pre>
</div></div>`;
panel.querySelector('.ts-status').textContent = server ? '服务器已连接' : '仅前端模式';
panel.querySelector('.ts-status').append(document.createTextNode(' · 不依赖第三方 Early Bridge'));
const restartFeatures = Object.entries(server?.capabilities || {}).filter(([, capability]) => capability.requiresRestart);
if (restartFeatures.length) {
    const notice = panel.querySelector('.ts-restart'); notice.hidden = false;
    notice.textContent = `${restartFeatures.map(([name]) => FEATURES[name]?.label || name).join('、')}需要重启酒馆服务器后启用。请在原启动终端或托管面板重启，再刷新页面。`;
}
function ownersFor(name) {
    return Object.fromEntries(Object.entries(capabilities[name]?.providerAvailability || {}).map(([provider, state]) => [provider, state.available]));
}
const groups = [
    ['内容按需读取', ['characterCatalog', 'presetLazy', 'quickReplyLazy', 'chatIndex', 'worldNames'], true],
    ['启动与请求', ['corePreload', 'extensionPreload', 'startupParallel', 'parallelBackgrounds', 'readCoalescing', 'saveQueue'], false],
    ['界面与内存', ['lazyAvatars', 'chatRendering', 'presetMemoryCleanup'], false],
    ['完整兼容读取', ['settingsStreaming', 'characterStreaming', 'quickReplyRead'], false],
];
function updateStatuses() {
    const observed = readCapabilities(activationSettled);
    const current = runtime.snapshot();
    const resources = globalThis.performance?.getEntriesByType?.('resource') || [];
    for (const select of panel.querySelectorAll('select[data-feature]')) {
        const name = select.dataset.feature;
        const status = featureStatus({ name, draft: select.value, saved: providers[name], boot: bootProviders[name], capability: observed[name], runtime: current, globals: globalThis, resources, preload: preloadMetrics });
        const label = select.parentElement.querySelector('.ts-feature-status');
        label.dataset.state = status.state; label.textContent = status.label;
    }
}
function renderControls() {
    const container = panel.querySelector('.ts-features');
    const expanded = new Set([...container.querySelectorAll('details[open]')].map(group => group.dataset.group));
    const firstRender = !container.childElementCount;
    container.replaceChildren();
    const selected = normalizeProviders(providers, capabilities);
    for (const [title, names, open] of groups) {
        const section = document.createElement('details'); section.className = 'ts-feature-group'; section.dataset.group = title;
        section.open = firstRender ? open : expanded.has(title);
        const summary = document.createElement('summary'); summary.textContent = title; section.append(summary);
        for (const name of names) {
            const feature = FEATURES[name];
            const row = document.createElement('div'); row.className = 'ts-feature';
            const label = document.createElement('label'); label.htmlFor = `ts-${name}`; label.textContent = feature.label.replace('（原生 shallow 契约）', '');
            const state = document.createElement('span'); state.className = 'ts-feature-status';
            const select = document.createElement('select'); select.id = label.htmlFor; select.dataset.feature = name; select.className = 'text_pole';
            const owners = ownersFor(name);
            for (const item of providerOptions(name, capabilities[name], owners)) {
                const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; option.disabled = item.disabled; select.append(option);
            }
            const explicitChoice = [...select.options].some(option => option.value === providers[name] && !option.disabled);
            select.value = explicitChoice ? providers[name] : selected[name];
            select.disabled = [...select.options].filter(option => !option.disabled).length === 1;
            const detail = document.createElement('small'); detail.className = 'ts-feature-help'; detail.id = `ts-help-${name}`;
            select.setAttribute('aria-describedby', detail.id);
            detail.textContent = capabilities[name]?.supported === false ? capabilities[name].reason : feature.description;
            if (['saveQueue', 'settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy'].includes(name) && ownersFor('saveQueue').baibaoku) detail.textContent += ' 与柏宝库共享设置加速开关；切换时会一并处理主题懒加载依赖。';
            row.append(label, select, state, detail); section.append(row);
        }
        container.append(section);
    }
    updateStatuses();
}
panel.addEventListener('change', event => { if (event.target.matches('select[data-feature]')) updateStatuses(); });
panel.querySelector('.ts-refresh-status').addEventListener('click', updateStatuses);
globalThis.__tavernSprintEarly?.then(result => { preloadMetrics = result; updateStatuses(); }).catch(() => {});
renderControls();
// Registry membership alone does not prove an extension actually activated.
// Resolve pending ownership before ST starts loading avatars and characters.
context.eventSource?.once?.(context.eventTypes?.EXTENSION_SETTINGS_LOADED, async () => {
    await runtime.dispose();
    activationSettled = true;
    capabilities = readCapabilities(true);
    runtime = installRuntime({ providers: normalizeProviders(providers, capabilities), capabilities, registry, activationSettled: true, configurationWrites: true });
    renderControls();
});
panel.querySelector('.ts-save').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true; saving = true;
    const feedback = panel.querySelector('.ts-feedback');
    const selected = Object.fromEntries([...panel.querySelectorAll('select')].map(select => [select.dataset.feature, select.value]));
    const signal = runtime.configurationSignal;
    let updatePolicy = selectedUpdatePolicy();
    const updatePolicyChanged = updatePolicyDirty;
    const controls = [...panel.querySelectorAll('select, input, .ts-update-actions button')].map(select => [select, select.disabled]);
    for (const [select] of controls) select.disabled = true;
    feedback.textContent = '正在保存配置和酒馆设置…';
    let remoteWritten = false;
    try {
        signal.throwIfAborted();
        settingsOwnershipTarget(selected);
        const native = await import('/script.js');
        signal.throwIfAborted();
        if (typeof native.tavernSprintSaveSettingsConfirmed !== 'function' && typeof native.saveSettings !== 'function') throw new Error('当前页面缺少酒馆保存确认接口。请先刷新；若仍不可用，请管理员安装最新版服务器插件，在原启动终端或托管面板重启酒馆服务器，再刷新本页。');
        remoteWritten = true;
        await reconcileCharacterOwnership({ providers: selected, capabilities: server?.capabilities }, { headers: context.getRequestHeaders(), signal }, { globals: globalThis, fetchImpl: fetch, force: true });
        signal.throwIfAborted();
        if (server && !updatePolicyInitialized && !updatePolicyDirty) {
            try { await readUpdateStatus(true); updatePolicy = selectedUpdatePolicy(); }
            catch (error) { if (error.status !== 404) throw error; }
            signal.throwIfAborted();
        }
        await reconcileSettingsOwnership(selected, { headers: context.getRequestHeaders(), signal }, { globals: globalThis, fetchImpl: fetch });
        signal.throwIfAborted();
        if (server) {
            const response = await fetch(`${api}/config`, { method: 'POST', headers: context.getRequestHeaders(), body: JSON.stringify({ providers: selected }), signal });
            signal.throwIfAborted();
            if (!response.ok) throw new Error(`TavernSprint 配置保存失败 (${response.status})`);
            remoteWritten = true;
            const result = await response.json();
            signal.throwIfAborted();
            if (Object.keys(FEATURES).some(name => result?.providers?.[name] !== selected[name])) throw new Error('服务器未确认全部所选提供者；请检查功能兼容状态后重试');
            server = result;
        }
        signal.throwIfAborted();
        for (const [feature, flag] of [['lazyAvatars', 'characterListAvatarLazyLoadEnabled'], ['chatRendering', 'longChatDomRenderOptimizationEnabled']]) {
            if (ownersFor(feature).baibaixiang && selected[feature] !== 'native') {
                const toolkit = context.extensionSettings.baiBaiToolkit ||= {};
                toolkit[flag] = selected[feature] === 'baibaixiang';
            }
        }
        if (server && updatePolicyDirty && !updateServer) {
            try { await readUpdateStatus(); } catch (error) { if (error.status !== 404) throw error; }
            signal.throwIfAborted();
        }
        if (updateServer?.isAdmin && updatePolicyDirty) {
            updateServer = await updateClient().savePolicy(updatePolicy);
            signal.throwIfAborted();
            if (updateServer.policy?.checkEnabled !== updatePolicy.checkEnabled || updateServer.policy?.autoUpdate !== updatePolicy.autoUpdate) throw new Error('服务器未确认更新策略');
        }
        const saveRequestId = Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('');
        context.extensionSettings[key] = { ...context.extensionSettings[key], providers: selected, updates: updatePolicy, saveRequestId };
        if (typeof native.tavernSprintSaveSettingsConfirmed === 'function') await native.tavernSprintSaveSettingsConfirmed(signal);
        else await runtime.confirmSettingsSave(saveRequestId, () => native.saveSettings(), signal);
        signal.throwIfAborted();
        providers = { ...selected };
        savedUpdatePolicy = updatePolicy;
        if (updatePolicyChanged) updatePolicyInitialized = true;
        updatePolicyDirty = false;
        updateStatuses();
        feedback.textContent = Object.values(server?.capabilities || {}).some(capability => capability.requiresRestart)
            ? '配置已保存。刷新页面后应用已可用的选项；标记为需要重启的功能仍需管理员重启酒馆服务器后启用。'
            : '配置已保存。刷新页面后启用新的接管方式，无需重启酒馆服务器。';
        globalThis.toastr.success(feedback.textContent, 'TavernSprint');
    } catch (error) {
        feedback.textContent = `保存未完成：${error.message}${remoteWritten && error.name !== 'AbortError' ? '。部分服务器配置可能已保存，请在刷新前重试。' : ''}`;
        globalThis.toastr.error(feedback.textContent, 'TavernSprint');
    } finally {
        for (const [select, disabled] of controls) select.disabled = disabled;
        saving = false; button.disabled = false;
        syncUpdateButtons();
        panel.querySelector('.ts-update-auto-enabled').disabled = !panel.querySelector('.ts-update-check-enabled').checked;
    }
});
panel.querySelector('.ts-diagnostics').addEventListener('click', async () => {
    const output = panel.querySelector('.ts-metrics'); output.hidden = !output.hidden;
    if (!output.hidden) output.textContent = JSON.stringify({ runtime: runtime.snapshot(), preload: await globalThis.__tavernSprintEarly }, null, 2);
});
(document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings')).append(panel);

const updateTarget = extensionUpdateTarget(import.meta.url, registry);
const frontendVersion = updateTarget ? registry.getExtensionManifest?.(`third-party/${updateTarget.extensionName}`)?.version : null;
panel.querySelector('.ts-version').textContent = `前端 ${frontendVersion || '未知'} / 服务器 ${server?.version || '未连接'}`;
let savedUpdatePolicy = { checkEnabled: true, autoUpdate: false, ...context.extensionSettings[key]?.updates };
if (!savedUpdatePolicy.checkEnabled) savedUpdatePolicy.autoUpdate = false;
let updatePolicyDirty = false;
let updatePolicyInitialized = false;
let updateServer = null;
let updateBusy = false;
function syncUpdateButtons() {
    const unavailable = saving || updateBusy || !server;
    const frontend = updateServer?.capabilities?.frontend;
    const canCheckFrontend = Boolean(updateTarget) && frontend?.canCheck !== false;
    const canCheckServer = !updateServer || updateServer.capabilities?.canCheck === true;
    panel.querySelector('.ts-check-update').disabled = unavailable || (!canCheckFrontend && !canCheckServer);
    panel.querySelector('.ts-install-update').disabled = unavailable || !canCheckFrontend || frontend?.canUpdate === false;
    panel.querySelector('.ts-stage-update').disabled = unavailable || Boolean(updateServer && !updateServer.capabilities?.canStage);
}
syncUpdateButtons();
const checkToggle = panel.querySelector('.ts-update-check-enabled');
const autoToggle = panel.querySelector('.ts-update-auto-enabled');
checkToggle.checked = savedUpdatePolicy.checkEnabled;
autoToggle.checked = savedUpdatePolicy.autoUpdate;
autoToggle.disabled = !checkToggle.checked;
function selectedUpdatePolicy() { return { checkEnabled: checkToggle.checked, autoUpdate: checkToggle.checked && autoToggle.checked }; }
function updateClient() { return createUpdateClient({ target: updateTarget, fetchImpl: (...args) => fetch(...args), getHeaders: () => context.getRequestHeaders(), getFrontendCapabilities: () => updateServer?.capabilities?.frontend, signal: runtime.configurationSignal }); }
function updateMessage(message, error = false) {
    panel.querySelector('.ts-update-status').textContent = message;
    if (error) globalThis.toastr.error(message, 'TavernSprint 更新', { escapeHtml: true });
}
for (const toggle of [checkToggle, autoToggle]) toggle.addEventListener('change', () => {
    if (!checkToggle.checked) autoToggle.checked = false;
    autoToggle.disabled = !checkToggle.checked;
    updatePolicyDirty = true;
    panel.querySelector('.ts-feedback').textContent = '更新选项尚未保存。';
});
async function readUpdateStatus(applyWhileSaving = false) {
    if (!server) return null;
    updateServer = await updateClient().serverStatus();
    if (!updateServer?.server || !updateServer?.policy) throw new Error('服务器更新接口不可用，请先按安装说明升级服务器插件');
    if (updateServer.isAdmin && !updatePolicyDirty && !updatePolicyInitialized && (!saving || applyWhileSaving)) {
        updatePolicyInitialized = true;
        savedUpdatePolicy = { ...updateServer.policy };
        checkToggle.checked = savedUpdatePolicy.checkEnabled;
        autoToggle.checked = savedUpdatePolicy.autoUpdate;
        autoToggle.disabled = !checkToggle.checked;
    }
    syncUpdateButtons();
    return updateServer;
}
function serverUpdateMessage(status) {
    if (!status) return '未连接服务器插件，请通过酒馆扩展管理器更新前端。';
    const value = status.server;
    if (status.capabilities?.frontend?.canCheck === false) {
        const reason = status.capabilities.frontend.reason || '前端更新当前不可用，请检查服务器运行环境';
        return value.requiresRestart ? `${reason}；服务端更新仍已暂存，修复环境后再重启安装。` : reason;
    }
    if (value.requiresRestart || value.state === 'staged') return '服务端更新已准备；请在原终端或托管面板重启酒馆，完成安装后再刷新本页。';
    if (value.message) return value.message;
    return value.updateAvailable ? '服务器有更新可准备。' : `服务器 ${value.currentVersion || server.version}，${value.checkedAt ? '已完成检查' : '尚未检查远端'}。`;
}
async function updateAction(action) {
    if (updateBusy || saving) return;
    updateBusy = true;
    syncUpdateButtons();
    try { await action(); }
    catch (error) {
        const unavailable = ['GIT_UNAVAILABLE', 'NPM_UNAVAILABLE', 'FRONTEND_UPDATE_UNAVAILABLE'].includes(error.code);
        if (unavailable && server) { try { await readUpdateStatus(); } catch {} }
        updateMessage(error.message, error.name !== 'AbortError' && !unavailable);
    }
    finally { updateBusy = false; syncUpdateButtons(); }
}
panel.querySelector('.ts-updates').addEventListener('toggle', () => {
    if (!panel.querySelector('.ts-updates').open || updateServer || updateBusy) return;
    void updateAction(async () => updateMessage(serverUpdateMessage(await readUpdateStatus())));
});
panel.querySelector('.ts-check-update').addEventListener('click', () => void updateAction(async () => {
    updateMessage('正在检查更新…');
    const state = updateServer || await readUpdateStatus();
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
    if (unavailable) await readUpdateStatus();
    const messages = results.map((result, index) => result.status === 'rejected'
        ? `${index === 0 ? '前端' : '服务器'}：${result.reason.message}`
        : index === 0 ? result.value.unavailable ? `前端：${result.value.reason}` : `前端 ${result.value.currentCommitHash.slice(0, 7)}：${result.value.isUpToDate ? '已是最新' : '有更新'}` : serverUpdateMessage(result.value));
    updateMessage(messages.join('；'), !unavailable && results.some(result => result.status === 'rejected'));
}));
panel.querySelector('.ts-install-update').addEventListener('click', () => void updateAction(async () => {
    if (!updateServer) await readUpdateStatus();
    updateMessage('正在更新前端…');
    const result = await updateClient().updateFrontend();
    const message = result.updated ? `前端 ${result.currentCommitHash.slice(0, 7)} 已下载。${updateServer?.server?.requiresRestart ? serverUpdateMessage(updateServer) : '保存当前工作后刷新生效。'}` : '前端已是最新版本。';
    updateMessage(message);
    globalThis.toastr.success(message, 'TavernSprint 更新', { escapeHtml: true });
}));
panel.querySelector('.ts-stage-update').addEventListener('click', () => void updateAction(async () => {
    const state = await readUpdateStatus();
    if (!state?.isAdmin || !state.capabilities?.canStage) throw new Error(state?.capabilities?.reason || '服务端更新需要管理员和可用的更新适配');
    updateMessage('正在准备服务端更新…');
    updateServer = await updateClient().stageServer();
    const message = serverUpdateMessage(updateServer);
    updateMessage(message);
    globalThis.toastr.success(message, 'TavernSprint 更新', { escapeHtml: true });
}));

// Update checks run after application readiness, never on the module startup path.
let idleUpdate;
const scheduleUpdates = () => {
    const run = () => {
        if (runtime.configurationSignal.aborted) return;
        void updateAction(async () => {
            // The server schedules its own policy. Reading status does not contact GitHub.
            if (server) {
                try { await readUpdateStatus(); } catch (error) { updateMessage('自动更新不可用，请先按安装说明升级服务器插件。'); return; }
            }
            if (updateServer?.capabilities?.frontend?.canCheck === false) { updateMessage(serverUpdateMessage(updateServer)); return; }
            const result = await updateClient().automatic(savedUpdatePolicy, () => savedUpdatePolicy.checkEnabled && savedUpdatePolicy.autoUpdate);
            if (result?.unavailable) updateMessage(result.reason);
            else if (result?.installed) {
                updateMessage('前端更新已下载，保存当前工作后刷新生效。');
                globalThis.toastr.success('前端更新已下载，刷新后生效。', 'TavernSprint', { escapeHtml: true });
            } else if (result && !result.isUpToDate) updateMessage('发现前端更新，可点击“更新前端”。');
            else if (updateServer) updateMessage(serverUpdateMessage(updateServer));
        });
    };
    void (async () => {
        if (!server || !updateTarget) return;
        const ready = await waitForUpdateReadiness({ globals: globalThis, registry, signal: runtime.configurationSignal });
        if (!ready) { updateMessage('自动检查已暂缓：快速回复尚未确认完整就绪，可手动检查更新。'); return; }
        idleUpdate = typeof globalThis.requestIdleCallback === 'function' ? globalThis.requestIdleCallback(run, { timeout: 10000 }) : globalThis.setTimeout(run, 0);
    })().catch(error => { if (error.name !== 'AbortError') updateMessage(error.message); });
};
if (context.eventTypes?.APP_READY) context.eventSource?.once?.(context.eventTypes.APP_READY, scheduleUpdates);
globalThis.addEventListener('pagehide', () => {
    if (typeof globalThis.cancelIdleCallback === 'function') globalThis.cancelIdleCallback(idleUpdate);
    else globalThis.clearTimeout(idleUpdate);
}, { once: true });
