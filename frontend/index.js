import { applyStartupOwnership, reconcileCharacterOwnership, reconcileSettingsOwnership, settingsOwnershipTarget } from './startup.js';
import { FEATURES, defaultProviders } from '../shared/features.js';
import { normalizeProviders, providerOptions } from './config.js';
import { detectCapabilities, installRuntime } from './runtime.js';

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
let capabilities = readCapabilities();
let runtime = installRuntime({ providers: normalizeProviders(providers, capabilities), capabilities, registry, configurationWrites: true });
// Diagnostics contain counters only, never chat messages, settings payloads or secrets.
globalThis.tavernSprint = { snapshot: () => runtime.snapshot(), early: () => globalThis.__tavernSprintEarly };
const panel = document.createElement('section');
panel.id = 'tavern-sprint-settings';
panel.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>酒馆性能优化 · TavernSprint</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><p class="ts-status"></p><div class="ts-features"></div><div class="ts-actions"><button type="button" class="menu_button ts-save">保存并在下次刷新生效</button><button type="button" class="menu_button ts-diagnostics">查看运行统计</button></div><p class="ts-feedback" role="status" aria-live="polite"></p><pre class="ts-metrics" hidden></pre></div></div>`;
panel.querySelector('.ts-status').textContent = server ? `服务器已连接 · SillyTavern ${server.baseline}` : '仅前端模式 · 设置通过酒馆原生保存接口确认';
const restartFeatures = Object.entries(server?.capabilities || {}).filter(([, capability]) => capability.requiresRestart);
if (restartFeatures.length) panel.querySelector('.ts-status').textContent += `。${restartFeatures.map(([name]) => FEATURES[name]?.label || name).join('、')}需要重启酒馆服务器后启用；请管理员在原启动终端停止并重新启动酒馆，或在托管面板重启应用，再刷新本页。当前酒馆没有可验证的远程重启接口。`;
function ownersFor(name) {
    return Object.fromEntries(Object.entries(capabilities[name]?.providerAvailability || {}).map(([provider, state]) => [provider, state.available]));
}
function renderControls() {
    panel.querySelector('.ts-features').replaceChildren();
    const selected = normalizeProviders(providers, capabilities);
    for (const [name, feature] of Object.entries(FEATURES)) {
        const row = document.createElement('div'); row.className = 'ts-feature';
        const label = document.createElement('label'); label.htmlFor = `ts-${name}`; label.textContent = feature.label;
        const select = document.createElement('select'); select.id = label.htmlFor; select.dataset.feature = name;
        const owners = ownersFor(name);
        for (const item of providerOptions(name, capabilities[name], owners)) {
            const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; option.disabled = item.disabled; select.append(option);
        }
        const explicitChoice = [...select.options].some(option => option.value === providers[name] && !option.disabled);
        select.value = explicitChoice ? providers[name] : selected[name];
        select.disabled = [...select.options].filter(option => !option.disabled).length === 1;
        const detail = document.createElement('small'); detail.textContent = capabilities[name]?.supported === false ? capabilities[name].reason : feature.description;
        if (name === 'saveQueue' && owners.baibaoku) detail.textContent += ' 选择 TavernSprint 会同时关闭柏宝库依赖设置加速的主题懒加载。';
        if (['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy'].includes(name) && ownersFor('saveQueue').baibaoku) detail.textContent += ' 选择 TavernSprint 会关闭柏宝库共享的设置加速及主题懒加载，其他功能保留；不能同时将设置保存队列或其他设置读取交给柏宝库。';
        row.append(label, select, detail); panel.querySelector('.ts-features').append(row);
    }
}
renderControls();
// Registry membership alone does not prove an extension actually activated.
// Resolve pending ownership before ST starts loading avatars and characters.
context.eventSource?.once?.(context.eventTypes?.EXTENSION_SETTINGS_LOADED, async () => {
    await runtime.dispose();
    capabilities = readCapabilities(true);
    runtime = installRuntime({ providers: normalizeProviders(providers, capabilities), capabilities, registry, activationSettled: true, configurationWrites: true });
    renderControls();
});
panel.querySelector('.ts-save').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true;
    const feedback = panel.querySelector('.ts-feedback');
    const selected = Object.fromEntries([...panel.querySelectorAll('select')].map(select => [select.dataset.feature, select.value]));
    const signal = runtime.configurationSignal;
    const controls = [...panel.querySelectorAll('select')].map(select => [select, select.disabled]);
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
        const saveRequestId = Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('');
        context.extensionSettings[key] = { providers: selected, saveRequestId };
        if (typeof native.tavernSprintSaveSettingsConfirmed === 'function') await native.tavernSprintSaveSettingsConfirmed(signal);
        else await runtime.confirmSettingsSave(saveRequestId, () => native.saveSettings(), signal);
        signal.throwIfAborted();
        providers = { ...selected };
        feedback.textContent = Object.values(server?.capabilities || {}).some(capability => capability.requiresRestart)
            ? '配置已保存。刷新页面后应用已可用的选项；标记为需要重启的功能仍需管理员重启酒馆服务器后启用。'
            : '配置已保存。刷新页面后启用新的接管方式，无需重启酒馆服务器。';
        globalThis.toastr.success(feedback.textContent, 'TavernSprint');
    } catch (error) {
        feedback.textContent = `保存未完成：${error.message}${remoteWritten && error.name !== 'AbortError' ? '。部分服务器配置可能已保存，请在刷新前重试。' : ''}`;
        globalThis.toastr.error(feedback.textContent, 'TavernSprint');
    } finally {
        for (const [select, disabled] of controls) select.disabled = disabled;
        button.disabled = false;
    }
});
panel.querySelector('.ts-diagnostics').addEventListener('click', async () => {
    const output = panel.querySelector('.ts-metrics'); output.hidden = !output.hidden;
    if (!output.hidden) output.textContent = JSON.stringify({ runtime: runtime.snapshot(), preload: await globalThis.__tavernSprintEarly }, null, 2);
});
(document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings')).append(panel);
