import { hasCurrentConsent, suspendConsentWorker } from './consent.js';
import { ASSET_CACHE_FEATURES } from '../shared/features.js';
import { installExtensionInitApi } from './extension-init-tasks.js';
import { cacheCapability } from './cache-capabilities.js';
import { installAvatarHints } from './avatar-hints.js';
// Native extension execution and activation order remain owned by ST.
async function preloadLinks(urls, document, concurrency, style = false) {
    if (!document.createElement('link').relList.supports(style ? 'preload' : 'modulepreload')) return { requested: 0, failed: 0 };
    const origin = new URL(document.baseURI).origin;
    const pending = [...new Set(urls)].filter(value => {
        try { const url = new URL(value, document.baseURI); return url.origin === origin && (style ? /\.css$/ : /\.m?js$/).test(url.pathname); }
        catch { return false; }
    });
    const metrics = { requested: 0, failed: 0 };
    async function worker() {
        while (pending.length) {
            const url = pending.shift();
            await new Promise(resolve => {
                const link = document.createElement('link');
                link.rel = style ? 'preload' : 'modulepreload';
                if (style) link.as = 'style';
                link.href = url;
                if (!style) link.crossOrigin = 'anonymous';
                let timer;
                const done = failed => {
                    clearTimeout(timer);
                    link.onload = link.onerror = null;
                    if (failed) metrics.failed++;
                    resolve();
                };
                link.onload = () => done(false);
                link.onerror = () => done(true);
                timer = setTimeout(() => done(true), 30000);
                metrics.requested++;
                document.head.append(link);
            });
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
    return metrics;
}
export const preloadModules = (urls, document, concurrency = 4) => preloadLinks(urls, document, concurrency);
export const preloadStyles = (urls, document, concurrency = 2) => preloadLinks(urls, document, concurrency, true);
export function startPreloading(document, fetchImpl = globalThis.fetch, { globals = globalThis, importModule = url => import(url) } = {}) {
    // Synchronous settings handlers retain native behavior until this page's plan is ready.
    globals.__tavernSprintConsentAccepted = false;
    globals.__tavernSprintActiveApiStatus = false;
    globals.__tavernSprintChatDepth = false;
    globals.__tavernSprintMarkdownSpanScan = false;
    globals.__tavernSprintChatRenderBatch = false;
    globals.__tavernSprintHelperEvents = false;
    globals.__tavernSprintHelperHtml = false;
    async function readPlan(phase, expectedScope) {
        const response = await fetchImpl(`/api/plugins/tavern-sprint/plan/${phase}`, {
            cache: 'no-store', ...(expectedScope ? { headers:{'X-TavernSprint-Config-Scope':expectedScope} } : {}),
        });
        if (!response.ok) throw Object.assign(new Error(`预加载计划读取失败 (${response.status})`), { status: response.status });
        if (!expectedScope) return response.json();
        const plan = await response.json();
        if (!hasCurrentConsent(plan?.consent) || plan.consent.scope !== expectedScope) {
            throw Object.assign(new Error('页面或账号已改变'), { status:409 });
        }
        return plan;
    }
    const rawPlan = readPlan('core').catch(async error => { await suspendConsentWorker(globals); throw error; }).then(async current => {
        // Runtime fallbacks must not overwrite the user's saved provider choices.
        current.configuredProviders ??= { ...current.providers };
        if (!hasCurrentConsent(current.consent)) {
            current.providers = Object.fromEntries(Object.keys(current.providers || {}).map(name => [name, 'native']));
            current.core = []; current.extensions = []; current.styles = [];
            await suspendConsentWorker(globals);
        }

        globals.__tavernSprintConsentAccepted = hasCurrentConsent(current.consent);
        // Catalog loading may defer all extensions until after native avatar clones.
        if (globals.__tavernSprintConsentAccepted && current.providers.lazyAvatars === 'tavern'
            && globals.__baiBaiToolkitExtensionInstalled?.__baiBaiToolkitCharacterListAvatarLazyLoad?.enabled !== true) {
            installAvatarHints({ document, globals });
        } else globals[Symbol.for('tavern-sprint.avatar-hints')]?.dispose();
        for (const name of ['worldCache','presetCache',...ASSET_CACHE_FEATURES]) {
            const capability = cacheCapability(name,current.capabilities?.[name],globals);
            if (capability) current.capabilities[name] = capability;
            if (capability?.supported === false) current.providers[name] = 'native';
        }
        return current;
    });
    installExtensionInitApi({ globals, planPromise: rawPlan });
    const assetRuntime = rawPlan.then(async current => {
        if (current.providers.mvuPreload !== 'tavern' && !ASSET_CACHE_FEATURES.some(name => current.providers[name] === 'tavern')) return null;
        // Bound the entire optional connection, including a stalled module import or
        // browser registration. Native startup and plan consumers never wait here.
        const abort = new AbortController();
        let timer;
        const deadline = new Promise(resolve => {
            timer = (globals.setTimeout || setTimeout)(() => { abort.abort(new DOMException('资源缓存注册超时，请刷新后重试', 'TimeoutError')); resolve(null); }, 15000);
        });
        const connect = (async () => {
            const { installAssetCache } = await importModule('./asset-cache.js');
            if (abort.signal.aborted || !globals.__tavernSprintConsentAccepted) return null;
            const runtime = installAssetCache({ globals, document, signal: abort.signal });
            await runtime.ready;
            return runtime;
        })();
        try { return await Promise.race([connect, deadline]); }
        catch (error) { globals.console?.warn('[TavernSprint]', error); return null; }
        finally { (globals.clearTimeout || clearTimeout)(timer); }
    });
    const coreWork = rawPlan.then(async current => {
        // Preload only after the worker has bound this controlled page's authorized
        // resource plan. With caching off, retain the immediate native path.
        if (ASSET_CACHE_FEATURES.some(name => current.providers[name] === 'tavern')) await assetRuntime;
        if (!globals.__tavernSprintConsentAccepted) return { requested: 0, failed: 0 };
        return preloadModules(current.core, document);
    });
    // Native consumers await this promise. Install private data interception before
    // releasing it, while critical module downloads proceed independently above.
    const plan = rawPlan.then(async current => {
        if (['worldCache','presetCache'].some(name => current.providers[name] === 'tavern' && current.capabilities?.[name]?.supported)) {
            try {
                const { installPrivateDataCache } = await importModule('./private-data.js');
                installPrivateDataCache({ globals, plan: current });
            } catch (error) {
                globals.console?.warn('[TavernSprint] Private cache initialization failed', error);
                for (const name of ['worldCache','presetCache']) {
                    current.providers[name] = 'native';
                    current.capabilities[name] = { supported:false, reason:'本页私人缓存模块未能载入，使用酒馆原生读取；刷新后重试' };
                }
            }
        }
        if (current.providers.chatRenderBatch === 'tavern' && current.capabilities?.chatRenderBatch?.supported === true) {
            try {
                const [{ createChatRenderScheduler }, { createChatRenderStatus }] = await Promise.all([
                    importModule('./chat-render-scheduler.js'), importModule('./chat-render-status.js'),
                ]);
                const chatStatus = createChatRenderStatus({ globals, document });
                let wasLoading = false;
                const chatScheduler = createChatRenderScheduler({ globals, document, onStateChange(state) {
                    chatStatus.update(state);
                    if (state.loading !== wasLoading && typeof globals.CustomEvent === 'function') {
                        globals.dispatchEvent?.(new globals.CustomEvent('tavern-sprint:chat-render-status'));
                    }
                    wasLoading = state.loading;
                } });
                globals.__tavernSprintChatRenderScheduler = chatScheduler;
                globals.__tavernSprintChatRenderStatus = chatStatus;
                globals.addEventListener?.('pagehide', event => {
                    if (event.persisted) return;
                    chatScheduler.dispose();
                    chatStatus.dispose();
                });
            } catch (error) {
                globals.console?.warn('[TavernSprint] Chat batching initialization failed', error);
                current.providers.chatRenderBatch = 'native';
                current.capabilities.chatRenderBatch = { supported:false, reason:'本页聊天分批模块未能载入，使用酒馆原生加载；刷新后重试' };
            }
        }
        // Core downloads stay independent; native clone consumers wait for parsed templates.
        await globals[Symbol.for('tavern-sprint.avatar-hints')]?.ready;
        // Publish before resolving the plan observed by native consumers and the settings UI.
        globals.__tavernSprintHelperHtml = current.providers.helperHtml === 'tavern'
            && current.capabilities?.helperHtml?.supported === true;
        globals.__tavernSprintHelperEvents = current.providers.helperEvents === 'tavern'
            && current.capabilities?.helperEvents?.supported === true;
        globals.__tavernSprintChatRenderBatch = current.providers.chatRenderBatch === 'tavern'
            && current.capabilities?.chatRenderBatch?.supported === true;
        globals.__tavernSprintMarkdownSpanScan = current.providers.markdownSpanScan === 'tavern'
            && current.capabilities?.markdownSpanScan?.supported === true;
        globals.__tavernSprintChatDepth = current.providers.chatDepth === 'tavern'
            && current.capabilities?.chatDepth?.supported === true;
        globals.__tavernSprintActiveApiStatus = current.providers.activeApiStatus === 'tavern'
            && current.capabilities?.activeApiStatus?.supported === true;
        return current;
    });

    const preload = rawPlan.then(async current => {
        const preloadExtensions = current.providers.extensionPreload === 'tavern' && current.capabilities.extensionPreload.supported;
        const discoverExtensions = preloadExtensions || ['silencePreload','littleWhiteBoxPreload'].some(name => current.providers[name] === 'tavern');
        const extensionPlan = discoverExtensions ? readPlan('extensions', current.consent.scope) : Promise.resolve({ extensions: [], styles: [] });
        const [core, extensions] = await Promise.all([coreWork, extensionPlan]);
        // Large media cannot occupy the core's download slots. This work is not a
        // startup dependency and never changes extension execution order.
        globals.__tavernSprintAssetWarmup = assetRuntime.then(async runtime => {
            if (!runtime) return;
            if (current.providers.corePreload !== 'tavern' && document.readyState === 'loading') {
                await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
            }
            return runtime.prepare({ modules: extensions.extensions, styles: extensions.styles || [], providers: current.providers });
        }).catch(error => { globals.console?.warn('[TavernSprint]', error); });
        const required = new Set(current.core);
        const [extra, styles] = preloadExtensions && globals.__tavernSprintConsentAccepted ? await Promise.all([
            preloadModules(extensions.extensions.filter(url => !required.has(url)), document),
            preloadStyles(extensions.styles || [], document),
        ]) : [{ requested: 0, failed: 0 }, { requested: 0, failed: 0 }];
        const result = { requested: core.requested + extra.requested + styles.requested, failed: core.failed + extra.failed + styles.failed, core, extensions: extra };
        if (styles.requested) result.styles = styles;
        return result;
    });
    // Registration errors cannot become unhandled rejections while the graph runs.
    assetRuntime.catch(error => globals.console?.warn('[TavernSprint]', error));
    return { plan, preload };
}
if (typeof window !== 'undefined' && !window.__tavernSprintEarly) {
    const running = startPreloading(document);
    window.__tavernSprintPlan = running.plan;
    window.__tavernSprintEarly = running.preload
        .catch(error => { console.warn('[TavernSprint]', error); return { error: error.message }; });
}
