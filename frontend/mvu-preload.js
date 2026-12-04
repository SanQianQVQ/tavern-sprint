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

function collectMvuGroups(trees) {
    const groups = [];
    for (const tree of trees) {
        if (tree.enabled !== true) continue;
        const scripts = tree.type === 'folder' ? tree.scripts : [tree];
        for (const script of scripts) {
            if (script.type !== 'script' || script.enabled !== true || typeof script.content !== 'string') continue;
            const urls = [...new Set(imports(script.content))];
            if (urls.length) groups.push(urls);
        }
    }
    return groups;
}

export function collectMvuImports(trees) {
    return [...new Set(collectMvuGroups(trees).flat())];
}

/** Predictive, opt-in HTTP-cache warmup. No framework execution or variable caching. */
export function installMvuPreload({ globals = globalThis, context = globals.SillyTavern?.getContext?.() ?? {} } = {}) {
    const lifetime = new AbortController(), resources = new Map(), queue = [], listeners = [];
    const state = { available:false, predictiveAvailable:typeof globals.fetch === 'function', phase:'waiting', scheduledGroups:0, completedGroups:0, scheduled:0, completed:0, failed:0, skipped:0, active:0, bytes:0, receivedBytes:0, discovered:0 };
    const discovered = new Set(), groups = new Set();
    let closed = false, ready = globals[APP_READY] === true, draining, idleCancel;
    const notify = () => {
        if (typeof globals.dispatchEvent === 'function' && typeof globals.CustomEvent === 'function') globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:mvu-status'));
    };
    const observation = observeMvuLoads({ globals, accepts:frameworkUrl,
        warmedAt:url=>resources.get(url)?.completedAt, onChange:notify });
    function enqueue(urls, source) {
        const key = JSON.stringify(urls);
        if (groups.has(key) || groups.size >= 32) return;
        groups.add(key); state.scheduledGroups++; queue.push({urls,source});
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
            const group = queue.shift();
            for (const url of group.urls) {
                if (resources.get(url)?.status === 'completed') { state.completedGroups++; break; }
                if (resources.has(url)) continue;
                if (resources.size >= 32 || closed) break;
                await waitForIdle();
                if (closed) break;
                const resource = { url, source:group.source, status:'queued', bytes:0, error:'' };
                resources.set(url, resource); state.scheduled++;
                if (state.receivedBytes >= MAX_TOTAL_BYTES) {
                    resource.status = 'skipped'; resource.error = 'page-byte-budget'; state.skipped++; break;
                }
                const controller = new AbortController();
                const abort = () => controller.abort();
                lifetime.signal.addEventListener('abort', abort, {once:true});
                let timedOut = false;
                const timeout = globals.setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
                resource.status = 'active'; state.active = 1; state.phase = 'running'; notify();
                let reader;
                try {
                    const response = await globals.fetch(resource.url, { credentials:'omit', mode:'cors', cache:'default', priority:'low', signal:controller.signal });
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
                    if (!closed) { resource.status = 'completed'; resource.completedAt = Date.now(); state.completed++; state.bytes += resource.bytes; }
                } catch (error) {
                    if (!closed) { resource.status = 'failed'; resource.error = timedOut ? 'timeout' : error.message; state.failed++; }
                } finally {
                    reader?.releaseLock(); globals.clearTimeout(timeout);
                    lifetime.signal.removeEventListener('abort', abort); state.active = 0; notify();
                }
                if (resource.status === 'completed') { state.completedGroups++; break; }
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
            let found = false;
            if (state.available) for (const type of ['character', 'preset', 'global']) {
                let trees;
                try { trees = helper.getScriptTrees({type}); } catch { continue; }
                for (const urls of collectMvuGroups(trees)) { found = true; for (const url of urls) discovered.add(url); enqueue(urls, 'script'); }
            }
            state.discovered = discovered.size;
            if (!found) enqueue(COMMON_URLS, 'common');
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
