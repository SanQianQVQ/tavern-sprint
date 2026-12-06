const INSTANCE = Symbol.for('tavern-sprint.avatar-hints');
export const AVATAR_TEMPLATES = ['#character_template img', '#user_avatar_template img', '#inline_avatar_template img'];

/** Set hints before native template clones receive their image URLs. */
export function installAvatarHints({ document = globalThis.document, globals = globalThis, metrics } = {}) {
    if (globals[INSTANCE]) {
        if (metrics) metrics.avatarTemplates = globals[INSTANCE].templates;
        return globals[INSTANCE];
    }
    if (!('loading' in (globals.HTMLImageElement?.prototype ?? {}))) return null;
    let resolveReady;
    const ready = new Promise(resolve => { resolveReady = resolve; });
    const pagehide = event => { if (!event.persisted) runtime.dispose({ restore:false }); };
    function prepare() {
        const found = AVATAR_TEMPLATES.every(selector => document?.querySelector(selector));
        if (!found && document.readyState === 'loading') return;
        document.removeEventListener('readystatechange', prepare);
        if (!found) { runtime.dispose(); return; }
        const images = [...document.querySelectorAll(AVATAR_TEMPLATES.join(','))];
        for (const image of images) {
            image.setAttribute('data-tavern-sprint-avatar', JSON.stringify([image.getAttribute('loading'), image.getAttribute('decoding')]));
            image.setAttribute('loading', 'lazy');
            image.setAttribute('decoding', 'async');
        }
        runtime.templates = images.length;
        if (metrics) metrics.avatarTemplates = images.length;
        resolveReady(true);
    }
    const runtime = {
        ready, templates: 0,
        dispose({ restore = true } = {}) {
            if (globals[INSTANCE] !== runtime) return;
            document.removeEventListener('readystatechange', prepare);
            globals.removeEventListener?.('pagehide', pagehide);
            // Clones inherit restoration metadata, without retaining removed lists.
            // Discarded pages must not turn deferred images eager during navigation.
            const images = restore ? document.querySelectorAll('[data-tavern-sprint-avatar]') : [];
            for (const image of images) {
                const previous = JSON.parse(image.getAttribute('data-tavern-sprint-avatar'));
                for (const [index, attribute, ours] of [[0, 'loading', 'lazy'], [1, 'decoding', 'async']]) {
                    if (image.getAttribute(attribute) !== ours) continue;
                    if (previous[index] === null) image.removeAttribute(attribute);
                    else image.setAttribute(attribute, previous[index]);
                }
                image.removeAttribute('data-tavern-sprint-avatar');
            }
            delete globals[INSTANCE];
            resolveReady(false);
        },
    };
    globals[INSTANCE] = runtime;
    globals.addEventListener?.('pagehide', pagehide);
    // An async head entry can precede the templates. Parser completion does not
    // wait for deferred modules, unlike DOMContentLoaded, so plan consumers cannot deadlock.
    document.addEventListener('readystatechange', prepare);
    prepare();
    return runtime;
}
