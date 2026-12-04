// Preload only: extension execution and activation order remain owned by ST.
export async function preloadModules(urls, document, concurrency = 4) {
    if (!document.createElement('link').relList.supports('modulepreload')) return { requested: 0, failed: 0 };
    const origin = new URL(document.baseURI).origin;
    const pending = [...new Set(urls)].filter(value => {
        try { const url = new URL(value, document.baseURI); return url.origin === origin && /\.m?js$/.test(url.pathname); }
        catch { return false; }
    });
    const metrics = { requested: 0, failed: 0 };
    async function worker() {
        while (pending.length) {
            const url = pending.shift();
            await new Promise(resolve => {
                const link = document.createElement('link');
                link.rel = 'modulepreload';
                link.href = url;
                link.crossOrigin = 'anonymous';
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
export function startPreloading(document, fetchImpl = globalThis.fetch) {
    async function readPlan(phase) {
        const response = await fetchImpl(`/api/plugins/tavern-sprint/plan/${phase}`, { cache: 'no-store' });
        if (!response.ok) throw Object.assign(new Error(`预加载计划读取失败 (${response.status})`), { status: response.status });
        return response.json();
    }
    const plan = readPlan('core');
    const preload = plan.then(async current => {
        // Start critical downloads immediately; extension discovery can run on the
        // server in parallel, but its downloads must not occupy the core's slots.
        const coreWork = preloadModules(current.core, document);
        const extensionPlan = current.providers.extensionPreload === 'tavern' && current.capabilities.extensionPreload.supported
            ? readPlan('extensions') : Promise.resolve({ extensions: [] });
        const [core, extensions] = await Promise.all([coreWork, extensionPlan]);
        const required = new Set(current.core);
        const extra = await preloadModules(extensions.extensions.filter(url => !required.has(url)), document);
        return { requested: core.requested + extra.requested, failed: core.failed + extra.failed, core, extensions: extra };
    });
    return { plan, preload };
}
if (typeof window !== 'undefined' && !window.__tavernSprintEarly) {
    const running = startPreloading(document);
    window.__tavernSprintPlan = running.plan;
    window.__tavernSprintEarly = running.preload
        .catch(error => { console.warn('[TavernSprint]', error); return { error: error.message }; });
}
