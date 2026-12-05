import { observeMvuLoads } from './mvu-observation.js';

const HOSTS = ['cdn.jsdelivr.net', 'testingcf.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net'];
const COMMON_URLS = [
    ...HOSTS.flatMap(host => ['', '@master'].map(version => `https://${host}/gh/MagicalAstrogy/MagVarUpdate${version}/artifact/bundle.js`)),
    'https://raw.githubusercontent.com/MagicalAstrogy/MagVarUpdate/master/artifact/bundle.js',
];
const APP_READY = Symbol.for('tavern-sprint.mvu-app-ready');
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

function frameworkUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return null;
        const supported = HOSTS.includes(url.hostname)
            ? /^\/gh\/MagicalAstrogy\/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle\.js$/.test(url.pathname)
            : url.hostname === 'raw.githubusercontent.com' && /^\/MagicalAstrogy\/MagVarUpdate\/[^/]+\/artifact\/bundle\.js$/.test(url.pathname);
        return supported ? url.href : null;
    } catch { return null; }
}

// Read approved URL literals, including loader arrays; never evaluate card code.
// An address is only a prediction, not proof that the loader will use that source.
function imports(source) {
    const found = [];
    const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g;
    for (const match of source.matchAll(tokens)) {
        const token = match[0];
        if (!['"', "'", '`'].includes(token[0]) || (token[0] === '`' && token.includes('${'))) continue;
        const url = frameworkUrl(token.slice(1, -1));
        if (url) found.push(url);
    }
    return found;
}

export function collectMvuImports(trees) {
    const urls = new Set();
    for (const tree of trees) {
        if (tree.enabled !== true) continue;
        const scripts = tree.type === 'folder' ? tree.scripts : [tree];
        for (const script of scripts) {
            if (script.type !== 'script' || script.enabled !== true || typeof script.content !== 'string') continue;
            for (const url of imports(script.content)) urls.add(url);
        }
    }
    return [...urls];
}

