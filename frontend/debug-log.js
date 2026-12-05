import { errorMetadata, pluginFrames } from '../shared/debug-data.js';

/** Metadata only; never intercept console, fetch, request bodies or other extensions. */
export function installDebugLog(globals = globalThis) {
    const entries = []; let dropped = 0, disposed = false;
    const startedAt = new Date().toISOString();
    function record(operation, error) {
        if (disposed) return;
        entries.push({time:new Date().toISOString(),operation,error:errorMetadata(error)});
        if (entries.length > 200) { entries.shift(); dropped++; }
    }
    const onError = event => {
        if (pluginFrames(`${event.filename}:1:1`).length || pluginFrames(event.error?.stack).length) record('uncaught-error',event.error);
    };
    const onRejection = event => { if (pluginFrames(event.reason?.stack).length) record('unhandled-rejection',event.reason); };
    globals.addEventListener('error',onError);
    globals.addEventListener('unhandledrejection',onRejection);
    return {record, snapshot:()=>({startedAt,dropped,entries:structuredClone(entries)}), dispose() {
        disposed = true; globals.removeEventListener('error',onError); globals.removeEventListener('unhandledrejection',onRejection);
        entries.length = 0;
    }};
}
