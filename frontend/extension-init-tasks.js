const abortError = () => new DOMException('Extension initialization task cancelled', 'AbortError');

/** Opt-in cooperative scheduling. Extensions retain their own listeners, state and open controls. */
export function createExtensionInitApi({ planPromise, globals = globalThis, yieldTask = () => new Promise(resolve => globals.setTimeout(resolve, 0)) } = {}) {
    const panels = new Map(), batches = new Map();
    let enabled = false, settled = false, disposed = false, disabled = false;
    const ready = Promise.resolve(planPromise).then(plan => {
        enabled = !disabled && plan?.providers?.extensionInitTasks === 'tavern' && plan?.capabilities?.extensionInitTasks?.supported === true;
    }, () => {}).then(() => { settled = true; return enabled; });
    function validate(id, callback) {
        if (disposed) throw new Error('Extension initialization API is disposed');
        if (typeof id !== 'string' || !id.trim() || typeof callback !== 'function') throw new TypeError('A stable task id and callback are required');
    }
    function report(error, onError) {
        if (error?.name === 'AbortError') return;
        if (onError) {
            try { onError(error); }
            catch (observerError) { globals.console?.warn('[TavernSprint] Extension error observer failed', observerError); }
        } else globals.console?.warn('[TavernSprint] Extension initialization failed', error);
    }
    const api = {
        version: 1,
        registerPanel({ id, mount, onError } = {}) {
            validate(id, mount);
            if (panels.has(id)) throw new Error(`Panel already registered: ${id}`);
            const controller = new AbortController();
            let state = 'registered', work, cleanup;
            function releaseCleanup() {
                const release = cleanup;
                cleanup = undefined;
                try { if (typeof release === 'function') release(); }
                catch (error) { report(error, onError); }
            }
            const handle = {
                open() {
                    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
                    if (work) return work;
                    state = 'mounting';
                    work = (async () => {
                        try {
                            cleanup = await mount({ signal: controller.signal });
                            controller.signal.throwIfAborted();
                            state = 'ready';
                        } catch (error) {
                            if (controller.signal.aborted) releaseCleanup();
                            else state = 'failed';
                            report(error, onError);
                            throw error;
                        }
                    })();
                    // Optional background mounting still has an explicit open() rejection path.
                    work.catch(() => {});
                    return work;
                },
                dispose() {
                    if (controller.signal.aborted) return;
                    controller.abort(abortError()); state = 'disposed';
                    try { releaseCleanup(); }
                    finally { panels.delete(id); }
                },
                snapshot: () => ({ id, state }),
            };
            panels.set(id, handle);
            ready.then(() => {
                if (state !== 'registered') return;
                if (enabled) state = 'waiting';
                else handle.open().catch(() => {});
            });
            return handle;
        },
        runBatch({ id, items, run, signal, onError } = {}) {
            validate(id, run);
            if (!Array.isArray(items)) throw new TypeError('Batch items must be an array');
            batches.get(id)?.cancel();
            const controller = new AbortController();
            const cancel = () => controller.abort(signal?.reason || abortError());
            if (signal?.aborted) cancel();
            else signal?.addEventListener('abort', cancel, { once: true });
            const total = items.length;
            let pendingItems = items;
            items = undefined;
            let state = 'queued', completed = 0;
            const task = {
                cancel,
                snapshot: () => ({ id, state, completed, total }),
                done: undefined,
            };
            batches.set(id, task);
            task.done = (async () => {
                try {
                    await ready;
                    controller.signal.throwIfAborted(); state = 'running';
                    let chunkStarted = performance.now(), chunkCount = 0;
                    for (const item of pendingItems) {
                        controller.signal.throwIfAborted();
                        await run(item, { signal: controller.signal });
                        controller.signal.throwIfAborted();
                        completed++; chunkCount++;
                        if (enabled && completed < total && (chunkCount >= 16 || performance.now() - chunkStarted >= 8)) {
                            await yieldTask();
                            chunkCount = 0; chunkStarted = performance.now();
                        }
                    }
                    state = 'complete';
                } catch (error) {
                    state = controller.signal.aborted ? 'cancelled' : 'failed';
                    report(error, onError);
                    throw error;
                } finally {
                    pendingItems = undefined;
                    signal?.removeEventListener('abort', cancel);
                    if (batches.get(id) === task) batches.delete(id);
                }
            })();
            task.done.catch(() => {});
            return task;
        },
        disable() {
            disabled = true; enabled = false;
            for (const panel of panels.values()) if (['registered','waiting'].includes(panel.snapshot().state)) panel.open().catch(() => {});
        },
        cancelBatches() { for (const task of batches.values()) task.cancel(); },
        snapshot: () => ({ enabled, settled, disposed, panels: [...panels.values()].map(panel => panel.snapshot()), tasks: [...batches.values()].map(task => task.snapshot()) }),
        dispose() {
            if (disposed) return;
            disposed = true;
            try { for (const panel of panels.values()) panel.dispose(); }
            finally { api.cancelBatches(); }
        },
    };
    return api;
}

export function installExtensionInitApi({ globals = globalThis, planPromise = globals.__tavernSprintPlan } = {}) {
    if (globals.tavernSprintInit) return globals.tavernSprintInit;
    const api = createExtensionInitApi({ globals, planPromise });
    globals.tavernSprintInit = api;
    // A cached page keeps its mounted UI; outstanding historical work cannot survive navigation.
    globals.addEventListener?.('pagehide', () => api.cancelBatches());
    return api;
}
