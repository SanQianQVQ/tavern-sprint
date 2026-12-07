import { FEATURES } from '../shared/features.js';
import { createTransport } from './transport.js';
import { installBaibaiSortableCleanup } from './baibai-sortable-cleanup.js';
import { installMvuPreload } from './mvu-preload.js';
import { AVATAR_TEMPLATES, installAvatarHints } from './avatar-hints.js';

const INSTANCE = Symbol.for('tavern-sprint.runtime');
const yes = () => ({ supported: true, reason: '' });
const no = reason => ({ supported: false, reason });

/** Capability checks concern actual interfaces and active owners, never version labels. */
export function detectCapabilities(document, globals = globalThis, registry = {}, { activationSettled = false } = {}) {
    const network = typeof globals.fetch === 'function' && typeof globals.Request === 'function' && typeof globals.Response?.prototype?.clone === 'function';
    const capabilities = {
        mvuPreload: network ? yes() : no('浏览器缺少 Fetch、Request 或 Response.clone'),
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

/** Observe only the companion's published state boundaries, retaining their latest values. */
function observeCompanionProperty(object, key, change, cleanups, transform = value => value) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && (!descriptor.configurable || !Object.hasOwn(descriptor, 'value'))) return;
    let value = object[key];
    const get = () => value;
    const set = next => { value = transform(next); change(value); };
    Object.defineProperty(object, key, { configurable: true, enumerable: descriptor?.enumerable ?? true, get, set });
    cleanups.push(() => {
        if (Object.getOwnPropertyDescriptor(object, key)?.get !== get) return;
        if (!descriptor && value === undefined) delete object[key];
        else Object.defineProperty(object, key, { ...descriptor, configurable: true, enumerable: descriptor?.enumerable ?? true, writable: descriptor?.writable ?? true, value });
    });
}

