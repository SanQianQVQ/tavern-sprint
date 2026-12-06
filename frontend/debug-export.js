import { projectDiagnostics, safeVersion } from '../shared/debug-data.js';

export async function buildDebugBundle({diagnostics, environment = {}, log, sensitive = {}, fetchImpl = globalThis.fetch, signal}) {
    // Loaded only after an explicit export; no CDN or startup compression cost.
    const { zipSync, strToU8 } = await import('./vendor/fflate.js');
    signal?.throwIfAborted();
    const exportedAt = new Date().toISOString();
    const browser = /(?:Firefox|Edg|Chrome|Version)\/[\d.]+/.exec(environment.userAgent || '')?.[0] || 'unknown';
    const manifest = {format:1,exportedAt,frontendVersion:safeVersion(environment.frontendVersion),serverVersion:safeVersion(environment.serverVersion),hostVersion:safeVersion(environment.hostVersion),browser,
        included:Object.keys(sensitive),server:{status:'unavailable'}};
    let server = null;
    const timeout = AbortSignal.timeout(5000);
    const requestSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
    try {
        const response = await fetchImpl('/api/plugins/tavern-sprint/debug', {cache:'no-store',signal:requestSignal});
        if (!response.ok) manifest.server.httpStatus = response.status;
        else {
            const value = await response.json();
            if (value?.format !== 1) manifest.server.reason = 'unsupported-response';
            else { server = value; manifest.server = {status:'included'}; }
        }
    } catch { manifest.server.reason = timeout.aborted ? 'timeout' : 'network-error'; }
    signal?.throwIfAborted();
    const files = {
        'manifest.json':manifest, 'diagnostics.json':projectDiagnostics(diagnostics), 'browser-log.json':log,
        'server.json':server || manifest.server, ...sensitive,
    };
    const data = Object.fromEntries(Object.entries(files).map(([name,value])=>[name,strToU8(JSON.stringify(value,null,2))]));
    data['README.txt'] = strToU8(`TavernSprint debug bundle\nExported: ${exportedAt}\n\nDefault files contain allowlisted counters and plugin error metadata only. Free-form error messages, URLs, credentials and account identifiers are omitted. No terminal logs are read. Browser logs start when this page loads the plugin; refresh clears them. Server failures are limited to this account, the latest 200 entries within 30 minutes (up to 32 accounts in server memory). Missing/expired history is not proof of no errors.\n\nServer collection: ${JSON.stringify(manifest.server)}\nOpt-in files: ${manifest.included.join(', ') || 'none'}\nOpt-in chat/card/request data may contain private text. Authentication fields are excluded; secrets typed in prose cannot be reliably detected. Inspect these files before sharing. Requests are native generation-event snapshots, not a wire capture or proof of a successful request. Attach reproduction steps and expected/actual behavior to your bug report. Nothing is uploaded automatically.\n`);
    return {bytes:zipSync(data,{level:6}),filename:`tavern-sprint-debug-${exportedAt.replace(/[:.]/g,'-')}.zip`,manifest};
}
