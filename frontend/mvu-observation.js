/** Resource Timing's 300-byte overhead also represents a validated cached response. */
export function classifyMvuTiming(entry) {
    if (entry.responseStatus >= 400) return { source:'failed', transferBytes:null };
    if (entry.workerStart > 0 || !(entry.responseStart > 0)) return { source:'unknown', transferBytes:null };
    if (entry.transferSize === 0 && entry.decodedBodySize > 0) return { source:'http-cache', transferBytes:0 };
    if (entry.transferSize > 0 && entry.encodedBodySize > 0) return { source:entry.transferSize === 300 ? 'revalidated' : 'network', transferBytes:entry.transferSize };
    return { source:'unknown', transferBytes:null };
}

/** Observe original module/script loads, including accessible helper srcdoc frames. */
export function observeMvuLoads({ globals, accepts, warmedAt, onChange }) {
    const documents = new Map(), frames = new Map(), pending = new Set(), loads = [];
    let since = Date.now(), generation = 0, closed = false;
    function workerResult(win, entry, record) {
        let controller;
        try { controller = win.navigator.serviceWorker?.controller; } catch { return; }
        if (!controller) return;
        // Outer ServiceWorker timing never proves its internal response source.
        Object.assign(record, { source:'unknown', transferBytes:null, evidence:'service-worker-unconfirmed' });
        if (!controller.scriptURL.endsWith('/api/plugins/tavern-sprint/asset-worker.js') || !win.MessageChannel) return;
        const channel = new win.MessageChannel(), current = generation;
        const finish = () => { globals.clearTimeout(timer); channel.port1.close(); channel.port2.close(); pending.delete(finish); };
        const timer = globals.setTimeout(finish, 3000); pending.add(finish);
        channel.port1.onmessage = event => {
            const result = event.data?.load;
            if (!closed && current === generation && result && result.url === record.url
                && ['http-cache','network','revalidated','cache-storage','unknown','failed'].includes(result.source)) {
                record.source = result.source; record.evidence = 'service-worker';
                record.transferBytes = Number.isFinite(result.transferBytes) && result.transferBytes >= 0 ? result.transferBytes : null;
                onChange();
            }
            finish();
        };
        try {
            // Page and worker clocks can differ by several milliseconds. The worker
            // still requires one unique record for this client and exact URL.
            controller.postMessage({ type:'tavern-sprint-mvu-load', url:record.url, after:record.startedAt - 100,
                before:win.performance.timeOrigin + entry.responseEnd + 100 }, [channel.port2]);
        } catch { finish(); }
    }
    function detach(document) {
        const state = documents.get(document); if (!state) return;
        state.observer?.disconnect(); state.mutations?.disconnect(); document.removeEventListener('load', state.load, true);
        documents.delete(document);
        for (const [frame, child] of [...frames]) if (frame.ownerDocument === document) { frames.delete(frame); detach(child); }
    }
    function attach(win, frame) {
        let document;
        try { document = win.document; if (!document) return; } catch {
            if (frame) { detach(frames.get(frame)); frames.delete(frame); }
            return;
        }
        if (closed || (!documents.has(document) && documents.size >= 64)) return;
        if (frame) {
            const previous = frames.get(frame); if (previous && previous !== document) detach(previous);
            frames.set(frame, document);
        }
        if (closed || documents.has(document) || documents.size >= 64) return;
        const performance = win.performance;
        const state = { seen:new Set() }; documents.set(document, state);
        if (win.PerformanceObserver) {
            state.observer = new win.PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    const startedAt = performance.timeOrigin + entry.startTime;
                    if (closed || startedAt < since || entry.initiatorType !== 'script' || !accepts(entry.name)) continue;
                    const key = `${entry.name}:${entry.startTime}`;
                    if (state.seen.has(key)) continue;
                    state.seen.add(key); if (state.seen.size > 64) state.seen.delete(state.seen.values().next().value);
                    const completedAt = warmedAt(entry.name);
                    const record = { url:entry.name, startedAt, duration:entry.duration,
                        evidence:'resource-timing', prewarmed:Number.isFinite(completedAt) && completedAt <= startedAt, ...classifyMvuTiming(entry) };
                    loads.push(record); if (loads.length > 32) loads.shift();
                    workerResult(win, entry, record); onChange();
                }
            });
            try { state.observer.observe({ type:'resource', buffered:true }); }
            catch { state.observer.disconnect(); state.observer = null; }
        }
        const visit = node => {
            if (node.nodeType !== 1) return;
            if (node.tagName === 'IFRAME') attach(node.contentWindow, node);
            for (const child of node.querySelectorAll('iframe')) attach(child.contentWindow, child);
        };
        state.load = event => { if (event.target.tagName === 'IFRAME') attach(event.target.contentWindow, event.target); };
        document.addEventListener('load', state.load, true);
        if (win.MutationObserver && document.documentElement) {
            state.mutations = new win.MutationObserver(records => {
                for (const [frame, doc] of frames) if (!frame.isConnected) { detach(doc); frames.delete(frame); }
                for (const record of records) for (const node of record.addedNodes) visit(node);
            });
            state.mutations.observe(document.documentElement, { childList:true, subtree:true });
        }
        if (document.documentElement) visit(document.documentElement);
    }
    if (globals.document) attach(globals);
    return {
        snapshot: () => ({ supported:[...documents.values()].some(state=>!!state.observer), frames:documents.size, loads:loads.map(load=>({...load})) }),
        reset() { since = Date.now(); generation++; loads.length = 0; for (const finish of [...pending]) finish(); onChange(); },
        dispose() { closed = true; generation++; for (const finish of [...pending]) finish(); for (const document of [...documents.keys()]) detach(document); frames.clear(); },
    };
}
