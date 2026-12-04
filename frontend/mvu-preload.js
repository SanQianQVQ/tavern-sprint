const HOSTS = new Set(['cdn.jsdelivr.net', 'gcore.jsdelivr.net', 'fastly.jsdelivr.net', 'testingcf.jsdelivr.net']);
const MAX_BYTES = 8 * 1024 * 1024;

function frameworkUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && HOSTS.has(url.hostname) && !url.port && !url.username && !url.password
            && !url.search && !url.hash && /^\/gh\/MagicalAstrogy\/MagVarUpdate@[^/]+\/artifact\/bundle\.js$/.test(url.pathname)
            ? url.href : null;
    } catch { return null; }
}

// Read literal imports only. Never evaluate card scripts or rewrite their version.
function imports(source) {
    const found = [];
    const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g;
    let previous = '', pending = false;
    for (const match of source.matchAll(tokens)) {
        const token = match[0];
        if (token.startsWith('//') || token.startsWith('/*')) continue;
        if (pending && (token.startsWith('"') || token.startsWith("'"))) {
            const url = frameworkUrl(token.slice(1, -1));
            if (url) found.push(url);
        }
        pending = token === 'import' && previous !== '.' || pending && token === '(';
        previous = token;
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

/** Warm actual enabled MVU imports through native HTTP caching; mutable variables remain live. */
export function installMvuPreload({ globals = globalThis, context = globals.SillyTavern?.getContext?.() ?? {} } = {}) {
    const lifetime = new AbortController();
    const seen = new Set(), listeners = [], queue = [];
    const state = { available:false, scheduled:0, completed:0, failed:0, active:0, bytes:0 };
    let closed = false, scanning, draining, timer, rescan = false;

    async function drain() {
        while (!closed && queue.length) {
            const url = queue.shift();
            const controller = new AbortController();
            const abort = () => controller.abort();
            lifetime.signal.addEventListener('abort', abort, { once:true });
            const timeout = globals.setTimeout(abort, 15000);
            state.active = 1;
            let reader;
            try {
                const response = await globals.fetch(url, { credentials:'omit', mode:'cors', cache:'default', priority:'low', signal:controller.signal });
                if (!response.ok || response.type === 'opaque') throw new Error('MVU resource unavailable');
                reader = response.body?.getReader();
                let bytes = 0;
                if (reader) for (;;) {
                    const {done, value} = await reader.read();
                    if (done) break;
                    bytes += value.byteLength;
                    if (bytes > MAX_BYTES) { await reader.cancel(); throw new Error('MVU preload budget exceeded'); }
                }
                if (!closed) { state.completed++; state.bytes += bytes; }
            } catch { if (!closed) state.failed++; }
            finally {
                reader?.releaseLock();
                globals.clearTimeout(timeout);
                lifetime.signal.removeEventListener('abort', abort);
                state.active = 0;
            }
        }
    }
    const runtime = {
        snapshot: () => ({ ...state }),
        async scan() {
            if (closed) return;
            if (scanning) { rescan = true; return scanning; }
            scanning = Promise.resolve().then(async () => {
                do {
                    rescan = false;
                    const helper = globals.TavernHelper;
                    state.available = typeof helper?.getScriptTrees === 'function';
                    if (!state.available) return;
                    // The supported helper API clones script trees, not entire role cards.
                    // Inspect only on lifecycle events, never on an interval or every message.
                    for (const type of ['global', 'preset', 'character']) {
                        if (closed) return;
                        let trees;
                        try { trees = helper.getScriptTrees({type}); } catch { continue; }
                        for (const url of collectMvuImports(trees)) {
                            if (seen.has(url) || seen.size >= 32) continue;
                            seen.add(url); queue.push(url); state.scheduled++;
                        }
                    }
                    if (!draining) draining = drain().finally(() => { draining = null; });
                    await draining;
                } while (rescan && !closed);
            }).finally(() => { scanning = null; });
            return scanning;
        },
        dispose() {
            if (closed) return;
            closed = true; lifetime.abort(); queue.length = 0; seen.clear();
            globals.clearTimeout(timer);
            for (const [name, handler] of listeners) context.eventSource.removeListener(name, handler);
        },
    };
    for (const key of ['APP_READY', 'CHAT_CHANGED']) {
        const name = context.eventTypes?.[key];
        if (!name || !context.eventSource?.on || !context.eventSource?.removeListener) continue;
        const handler = () => { void runtime.scan(); };
        context.eventSource.on(name, handler); listeners.push([name, handler]);
    }
    timer = globals.setTimeout(() => { void runtime.scan(); }, 0);
    return runtime;
}
