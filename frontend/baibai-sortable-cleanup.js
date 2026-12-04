const LISTS = '#completion_prompt_manager_list.bai-bai-toolkit-preset-drag-ready, .bai-bai-preset-group-list';
const RELEASE_EVENTS = ['pointerup', 'pointercancel', 'mouseup', 'touchend', 'touchcancel', 'dragend', 'drop', 'end', 'unchoose'];

/** Reclaim only detached BBTools preset Sortables left registered by its Vue wrapper. */
export function installBaibaiSortableCleanup({ document, globals = document?.defaultView, metrics = {} } = {}) {
    metrics.baibaiSortablesDestroyed ??= 0;
    // This static container survives PromptManager.renderPromptManager() and BBTools remounts.
    const root = document?.querySelector('#completion_prompt_manager');
    if (!root || typeof globals?.MutationObserver !== 'function') {
        metrics.baibaiSortableCleanupStatus = 'unavailable';
        return () => {};
    }
    metrics.baibaiSortableCleanupStatus = 'observing';
    const pending = new Set();
    let timer = null;
    let disposed = false;

    function registeredInstance(el) {
        const ctor = el.__draggable_component__?.sortableInstance?.constructor;
        if (typeof ctor?.get !== 'function') return null;
        // sortableInstance is a Vue proxy; destroy must run on the raw registered instance.
        const instance = ctor.get(el);
        if (instance?.el !== el || typeof instance.destroy !== 'function' || typeof instance.option !== 'function') return null;
        const group = instance.option('group')?.name;
        return group === 'bai-bai-preset-prompts' || group === 'bai-bai-global-library' ? { instance, ctor } : null;
    }

    function flush() {
        timer = null;
        const detached = [];
        for (const el of pending) {
            const registered = !el.isConnected && registeredInstance(el);
            if (!registered) pending.delete(el);
            else detached.push({ el, ...registered });
        }
        // Sortable.destroy() clears its library-wide drag state, even for a different list.
        if (detached.some(({ ctor }) => ctor.active || ctor.dragged)) return;
        for (const { el, instance } of detached) {
            pending.delete(el);
            instance.destroy();
            metrics.baibaiSortablesDestroyed++;
        }
    }

    function schedule() {
        if (!disposed && pending.size && timer === null) timer = globals.setTimeout(flush, 0);
    }

    const observer = new globals.MutationObserver(records => {
        for (const record of records) {
            for (const removed of record.removedNodes) {
                if (removed.nodeType !== 1) continue;
                if (removed.matches(LISTS)) pending.add(removed);
                for (const el of removed.querySelectorAll(LISTS)) pending.add(el);
            }
        }
        schedule();
    });
    observer.observe(root, { childList: true, subtree: true });
    // Capture the release even when a drag handler stops propagation. Run after its cleanup.
    for (const event of RELEASE_EVENTS) document.addEventListener(event, schedule, true);

    return () => {
        if (disposed) return;
        disposed = true;
        observer.disconnect();
        for (const event of RELEASE_EVENTS) document.removeEventListener(event, schedule, true);
        if (timer !== null) globals.clearTimeout(timer);
        timer = null;
        pending.clear();
        metrics.baibaiSortableCleanupStatus = 'disposed';
    };
}
