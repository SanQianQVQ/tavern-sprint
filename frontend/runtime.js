import { FEATURES } from '../shared/features.js';
import { createTransport } from './transport.js';
import { installBaibaiSortableCleanup } from './baibai-sortable-cleanup.js';
import { installMvuPreload } from './mvu-preload.js';

const INSTANCE = Symbol.for('tavern-sprint.runtime');
const AVATAR_TEMPLATES = ['#character_template img', '#user_avatar_template img', '#inline_avatar_template img'];
const yes = () => ({ supported: true, reason: '' });
const no = reason => ({ supported: false, reason });

/** Capability checks concern actual interfaces and active owners, never version labels. */
export function detectCapabilities(document, globals = globalThis, registry = {}, { activationSettled = false } = {}) {
    const network = typeof globals.fetch === 'function' && typeof globals.Request === 'function' && typeof globals.Response?.prototype?.clone === 'function';
    const capabilities = {
        mvuPreload: network && typeof globals.TavernHelper?.getScriptTrees === 'function'
            ? yes() : no('需要酒馆助手的脚本列表接口；安装并启用后重新检测'),
        readCoalescing: network ? yes() : no('浏览器缺少 Fetch、Request 或 Response.clone'),
        saveQueue: network ? yes() : no('浏览器缺少 Fetch、Request 或 Response.clone'),
        parallelBackgrounds: network ? yes() : no('浏览器缺少 Fetch、Request 或 Response.clone'),
        lazyAvatars: AVATAR_TEMPLATES.every(selector => document?.querySelector(selector)) && 'loading' in (globals.HTMLImageElement?.prototype ?? {})
            ? yes() : no('未找到角色、Persona 或文件夹头像模板，或浏览器不支持原生懒加载'),
        chatRendering: document?.querySelector('#chat') && globals.CSS?.supports?.('content-visibility', 'auto')
            ? yes() : no('未找到聊天容器，或浏览器不支持 content-visibility'),
    };
    const settings = globals.extension_settings ?? globals.SillyTavern?.getContext?.()?.extensionSettings;
    const canDiscover = typeof registry.findExtension === 'function' && typeof registry.getExtensionManifest === 'function';
    const registeredToolkit = canDiscover ? registry.findExtension('ST-BaiBai-Tools') : null;
    const toolkitDisabled = registeredToolkit?.enabled === false || settings?.disabledExtensions?.some(name => name === 'ST-BaiBai-Tools' || name === 'third-party/ST-BaiBai-Tools');
    const toolkit = settings?.baiBaiToolkit;
    const installedToolkit = globals.__baiBaiToolkitExtensionInstalled;
    capabilities.presetMemoryCleanup = installedToolkit && document?.querySelector('#completion_prompt_manager') && typeof globals.MutationObserver === 'function'
        ? yes() : no('未检测到柏宝箱预设列表；不需要启用此兼容回收');
    const toolkitScript = document?.querySelector('script[src*="/third-party/ST-BaiBai-Tools/"]');
    // Registration is only evidence of a candidate: ST can still reject dependencies,
    // Extras requirements, client compatibility, or the script itself during activation.
    const toolkitCandidate = !toolkitDisabled && Boolean(registeredToolkit?.enabled || installedToolkit || toolkitScript || (!canDiscover && toolkit));
    const bridge = globals.__baibaokuEarlyBridge;
    const bridgeAvailable = bridge?.installed === true && typeof bridge.settingsAccelerationEnabled === 'boolean' && typeof bridge.setSettingsAccelerationEnabled === 'function';
    const avatarState = installedToolkit?.__baiBaiToolkitCharacterListAvatarLazyLoad;
    const chatState = installedToolkit?.longChatDomRenderOptimization;
    const avatarKnown = typeof avatarState?.enabled === 'boolean';
    const chatKnown = typeof chatState?.installed === 'boolean';
    for (const capability of Object.values(capabilities)) capability.underlyingSupported = capability.supported;
    const conflict = (feature, provider, reason) => {
        const underlying = capabilities[feature];
        capabilities[feature] = { ...underlying, supported: false, reason: underlying.supported ? reason : underlying.reason, conflict: true, provider };
    };
    const pending = feature => {
        if (capabilities[feature].supported) capabilities[feature] = {
            ...capabilities[feature], ...no('等待扩展激活完成后检查实际功能状态'), pending: true,
        };
    };

    if (bridge?.installed === true && bridge.settingsAccelerationEnabled === true) {
        conflict('saveQueue', 'baibaoku', bridgeAvailable ? '当前由柏宝库处理设置保存；选择 TavernSprint 后保存并刷新可切换' : '柏宝库正在保存设置，但缺少可切换接口；请更新柏宝库后刷新重试');
        capabilities.saveQueue.conflict = bridgeAvailable;
    }
    if (avatarState?.enabled === true) {
        conflict('lazyAvatars', 'baibaixiang', '当前由柏宝箱处理头像懒加载；选择 TavernSprint 后保存并刷新可切换');
    }
    if (chatState?.installed === true) {
        conflict('chatRendering', 'baibaixiang', '当前由柏宝箱处理长聊天绘制；选择 TavernSprint 后保存并刷新可切换');
    }
    if (!activationSettled) {
        if (!settings) {
            for (const feature of ['saveQueue', 'lazyAvatars', 'chatRendering']) pending(feature);
        }
        if (toolkitCandidate && toolkit?.characterListAvatarLazyLoadEnabled !== false) pending('lazyAvatars');
        if (toolkitCandidate && toolkit?.longChatDomRenderOptimizationEnabled !== false) pending('chatRendering');
        if ((bridge && !bridgeAvailable) || (toolkitCandidate && (toolkit?.baibaokuSettingsAccelerationEnabled === true || toolkit?.fastSettingsBootstrapEnabled === true))) pending('saveQueue');
    }
    capabilities.saveQueue.providerAvailability = {
        baibaoku: { available: bridgeAvailable, active: bridgeAvailable && bridge.settingsAccelerationEnabled, reason: bridgeAvailable ? '' : '未检测到可用的柏宝库设置保存接口' },
    };
    for (const [feature, known, active] of [
        ['lazyAvatars', avatarKnown, avatarState?.enabled === true],
        ['chatRendering', chatKnown, chatState?.installed === true],
    ]) {
        const available = !toolkitDisabled && known;
        capabilities[feature].providerAvailability = {
            baibaixiang: { available, active, reason: available ? '' : toolkitDisabled ? '柏宝箱扩展已禁用' : '未检测到柏宝箱该功能的运行接口' },
        };
    }
    return capabilities;
}