/** Keep one transport while hot companion changes yield only the overlapping feature. */
export function installRuntime({ providers = {}, capabilities = {}, metrics = {}, globals = globalThis, document = globals.document, registry = {}, activationSettled = false, configurationWrites = false, mvuRefreshMode = 'auto', onCompanionReload = () => {}, companionReloadRequired = false } = {}) {
    if (globals[INSTANCE]) return globals[INSTANCE];
    providers = { ...providers };
    let active = true;
    let ownershipActive = true;
    let notifying = false;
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
    const mvu = enabled.mvuPreload ? installMvuPreload({ globals, refreshMode: mvuRefreshMode }) : null;
    cleanups.push(() => mvu?.dispose());
    if (enabled.presetMemoryCleanup) cleanups.push(installBaibaiSortableCleanup({ document, globals, metrics }));
    let avatarHints = globals[Symbol.for('tavern-sprint.avatar-hints')];
    if (enabled.lazyAvatars) avatarHints = installAvatarHints({ document, globals, metrics });
    else if (providers.lazyAvatars !== 'tavern' || !current.lazyAvatars.pending) avatarHints?.dispose();
    let removeChatRendering = enabled.chatRendering ? installChatRendering(document) : null;
    cleanups.push(() => removeChatRendering?.());
    const originalFetch = globals.fetch;
    const configurationLifetime = new AbortController();
    const clearEntityReaders = event => {
        ownershipActive = false;
        companionReloadRequired = false;
        enabled.saveQueue = false;
        removeChatRendering?.(); removeChatRendering = null;
        if (event?.type !== 'pagehide' || !event.persisted) avatarHints?.dispose({ restore:event?.type !== 'pagehide' });
        globals.__tavernSprintConsentAccepted = false;
        delete globals.__tavernSprintConsent;
        if (!event?.persisted) {
            globals.__tavernSprintChatRenderBatch = false;
            globals.__tavernSprintChatRenderScheduler?.dispose();
            globals.__tavernSprintChatRenderStatus?.dispose();
        }
        mvu?.dispose();
        transport.configureUploadCompression();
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
    enabled.thumbnailCache = providers.thumbnailCache === 'tavern' && capabilities.thumbnailCache?.supported === true;
    effective.thumbnailCache = enabled.thumbnailCache ? 'tavern' : 'native';
    const transport = createTransport({ fetch: (...args) => originalFetch.apply(globals, args), globals, origin: globals.location.origin, enabled, metrics, onIdentityChanged: clearEntityReaders, FormDataClass:globals.FormData, onThumbnailSaved:thumbnail=>globals.__tavernSprintAssetCache?.refreshThumbnail(thumbnail) });
    const entityReaders = ['presetLazy', 'quickReplyLazy', 'characterCatalog', 'quickReplyRead', 'settingsStreaming'].some(key => providers[key] === 'tavern');
    const networkEnabled = enabled.readCoalescing || providers.saveQueue === 'tavern' || enabled.parallelBackgrounds || mvuRequested || enabled.thumbnailCache || entityReaders || configurationWrites;
    if (networkEnabled) globals.fetch = transport.fetch;
    if (entityReaders || configurationWrites || mvuRequested) {
        globals.addEventListener('pagehide', clearEntityReaders);
        cleanups.push(() => globals.removeEventListener('pagehide', clearEntityReaders));
    }
    const ownershipCleanups = [];
    const watched = new WeakMap();
    const watch = (object, key, change, transform) => {
        if (!object || typeof object !== 'object') return;
        let keys = watched.get(object);
        if (!keys) watched.set(object, keys = new Set());
        if (keys.has(key)) return;
        keys.add(key);
        observeCompanionProperty(object, key, change, ownershipCleanups, transform);
    };
    function notifyOwnership() {
        if (notifying) return;
        notifying = true;
        queueMicrotask(() => {
            notifying = false;
            if (active && ownershipActive) globals.dispatchEvent?.(new globals.Event('tavern-sprint:runtime-status'));
        });
    }
    function reconcileOwnership() {
        if (!active || !ownershipActive) return;
        const observed = detectCapabilities(document, globals, registry, { activationSettled });
        for (const feature of ['lazyAvatars', 'chatRendering', 'saveQueue']) {
            current[feature] = observed[feature];
            const allowed = capabilities[feature]?.supported !== false || capabilities[feature]?.pending || capabilities[feature]?.conflict;
            const next = providers[feature] === 'tavern' && allowed && current[feature].supported;
            if (feature === 'lazyAvatars' && enabled[feature] !== next) {
                if (next) avatarHints = installAvatarHints({ document, globals, metrics });
                else { avatarHints?.dispose(); avatarHints = null; }
            }
            if (feature === 'chatRendering' && enabled[feature] !== next) {
                removeChatRendering?.();
                removeChatRendering = next ? installChatRendering(document) : null;
            }
            enabled[feature] = Boolean(next);
            const external = Object.entries(current[feature].providerAvailability ?? {}).find(([, state]) => state.active)?.[0];
            effective[feature] = next ? 'tavern' : external ?? 'native';
        }
        notifyOwnership();
    }
    const changed = value => {
        // Releasing happens synchronously. Restoration waits until the companion finishes
        // removing its own attributes, styles and observers in the same call stack.
        if (value === false) queueMicrotask(reconcileOwnership);
        else reconcileOwnership();
    };
    function bindToolkit(toolkit) {
        if (!toolkit || typeof toolkit !== 'object') return;
        const avatar = state => { watch(state, 'enabled', changed); changed(state); };
        const chat = state => { watch(state, 'installed', changed); changed(state); };
        watch(toolkit, '__baiBaiToolkitCharacterListAvatarLazyLoad', avatar);
        watch(toolkit, 'longChatDomRenderOptimization', chat);
        avatar(toolkit.__baiBaiToolkitCharacterListAvatarLazyLoad);
        chat(toolkit.longChatDomRenderOptimization);
    }
    function bindBridge(bridge) {
        if (!bridge || typeof bridge !== 'object') return;
        const guard = (value, settings) => {
            if (!active || !ownershipActive) return value;
            const lazy = globals.__tavernSprintPresetCatalog || globals.__tavernSprintQuickReplies;
            if (value === true && lazy) {
                if (!companionReloadRequired) onCompanionReload();
                companionReloadRequired = true;
                notifyOwnership();
                return false;
            }
            if (settings && value === false) companionReloadRequired = false;
            return value;
        };
        watch(bridge, 'settingsAccelerationEnabled', changed, value => guard(value, true));
        watch(bridge, 'lazyThemeLoadingEnabled', changed, value => guard(value, false));
        watch(bridge, 'characterListAccelerationEnabled', changed);
        changed(bridge);
    }
    watch(globals, '__baiBaiToolkitExtensionInstalled', bindToolkit);
    watch(globals, '__baibaokuEarlyBridge', bindBridge);
    bindToolkit(globals.__baiBaiToolkitExtensionInstalled);
    bindBridge(globals.__baibaokuEarlyBridge);
    let disposed;
    const runtime = {
        updateThumbnailCache(capability) {
            if (!active || !ownershipActive) return;
            enabled.thumbnailCache = providers.thumbnailCache === 'tavern' && capability?.supported === true;
            effective.thumbnailCache = enabled.thumbnailCache ? 'tavern' : 'native';
        },
        requestedProvider: name => providers[name] ?? 'native',
        updateProviders(selected) {
            for (const feature of ['lazyAvatars', 'chatRendering', 'saveQueue']) providers[feature] = selected[feature] ?? 'native';
            reconcileOwnership();
        },
        retryMvu: url => mvu?.retry(url) ?? false,
        configurationSignal: configurationLifetime.signal,
        configureUploadCompression: transport.configureUploadCompression,
        uploadHandlers: transport.uploadHandlers,
        confirmSettingsSave: transport.confirmSettingsSave,
        snapshot: () => ({ active, companionReloadRequired, providers: { ...effective }, capabilities: structuredClone(current), metrics: { ...metrics }, mvu:mvu?.snapshot() ?? null, ...transport.snapshot() }),
        dispose({ preserveAvatarHints = false } = {}) {
            if (disposed) return disposed;
            active = false;
            ownershipActive = false;
            companionReloadRequired = false;
            for (const cleanup of ownershipCleanups.reverse()) cleanup();
            if (!preserveAvatarHints) avatarHints?.dispose();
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

/** Decorate managed companion controls without changing their settings handlers. */
export function installCompanionControls({ globals = globalThis, document = globals.document, i18n, onHint = () => {} } = {}) {
    const controls = [
        ['lazyAvatars', 'bai_bai_toolkit_character_list_avatar_lazy_load_enabled', 'baibaixiang'],
        ['chatRendering', 'bai_bai_toolkit_long_chat_dom_render_optimization_enabled', 'baibaixiang'],
        ['chatUpload', 'bai_bai_toolkit_save_request_gzip_enabled', 'baibaixiang'],
        ['settings', 'bai_bai_toolkit_baibaoku_settings_acceleration_enabled', 'baibaoku'],
        ['themes', 'bai_bai_toolkit_baibaoku_lazy_theme_loading_enabled', 'baibaoku'],
        ['characters', 'bai_bai_toolkit_fast_character_list_enabled', 'baibaoku'],
    ];
    const records = new Map(), t = i18n.t;
    let owners = {}, closed = false;
    const restore = record => {
        record.input.hidden = record.hidden;
        record.display.remove(); record.note.remove();
        record.row.removeAttribute('data-tavern-sprint-managed');
        for (const [name, value] of record.attributes) {
            if (value === null) record.row.removeAttribute(name);
            else record.row.setAttribute(name, value);
        }
        for (const type of ['click', 'keydown', 'input', 'change']) record.row.removeEventListener(type, record.guard, true);
    };
    function sync() {
        if (closed) return;
        for (const [name, id, provider] of controls) {
            const ownership = owners[name === 'themes' ? 'settings' : name];
            const input = document.getElementById(id), row = input?.closest('label');
            let record = records.get(name);
            const managed = ownership?.owned || ownership?.switching;
            if (record && (!managed || record.input !== input || record.row !== row)) {
                restore(record); records.delete(name); record = null;
            }
            if (!managed || !input || !row) continue;
            if (!record) {
                const display = document.createElement('input');
                display.type = 'checkbox'; display.checked = true; display.disabled = true; display.className = 'checkbox';
                display.setAttribute('aria-hidden', 'true'); display.dataset.tavernSprintDisplay = ''; display.dataset.tavernSprintDecoration = '';
                const note = document.createElement('small');
                note.className = 'ts-companion-owner'; note.id = `ts-managed-${name}`; note.dataset.tavernSprintDecoration = '';
                record = { input, row, display, note, hidden: input.hidden,
                    attributes: ['tabindex', 'role', 'aria-disabled', 'aria-describedby', 'title'].map(key => [key, row.getAttribute(key)]) };
                record.guard = event => {
                    // Only the exact input event created by our reconciliation may cross this lock.
                    if (event.type === 'input' && event[Symbol.for('tavern-sprint.companion-handoff')] === input) return;
                    if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
                    event.preventDefault(); event.stopImmediatePropagation();
                    if (event.target === input) input.checked = record.realChecked;
                    if (event.type === 'click' || event.type === 'keydown') onHint(record.hint);
                };
                for (const type of ['click', 'keydown', 'input', 'change']) row.addEventListener(type, record.guard, true);
                input.before(display); row.append(note); input.hidden = true;
                row.dataset.tavernSprintManaged = name; row.tabIndex = 0; row.setAttribute('role', 'button'); row.setAttribute('aria-disabled', 'true');
                row.setAttribute('aria-describedby', [row.getAttribute('aria-describedby'), note.id].filter(Boolean).join(' '));
                records.set(name, record);
            }
            // Upload borrows the fetch hook without changing BaiBai Toolkit's underlying preference.
            if (!ownership.switching && name !== 'chatUpload') input.checked = false;
            record.realChecked = input.checked;
            const label = name === 'themes' ? t('设置依赖由 TavernSprint 管理；主题懒加载关闭') : t('由 TavernSprint 提供');
            const text = ownership.switching ? t('正在保存配置和酒馆设置…') : ownership.pending ? `${label} · ${t('已保存 · 待刷新')}` : label;
            if (record.note.textContent !== text) record.note.textContent = text;
            let hint = name === 'settings' || name === 'themes'
                ? t('TavernSprint 正在处理：{0}。请在 TavernSprint 中将这些项目改为可用的“柏宝库”或“酒馆默认（不接管）”并保存；仅切换其中一项可能仍有占用。', (ownership.features || []).map(value => t(value)).join(' / '))
                : t('此功能由 TavernSprint 提供。请在 TavernSprint 中选择“{0}”或“酒馆默认（不接管）”并保存。', t(provider === 'baibaoku' ? '柏宝库' : '柏宝箱'));
            if (name === 'chatUpload') hint = t('请在 TavernSprint 的「传输压缩」取消勾选「接管柏宝箱的聊天上传压缩」，然后保存。');
            if (name === 'themes') hint = t('主题懒加载依赖柏宝库设置加速，当前保持关闭以避免重复接管。{0}', hint);
            if (ownership.pending) hint += ` ${t('配置已保存。刷新页面后启用新的接管方式，无需重启酒馆服务器。')}`;
            if (ownership.switching) hint = t('正在保存配置和酒馆设置…');
            record.hint = hint; row.title = hint;
        }
    }
    // MutationObserver already batches DOM insertion. Ignore our own display changes;
    // only extension settings containers are observed, never chat or the whole document.
    const observer = new globals.MutationObserver(records => {
        if (records.some(record => !record.target.closest?.('[data-tavern-sprint-decoration], #tavern-sprint-settings')
            && [...record.addedNodes, ...record.removedNodes].some(node => !node.matches?.('[data-tavern-sprint-decoration], #tavern-sprint-settings')))) sync();
    });
    for (const id of ['extensions_settings', 'extensions_settings2']) {
        const container = document.getElementById(id);
        if (container) observer.observe(container, { childList: true, subtree: true });
    }
    const unsubscribe = i18n.subscribe(sync);
    return {
        update(value) { owners = value; sync(); },
        dispose() {
            if (closed) return;
            closed = true; observer.disconnect(); unsubscribe();
            for (const record of records.values()) restore(record);
            records.clear();
        },
    };
}
