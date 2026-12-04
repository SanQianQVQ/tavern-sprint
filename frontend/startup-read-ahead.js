import { prepareStartupSettings, disposeStartupSettings } from './startup.js';

const slots = new Map();
let active;
const lifecycle = globalThis[Symbol.for('tavern-sprint.startup-read-ahead')] ??= { disposers: new Set(), dispose() { for (const dispose of this.disposers) dispose(); } };
export function disposeStartupReadAhead() { lifecycle.dispose(); }
export function takeStartupReadAhead(url) {
    const pending = slots.get(url);
    slots.delete(url);
    return pending;
}

/** Begin response reads only after CSRF. Native consumers still own state and errors. */
export async function prepareStartupReadAhead(getHeaders, { planPromise = globalThis.__tavernSprintPlan, fetchImpl = (...args) => globalThis.fetch(...args), prepareSettings = prepareStartupSettings } = {}) {
    if (!planPromise) return null;
    const plan = await planPromise;
    if (plan?.providers?.startupReadAhead !== 'tavern' || plan?.capabilities?.startupReadAhead?.supported !== true) return null;
    if (active) return active;
    const controller = new AbortController();
    const metrics = globalThis.__tavernSprintStartupReadAhead ??= { started: 0, completed: 0, failed: 0 };
    let disposed = false;
    const handle = {
        take: takeStartupReadAhead,
        dispose() {
            if (disposed) return;
            disposed = true;
            controller.abort(new DOMException('Startup read ahead disposed', 'AbortError'));
            slots.clear(); disposeStartupSettings(); lifecycle.disposers.delete(handle.dispose);
            if (active === handle) active = undefined;
        },
    };
    active = handle;
    lifecycle.disposers.add(handle.dispose);
    for (const [url, init] of [
        ['/version', {}],
        ['/api/secrets/read', { method: 'POST', headers: getHeaders({ omitContentType: true }) }],
        ['/locales/lang.json', {}],
    ]) {
        metrics.started++;
        const pending = (async () => {
            const response = await fetchImpl(url, { ...init, signal: controller.signal });
            controller.signal.throwIfAborted();
            return response;
        })();
        pending.then(() => { metrics.completed++; }, () => { metrics.failed++; });
        slots.set(url, pending);
    }
    prepareSettings({ method: 'POST', headers: getHeaders(), body: JSON.stringify({}), cache: 'no-cache', signal: controller.signal }, { planPromise: plan, fetchImpl });
    return active;
}