function installAvatarHints(document, metrics) {
    for (const image of document.querySelectorAll(AVATAR_TEMPLATES.join(','))) {
        image.setAttribute('data-tavern-sprint-avatar', JSON.stringify([image.getAttribute('loading'), image.getAttribute('decoding')]));
        image.setAttribute('loading', 'lazy');
        image.setAttribute('decoding', 'async');
        metrics.avatarTemplates = (metrics.avatarTemplates || 0) + 1;
    }
    return () => {
        // Clones carry the restoration information without retaining references to removed lists.
        for (const image of document.querySelectorAll('[data-tavern-sprint-avatar]')) {
            const previous = JSON.parse(image.getAttribute('data-tavern-sprint-avatar'));
            for (const [index, attribute, ours] of [[0, 'loading', 'lazy'], [1, 'decoding', 'async']]) {
                if (image.getAttribute(attribute) !== ours) continue;
                if (previous[index] === null) image.removeAttribute(attribute);
                else image.setAttribute(attribute, previous[index]);
            }
            image.removeAttribute('data-tavern-sprint-avatar');
        }
    };
}

function installChatRendering(document) {
    const style = document.createElement('style');
    style.id = 'tavern-sprint-chat-rendering';
    // Skipped flex items otherwise shrink to their padding, corrupting scroll/search geometry.
    style.textContent = `#chat > .mes { flex-shrink: 0; }
    #chat > .mes:not(:last-child):not(:focus-within) {
        content-visibility: auto;
        contain-intrinsic-block-size: auto 160px;
    }
    @media print { #chat > .mes { content-visibility: visible !important; } }`;
    document.head.append(style);
    return () => style.remove();
}