/** Predictive, opt-in plugin cache with explicit HTTP-only frontend mode. No framework execution or variable caching. */
export function installMvuPreload({ globals = globalThis, context = globals.SillyTavern?.getContext?.() ?? {}, refreshMode = 'auto' } = {}) {
    const lifetime = new AbortController(), resources = new Map(), queue = [], listeners = [];
    const state = { available:false, predictiveAvailable:typeof globals.fetch === 'function', phase:'waiting', cacheMode:globals.__tavernSprintAssetCache ? 'plugin' : 'http', refreshMode:refreshMode === 'reload' ? 'reload' : 'auto', scheduled:0, completed:0, failed:0, skipped:0, active:0, bytes:0, receivedBytes:0, discovered:0 };
    const discovered = new Set();
    let closed = false, ready = globals[APP_READY] === true, draining, idleCancel;
    const notify = () => {
        if (typeof globals.dispatchEvent === 'function' && typeof globals.CustomEvent === 'function') globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:mvu-status'));
    };
    const observation = observeMvuLoads({ globals, accepts:frameworkUrl,
        warmedAt:url=>resources.get(url)?.completedAt, onChange:notify });
    function enqueue(url, source) {
        let resource = resources.get(url);
        if (resource) {
            if (source !== 'script' || resource.source === 'script' || resource.status !== 'queued') return;
            resource.source = 'script';
            const queued = queue.indexOf(resource);
            if (queued < 0) return;
            queue.splice(queued, 1);
        } else {
            if (resources.size >= 32) return;
            resource = { url, source, status:'queued', bytes:0, error:'' };
            resources.set(url, resource); state.scheduled++;
        }
        // Reserve common-source capacity, but prioritize the current scripts.
        const common = source === 'script' ? queue.findIndex(item => item.source === 'common') : -1;
        if (common >= 0) queue.splice(common, 0, resource);
        else queue.push(resource);
    }
    function waitForIdle() {
        state.phase = 'idle'; notify();
        return new Promise(resolve => {
            let id;
            const idle = typeof globals.requestIdleCallback === 'function' && typeof globals.cancelIdleCallback === 'function';
            const finish = () => { idleCancel = undefined; resolve(); };
            idleCancel = () => { if (idle) globals.cancelIdleCallback(id); else globals.clearTimeout(id); finish(); };
            id = idle ? globals.requestIdleCallback(finish, {timeout:2000}) : globals.setTimeout(finish, 250);
        });
    }
    async function drain() {
        while (!closed && queue.length) {
            const resource = queue.shift();
            if (state.receivedBytes >= MAX_TOTAL_BYTES) {
                resource.status = 'skipped'; resource.error = 'page-byte-budget'; state.skipped++; continue;
            }
            await waitForIdle();
            if (closed) break;
            const controller = new AbortController();
            const abort = () => controller.abort();
            lifetime.signal.addEventListener('abort', abort, {once:true});
            let timedOut = false;
            const cache = globals.__tavernSprintAssetCache;
            // Plugin downloads own their deadline in the worker so its final
            // byte count arrives before the queue advances to the next source.
            const timeout = cache ? null : globals.setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
            resource.status = 'active'; state.active = 1; state.phase = 'running'; notify();
            let reader;
            try {
                if (cache) {
                    state.cacheMode = 'plugin';
                    const result = await cache.warmMvu(resource.url,{refreshMode:state.refreshMode,byteBudget:MAX_TOTAL_BYTES-state.receivedBytes,signal:controller.signal});
                    if (result.stored !== true) throw new Error('MVU 资源未保存到插件缓存');
                    if (!closed) {
                        resource.bytes = result.bytes;resource.storage = 'CacheStorage';resource.cacheHit = result.cacheHit;
                        resource.status = 'completed';resource.completedAt = Date.now();state.completed++;state.bytes += result.bytes;
                        state.receivedBytes += result.receivedBytes ?? (result.cacheHit ? 0 : result.bytes);
                    }
                    continue;
                }
                const response = await globals.fetch(resource.url, { credentials:'omit', mode:'cors', cache:state.refreshMode === 'reload' ? 'reload' : 'default', priority:'low', signal:controller.signal });
                if (!response.ok || response.type === 'opaque') {
                    await response.body?.cancel();
                    throw new Error(`HTTP ${response.status}`);
                }
                reader = response.body?.getReader();
                if (reader) for (;;) {
                    const {done, value} = await reader.read();
                    if (done) break;
                    resource.bytes += value.byteLength; state.receivedBytes += value.byteLength;
                    if (resource.bytes > MAX_BYTES || state.receivedBytes > MAX_TOTAL_BYTES) {
                        await reader.cancel(); throw new Error('byte-budget');
                    }
                }
                if (!closed) { resource.storage = 'HTTP'; resource.status = 'completed'; resource.completedAt = Date.now(); state.completed++; state.bytes += resource.bytes; }
            } catch (error) {
                if (!closed) { if (Number.isFinite(error.receivedBytes)) { resource.bytes=error.receivedBytes;state.receivedBytes+=error.receivedBytes; } resource.status = 'failed'; resource.error = timedOut ? 'timeout' : error.message; state.failed++;
                    if (error.code === 'ASSET_CACHE_TIMEOUT') {
                        // The worker's outcome is unknown. Do not start more
                        // downloads against an unconfirmed remaining budget.
                        for (const pending of queue) { pending.status='skipped';pending.error=error.message;state.skipped++; }
                        queue.length=0;
                    }
                }
            } finally {
                reader?.releaseLock(); globals.clearTimeout(timeout);
                lifetime.signal.removeEventListener('abort', abort); state.active = 0; notify();
            }
        }
        if (!closed) { state.phase = 'complete'; notify(); }
    }
    const runtime = {
        snapshot: () => ({ ...state, observation:observation.snapshot(), resources:[...resources.values()].map(resource => ({...resource})) }),
        scan() {
            if (closed) return Promise.resolve();
            const helper = globals.TavernHelper;
            state.available = typeof helper?.getScriptTrees === 'function';
            for (const url of COMMON_URLS) enqueue(url, 'common');
            if (state.available) for (const type of ['character', 'preset', 'global']) {
                let trees;
                try { trees = helper.getScriptTrees({type}); } catch { continue; }
                for (const url of collectMvuImports(trees)) { discovered.add(url); enqueue(url, 'script'); }
            }
            state.discovered = discovered.size;
            notify();
            if (ready && !draining && queue.length && state.predictiveAvailable) draining = drain().finally(() => { draining = undefined; });
            return draining ?? Promise.resolve();
        },
        dispose() {
            if (closed) return;
            closed = true; observation.dispose(); lifetime.abort(); idleCancel?.(); queue.length = 0;
            for (const resource of resources.values()) if (['queued','active'].includes(resource.status)) resource.status = 'cancelled';
            state.active = 0; state.phase = 'disposed';
            for (const [name, handler] of listeners) context.eventSource.removeListener(name, handler);
        },
    };
    const events = context.eventSource;
    const chatEvent = context.eventTypes?.CHAT_CHANGED;
    const resetForChat = () => observation.reset();
    const prioritizeReset = () => { if (chatEvent && events?.removeListener) events.makeFirst?.(chatEvent, resetForChat); };
    if (chatEvent && events?.on && events?.removeListener) {
        events.on(chatEvent, resetForChat); listeners.push([chatEvent, resetForChat]);
    }
    // Reset before helper listeners create frames; scan after their settings update.
    const onReady = () => { ready = true; globals[APP_READY] = true; prioritizeReset(); void runtime.scan(); };
    if (!ready && context.eventTypes?.APP_READY && events?.once && events?.removeListener) {
        events.once(context.eventTypes.APP_READY, onReady); listeners.push([context.eventTypes.APP_READY, onReady]);
    } else ready = true;
    for (const key of ['CHAT_CHANGED', 'PRESET_CHANGED']) {
        const name = context.eventTypes?.[key];
        if (!name || !events?.on || !events?.removeListener) continue;
        const handler = () => { void runtime.scan(); };
        events.on(name, handler); listeners.push([name, handler]);
    }
    if (ready) { prioritizeReset(); void runtime.scan(); }
    return runtime;
}
