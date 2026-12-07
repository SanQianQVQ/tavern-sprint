import { sourceText } from './i18n.js';
import { ASSET_CACHE_FEATURES, FEATURES, defaultProviders } from '../shared/features.js';
const observedRoutes = { characterCatalog: '/catalog/characters/query', settingsStreaming: '/startup/settings', characterStreaming: '/startup/characters', quickReplyRead: '/quick-replies', worldNames: '/world-names' };
export const PROVIDER_LABELS = { tavern: 'TavernSprint', native: '酒馆默认（不接管）', baibaoku: '柏宝库', baibaixiang: '柏宝箱' };
export function normalizeProviders(input, capabilities) {
    const result = defaultProviders();
    for (const [key, feature] of Object.entries(FEATURES)) {
        if (feature.providers.includes(input?.[key])) result[key] = input[key];
        if (!['tavern','native'].includes(result[key]) && capabilities[key]?.providerAvailability?.[result[key]]?.available !== true) result[key] = 'native';
        if (result[key] === 'tavern' && capabilities[key]?.supported === false) result[key] = 'native';
    }
    return result;
}
export function providerOptions(key, capability, thirdParty) {
    return FEATURES[key].providers.map(value => ({
        value, label: PROVIDER_LABELS[value],
        disabled: value === 'tavern' ? capability?.supported === false && !(capability.conflict && capability.underlyingSupported) : value !== 'native' && !thirdParty[value],
    }));
}

/** Warmup completion is not evidence of a later cache hit. */
export function mvuStatus(mvu, t = sourceText) {
    if (!mvu || mvu.phase === 'disposed') return { state:'inactive', label:t('本页未启用') };
    if (mvu.phase === 'waiting') return { state:'pending', label:t('等待扩展就绪') };
    if (mvu.failed || mvu.skipped) {
        if (mvu.phase === 'complete' && mvu.failed > 0 && !(mvu.completed > 0)) return { state:'error', label:t('预热失败') };
        return { state:'warning', label:t('部分预热未完成') };
    }
    if (mvu.phase === 'idle') return { state:'pending', label:t('等待空闲预热') };
    if (mvu.phase === 'running') return { state:'processing', label:t('正在预热 MVU') };
    return { state:'active', label:t('预热完成（不代表加速命中）') };
}