/** Changing owners requires disposing the old runtime (which drains writes), then installing anew. */
export function installRuntime({ providers = {}, capabilities = {}, metrics = {}, globals = globalThis, document = globals.document, registry = {}, activationSettled = false, configurationWrites = false } = {}) {
    if (globals[INSTANCE]) return globals[INSTANCE];
    const current = detectCapabilities(document, globals, registry, { activationSettled });
    for (const [feature, capability] of Object.entries(capabilities)) {
        if (capability.supported === false && !capability.pending && !capability.conflict && current[feature]?.supported !== false) current[feature] = capability;
    }
    const effective = {};
    const enabled = {};
    for (const feature of Object.keys(FEATURES)) {
        const requested = providers[feature] ?? 'native';
        if (FEATURES[feature].server) continue;
        enabled[feature] = requested === 'tavern' && current[feature]?.supported === true;
        const external = Object.entries(current[feature]?.providerAvailability ?? {}).find(([, state]) => state.active)?.[0];
        effective[feature] = enabled[feature] ? 'tavern' : external ?? 'native';
    }
    const cleanups = [];
    const mvuRequested = providers.mvuPreload === 'tavern' && current.readCoalescing.underlyingSupported;
    let mvu = enabled.mvuPreload ? installMvuPreload({ globals }) : null;
    cleanups.push(() => mvu?.dispose());
    if (enabled.presetMemoryCleanup) cleanups.push(installBaibaiSortableCleanup({ document, globals, metrics }));
    if (enabled.lazyAvatars) cleanups.push(installAvatarHints(document, metrics));
    if (enabled.chatRendering) cleanups.push(installChatRendering(document));
    const originalFetch = globals.fetch;
    const configurationLifetime = new AbortController();
    const clearEntityReaders = event => {
        mvu?.dispose();
        globals[Symbol.for('tavern-sprint.startup-templates')]?.dispose();
        globals[Symbol.for('tavern-sprint.startup-read-ahead')]?.dispose();
        if (event?.type === 'pagehide') globals.tavernSprintInit?.cancelBatches();
        else globals.tavernSprintInit?.dispose();
        configurationLifetime.abort(new DOMException('页面或账号已改变，配置提交已取消，请刷新后重试', 'AbortError'));
        globals.__tavernSprintPresetCatalog?.dispose();
        globals.__tavernSprintQuickReplies?.dispose();
        globals.__tavernSprintQuickReplyLifecycle?.dispose();
        globals.__tavernSprintCharacterSearch?.dispose();
    };
    const transport = createTransport({ fetch: (...args) => originalFetch.apply(globals, args), origin: globals.location.origin, enabled, metrics, onIdentityChanged: clearEntityReaders });
    const entityReaders = ['presetLazy', 'quickReplyLazy', 'characterCatalog', 'quickReplyRead', 'settingsStreaming'].some(key => providers[key] === 'tavern');
    const networkEnabled = enabled.readCoalescing || enabled.saveQueue || enabled.parallelBackgrounds || mvuRequested || entityReaders || configurationWrites;
    if (networkEnabled) globals.fetch = transport.fetch;
    if (entityReaders || configurationWrites || mvuRequested) {
        globals.addEventListener('pagehide', clearEntityReaders);
        cleanups.push(() => globals.removeEventListener('pagehide', clearEntityReaders));
    }
    // Helper initialization can finish after this extension's settings event.
    // Recheck only this requested feature once all extensions are ready.
    const context = globals.SillyTavern?.getContext?.();
    if (mvuRequested && context?.eventTypes?.APP_READY && context.eventSource?.once && context.eventSource?.removeListener) {
        const ready = () => {
            if (configurationLifetime.signal.aborted || mvu) return;
            current.mvuPreload = detectCapabilities(document, globals, registry, { activationSettled: true }).mvuPreload;
            if (!current.mvuPreload.supported) return;
            enabled.mvuPreload = true; effective.mvuPreload = 'tavern';
            mvu = installMvuPreload({ globals, context });
            globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:runtime-status'));
        };
        context.eventSource.once(context.eventTypes.APP_READY, ready);
        cleanups.push(() => context.eventSource.removeListener(context.eventTypes.APP_READY, ready));
    }
    let active = true;
    let disposed;
    const runtime = {
        configurationSignal: configurationLifetime.signal,
        confirmSettingsSave: transport.confirmSettingsSave,
        snapshot: () => ({ active, providers: { ...effective }, capabilities: structuredClone(current), metrics: { ...metrics }, mvu:mvu?.snapshot() ?? null, ...transport.snapshot() }),
        dispose() {
            if (disposed) return disposed;
            active = false;
            globals[Symbol.for('tavern-sprint.startup-templates')]?.dispose();
            globals[Symbol.for('tavern-sprint.startup-read-ahead')]?.dispose();
            configurationLifetime.abort(new DOMException('配置运行环境已关闭，请刷新后重试', 'AbortError'));
            for (const cleanup of cleanups) cleanup();
            disposed = transport.dispose().then(() => {
                // A later extension may have wrapped our fetch; do not erase its wrapper.
                if (globals.fetch === transport.fetch) globals.fetch = originalFetch;
                if (globals[INSTANCE] === runtime) delete globals[INSTANCE];
            });
            return disposed;
        },
    };
    globals[INSTANCE] = runtime;
    return runtime;
}
