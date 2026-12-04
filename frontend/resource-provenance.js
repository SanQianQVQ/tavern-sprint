/** Passive evidence from rendered resource elements and accessible embedded frontends.
 * This records observed use, never guesses an initiator from the selected character.
 */
export function installResourceProvenance({ globals = globalThis, signal } = {}) {
    const document = globals.document, documents = new Map(), frames = new Map(), queue = new Map();
    let closed = false, timer, sending = false, started = false;
    const pageSource = { kind: 'page', id: 'page', label: '' };
    function externalUrl(value, base) {
        try {
            const url = new URL(value, base);
            if (!['https:', 'http:'].includes(url.protocol) || url.origin === globals.location.origin || url.username || url.password) return null;
            url.hash = '';return url.href;
        } catch { return null; }
    }
    function messageSource(node) {
        const messageElement = node.closest?.('#chat .mes');
        if (!messageElement) return node.closest?.('#chat') ? null : pageSource;
        if (!node.closest('.mes_text, .mes_media_wrapper')) return null;
        const context = globals.SillyTavern?.getContext?.(), id = messageElement.getAttribute('mesid');
        if (!/^\d+$/.test(id || '')) return null;
        const message = context?.chat?.[Number(id)];
        if (!message || message.is_user || message.is_system || messageElement.getAttribute('is_user') !== 'false'
            || messageElement.getAttribute('is_system') !== 'false' || messageElement.getAttribute('ch_name') !== message.name) return null;
        if (context.groupId && !message.original_avatar) return null;
        const character = message.original_avatar ? { avatar: message.original_avatar, name: message.name } : context.characters?.[context.characterId];
        if (!character?.avatar) return null;
        // Native message avatars provide independent evidence across chat switches.
        const avatar = messageElement.querySelector('.avatar img');
        let file;try { file = new URL(avatar?.src, document.baseURI).searchParams.get('file'); } catch { return null; }
        if (file !== character.avatar) return null;
        return { kind: 'character', id: character.avatar, label: character.name || character.avatar };
    }
    function observeUrl(value, source, base) {
        if (closed || !source) return;
        const url = externalUrl(value, base);if (!url || url.length > 8192 || source.id.length > 512 || source.label.length > 256) return;
        let sources = queue.get(url);if (!sources) queue.set(url, sources = new Map());
        if (sources.has(`${source.kind}:${source.id}`) || sources.size < 8) sources.set(`${source.kind}:${source.id}`, source);else sources.truncated = true;
        if (queue.size > 256) queue.delete(queue.keys().next().value);
        if (!timer && !sending) timer = globals.setTimeout(() => { timer = undefined;void flush(); }, 0);
    }
    async function flush() {
        if (closed || sending) return;
        const runtime = globals.__tavernSprintAssetCache;
        if (!runtime?.snapshot().active || !runtime.snapshot().sourceTracking || typeof runtime.reportSources !== 'function') { queue.clear();return; }
        const entries = [...queue].slice(0, 64).map(([url, sources]) => ({ url, sources: [...sources.values()], truncated: sources.truncated === true }));
        for (const entry of entries) queue.delete(entry.url);
        if (!entries.length) return;
        sending = true;
        try { await runtime.reportSources(entries, { signal }); }
        catch { /* Observation must never alter resource loading or cache admission. */ }
        finally { sending = false;if (!closed && queue.size) timer = globals.setTimeout(() => { timer = undefined;void flush(); }, 0); }
    }
    function releaseDocument(doc) {
        const record = documents.get(doc);if (!record) return;
        record.mutations.disconnect();record.performance?.disconnect();for (const event of ['load', 'loadeddata']) doc.removeEventListener(event, record.onLoad, true);documents.delete(doc);
    }
    function prune() {
        for (const [frame, record] of frames) if (!frame.isConnected) {
            frame.removeEventListener('load', record.onLoad);if (record.document) releaseDocument(record.document);frames.delete(frame);
        }
    }
    function attachDocument(doc, owner = null, embedded = false) {
        if (closed || documents.has(doc) || documents.size >= 64 || !doc.defaultView) return;
        const view = doc.defaultView;
        const loaded = new Set(view.performance?.getEntriesByType?.('resource').map(entry => entry.name) || []);
        const sourceFor = node => embedded ? owner : messageSource(node);
        function inspect(node, didLoad = false) {
            if (closed || !node.isConnected || node.nodeType !== 1) return;
            if (node.localName === 'iframe') {
                if (frames.has(node) || frames.size >= 64) return;
                const record = { document: null, onLoad: () => {
                    if (record.document) releaseDocument(record.document);
                    if (!node.isConnected || closed) return;
                    try {
                        const child = node.contentDocument;
                        if (child) { record.document = child;attachDocument(child, sourceFor(node), true); }
                    } catch { /* Cross-origin and opaque sandbox documents stay unattributed. */ }
                } };
                frames.set(node, record);node.addEventListener('load', record.onLoad);record.onLoad();return;
            }
            if (!['img', 'script', 'link', 'source', 'video', 'audio'].includes(node.localName)) return;
            const url = node.currentSrc || node.src || (node.localName === 'link' ? node.href : null);
            if (url && (didLoad || loaded.has(url) || (node.localName === 'img' && node.complete && node.naturalWidth > 0))) observeUrl(url, sourceFor(node), doc.baseURI);
        }
        function scan(root) {
            inspect(root);
            for (const node of root.querySelectorAll?.('img,script[src],link[href],iframe,video,audio,source') || []) inspect(node);
        }
        const onLoad = event => inspect(event.target, true);
        const mutations = new view.MutationObserver(records => {
            prune();
            for (const record of records) {
                if (record.type === 'attributes') inspect(record.target);
                else for (const node of record.addedNodes) scan(node);
            }
        });
        let performance;
        if (embedded && owner) {
            for (const url of loaded) observeUrl(url, owner, doc.baseURI);
            if (view.PerformanceObserver) {
                performance = new view.PerformanceObserver(list => { for (const entry of list.getEntries()) observeUrl(entry.name, owner, doc.baseURI); });
                performance.observe({ type: 'resource', buffered: true });
            }
        }
        documents.set(doc, { mutations, performance, onLoad });
        for (const event of ['load', 'loadeddata']) doc.addEventListener(event, onLoad, true);
        mutations.observe(doc, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'href'] });scan(doc);
    }
    function start() {
        if (closed || !document || !globals.MutationObserver) return;
        const runtime = globals.__tavernSprintAssetCache;
        if (started) { if (!runtime?.snapshot().active) dispose();return; }
        if (!runtime?.snapshot().active || !runtime.snapshot().sourceTracking) return;
        started = true;attachDocument(document);
    }
    function dispose() {
        if (closed) return;closed = true;globals.clearTimeout(timer);queue.clear();
        for (const doc of documents.keys()) releaseDocument(doc);
        for (const [frame, record] of frames) frame.removeEventListener('load', record.onLoad);
        frames.clear();globals.removeEventListener?.('tavern-sprint:asset-cache-status', start);
        signal?.removeEventListener('abort', dispose);
    }
    globals.addEventListener?.('tavern-sprint:asset-cache-status', start);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose();else start();
    return { dispose };
}