/** Report this page's observed owner separately from draft and persisted choices. */
export function featureStatus({ name, draft, saved, boot, capability = {}, runtime = {}, globals = globalThis, resources = [], preload, translate: t = sourceText }) {
    if (draft !== saved) return { state: 'unsaved', label: t('尚未保存') };
    if (capability.requiresRestart && saved === 'tavern') return { state: 'restart', label: t('需要重启服务器') };
    if (saved !== boot) return { state: 'reload', label: t('已保存 · 待刷新') };
    if (capability.companionReloadRequired) return { state: 'reload', label: t('柏宝库设置切换待刷新；本页保留按需读取') };
    const external = Object.entries(capability.providerAvailability || {}).find(([, state]) => state.active)?.[0];
    if (external) return { state: 'external', label: t`${t(PROVIDER_LABELS[external])}运行中` };
    if (capability.checked === false) return { state: 'unchecked', label: t('尚未检测') };
    if (boot !== 'tavern') return { state: 'inactive', label: t('TavernSprint 未接管') };
    if (capability.pending) return { state: 'pending', label: t('等待扩展就绪') };
    if (capability.supported === false) return { state: 'unavailable', label: t('当前不可用') };
    if (name === 'mvuPreload' && runtime.active && runtime.providers?.mvuPreload === 'tavern') return mvuStatus(runtime.mvu, t);
    if (!FEATURES[name].server) return runtime.active && runtime.providers?.[name] === 'tavern'
        ? { state: 'active', label: t('本页已启用') } : { state: 'inactive', label: t('本页未启用') };
    if (ASSET_CACHE_FEATURES.includes(name)) {
        const cache = globals.__tavernSprintAssetCache?.snapshot?.();
        if (cache?.supported === false) return { state:'unavailable', label:t(cache.reason) || t('本页资源缓存不可用') };
        return cache?.active ? { state:cache.pendingReload ? 'reload' : 'active', label:cache.pendingReload ? t('缓存已更新 · 待刷新') : t('本页资源缓存已启用') } : { state:'pending', label:t('等待资源缓存连接') };
    }
    if (['worldCache', 'presetCache'].includes(name)) {
        const cache = globals.__tavernSprintPrivateData?.snapshot?.();
        if (cache?.storageError) return { state:'unavailable', label:t('浏览器存储不可用 · 使用原生读取') };
        if (cache?.active && cache[name === 'worldCache' ? 'worldEnabled' : 'presetEnabled']) return { state:'active', label:t('本地正文缓存已启用') };
        return { state:'inactive', label:name === 'presetCache' ? t('需同时启用预设正文按需加载') : t('本页缓存尚未启用') };
    }
    if (name === 'helperHtml') {
        if (globals.__tavernSprintHelperHtml !== true) return { state:'inactive', label:t('本页未启用') };
        return globals.__tavernSprintHelperHtmlState?.active
            ? { state:'active', label:t('本页已启用') } : { state:'ready', label:t('已就绪') };
    }
    if (name === 'helperEvents') {
        if (globals.__tavernSprintHelperEvents !== true) return { state:'inactive', label:t('本页未启用') };
        return globals.__tavernSprintHelperEventsState?.active
            ? { state:'active', label:t('本页已启用') } : { state:'ready', label:t('已就绪') };
    }
    if (name === 'chatRenderBatch') {
        const rendering = globals.__tavernSprintChatRenderScheduler?.snapshot?.();
        if (globals.__tavernSprintChatRenderBatch !== true || !rendering || rendering.disposed) return { state:'inactive', label:t('本页未启用') };
        if (rendering.loading) return { state:'pending', label:rendering.total > 0 ? t`已准备 ${rendering.completed}/${rendering.total} 条消息` : t('正在加载聊天历史…') };
        return { state:'active', label:t('本页已启用') };
    }
    if (name === 'characterCatalog') {
        const background = globals.__tavernSprintCharacterBackground?.snapshot?.();
        if (background?.error) return { state:'unavailable', label:t(background.error) };
        if (background?.complete) return { state:'active', label:t('角色目录已完整加载 · 正文按需读取') };
        if (background) return { state:'pending', label:t`后台索引 ${background.progress?.done ?? 0}/${background.progress?.total ?? '…'} · 完整目录依赖稍后启用` };
        if (globals.__tavernSprintCharacterSearch?.snapshot?.().active) return { state: 'active', label: t('角色目录已加载 · 正文按需读取') };
    }
    if (name === 'presetLazy' && globals.__tavernSprintPresetCatalog?.assertActive) {
        try { globals.__tavernSprintPresetCatalog.assertActive(); return { state: 'active', label: t('正文按需读取中') }; } catch { /* disposed runtime */ }
    }
    if (name === 'quickReplyLazy' && globals.__tavernSprintQuickReplies?.snapshot) {
        try { globals.__tavernSprintQuickReplies.check(); return { state: 'active', label: t('正文按需读取中') }; } catch { /* disposed runtime */ }
    }
    if (name === 'startupParallel' && globals.__tavernSprintStartupParallel?.started > 0) return { state: 'active', label: t('本页已并发预取') };
    if (name === 'startupReadAhead' && globals.__tavernSprintStartupReadAhead?.started > 0) {
        return globals.__tavernSprintStartupReadAhead.failed > 0
            ? { state:'unavailable', label:t('启动预取发生错误') } : { state:'active', label:t('本页已预取启动资料') };
    }
    if (name === 'backgroundGalleryLazy') {
        const gallery = globals.__tavernSprintBackgroundGallery?.snapshot?.();
        if (gallery && !gallery.disposed) return { state:'active', label:gallery.deferred ? t('图库等待首次使用') : t('图库已构建') };
    }
    if (name === 'extensionInitTasks') {
        const tasks = globals.tavernSprintInit?.snapshot?.();
        if (tasks?.enabled && !tasks.disposed) return tasks.panels.length || tasks.tasks.length
            ? { state:'active', label:t`已注册 ${tasks.panels.length} 个面板 · ${tasks.tasks.length} 个运行任务` }
            : { state:'ready', label:t('已就绪 · 等待扩展注册') };
    }
    if (['corePreload', 'extensionPreload'].includes(name)) {
        if (preload?.error) return { state: 'unavailable', label: t('本页预加载失败') };
        const phase = preload?.[name === 'corePreload' ? 'core' : 'extensions'];
        if (phase?.failed > 0) return { state: 'unavailable', label: t('部分预加载失败') };
        if (phase?.requested > 0) return { state: 'active', label: t('本页已执行预加载') };
    }
    const route = observedRoutes[name];
    if (route && resources.some(entry => {
        try { return new URL(entry.name).pathname === `/api/plugins/tavern-sprint${route}` && entry.responseStatus >= 200 && entry.responseStatus < 300; } catch { return false; }
    })) return { state: 'active', label: t('本页已调用优化接口') };
    return { state: 'ready', label: t('已就绪') };
}

export function statusTone(state) {
    if (state === 'warning') return 'warning';
    if (['active','online','external','ready'].includes(state)) return 'running';
    if (['unsaved','restart','reload','pending','checking','processing'].includes(state)) return 'processing';
    if (['unavailable','offline','error','auth','missing'].includes(state)) return 'error';
    return 'off';
}

