// The extension and server asset URLs are separate ESM instances in the browser.
// Share cancellation hooks only; each loader keeps its source text private.
const lifecycle = globalThis[Symbol.for('tavern-sprint.startup-templates')] ??= (() => {
    const disposers = new Set();
    return {
        register(dispose) {
            disposers.add(dispose);
            return () => disposers.delete(dispose);
        },
        dispose() {
            for (const dispose of disposers) dispose();
        },
    };
})();
const sources = new Map();

/** Cancel speculative source reads; compiled templates remain owned by the host. */
export function disposeStartupTemplates() {
    lifecycle.dispose();
}

/** Start at most two unconsumed source reads. Rendering still happens at native call sites. */
export async function prepareStartupTemplates(ids, { planPromise = globalThis.__tavernSprintPlan, fetchImpl = globalThis.fetch } = {}) {
    if (!planPromise) return null;
    const plan = await planPromise;
    if (plan?.providers?.startupParallel !== 'tavern' || plan?.capabilities?.startupParallel?.supported !== true) return null;
    const paths = [...new Set(ids)].map(id => `/scripts/templates/${id}.html`).filter(path => !sources.has(path));
    if (!paths.length) return null;
    const metrics = globalThis.__tavernSprintStartupParallel ??= { started: 0, completed: 0, failed: 0, active: 0 };
    const controller = new AbortController(), pending = new Map();
    let next = 0, alive = true;
    const group = {
        dispose() {
            if (!alive) return;
            alive = false;
            controller.abort(new DOMException('Startup template prefetch disposed', 'AbortError'));
            for (const path of paths) if (sources.get(path) === group) sources.delete(path);
            pending.clear(); unregister();
        },
        take(path) {
            const job = pending.get(path);
            if (!job) return undefined;
            sources.delete(path);
            return job.finally(() => {
                pending.delete(path);
                if (alive) launch();
            });
        },
    };
    function launch() {
        if (next >= paths.length) return;
        const path = paths[next++];
        metrics.started++; metrics.active++;
        const job = (async () => {
            const response = await fetchImpl(path, { signal: controller.signal });
            controller.signal.throwIfAborted();
            if (!response.ok) throw new Error(`Error loading ${path}: ${response.status} ${response.statusText}`);
            const text = await response.text();
            controller.signal.throwIfAborted();
            metrics.completed++;
            return text;
        })();
        pending.set(path, job);
        // A later source can fail before its native render call reaches the await.
        job.then(() => { metrics.active--; }, error => {
            metrics.active--;
            if (!controller.signal.aborted) metrics.failed++;
        });
    }
    for (const path of paths) sources.set(path, group);
    const unregister = lifecycle.register(() => group.dispose());
    launch(); launch();
    return group;
}

/** Undefined means the original native source loader still owns this request. */
export function takeStartupTemplateSource(path) {
    return sources.get(path)?.take(path);
}
