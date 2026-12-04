/** Delay only the initial, hidden system gallery. All later renders stay synchronous. */
export async function prepareBackgroundGallery({ planPromise = globalThis.__tavernSprintPlan, document = globalThis.document, globals = globalThis } = {}) {
    if (!planPromise) return null;
    const plan = await planPromise;
    if (plan?.providers?.backgroundGalleryLazy !== 'tavern' || plan?.capabilities?.backgroundGalleryLazy?.supported !== true) return null;
    const drawer = document.getElementById('Backgrounds');
    if (!drawer) return null;
    let pending, materialized = false, disposed = false;
    const api = {
        defer(render) {
            if (disposed || materialized || !drawer.classList.contains('closedDrawer')) return false;
            pending = render;
            return true;
        },
        flush() {
            materialized = true;
            observer.disconnect();
            const render = pending;
            pending = undefined;
            render?.();
        },
        dispose() { if (disposed) return; disposed = true; api.flush(); },
        snapshot: () => ({ deferred: Boolean(pending), materialized, disposed }),
    };
    const observer = new globals.MutationObserver(() => {
        if (!drawer.classList.contains('closedDrawer')) api.flush();
    });
    observer.observe(drawer, { attributes: true, attributeFilter: ['class'] });
    globals.__tavernSprintBackgroundGallery = api;
    return api;
}