export function projectExtensionStatus(globals, id, {providers,bootProviders,capabilities,runtime,server,activeUpload,uploadHandlers,uploadSupported,cdn,preload,requestedProvider,appliedServerProviders,appliedServerCapabilities,savedServerProviders}) {
    const status = {id, selected:null, supported:null, effective:null, state:'unknown'};
    if (Object.hasOwn(FEATURES,id)) {
        const live = ['chatIndex','characterWorker','heavyTaskBudget','worldNames'].includes(id);
        const selected = savedServerProviders?.[id] ?? providers[id] ?? null;
        const frontend = !FEATURES[id].server;
        const hot = ['saveQueue','lazyAvatars','chatRendering'].includes(id);
        // The name route reads stored settings per request; the other live handlers use registered state.
        const confirmed = live ? (id === 'worldNames' ? savedServerProviders : appliedServerProviders)?.[id] : undefined;
        const current = confirmed ?? (hot ? requestedProvider : bootProviders[id]);
        const capability = { ...(capabilities[id] || {}), ...(frontend ? runtime.capabilities?.[id] : live ? appliedServerCapabilities?.[id] : {}) };
        if (runtime.companionReloadRequired && ['saveQueue','settingsStreaming','quickReplyRead','presetLazy','quickReplyLazy'].includes(id)) capability.companionReloadRequired = true;
        // Observe this page independently of a saved choice that may only apply after reload.
        const external = Object.entries(capability.providerAvailability || {}).find(([,v]) => v.active)?.[0];
        let {state} = featureStatus({name:id,draft:current,saved:current,boot:current,capability:{...capability,companionReloadRequired:false},runtime,globals,preload});
        const unconfirmed = capability.pending || capability.checked === false;
        let effective = frontend && !unconfirmed ? runtime.providers?.[id] : external;
        if (unconfirmed && !external) state = capability.pending ? 'pending' : 'unchecked';
        if (state === 'ready' && globals[Symbol.for('tavern-sprint.startup-read-status')]?.[id] === true) state = 'active';
        // An installed handler is ready to receive requests, not evidence of any particular optimized response.
        if (state === 'ready' && confirmed === 'tavern' && capability.supported === true) effective = 'tavern';
        if (ASSET_CACHE_FEATURES.includes(id) && ['active','reload'].includes(state)) {
            // The shared worker reports a connection, not a per-extension preparation result.
            state = state === 'reload' ? 'reload' : 'ready';
        }
        if (['activeApiStatus','chatDepth','markdownSpanScan'].includes(id) && globals['__tavernSprint'+id[0].toUpperCase()+id.slice(1)] === true) {
            state = 'active'; effective = 'tavern';
        }
        if (id === 'extensionInitTasks' && globals.tavernSprintInit?.snapshot?.().enabled) effective = 'tavern';
        if (!effective && state === 'active') effective = 'tavern';
        if (!effective && current === 'native' && state === 'inactive') effective = 'native';
        if (capability.companionReloadRequired) state = 'reload';
        else if (selected !== current) state = live ? 'pending' : 'reload';
        return {id, selected, supported:unconfirmed ? null : capability.supported ?? null, state, effective:effective ?? null};
    }
    if (id === 'cdn') return !cdn ? status : {...status, selected:cdn.enabled, supported:cdn.supported, effective:cdn.headersActive ? 'tavern' : null,
        state:cdn.requiresRestart ? 'restart' : cdn.supported === false ? 'unavailable' : cdn.headersActive ? 'active' : cdn.enabled ? 'ready' : 'inactive'};
    if (id === 'uploadCompression' && server?.uploadCompression) {
        const saved = server.uploadCompression;
        // Both policies originate from the server's normalized transfer contract.
        const changed = JSON.stringify(saved.policy) !== JSON.stringify(activeUpload?.policy)
            || (saved.policy.mode !== 'native' && saved.configured !== activeUpload?.configured);
        const supported = saved.supported && uploadSupported;
        const chat = uploadHandlers?.chat ? 'tavern' : null, settings = uploadHandlers?.settings ? 'tavern' : null;
        return {...status, selected:saved.configured ? saved.policy.mode : null, supported:supported ?? null,
            effective:chat && settings ? 'tavern' : null, handlers:{chat,settings},
            state:saved.requiresRestart ? 'restart' : changed ? 'reload' : !supported ? 'unavailable' : chat || settings ? 'active' : 'inactive'};
    }
    if (id === 'downloadCompression' && server?.compression) {
        const {policy,active,configured,supported,requiresRestart} = server.compression;
        return {...status, selected:configured ? policy?.mode ?? null : null, supported:supported ?? null,
            effective:active ? (active.mode === 'native' ? 'native' : 'tavern') : null, activeMode:active?.mode ?? null,
            state:requiresRestart ? 'restart' : !supported ? 'unavailable' : !active ? 'unknown' : active.mode === 'native' ? 'inactive' : 'active'};
    }
    const support = id === 'macro' ? server?.macroText : id === 'png' ? server?.characterPng : null;
    if (!support) return status;
    return {...status, supported:support.supported ?? null, state:support.requiresRestart ? 'restart' : support.supported ? 'ready' : 'unavailable'};
}
