// Standalone classic worker: kept aligned with shared/terms.js by regression tests.
const CONSENT_VERSION = '2026-12-05';
const API = '/api/plugins/tavern-sprint';
const PREFIX = 'tavern-sprint-assets-v1-';
const BINDINGS = `${PREFIX}clients`;
const POLICIES = 'tavern-sprint-asset-policies-v1';
const META = '/__tavern_sprint_assets__/';
const IDENTITY = new Set(['/api/users/login','/api/users/logout']);
const MAX_FILE = 32*1024*1024;
const MAX_BYTES = 256*1024*1024;
const MAX_CLIENTS = 64;
const MAX_EXTERNAL_WRITES = 4;
const MAX_OPAQUE_ENTRIES = 16;
const MAX_BACKGROUND_UPDATES = 32;
const EXTERNAL_REVISION = /^external-v2:(immutable|character|mvu):(omit|same-origin):([a-z]+):(\d+)$/;
const LEGACY_EXTERNAL_PATH = /\.(?:m?js|css|woff2?|ttf|m4a|mp3|ogg|wav|webm|png|jpe?g|webp|svg|gif)$/i;
const AUTH_QUERY = /^(?:authorization|(?:access[_-]?|auth[_-]?)?token|api[_-]?key|jwt|signature|sig|(?:x-amz|x-goog|x-oss)-(?:signature|credential|security-token))$/i;
const NATIVE_EXTERNAL_HEADERS = new Set(['accept', 'accept-language', 'accept-encoding', 'origin', 'referer', 'priority', 'user-agent', 'dnt']);
const THUMBNAIL_WRITES = new Map([
    ...['create','edit','edit-avatar','rename','delete','import','duplicate'].map(action => [`/api/characters/${action}`, 'avatar']),
    ...['upload','delete'].map(action => [`/api/avatars/${action}`, 'persona']),
    ...['upload','rename','delete'].map(action => [`/api/backgrounds/${action}`, 'bg']),
]);
function thumbnailAddress(url) {
    if (url.pathname !== '/thumbnail' || [...url.searchParams.keys()].some(name => !['type','file','animated','t'].includes(name))) return null;
    if ([...url.searchParams.keys()].some(name => url.searchParams.getAll(name).length !== 1)) return null;
    const type = url.searchParams.get('type'), file = url.searchParams.get('file');
    if (!['avatar','persona','bg'].includes(type) || !file || /[\\/\0]/.test(file) || file === '.' || file === '..') return null;
    const query = new URLSearchParams({type,file});
    if (url.searchParams.get('animated') === 'true') query.set('animated','true');
    return {url:'/thumbnail?' + query, type, file, stamp:url.searchParams.get('t') || ''};
}
const CHARACTER_KINDS = new Set(['image', 'script', 'style', 'font', 'html']);

// The preloader and native imports share only these public, anonymous CORS bundles.
function mvuUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return null;
        const cdn = /^(?:cdn|testingcf|fastly|gcore)\.jsdelivr\.net$/.test(url.hostname)
            && /^\/gh\/MagicalAstrogy\/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle\.js$/.test(url.pathname);
        const raw = url.hostname === 'raw.githubusercontent.com' && /^\/MagicalAstrogy\/MagVarUpdate\/[^/]+\/artifact\/bundle\.js$/.test(url.pathname);
        return cdn || raw ? url.href : null;
    } catch { return null; }
}

function externalCandidate(request) {
    // Keep no-store and application-specific request headers entirely native.
    // An explicit revalidation still uses the original request, then drops the stale copy.
    const control = request.headers.get('cache-control') || '';
    const pragma = request.headers.get('pragma') || '';
    const revalidate = request.cache === 'reload' || request.cache === 'no-cache'
        || /(?:^|,)\s*(?:no-cache|max-age\s*=\s*0)\s*(?:,|$)/i.test(control) || /^no-cache$/i.test(pragma);
    const opaque = request.mode === 'no-cors' && ['image', 'script', 'style'].includes(request.destination);
    if ((!opaque && (request.mode !== 'cors' || !['omit', 'same-origin'].includes(request.credentials)))
        || !['default', 'reload', 'no-cache'].includes(request.cache) || /(?:^|,)\s*no-store\s*(?:,|$)/i.test(control) || request.integrity
        || [...request.headers.keys()].some(name => !NATIVE_EXTERNAL_HEADERS.has(name) && !name.startsWith('sec-')
            && !(revalidate && ['cache-control', 'pragma'].includes(name)))) return null;
    const url = new URL(request.url);
    const secure = url.protocol === 'https:', loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((!secure && !loopback) || url.username || url.password || /^\/api(?:\/|$)/i.test(url.pathname)
        || [...url.searchParams.keys()].some(name => AUTH_QUERY.test(name))) return null;
    url.hash = '';
    const kind = request.destination || (/\.html?$/i.test(url.pathname) ? 'html' : 'fetch');
    const immutable = secure && LEGACY_EXTERNAL_PATH.test(url.pathname);
    const compatibilityVariant = JSON.stringify([request.mode, request.credentials, kind, request.referrer, request.referrerPolicy, request.redirect, [...request.headers].sort(([a], [b]) => a.localeCompare(b))]);
    return immutable || CHARACTER_KINDS.has(kind) ? { url: url.href, kind, immutable, opaque, credentials: request.credentials, revalidate, compatibilityVariant } : null;
}
function matchesExternalType(response, kind) {
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (kind === 'image') return mime.startsWith('image/');
    if (kind === 'script') return /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(mime);
    if (kind === 'style') return mime === 'text/css';
    if (kind === 'font') return mime.startsWith('font/') || /^application\/(?:font-woff2?|x-font-ttf|vnd\.ms-fontobject)$/.test(mime);
    return kind === 'html' && (mime === 'text/html' || mime === 'application/xhtml+xml');
}
function externalFreshness(response, startedAt, receivedAt) {
    const headers = response.headers, control = headers.get('cache-control') || '';
    // A filtered CORS response can hide Vary and freshness headers entirely.
    // Only treat absence as meaningful when the visible exposure policy confirms it.
    const exposed = (headers.get('access-control-expose-headers') || '').toLowerCase().split(',').map(value => value.trim());
    if (!exposed.includes('*') && !['vary', 'age', 'date'].every(name => headers.has(name) || exposed.includes(name))) return null;
    if (control.includes('"')) return null;
    const directives = control.toLowerCase().split(',').map(value => value.trim());
    const names = directives.map(value => value.split('=')[0].trim());
    const maxAges = directives.filter((_, index) => names[index] === 'max-age');
    if (!directives.includes('public') || names.some(name => ['private', 'no-store', 'no-cache'].includes(name)) || maxAges.length !== 1) return null;
    const ttl = /^max-age\s*=\s*(\d+)$/.exec(maxAges[0]);
    const age = headers.get('age') ?? '0', date = headers.get('date');
    if (!ttl || !/^\d+$/.test(age) || !Number.isSafeInteger(Number(age))) return null;
    const freshness = Number(ttl[1]) * 1000, apparentAge = date === null ? 0 : Math.max(0, receivedAt - Date.parse(date));
    const ageAtReceipt = Math.max(apparentAge, Number(age) * 1000 + Math.max(0, receivedAt - startedAt));
    const expiresAt = receivedAt + freshness - ageAtReceipt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= receivedAt) return null;
    const vary = (headers.get('vary') || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
    if (vary.some(value => value !== 'accept-encoding')) return null;
    return { immutable: directives.includes('immutable'), expiresAt };
}
function externalRecord(address) {
    const revision = new URL(address).searchParams.get('revision');
    if (revision?.startsWith('external-v3:')) {
        const match = /^external-v3:(opaque|readable):(.*)$/.exec(revision);
        if (!match) return null;
        try {
            const variant = decodeURIComponent(match[2]), [mode, credentials, kind] = JSON.parse(variant);
            if (!['cors','no-cors'].includes(mode) || !['omit','same-origin','include'].includes(credentials) || !CHARACTER_KINDS.has(kind)) return null;
            return { compatibility:true, opaque:match[1] === 'opaque', mode, credentials, kind, expiresAt:Infinity, variant:'compat:' + variant };
        } catch { return null; }
    }
    const match = EXTERNAL_REVISION.exec(revision);
    if (!match) return null;
    const [, tier, credentials, kind, expiresAt] = match;
    return { tier, credentials, kind, expiresAt: Number(expiresAt), variant: tier === 'mvu' ? 'mvu' : `${credentials}:${kind}` };
}

export function rangeResponse(response, header, ifRange) {
    if(!header || (ifRange && ifRange!==response.headers.get('etag')))return Promise.resolve(response);
    return (async()=>{
        const match=/^bytes=(\d*)-(\d*)$/.exec(header);
        if(!match||(!match[1]&&!match[2]))return response;
        const body=await response.arrayBuffer(),size=body.byteLength;
        let start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
        let end=match[1]?(match[2]?Math.min(size-1,Number(match[2])):size-1):size-1;
        const headers=new Headers(response.headers);headers.delete('content-encoding');headers.set('accept-ranges','bytes');
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size){headers.set('content-range',`bytes */${size}`);headers.set('content-length','0');return new Response(null,{status:416,headers});}
        headers.set('content-range',`bytes ${start}-${end}/${size}`);headers.set('content-length',String(end-start+1));
        return new Response(body.slice(start,end+1),{status:206,headers});
    })();
}
async function boundedBody(response, limit, { sizeOnly = false, onBytes } = {}) {
    const reader = response.body?.getReader();
    const chunks = [];
    let length = 0;
    if (reader) {
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                length += value.length;onBytes?.(length);
                if (length > limit) throw new Error('Static resource exceeds cache budget');
                if (!sizeOnly) chunks.push(value);
            }
        } catch (error) {
            // A teed clone must not wait for its sibling stream to be consumed.
            void reader.cancel().catch(() => {});
            throw error;
        } finally { reader.releaseLock(); }
    }
    if (sizeOnly) return length;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
}
function normalizedResponse(bytes,response,item) {
    const headers=new Headers(response.headers);
    for(const key of ['content-encoding','content-range','transfer-encoding','set-cookie','vary'])headers.delete(key);
    headers.set('content-length',String(bytes.length));headers.set('cache-control','private, no-store');headers.set('accept-ranges','bytes');
    if(item)headers.set('etag',`"ts-${item.revision}"`);
    return new Response(bytes,{status:200,headers});
}
function sameRevision(a,b){return a?.revision===b?.revision;}

/** Requests retain their original URL; cache storage is partitioned by authenticated user. */
export function createAssetWorker({origin,fetchImpl=globalThis.fetch,cacheStorage=globalThis.caches,clients=globalThis.clients,registration=globalThis.registration,now=Date.now,timing=globalThis}={}) {
    const bindings=new Map(),opening=new Map(),reading=new Map(),inventories=new Map(),externalAttempts=new Map(),preparations=new Map(),metrics={hits:0,misses:0,bytes:0};
    // A bounded, in-memory journal for actual MVU requests. Never infer a hit
    // from outer ServiceWorker timing; inspect this worker's own fetch timing.
    const mvuLoads = [], mvuActive = new Map(), mvuPending = new Map();
    function mvuTrace(event) {
        const request = event.request, url = new URL(request.url);
        const cdn = /^(?:cdn|testingcf|fastly|gcore)\.jsdelivr\.net$/.test(url.hostname)
            && /^\/gh\/MagicalAstrogy\/MagVarUpdate(?:@[^/]+)?\/artifact\/bundle\.js$/.test(url.pathname);
        const raw = url.hostname === 'raw.githubusercontent.com' && /^\/MagicalAstrogy\/MagVarUpdate\/[^/]+\/artifact\/bundle\.js$/.test(url.pathname);
        if (request.method !== 'GET' || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || !(cdn || raw)) return null;
        let resolve, observer, timeout, entry, ready = false, ended = false, ambiguous = false, networkStarted;
        const record = { clientId:event.clientId, url:request.url, startedAt:timing.performance ? timing.performance.timeOrigin + timing.performance.now() : now(), source:'unknown', transferBytes:null };
        const done = new Promise(finish => { resolve = finish; });
        if (request.destination === 'script') {
            mvuLoads.push({record,done}); if (mvuLoads.length > 64) mvuLoads.shift();
        }
        const finish = (source = 'unknown', transferBytes = null) => {
            if (ended) return;
            ended = true; observer?.disconnect(); timing.clearTimeout(timeout);
            const active = mvuActive.get(request.url); active?.delete(trace); if (!active?.size) mvuActive.delete(request.url);
            Object.assign(record, {source,transferBytes}); resolve();
        };
        const classify = () => {
            if (!ready || !entry) return;
            if (ambiguous || !(entry.responseStart > 0)) return finish();
            if (entry.transferSize === 0 && entry.decodedBodySize > 0) return finish('http-cache',0);
            if (entry.transferSize > 0 && entry.encodedBodySize > 0) return finish(entry.transferSize === 300 ? 'revalidated' : 'network',entry.transferSize);
            finish();
        };
        const trace = {
            cached:false,
            ambiguous() { ambiguous = true; },
            fetch(input) {
                networkStarted = timing.performance?.now();
                let active = mvuActive.get(request.url);
                if (!active) mvuActive.set(request.url, active = new Set());
                if (active.size) { ambiguous = true; for (const other of active) other.ambiguous(); }
                active.add(trace);
                if (timing.PerformanceObserver) {
                    observer = new timing.PerformanceObserver(list => {
                        for (const value of list.getEntries()) if (value.name === request.url && value.startTime >= networkStarted) { entry = value; classify(); }
                    });
                    try { observer.observe({type:'resource'}); timeout = timing.setTimeout(finish,20000); }
                    catch { observer.disconnect(); observer = null; }
                }
                return fetchImpl(input);
            },
            finish(response) {
                ready = true;
                if (!response || response.status >= 400) return finish('failed');
                if (trace.cached) return finish('cache-storage',0);
                if (!observer) return finish();
                classify();
            },
        };
        event.waitUntil?.(done);
        return trace;
    }
    let epoch=0,activeNamespace,storageUnavailable=false,activeReads=0,activeExternalWrites=0,identityChanges=0;
    const readWaiters=[],missingPages=new Set(),missingBindings=new Map();
    let retirement;
    let lastReadWasCode=false;
    function releaseRead() {
        if(!readWaiters.length){activeReads--;return;}
        // A manifest burst must not stop all script downloads. Alternate queued
        // script/style reads with all other kinds, preserving FIFO within each.
        const alternate=readWaiters.findIndex(waiter=>waiter.code!==lastReadWasCode);
        const [next]=readWaiters.splice(alternate<0?0:alternate,1);
        lastReadWasCode=next.code;
        next.resolve();
    }
    async function acquireRead(generation,item) {
        const code=item.kind==='script'||item.kind==='style';
        if(activeReads<4){activeReads++;lastReadWasCode=code;}
        else await new Promise(resolve=>readWaiters.push({code,resolve}));
        if(generation!==epoch){releaseRead();throw new Error('Asset cache identity changed');}
    }
    let storageWrites=Promise.resolve(), pinsReady;
    const clientPins=new Map(), namespacePins=new Map(), assetMaps=new WeakMap();
    const currentGeneration = generation => { if (generation !== epoch) throw new Error('Asset cache identity changed'); };
    const pendingSources = new Map(), compatibilityRequests = new Map(), backgroundUpdates = new Map(), backgroundControllers = new Set(), backgroundOwners = new Map();
    let backgroundQueue = Promise.resolve();
    const inventorySession=`${now()}-${Math.random()}`;
    const bindingKey=id=>`${origin}${META}client/${encodeURIComponent(id)}`;
    const key=(plan,item)=>`${origin}${META}body?source=${encodeURIComponent(item.url)}&revision=${encodeURIComponent(item.revision)}&bytes=${item.bytes}`;
    const controlKey = `${origin}${META}control`;
    const policyAddress = plan => `${origin}${META}policy/${encodeURIComponent(plan.namespace)}`;
    const codeKind = item => ['script', 'style', 'document', 'data'].includes(item.kind);
    const defaults = { ttlMs: 86400000, behavior: 'cache', cdnProvider: 'none', customLabel: '', externalStrategy:'stale-while-revalidate', externalRefreshMs:600000 };
    const operation = () => ({ removedEntries: 0, removedBytes: 0, deferredEntries: 0, deferredBytes: 0, updatedEntries: 0, removedUnknownSizeEntries: 0, requiresReload: false, failures: [] });
    function descriptor(url) {
        const parsed = new URL(url, origin), extension = parsed.origin === origin && parsed.pathname.match(/^\/scripts\/extensions\/third-party\/([^/]+)\//);
        const thumbnail = parsed.origin === origin && thumbnailAddress(parsed);
        const categoryId = thumbnail ? 'thumbnails' : parsed.origin !== origin ? 'external' : extension ? 'extensions' : 'static';
        const segment = parsed.pathname.split('/').at(-1);
        let label = segment || parsed.hostname;
        try { label = decodeURIComponent(label); } catch { /* External URLs can contain literal percent signs. */ }
        const address = thumbnail ? thumbnail.url : parsed.origin === origin ? parsed.pathname : parsed.href;
        return { id: JSON.stringify(['asset', address]), categoryId,
            groupId: thumbnail ? thumbnail.type : extension ? decodeURIComponent(extension[1]) : null, path: address, label:thumbnail ? thumbnail.file : label };
    }
    const targetKey = target => target.level === 'default' ? 'default' : JSON.stringify([target.level, target.id]);
    function policyFor(state, item) {
        const result = { ...defaults }, source = Object.fromEntries(Object.keys(defaults).map(key => [key, 'default']));
        for (const target of [{ level: 'default' }, { level: 'category', id: item.categoryId }, { level: 'item', id: item.id }]) {
            for (const [name, value] of Object.entries(state.policies[targetKey(target)] || {})) { result[name] = value; source[name] = target.level; }
        }
        return { ...result, source };
    }
    function validateTarget(target) {
        if (!target || !['default', 'category', 'item'].includes(target.level)) throw new Error('无效的缓存目标');
        if (target.level === 'category' && !['worlds', 'presets', 'extensions', 'static', 'external', 'thumbnails'].includes(target.id)) throw new Error('无效的缓存分类');
        if (target.level === 'item' && (typeof target.id !== 'string' || target.id.length > 8192)) throw new Error('无效的缓存项目');
    }
    const selected = (target, item) => target.level === 'default' || (target.level === 'category' ? target.id === item.categoryId : target.id === item.id);
    // Mutation fences are fixed-size records. Per-resource timestamps and deferred
    // deletion markers live in separate empty entries, enumerable without body reads.
    async function saveControl(data) { currentGeneration(data.epoch);await data.cache.put(controlKey, Response.json({ generation: data.state.generation, inventory: data.state.inventory }));currentGeneration(data.epoch); }
    const timestampKey = (target, time) => target.replace(`${META}body?`, `${META}time?`) + `&storedAt=${time}`;
    const deferredKey = target => target.replace(`${META}body?`, `${META}deferred?`);
    async function saveTimestamp(data, target, time) {
        currentGeneration(data.epoch);
        const previous = data.timestampKeys.get(target), next = timestampKey(target, time);
        await data.cache.put(next, new Response(null));currentGeneration(data.epoch);
        data.timestampKeys.set(target, next); data.state.storedAt[target] = time;
        if (previous && previous !== next) await data.cache.delete(previous);
    }
    async function defer(data, target) {
        currentGeneration(data.epoch);
        if (!data.state.deferred[target]) await data.cache.put(deferredKey(target), new Response(null));currentGeneration(data.epoch);
        data.state.deferred[target] = true;
    }
    const provenanceKey = url => `${origin}${META}provenance?source=${encodeURIComponent(url)}`;
    function mergeSources(previous = { sources: [] }, incoming) {
        const sources = new Map(previous.sources.map(source => [`${source.kind}:${source.id}`, source]));
        let truncated = previous.truncated === true;
        for (const source of incoming) {
            const key = `${source.kind}:${source.id}`;
            if (sources.has(key) || sources.size < 8) sources.set(key, source);
            else truncated = true;
        }
        return { sources: [...sources.values()], truncated };
    }
    const sourceKind = record => !record?.sources.length ? 'unknown' : record.truncated || record.sources.length > 1 ? 'shared' : record.sources[0].kind;
    async function readSources(data, url) {
        if (!data.provenance.has(url) && data.provenanceKeys.has(url)) {
            const response = await data.cache.match(provenanceKey(url));currentGeneration(data.epoch);
            if (response) { const record = await response.json();currentGeneration(data.epoch);data.provenance.set(url, record); }
        }
        return data.provenance.get(url);
    }
    async function saveSources(data, url, incoming) {
        currentGeneration(data.epoch);
        const previous = await readSources(data, url), next = mergeSources(previous, incoming.sources);
        next.truncated ||= incoming.truncated === true;
        if (JSON.stringify(previous) === JSON.stringify(next)) return;
        await data.cache.put(provenanceKey(url), Response.json(next));currentGeneration(data.epoch);
        data.provenance.set(url, next);data.provenanceKeys.add(url);data.state.inventory++;
    }
    async function recordSources(id, entries, generation) {
        if (!Array.isArray(entries) || entries.length > 64) throw new Error('Invalid resource source report');
        const normalized = entries.map(entry => {
            const url = new URL(entry.url);
            if (url.origin === origin || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
                || url.href.length > 8192 || [...url.searchParams.keys()].some(name => AUTH_QUERY.test(name))
                ) return null;
            if (!Array.isArray(entry.sources) || entry.sources.length > 8) throw new Error('Invalid resource source report');
            url.hash = '';
            const sources = entry.sources.map(source => {
                if (!['character', 'page'].includes(source.kind) || typeof source.id !== 'string' || !source.id || source.id.length > 512
                    || typeof source.label !== 'string' || source.label.length > 256 || (source.kind === 'page' && source.id !== 'page')) throw new Error('Invalid resource source report');
                return { kind: source.kind, id: source.id, label: source.kind === 'page' ? '' : source.label };
            });
            return { url: url.href, sources, truncated: entry.truncated === true };
        }).filter(Boolean);
        const plan = await getBinding(id);currentGeneration(generation);
        if (!plan?.enabled || (!plan.external && !plan.characterResources && !plan.mvu)) return;
        const write = storageWrites.catch(() => {}).then(async () => {
            currentGeneration(generation);const data = await inventory(plan, generation);
            for (const entry of normalized) {
                if (data.sources.has(entry.url)) await saveSources(data, entry.url, entry);
                else {
                    const pending = mergeSources(pendingSources.get(entry.url), entry.sources);pending.truncated ||= entry.truncated;
                    pendingSources.set(entry.url, pending);
                    if (pendingSources.size > 256) pendingSources.delete(pendingSources.keys().next().value);
                }
            }
        });storageWrites = write;await write;
    }
    async function removeEntry(data, target) {
        currentGeneration(data.epoch);
        await data.cache.delete(target);currentGeneration(data.epoch);
        data.bytes -= data.entries.get(target) || 0; data.entries.delete(target);
        const source=new URL(target).searchParams.get('source'),siblings=data.sources.get(source);
        siblings?.delete(target);if(!siblings?.size) {
            data.sources.delete(source);data.provenance.delete(source);data.provenanceKeys.delete(source);pendingSources.delete(source);
            await data.cache.delete(provenanceKey(source));currentGeneration(data.epoch);
        }
        if (data.timestampKeys.has(target)) await data.cache.delete(data.timestampKeys.get(target));
        if (data.state.deferred[target]) await data.cache.delete(deferredKey(target));
        currentGeneration(data.epoch);data.timestampKeys.delete(target); delete data.state.storedAt[target]; delete data.state.deferred[target];
        data.state.inventory++;
    }
    function dropPins(id) {
        const previous = clientPins.get(id); if (!previous) return;
        const counts = namespacePins.get(previous.namespace);
        for (const target of previous.keys) { const count = counts.get(target) - 1; if (count) counts.set(target, count); else counts.delete(target); }
        clientPins.delete(id);
    }
    function bindPins(id, plan) {
        dropPins(id);
        let counts = namespacePins.get(plan.namespace); if (!counts) namespacePins.set(plan.namespace, counts = new Map());
        const bypass = new Set(plan.networkOnly || []), keys = new Set();
        for (const item of plan.assets) if (codeKind(item) && !bypass.has(item.url)) keys.add(key(plan, item));
        for (const target of keys) counts.set(target, (counts.get(target) || 0) + 1);
        clientPins.set(id, { namespace: plan.namespace, keys });
    }
    async function pins(plan, prune = false, generation = epoch) {
        currentGeneration(generation);
        if (!pinsReady) pinsReady = (async () => {
            const cache = await cacheStorage.open(BINDINGS);currentGeneration(generation);
            for (const request of await cache.keys()) {
                const id = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1));
                const alive=await validClient(id);currentGeneration(generation);
                if (!alive) { await cache.delete(request);currentGeneration(generation); bindings.delete(id); continue; }
                const bound = bindings.get(id) || await (await cache.match(request))?.json();
                if (generation !== epoch) throw new Error('Asset cache identity changed');
                if (bound) bindPins(id, bound);
            }
        })();
        await pinsReady;currentGeneration(generation);
        if (prune) {
            const cache = await cacheStorage.open(BINDINGS);
            for (const id of clientPins.keys()) { const alive=await validClient(id);currentGeneration(generation);if (!alive) { await cache.delete(bindingKey(id));currentGeneration(generation); bindings.delete(id); dropPins(id); } }
        }
        return namespacePins.get(plan.namespace) || new Map();
    }
    function assetMap(plan) {
        if (!assetMaps.has(plan)) assetMaps.set(plan, new Map(plan.assets.map(item => [item.url, item])));
        return assetMaps.get(plan);
    }
    async function collectDeferred(plan, data, pinned) {
        currentGeneration(data.epoch);
        let changed = false;
        for (const target of Object.keys(data.state.deferred)) {
            if (pinned.has(target)) continue;
            await removeEntry(data, target); changed = true;
        }
        if (changed) { data.state.inventory++; await saveControl(data); }
    }
    async function rowsFor(plan, generation) {
        currentGeneration(generation);
        const data = await inventory(plan,generation), pinned = await pins(plan,true,generation);
        const rows = new Map();
        for (const [target, bytes] of data.entries) {
            const parsed = new URL(target), item = descriptor(parsed.searchParams.get('source'));
            let row = rows.get(item.id);
            if (!row) { const policy = policyFor(data.state, item); row = { ...item, bytes: 0, pinnedBytes: 0, revisionCount: 0, storedAt: null, expiresAt: null,
                storage: 'CacheStorage', behavior: policy.behavior, effectivePolicy: policy, requiresReload: false,
                capabilities: { remove: { allowed: true }, refresh: { allowed: true }, policy: { allowed: true } } }; rows.set(item.id, row); }
            if (item.categoryId === 'thumbnails') row.capabilities.refresh = { allowed:false, reason:'此资源随原始页面请求更新；立即失效后重新加载对应内容。' };
            if (item.categoryId === 'external') {
                const record = await readSources(data, item.path);
                row.sources = record?.sources || [];row.sourcesTruncated = record?.truncated === true;row.sourceKind = sourceKind(record);
            }
            row.bytes += bytes; row.revisionCount++;
            const external = externalRecord(target);
            if (external?.opaque) row.unknownSizeEntries = (row.unknownSizeEntries || 0) + 1;
            if (external?.compatibility) {
                row.compatibility = true;
                row.capabilities.refresh = { allowed:false, reason:'此资源随原始页面请求更新；立即失效后重新加载对应内容。' };
            }
            if (pinned.has(target)) row.pinnedBytes += bytes;
            if (data.state.deferred[target]) row.requiresReload = true;
            if (row.pinnedBytes) row.capabilities.remove.reason = '正在使用的代码版本会保留到相关页面关闭或刷新';
            const time = data.state.storedAt[target];
            if (time != null) {
                row.storedAt = Math.max(row.storedAt ?? 0, time);
                const expiration = Math.min(time + row.effectivePolicy.ttlMs, externalRecord(target)?.expiresAt ?? Infinity);
                row.expiresAt = Math.max(row.expiresAt ?? 0, expiration);
            }
            if (row.behavior === 'network-only') row.capabilities.refresh = { allowed: false, reason: '该项目策略为不保留缓存' };
        }
        for (const row of rows.values()) { row.knownBytes = row.bytes; if (row.unknownSizeEntries) row.bytes = null; }
        return { data, pinned, rows: [...rows.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
    }
    async function verifiedPlan(id, generation) {
        currentGeneration(generation);
        const bound = await getBinding(id), current = await readPlan();
        if (generation !== epoch || !bound || current.namespace !== bound.namespace) throw new Error('用户身份已变化，请刷新页面后管理缓存');
        return { bound, current };
    }
    async function fence(plan, generation) {
        const job = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation);currentGeneration(generation); data.state.generation++; data.state.inventory++; await saveControl(data);return data.state.generation;
        }); storageWrites = job; return job;
    }
    async function replaceRevisions(data, item, keep, pinned) {
        const variant = externalRecord(keep)?.variant;
        for(const entry of [...(data.sources.get(item.url)||[])]) {
            if(entry===keep || (variant && externalRecord(entry)?.variant !== variant))continue;
            if(pinned.has(entry))await defer(data,entry);
            else await removeEntry(data,entry);
        }
    }
    async function finishReplacement(plan, item, generation = epoch, expectedMutation) {
        const job = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation), pinned = await pins(plan,false,generation), keep = key(plan, item);
            if(expectedMutation!==undefined&&data.state.generation!==expectedMutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
            await replaceRevisions(data,item,keep,pinned);
            data.state.inventory++; await saveControl(data);
        }); storageWrites = job; return job;
    }
    async function management(id, input, generation, progress = () => {}) {
        currentGeneration(generation);
        const { bound: plan, current } = await verifiedPlan(id,generation), { action, target } = input;
        currentGeneration(generation);
        if (['remove', 'setPolicy', 'refresh'].includes(action)) validateTarget(target);
        if (action === 'summary' || action === 'list') {
            const read = storageWrites.catch(() => {}).then(() => rowsFor(plan,generation));
            storageWrites = read;
            const { data, rows } = await read;
            if (action === 'summary') return { entries: rows.length, ...sizeSummary(rows), policies: data.state.policies,
                categories: ['extensions', 'static', 'external', ...(current.thumbnails ? ['thumbnails'] : [])].map(id => ({ id, available: true,
                    stats: id === 'thumbnails' ? thumbnailSnapshot(plan) : undefined,
                    capabilities: id === 'thumbnails' ? {refresh:{allowed:false,reason:'此资源随原始页面请求更新；立即失效后重新加载对应内容。'}} : undefined, sourceTracking: id === 'external', ...sizeSummary(rows.filter(row => row.categoryId === id)),
                    entries: rows.filter(row => row.categoryId === id).length, pinnedBytes: rows.filter(row => row.categoryId === id).reduce((sum, row) => sum + row.pinnedBytes, 0),
                    policy: data.state.policies[targetKey({ level: 'category', id })] || {}, effectivePolicy: policyFor(data.state, { categoryId: id }) })) };
            const limit = input.limit ?? 50;
            if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('每页项目数必须在 1 到 200 之间');
            const filter = input.sourceKind || 'all';
            if (!['all', 'character', 'page', 'shared', 'unknown'].includes(filter) || (filter !== 'all' && input.categoryId !== 'external')) throw new Error('Invalid resource source filter');
            let after = '';
            if (input.cursor) { const cursor = JSON.parse(input.cursor); if (cursor.session !== inventorySession || cursor.namespace !== plan.namespace || cursor.categoryId !== input.categoryId || (cursor.sourceKind || 'all') !== filter || cursor.inventory !== data.state.inventory) throw new Error('inventory-changed：缓存库存已变化，请重新加载'); after = cursor.after; }
            const filtered = rows.filter(row => (!input.categoryId || row.categoryId === input.categoryId) && (filter === 'all' || row.sourceKind === filter)), page = filtered.filter(row => row.id > after).slice(0, limit + 1);
            const more = page.length > limit; if (more) page.pop();
            return { sourceKind: filter, items: page, total: filtered.length, ...sizeSummary(filtered), nextCursor: more ? JSON.stringify({ session: inventorySession, namespace: plan.namespace, categoryId: input.categoryId, sourceKind: filter, inventory: data.state.inventory, after: page.at(-1).id }) : null };
        }
        if (action === 'refresh') {
            const mutation=await fence(plan,generation);
            const { rows, data } = await rowsFor(plan,generation), result = operation();
            const items = rows.filter(row => selected(target, row));
            if (target.level === 'item' && !items.length) result.failures.push({ id: target.id, message: '项目已不在缓存中，请刷新列表' });
            for (let index=0;index<items.length;index++) {
                const row=items[index];
                try {
                    currentGeneration(generation);
                    if(data.state.generation!==mutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
                    if (row.behavior === 'network-only') throw new Error('该项目策略为不保留缓存');
                    if (row.categoryId === 'thumbnails') throw new Error(row.capabilities.refresh.reason);
                    if (row.categoryId === 'external') {
                        if (row.capabilities.refresh.allowed === false) throw new Error(row.capabilities.refresh.reason);
                        if (await refreshExternal(row.path, current, data, generation, mutation)) result.requiresReload = true;
                        result.updatedEntries++;
                    } else {
                        const item = current.assets.find(item => descriptor(item.url).id === row.id);
                        if (!item) throw new Error('资源已移除，未删除仍在使用的版本');
                        const resultBody = await body(current, item, { force: true, confirm: true, generation, expectedMutation:mutation });
                        if (!resultBody) throw new Error('缓存未保存');
                        await finishReplacement(current, item, generation, mutation);
                        result.updatedEntries++;
                        if (codeKind(item)) { result.requiresReload = true; }
                        else {
                            const index = plan.assets.findIndex(value => value.url === item.url); if (index >= 0) { plan.assets[index] = item; assetMap(plan).set(item.url,item); }
                            await saveBinding(id, plan, generation);
                        }
                    }
                } catch (error) { result.failures.push({ id: row.id, message: error.message }); }
                if(generation===epoch)progress({completed:index+1,total:items.length,updatedEntries:result.updatedEntries,failedEntries:result.failures.length});
                if(generation!==epoch||data.state.generation!==mutation){
                    const message=generation!==epoch?'用户身份已变化，该批剩余更新已停止':'缓存已被其他操作修改，该批剩余更新已停止';
                    for(const remaining of items.slice(index+1))result.failures.push({id:remaining.id,message});
                    break;
                }
            }
            if (result.requiresReload && generation===epoch) {
                const client=await validClient(id);
                if(generation===epoch)client?.postMessage({ type: 'tavern-sprint-assets-updated', changes: items.filter(item => !result.failures.some(failure => failure.id === item.id)).map(item => ({ url: item.path, requiresReload: true, prepared: true })) });
            }
            return result;
        }
        const write = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation), result = operation();
            if (action === 'setPolicy') {
                const patch = input.patch;
                if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的缓存策略');
                const next = { ...(data.state.policies[targetKey(target)] || {}) };
                for (const [name, value] of Object.entries(patch)) {
                    if (!(name in defaults)) throw new Error('无效的缓存策略字段');
                    if (value === null) { delete next[name]; continue; }
                    if (name === 'ttlMs' && (!Number.isInteger(value) || value < 60000 || value > 2592000000)) throw new Error('TTL 必须在 1 分钟到 30 天之间');
                    if (name === 'externalStrategy' && !['stale-while-revalidate','network-first'].includes(value)) throw new Error('无效的外部资源刷新方式');
                    if (name === 'externalRefreshMs' && (!Number.isInteger(value) || value < 60000 || value > 2592000000)) throw new Error('自动检查间隔必须在 1 分钟到 30 天之间');
                    if (name === 'behavior' && !['cache', 'network-only'].includes(value)) throw new Error('无效的缓存行为');
                    if (name === 'cdnProvider' && !['none', 'cloudflare', 'aliyun', 'edgeone', 'custom'].includes(value)) throw new Error('无效的 CDN 标签');
                    if (name === 'customLabel' && (typeof value !== 'string' || value.length > 80)) throw new Error('自定义 CDN 标签不能超过 80 字符');
                    next[name] = value;
                }
                data.state.policies[targetKey(target)] = next; data.state.generation++; data.state.inventory++;
                await (await cacheStorage.open(POLICIES)).put(policyAddress(plan),Response.json(data.state.policies));
                await saveControl(data);
                result.policy = next;
                result.requiresReload = input.patch.behavior !== undefined && plan.assets.some(item => codeKind(item) && selected(target, descriptor(item.url)));
                return result;
            }
            if (action !== 'remove') throw new Error('未知缓存管理操作');
            data.state.generation++; data.state.inventory++;
            // Persist the fence before deleting: a late transfer may finish for its caller,
            // but it cannot restore an item removed in another page or worker lifetime.
            await saveControl(data);
            const pinned = await pins(plan,false,generation);
            for (const [entry, bytes] of [...data.entries]) {
                const item = descriptor(new URL(entry).searchParams.get('source')); if (!selected(target, item)) continue;
                if (pinned.has(entry)) { await defer(data, entry); result.deferredEntries++; result.deferredBytes += bytes; result.requiresReload = true; continue; }
                try { const unknown = externalRecord(entry)?.opaque; await removeEntry(data, entry); result.removedEntries++; result.removedBytes += bytes; if (unknown) result.removedUnknownSizeEntries++; }
                catch (error) { result.failures.push({ id: item.id, message: error.message }); }
            }
            await saveControl(data); metrics.bytes = [...data.entries.values()].reduce((sum, bytes) => sum + bytes, 0);
            return result;
        });
        storageWrites = write; return write;
    }
    async function validClient(id) {
        const client = await clients.get(id);
        if (!client) return null;
        // Clients.get already checks the storage key; these inherited windows
        // are identified by a URL whose parsed origin is otherwise "null".
        const url = new URL(client.url);
        return url.origin === origin || (client.type === 'window' && ['about:srcdoc', 'about:blank'].includes(url.protocol + url.pathname)) ? client : null;
    }
    async function readPlan(){const response=await fetchImpl(`${origin}${API}/static-assets/plan`,{cache:'no-store',credentials:'same-origin'});if(!response.ok)throw Object.assign(new Error('Static resource plan unavailable'),{status:response.status});return response.json();}
    async function bindingCapacity(cache, generation, prune = false) {
        const keys = await cache.keys();currentGeneration(generation);
        if (keys.length < MAX_CLIENTS) return true;
        let retained = 0;
        for (const request of keys) {
            const previous = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1));
            const alive = await validClient(previous);currentGeneration(generation);
            if (alive) {
                retained++;
                if (!prune && retained >= MAX_CLIENTS) return false;
            } else if (prune) {
                await cache.delete(request);currentGeneration(generation);bindings.delete(previous);dropPins(previous);
            }
        }
        return retained < MAX_CLIENTS;
    }
    async function saveBinding(id,plan,generation=epoch){
        const write=storageWrites.catch(()=>{}).then(async()=>{
            currentGeneration(generation);
            const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
            // Recheck in the queue; concurrent requests may all pass preflight.
            if (!bindings.has(id) && !await cache.match(bindingKey(id)) && !await bindingCapacity(cache, generation, true)) return false;
            currentGeneration(generation);
            await cache.put(bindingKey(id),Response.json(plan));currentGeneration(generation);
            bindings.set(id,plan);
            await pins(plan,false,generation);currentGeneration(generation);bindPins(id,plan);
            const data=await inventory(plan,generation);currentGeneration(generation);
            const pinned=await pins(plan,true,generation);currentGeneration(generation);
            await collectDeferred(plan,data,pinned);currentGeneration(generation);
            return true;
        });storageWrites=write;return write;
    }
    async function getBinding(id) {
        let generation=epoch;
        if(missingPages.has(id))return null;
        if(missingBindings.has(id))throw missingBindings.get(id);
        if(storageUnavailable||identityChanges)throw new Error('Local resource storage is unavailable');
        if(!id||!await validClient(id))return null;currentGeneration(generation);
        if(bindings.has(id))return bindings.get(id);
        if(!opening.has(id))opening.set(id,(async()=>{
            const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
            const stored=await cache.match(bindingKey(id));currentGeneration(generation);
            if (stored && (await stored.clone().json()).consentSuspended) { missingPages.add(id); return null; }
            if (!stored && !await bindingCapacity(cache, generation)) return null;
            try {
                // Worker restarts retain a page's code revision, not stale authentication.
                const current=await readPlan();
                if (current?.consent?.version !== CONSENT_VERSION || current.consent.accepted !== true || current.consent.deploymentAccepted !== true || current.consent.activation?.state !== 'active') { missingPages.add(id); return null; }
                if (missingPages.has(id)) return null;
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                if(current?.version!==1||!Array.isArray(current.assets)||typeof current.namespace!=='string')throw new Error('Invalid resource cache plan');
                let plan=stored?await stored.json():current;currentGeneration(generation);
                if(!stored) { const data=await inventory(current,generation); plan.networkOnly=current.assets.filter(item=>policyFor(data.state,descriptor(item.url)).behavior==='network-only').map(item=>item.url); }
                if(plan.namespace!==current.namespace || plan.consent?.version !== CONSENT_VERSION || plan.consent?.accepted !== true)plan=current;
                if(activeNamespace && activeNamespace!==current.namespace){
                    const nextGeneration=epoch+1;
                    if(!await invalidate({purge:true}))throw new Error('Old account cache could not be cleared');
                    currentGeneration(nextGeneration);generation=nextGeneration;
                }
                // Other account partitions are never removed by an inventory or management request.
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                activeNamespace=current.namespace;
                const admitted = await saveBinding(id,plan,generation);currentGeneration(generation);return admitted ? plan : null;
            }catch(error){
                if(stored)error.boundPage=true;
                if(error.status===404){
                    if(stored)missingBindings.set(id,error);
                    else {missingPages.add(id);error.cleanup=retireMissingService();}
                }
                throw error;
            }
        })());
        const pending=opening.get(id);pending.finally(()=>{if(opening.get(id)===pending)opening.delete(id);}).catch(()=>{});
        return opening.get(id);
    }
    async function inventory(plan, generation=epoch) {
        currentGeneration(generation);
        if(!inventories.has(plan.namespace))inventories.set(plan.namespace,(async()=>{
            const cache=await cacheStorage.open(PREFIX+plan.namespace),entries=new Map(),timestampKeys=new Map(),sources=new Map(),provenance=new Map(),provenanceKeys=new Set();
            const saved=await cache.match(controlKey), control=saved?await saved.json():{};
            const state={policies:{},storedAt:{},deferred:{},generation:control.generation||0,inventory:control.inventory||0};
            const policy=await (await cacheStorage.open(POLICIES)).match(policyAddress(plan));if(policy)state.policies=await policy.json();
            let bytes=0;
            for(const request of await cache.keys()) {
                const url=new URL(request.url);
                // Old external entries were synthetic responses with no source
                // URL/type. Remove those representations and their metadata only.
                if (url.searchParams.get('revision') === 'external' && ['body', 'time', 'deferred'].some(part => url.pathname === META + part)) {
                    await cache.delete(request);currentGeneration(generation);continue;
                }
                if(url.pathname===`${META}provenance`) {
                    provenanceKeys.add(url.searchParams.get('source'));
                } else if(url.pathname===`${META}time`) {
                    const time=Number(url.searchParams.get('storedAt')),target=request.url.replace(`${META}time?`,`${META}body?`).replace(/&storedAt=[^&]*$/,'');
                    if(Number.isFinite(time)&&time>=(state.storedAt[target]??-Infinity)){state.storedAt[target]=time;timestampKeys.set(target,request.url);}
                } else if(url.pathname===`${META}deferred`) {
                    url.pathname=`${META}body`;state.deferred[url.href]=true;
                } else if(url.pathname===`${META}body`) {
                    const size=Number(url.searchParams.get('bytes'));
                    if(Number.isSafeInteger(size)&&size>=0&&size<=MAX_FILE){entries.set(request.url,size);bytes+=size;const source=url.searchParams.get('source');if(!sources.has(source))sources.set(source,new Set());sources.get(source).add(request.url);}
                }
            }
            currentGeneration(generation);
            return {cache,entries,state,timestampKeys,sources,provenance,provenanceKeys,bytes,epoch:generation};
        })());
        const data=await inventories.get(plan.namespace);currentGeneration(generation);return data;
    }
    async function put(plan,item,response,generation=epoch,bodyGeneration,attempt) {
        const write=storageWrites.catch(()=>{}).then(async()=>{
            if(generation!==epoch||retirement||attempt?.invalidated)return false;
            const data=await inventory(plan,generation),{cache,entries,state}=data,target=key(plan,item);
            if(bodyGeneration!==undefined&&bodyGeneration!==state.generation)return false;
            if(policyFor(state,descriptor(item.url)).behavior==='network-only')return false;
            let pinned=await pins(plan,false,generation);currentGeneration(generation);
            let bytes=data.bytes-(entries.get(target)||0);
            const incoming=item.bytes;
            const evictions=[];let count=entries.size-(entries.has(target)?1:0);
            const opaque = externalRecord(target)?.opaque;
            let opaqueCount = [...entries.keys()].filter(address => address !== target && externalRecord(address)?.opaque).length;
            if(bytes+incoming>MAX_BYTES||count>=2048){
                pinned=await pins(plan,true,generation);currentGeneration(generation);
                await collectDeferred(plan,data,pinned);currentGeneration(generation);
                bytes=data.bytes-(entries.get(target)||0);count=entries.size-(entries.has(target)?1:0);
            }
            for(const [old,size] of entries) {
                if(bytes+incoming<=MAX_BYTES&&count<2048&&(!opaque||opaqueCount<MAX_OPAQUE_ENTRIES))break;
                if(old===target||pinned.has(old))continue;
                if (bytes+incoming<=MAX_BYTES && count<2048 && opaque && !externalRecord(old)?.opaque) continue;
                evictions.push(old);bytes-=size;count--;if(externalRecord(old)?.opaque)opaqueCount--;
            }
            if(bytes+incoming>MAX_BYTES||count>=2048||(opaque&&opaqueCount>=MAX_OPAQUE_ENTRIES))return false;
            if(generation!==epoch||attempt?.invalidated)return false;
            // Cache.put is atomic for this representation. Do not discard the old
            // usable version before the replacement has actually been accepted.
            await cache.put(target,response);currentGeneration(generation);data.bytes+=incoming-(entries.get(target)||0);entries.set(target,incoming);state.inventory++;
            if(!data.sources.has(item.url))data.sources.set(item.url,new Set());data.sources.get(item.url).add(target);
            await saveTimestamp(data,target,now());currentGeneration(generation);
            if (pendingSources.has(item.url)) {
                await saveSources(data, item.url, pendingSources.get(item.url));pendingSources.delete(item.url);
            }
            for(const old of evictions)await removeEntry(data,old);
            await replaceRevisions(data,item,target,pinned);
            metrics.bytes=data.bytes;return true;
        });storageWrites=write;return write;
    }
    async function body(plan,item,{force=false,confirm=false,generation=epoch,expectedMutation,attempt}={}) {
        const url=key(plan,item);let stored,bodyGeneration,cacheState;
        const canPrepare=()=>cacheState&&!(plan.networkOnly||[]).includes(item.url)&&policyFor(cacheState,descriptor(item.url)).behavior!=='network-only';
        try {
            const {cache,state}=await inventory(plan,generation);bodyGeneration=state.generation;cacheState=state;
            if(expectedMutation!==undefined&&bodyGeneration!==expectedMutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
            const policy=policyFor(state,descriptor(item.url));
            const pinned=codeKind(item)&&!(plan.networkOnly||[]).includes(item.url);
            const fresh=state.storedAt[url]!=null&&now()-state.storedAt[url]<policy.ttlMs;
            if(!force&&(pinned||(policy.behavior!=='network-only'&&fresh)))stored=await cache.match(url);
        }catch(error){metrics.storageFailures=(metrics.storageFailures||0)+1;if(confirm)throw error;}
        currentGeneration(generation);
        if(attempt&&(attempt.invalidated||!canPrepare()))return null;
        if(stored){metrics.hits++;return stored;}
        metrics.misses++;
        const jobKey=plan.namespace+'\0'+url+'\0'+bodyGeneration;
        const download=async job=>{
            await acquireRead(generation,item);
            try {
                // A queued warmup is optional; recheck its owners and current
                // policy at the actual network boundary. Foreground readers that
                // joined the same revision still retain their original contract.
                if(job.invalidated||(!job.foreground&&!canPrepare())){
                    if(reading.get(jobKey)===job)reading.delete(jobKey);
                    return null;
                }
                const search=new URLSearchParams({url:item.url,revision:item.revision,namespace:plan.namespace});
                const response=await fetchImpl(`${origin}${API}/static-assets/read?${search}`,{cache:'no-store',credentials:'same-origin'});
                if(response.status!==200)throw Object.assign(new Error('Static resource read failed'),{status:response.status});
                const bytes=await boundedBody(response,Math.min(MAX_FILE,item.bytes));
                if(bytes.length!==item.bytes)throw new Error('Static resource length changed');
                const result=normalizedResponse(bytes,response,item);let retained=false;
                try{retained=await put(plan,item,result.clone(),generation,bodyGeneration,job);}catch(error){metrics.storageFailures=(metrics.storageFailures||0)+1;if(confirm)throw error;}
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                if(confirm&&!retained)throw new Error('资源已读取但未保存：容量不足、策略禁止缓存或操作期间缓存已变化');
                return result;
            }finally{releaseRead();}
        };
        let job=!force&&reading.get(jobKey);
        if(job){if(attempt)job.attempts.add(attempt);else job.foreground=true;}
        else {
            job={foreground:!attempt,attempts:new Set(attempt?[attempt]:[]),get invalidated(){return !this.foreground&&[...this.attempts].every(owner=>owner.invalidated);}};
            if(!force)reading.set(jobKey,job);
            job.promise=download(job).finally(()=>{if(reading.get(jobKey)===job)reading.delete(jobKey);});
        }
        const response=await job.promise;
        return response?.clone()||null;
    }
    async function invalidate({purge=false,clientId}={}) {
        pendingSources.clear();
        const recipients=[...bindings.keys()];
        void Promise.allSettled(recipients.map(async id=>(await validClient(id))?.postMessage({type:'tavern-sprint-assets-identity-changed'})));
        const owned=new Set([...bindings.values()].map(plan=>PREFIX+plan.namespace));if(activeNamespace)owned.add(PREFIX+activeNamespace);
        epoch++;mvuLoads.length=0;compatibilityRequests.clear();for(const controller of backgroundControllers)controller.abort();bindings.clear();opening.clear();inventories.clear();clientPins.clear();namespacePins.clear();pinsReady=undefined;activeNamespace=undefined;
        await storageWrites.catch(()=>{});
        try {
            if(purge&&clientId){const previous=await (await cacheStorage.open(BINDINGS)).match(bindingKey(clientId));if(previous){const plan=await previous.json();if(typeof plan.namespace==='string')owned.add(PREFIX+plan.namespace);}}
            for(const name of await cacheStorage.keys())if(name===BINDINGS || (purge&&owned.has(name)))await cacheStorage.delete(name);
            storageUnavailable=false;delete metrics.storageError;return true;
        }catch(error){storageUnavailable=true;metrics.storageError=error.message||'Local resource cleanup failed';return false;}
    }
    async function clearBodies() {
        // Clearing downloaded bytes must not let an already executing page adopt
        // a different JavaScript/CSS revision on its next dynamic request.
        const clear=storageWrites.catch(()=>{}).then(async()=>{
            for(const name of await cacheStorage.keys())if(name.startsWith(PREFIX)&&name!==BINDINGS)await cacheStorage.delete(name);
            inventories.clear();pendingSources.clear();metrics.hits=0;metrics.misses=0;metrics.bytes=0;
        });
        storageWrites=clear;await clear;
    }
    function retireMissingService() {
        if(retirement)return retirement;
        // Unregister only this worker. Existing controlled pages retain their
        // bindings until they leave, so uninstall cannot mix their code versions.
        const own=registration?.active?.scriptURL;
        const unregister=Promise.resolve().then(()=>{
            if(own && new URL(own,origin).href===`${origin}${API}/asset-worker.js`)return registration.unregister();
        });
        retirement=Promise.allSettled([unregister,clearBodies()]);
        return retirement;
    }
    const tierEnabled = (plan, tier) => tier === 'mvu' ? plan.mvu === true : tier === 'immutable' ? plan.external === true : plan.characterResources === true;
    function externalTier(response, candidate, plan, freshness) {
        if (tierEnabled(plan, 'immutable') && candidate.immutable && freshness.immutable) return 'immutable';
        if (tierEnabled(plan, 'character') && matchesExternalType(response, candidate.kind)) return 'character';
        return null;
    }
    function externalAttemptKey(plan, candidate) {
        return JSON.stringify([plan.namespace, candidate.url, candidate.credentials, candidate.kind]);
    }
    function trackExternal(plan, candidate) {
        const key = externalAttemptKey(plan, candidate);
        let active = externalAttempts.get(key);
        if (!active) externalAttempts.set(key, active = new Set());
        const attempt = { invalidated: false, finish() {
            active.delete(attempt);
            if (!active.size) externalAttempts.delete(key);
        } };
        active.add(attempt);
        return attempt;
    }
    async function storeExternal(response, plan, candidate, record, generation, bodyGeneration, attempt) {
        if (attempt.invalidated || activeExternalWrites >= MAX_EXTERNAL_WRITES) return false;
        activeExternalWrites++;
        let retainedResponse;
        try {
            retainedResponse = response.clone();
            const bytes = await boundedBody(retainedResponse.clone(), MAX_FILE, { sizeOnly: true });
            if (!bytes) throw new Error('外部资源大小不适合缓存');
            const revision = `external-v2:${record.tier}:${candidate.credentials}:${candidate.kind}:${record.expiresAt}`;
            const item = { url: candidate.url, revision, bytes };
            return record.expiresAt > now() && await put(plan, item, retainedResponse, generation, bodyGeneration, attempt);
        } finally {
            activeExternalWrites--;
            // When storage is skipped or rejected, release the unconsumed tee.
            if (retainedResponse?.body && !retainedResponse.bodyUsed) void retainedResponse.body.cancel().catch(() => {});
        }
    }
    function externalAdmission(response, candidate, plan, startedAt, receivedAt) {
        if (candidate.opaque || response.status !== 200 || response.type !== 'cors' || response.redirected || response.url !== candidate.url) return null;
        const freshness = externalFreshness(response, startedAt, receivedAt);
        if (!freshness) return null;
        const selected = externalTier(response, candidate, plan, freshness);
        return selected ? { tier: selected, expiresAt: freshness.expiresAt } : null;
    }
    async function invalidateExternal(plan, candidate, generation) {
        const write = storageWrites.catch(() => {}).then(async () => {
            if (retirement) return;
            currentGeneration(generation);
            const data = await inventory(plan, generation);
            // Only this representation is superseded. Older attempts use
            // the same write queue and cannot restore it after removal.
            for (const attempt of externalAttempts.get(externalAttemptKey(plan, candidate)) || []) attempt.invalidated = true;
            const variant = `${candidate.credentials}:${candidate.kind}`;
            let changed = false;
            for (const address of [...(data.sources.get(candidate.url) || [])]) {
                if (![variant, 'compat:' + candidate.compatibilityVariant, ...(mvuUrl(candidate.url) ? ['mvu'] : [])].includes(externalRecord(address)?.variant)) continue;
                await removeEntry(data, address);
                changed = true;
            }
            if (changed) await saveControl(data);
        });
        storageWrites = write;
        return write;
    }
    function sizeSummary(rows) {
        const unknownSizeEntries = rows.reduce((sum,row) => sum + (row.unknownSizeEntries || 0),0);
        const knownBytes = rows.reduce((sum,row) => sum + row.knownBytes,0);
        return { bytes:unknownSizeEntries ? null : knownBytes, knownBytes, unknownSizeEntries };
    }
    function compatibilityAdmission(response, candidate) {
        if (!CHARACTER_KINDS.has(candidate.kind)) return false;
        if (candidate.opaque) return response.type === 'opaque';
        const exposed = (response.headers.get('access-control-expose-headers') || '').toLowerCase().split(',').map(value=>value.trim());
        const visibleFreshness = exposed.includes('*') || ['vary','age','date'].every(name=>response.headers.has(name)||exposed.includes(name));
        // An explicitly readable but inadmissible origin policy is not an
        // excuse to move that response into the compatibility tier.
        if (visibleFreshness && response.headers.has('cache-control')) return false;
        return response.type === 'cors' && response.status === 200 && !response.redirected && response.url === candidate.url
            && matchesExternalType(response,candidate.kind)
            && !/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*(?:=|,|$))/i.test(response.headers.get('cache-control') || '');
    }
    async function notifyExternal(plan,candidate,changeKind,generation,phase='updated') {
        for (const [id,bound] of bindings) {
            if (generation !== epoch) return;
            if (bound.namespace !== plan.namespace) continue;
            const client = await validClient(id);
            if (generation === epoch) client?.postMessage({type:'tavern-sprint-assets-updated',changes:[{
                url:candidate.url,external:true,changeKind,phase,prepared:phase==='updated',requiresReload:phase==='updated' && ['script','style','html'].includes(candidate.kind),
            }]});
        }
    }
    async function storeCompatibility(response,plan,candidate,generation,bodyGeneration,attempt) {
        if (activeExternalWrites >= MAX_EXTERNAL_WRITES || attempt.invalidated) return false;
        activeExternalWrites++;
        let retained;
        try {
            retained = response.clone();
            const opaque = response.type === 'opaque';
            const bytes = opaque ? null : await boundedBody(retained.clone(),MAX_FILE);
            const item = {url:candidate.url,revision:`external-v3:${opaque ? 'opaque' : 'readable'}:${encodeURIComponent(candidate.compatibilityVariant)}`,bytes:bytes?.length || 0};
            const data = await inventory(plan,generation);
            const address = [...(data.sources.get(candidate.url) || [])].find(address=>externalRecord(address)?.variant === 'compat:' + candidate.compatibilityVariant);
            const previous = address ? await data.cache.match(address) : null;
            let changeKind;
            if (previous) {
                if (opaque) changeKind = 'unverifiable';
                else {
                    const old = await boundedBody(previous,MAX_FILE);
                    if (old.length !== bytes.length || old.some((value,index) => value !== bytes[index])) changeKind = 'changed';
                }
            }
            if (changeKind) await notifyExternal(plan,candidate,changeKind,generation,'updating');
            let stored;
            try { stored = await put(plan,item,retained,generation,bodyGeneration,attempt); }
            catch (error) {
                if (changeKind) await notifyExternal(plan,candidate,changeKind,generation,'failed');
                throw error;
            }
            if (changeKind) await notifyExternal(plan,candidate,changeKind,generation,stored ? 'updated' : 'failed');
            return stored;
        } finally {
            activeExternalWrites--;
            if (retained?.body && !retained.bodyUsed) void retained.body.cancel().catch(() => {});
        }
    }
    async function retainExternal(response,plan,candidate,generation,bodyGeneration,attempt,startedAt) {
        const admission = externalAdmission(response,candidate,plan,startedAt,now());
        if (admission) return storeExternal(response,plan,candidate,admission,generation,bodyGeneration,attempt);
        if (plan.characterResources && compatibilityAdmission(response,candidate)) {
            if (Number(response.headers.get('content-length')) > MAX_FILE) return false;
            return storeCompatibility(response,plan,candidate,generation,bodyGeneration,attempt);
        }
        // Never use an older local response after an observable HTTP error or
        // a new response explicitly forbids retaining it.
        await invalidateExternal(plan,candidate,generation);
        return false;
    }
    function rememberCompatibility(request,plan,event,candidate,generation) {
        const id = plan.namespace + '\0' + candidate.url + '\0' + candidate.compatibilityVariant;
        const lastCheckedAt = compatibilityRequests.get(id)?.lastCheckedAt;
        compatibilityRequests.set(id,{request,plan,clientId:event.clientId,candidate,generation,lastCheckedAt});
        if (compatibilityRequests.size > 64) compatibilityRequests.delete(compatibilityRequests.keys().next().value);
        return id;
    }
    function scheduleExternal(id,record,data,bodyGeneration,event) {
        if (backgroundUpdates.has(id)) { event?.waitUntil?.(backgroundUpdates.get(id)); return; }
        if (backgroundUpdates.size >= MAX_BACKGROUND_UPDATES) return;
        const {request,plan,candidate,generation} = record, attempt = trackExternal(plan,candidate);
        record.lastCheckedAt=now();
        const owner={clientId:record.clientId,attempt,controller:null};backgroundOwners.set(id,owner);
        const job = backgroundQueue.catch(() => {}).then(async () => {
            if (generation !== epoch || data.state.generation !== bodyGeneration || attempt.invalidated) return;
            if (!await validClient(record.clientId)) { compatibilityRequests.delete(id); return; }
            const startedAt=now(), controller=new AbortController();owner.controller=controller;
            const abort=()=>controller.abort();
            request.signal.addEventListener('abort',abort,{once:true});
            if(request.signal.aborted)controller.abort();
            backgroundControllers.add(controller);
            const timeout=timing.setTimeout(abort,15000);
            let response;
            // Preserve the original browser request. Priority is only a hint;
            // no proxy, URL rewriting or credentials/CORS conversion is used.
            try {
                response = await fetchImpl(request,{priority:'low',cache:'no-cache',signal:controller.signal});
                if (generation === epoch && !attempt.invalidated) await retainExternal(response,plan,candidate,generation,bodyGeneration,attempt,startedAt);
            } finally {
                timing.clearTimeout(timeout);backgroundControllers.delete(controller);request.signal.removeEventListener('abort',abort);
                if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
            }
        }).catch(() => { metrics.externalUpdateFailures = (metrics.externalUpdateFailures || 0) + 1; })
            .finally(() => { attempt.finish();backgroundUpdates.delete(id);backgroundOwners.delete(id); });
        backgroundUpdates.set(id,job);backgroundQueue=job;event?.waitUntil?.(job);
    }
    async function refreshObservedExternal(id,generation) {
        const {current} = await verifiedPlan(id,generation);
        if (!current.enabled || !current.characterResources) return;
        const data = await inventory(current,generation);
        for (const [key,record] of compatibilityRequests) {
            if (record.generation !== generation || record.plan.namespace !== current.namespace) continue;
            const policy=policyFor(data.state,descriptor(record.candidate.url));
            if (policy.behavior === 'network-only') continue;
            const address=[...(data.sources.get(record.candidate.url) || [])].find(address=>externalRecord(address)?.variant === 'compat:' + record.candidate.compatibilityVariant);
            const storedAt=data.state.storedAt[address];
            if (storedAt == null || now()-Math.max(storedAt,record.lastCheckedAt ?? 0) < policy.externalRefreshMs) continue;
            scheduleExternal(key,record,data,data.state.generation);
        }
        await Promise.all([...backgroundUpdates.values()]);
    }
    async function external(request, plan, event, candidate, generation, trace) {
        const network = input => trace ? trace.fetch(input) : fetchImpl(input);
        if (candidate.opaque ? !plan.characterResources : !(candidate.immutable && plan.external) && !(CHARACTER_KINDS.has(candidate.kind) && plan.characterResources)) return network(request);
        if (candidate.revalidate) {
            const response = await network(request);
            if ((response.status === 200 || response.type === 'opaque') && generation === epoch) {
                try { await invalidateExternal(plan, candidate, generation); }
                catch { metrics.storageFailures = (metrics.storageFailures || 0) + 1; }
            }
            return response;
        }
        const attempt = trackExternal(plan, candidate);
        let storageTask;
        try {
            let data, bodyGeneration, policy, fallback, fallbackTime;
            try {
                data = await inventory(plan, generation);
                policy = policyFor(data.state, descriptor(candidate.url));
                if (policy.behavior === 'network-only') return network(request);
                bodyGeneration = data.state.generation;
                for (const address of data.sources.get(candidate.url) || []) {
                    const record = externalRecord(address), storedAt = data.state.storedAt[address];
                    if (!record || record.tier === 'mvu' || candidate.credentials !== record.credentials || candidate.kind !== record.kind || storedAt == null) continue;
                    if (now() >= Math.min(record.expiresAt, storedAt + policy.ttlMs)) continue;
                    if (record.compatibility) {
                        if (!plan.characterResources || record.variant !== 'compat:' + candidate.compatibilityVariant) continue;
                        fallback = await data.cache.match(address);fallbackTime = storedAt;continue;
                    }
                    if (candidate.opaque) continue;
                    const strict = record.tier === 'immutable' && plan.external && candidate.immutable;
                    if (!strict && !(plan.characterResources && CHARACTER_KINDS.has(candidate.kind))) continue;
                    const stored = await data.cache.match(address);
                    if (generation !== epoch || bodyGeneration !== data.state.generation || attempt.invalidated) break;
                    if (stored && now() < Math.min(record.expiresAt,storedAt+policy.ttlMs) && (strict || matchesExternalType(stored, candidate.kind))) { metrics.hits++; if (trace) trace.cached = true; return stored; }
                }
            } catch { return network(request); }
            if (generation !== epoch || bodyGeneration !== data.state.generation || attempt.invalidated) return network(request);
            const observedId = plan.characterResources ? rememberCompatibility(request,plan,event,candidate,generation) : null;
            if (fallback && policy.externalStrategy === 'stale-while-revalidate') {
                if (now()-Math.max(fallbackTime,compatibilityRequests.get(observedId)?.lastCheckedAt ?? 0) >= policy.externalRefreshMs) scheduleExternal(observedId,compatibilityRequests.get(observedId),data,bodyGeneration,event);
                metrics.hits++;if(trace)trace.cached=true;return fallback;
            }
            metrics.misses++;
            const startedAt = now();let response;
            try { response = await network(request); }
            catch (error) {
                if (error.name !== 'AbortError' && !request.signal.aborted && fallback && generation === epoch && bodyGeneration === data.state.generation && !attempt.invalidated && now()<fallbackTime+policy.ttlMs) {
                    metrics.hits++;if(trace)trace.cached=true;return fallback;
                }
                throw error;
            }
            if (generation !== epoch || attempt.invalidated) return response;
            if (event.waitUntil) {
                storageTask = retainExternal(response,plan,candidate,generation,bodyGeneration,attempt,startedAt)
                    .catch(() => { metrics.storageFailures = (metrics.storageFailures || 0) + 1; })
                    .finally(() => attempt.finish());
                event.waitUntil(storageTask);
            }
            return response;
        } finally { if (!storageTask) attempt.finish(); }
    }
    // MVU responses keep their native URL and CORS type, including relative imports.
    // An explicit MVU opt-in permits a bounded local TTL when freshness headers are
    // hidden, but never overrides a readable origin prohibition or request bypass.
    function mvuExpiry(response, url, receivedAt) {
        if (response.status !== 200 || response.type !== 'cors' || response.redirected || response.url !== url || !matchesExternalType(response,'script')) return null;
        const headers = response.headers, control = headers.get('cache-control') || '';
        if (/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*(?:=|,|$))/i.test(control)) return null;
        if ((headers.get('vary') || '').split(',').some(value=>value.trim() && value.trim().toLowerCase() !== 'accept-encoding')) return null;
        const ages = control.split(',').map(value=>value.trim()).filter(value=>/^max-age\s*=/i.test(value));
        if (!ages.length) return receivedAt + 86400000;
        const age = headers.get('age') || '0', match = ages.length === 1 && /^max-age\s*=\s*(\d+)$/i.exec(ages[0]);
        if (!match || !/^\d+$/.test(age)) return null;
        const date = headers.get('date'), apparentAge = date ? Math.max(0,receivedAt-Date.parse(date)) : 0;
        const expiresAt = receivedAt + Number(match[1])*1000 - Math.max(Number(age)*1000,apparentAge);
        return Number.isSafeInteger(expiresAt) && expiresAt > receivedAt ? expiresAt : null;
    }
    async function mvuResource(plan,url,{request,force=false,trace,generation=epoch,expectedMutation,clientId,byteBudget=8*1024*1024,operationSignal}={}) {
        operationSignal?.throwIfAborted();
        const data = await inventory(plan,generation), mutation = data.state.generation;
        if (expectedMutation !== undefined && mutation !== expectedMutation) throw new Error('缓存已被其他操作修改，该批更新已停止');
        const policy = policyFor(data.state,descriptor(url));
        if (policy.behavior === 'network-only') throw new Error('该项目策略为不保留缓存');
        let previous;
        for (const address of data.sources.get(url) || []) {
            const record = externalRecord(address), storedAt = data.state.storedAt[address];
            if (record?.tier !== 'mvu' || storedAt == null) continue;
            const stored = await data.cache.match(address);currentGeneration(generation);
            if (data.state.generation !== mutation) throw new Error('缓存已被其他操作修改，该批更新已停止');
            if (!stored) continue;
            previous = stored;
            if (!force && now() < Math.min(record.expiresAt,storedAt+policy.ttlMs)) {
                metrics.hits++;if (trace) trace.cached=true;
                return {response:stored,stored:true,cacheHit:true,bytes:data.entries.get(address),receivedBytes:0};
            }
        }
        const pendingKey = JSON.stringify([generation,plan.namespace,url,mutation]);
        const pending = mvuPending.get(pendingKey);
        if (pending) {
            // A full-download request cannot be satisfied by an earlier automatic
            // read. Native callers recheck storage after a shared warmup finishes;
            // a cancelled/failed warmup must never cancel the author's own request.
            if (request || (force && !pending.force)) {
                await pending.task.catch(()=>{});
                return mvuResource(plan,url,{request,force,trace,generation,expectedMutation,clientId,byteBudget,operationSignal});
            }
            const result = await pending.task;currentGeneration(generation);
            return {...result,response:result.response.clone()};
        }
        const candidate = {url,credentials:'omit',kind:'script'}, attempt = trackExternal(plan,candidate);
        const controller = request ? null : new AbortController();
        const abort = ()=>controller?.abort();
        operationSignal?.addEventListener('abort',abort,{once:true});
        if (operationSignal?.aborted) abort();
        let timedOut = false;
        const timeout = controller ? timing.setTimeout(() => { timedOut = true; abort(); },15000) : null;
        if (controller) backgroundControllers.add(controller);
        backgroundOwners.set(pendingKey,{clientId,attempt,controller});
        const task = (async()=>{
            metrics.misses++;
            const input = request || new Request(url,{mode:'cors',credentials:'omit',cache:force?'reload':'no-cache',priority:'low',signal:controller.signal});
            let response, receivedBytes=0;
            try { response = trace ? await trace.fetch(input) : await fetchImpl(input); }
            catch (error) { error.mvuFetchStarted=true; error.receivedBytes=0;
                if (timedOut) error=Object.assign(new Error(error.message),{code:'MVU_TIMEOUT',receivedBytes:0,mvuFetchStarted:true});
                else if (error instanceof TypeError) error.code='MVU_NETWORK';
                throw error; }
            try {
                currentGeneration(generation);
                const expiresAt = mvuExpiry(response,url,now());
                if (!expiresAt) {
                    await invalidateExternal(plan,candidate,generation);
                    return {response,stored:false,cacheHit:false,bytes:0,receivedBytes:0};
                }
                const bytes = await boundedBody(response.clone(),Math.min(8*1024*1024,byteBudget),{onBytes:value=>{receivedBytes=value;}}).catch(error => {
                    if (timedOut) error=Object.assign(new Error(error.message),{code:'MVU_TIMEOUT',receivedBytes:0,mvuFetchStarted:true});
                    else if (error instanceof TypeError) error.code='MVU_NETWORK';
                    throw error;
                });
                let changed = false;
                if (previous) {
                    const before = await boundedBody(previous,8*1024*1024);
                    changed = before.length !== bytes.length || before.some((value,index)=>value !== bytes[index]);
                }
                if (changed) await notifyExternal(plan,candidate,'changed',generation,'updating');
                let stored;
                try {
                    stored = bytes.length > 0 && await put(plan,{url,revision:`external-v2:mvu:omit:script:${expiresAt}`,bytes:bytes.length},response.clone(),generation,mutation,attempt);
                } catch (error) {
                    if (changed) await notifyExternal(plan,candidate,'changed',generation,'failed');
                    throw error;
                }
                if (changed) await notifyExternal(plan,candidate,'changed',generation,stored?'updated':'failed');
                return {response,stored,cacheHit:false,bytes:bytes.length,receivedBytes};
            } catch (error) {
                // Storage is optional for native requests: preserve the successful
                // response instead of retrying it or failing the author's import.
                if (request) return {response,stored:false,cacheHit:false,bytes:0,receivedBytes};
                controller.abort();
                if (response.body) void response.body.cancel().catch(()=>{});
                error.receivedBytes=receivedBytes;throw error;
            }
        })().finally(()=>{
            operationSignal?.removeEventListener('abort',abort);timing.clearTimeout(timeout);if (controller) backgroundControllers.delete(controller);
            backgroundOwners.delete(pendingKey);attempt.finish();mvuPending.delete(pendingKey);
        });
        mvuPending.set(pendingKey,{task,force});
        const result = await task;currentGeneration(generation);
        return {...result,response:result.response.clone()};
    }

    async function refreshExternal(url, plan, data, generation, expectedMutation) {
        const records = [...(data.sources.get(url) || [])].map(address => [address, externalRecord(address)])
            .filter(([, record]) => record && (tierEnabled(plan, record.tier) || (record.tier === 'immutable' && plan.characterResources && CHARACTER_KINDS.has(record.kind))));
        if (!records.length) throw new Error('缓存未保存');
        if (records.some(([,record])=>record.tier === 'mvu')) {
            const result = await mvuResource(plan,url,{force:true,generation,expectedMutation});
            if (result.response.body) void result.response.body.cancel().catch(()=>{});
            if (!result.stored) throw new Error('MVU 资源未保存到插件缓存');
            return true;
        }
        let reload = false;
        for (const [address, record] of records) {
            currentGeneration(generation);
            if (data.state.generation !== expectedMutation) throw new Error('缓存已被其他操作修改，该批更新已停止');
            const stored = await data.cache.match(address);
            if (!stored) throw new Error('缓存未保存');
            const { protocol, pathname } = new URL(url);
            const candidate = { url, credentials: record.credentials, kind: record.kind, immutable: protocol === 'https:' && LEGACY_EXTERNAL_PATH.test(pathname) };
            // Keep the current admission class unless the user explicitly
            // switched from strict immutable to character caching.
            const tier = record.tier === 'immutable' && !plan.external ? 'character' : record.tier;
            // A fetch initiated by the worker has no element destination. Only
            // replace the captured copy if the origin still returns safe bytes
            // for the same type without relying on request header variants.
            const request = new Request(url, { mode: 'cors', credentials: record.credentials, cache: 'no-store' });
            const attempt = trackExternal(plan, candidate);
            let response;
            try {
                const startedAt = now();
                response = await fetchImpl(request);
                currentGeneration(generation);
                const refreshPlan = { external: tier === 'immutable', characterResources: tier === 'character' };
                const admission = externalAdmission(response, candidate, refreshPlan, startedAt, now());
                if (!admission) throw new Error(tier === 'immutable'
                    ? '外部资源未提供可安全保存的 public + immutable 响应，保留旧副本'
                    : '外部资源未提供可安全保存的公开响应，保留旧副本');
                if (!await storeExternal(response, plan, candidate, admission, generation, expectedMutation, attempt)) {
                    throw new Error('外部资源未保存：容量不足或操作期间缓存已变化');
                }
            } finally {
                attempt.finish();
                if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
            }
            reload ||= ['script', 'style', 'html'].includes(record.kind) || /\.(?:m?js|css)$/i.test(pathname);
        }
        return reload;
    }
    // Native user thumbnails share the existing account inventory and storage budget.
    // The URL presented to author scripts and SillyTavern is never rewritten.
    const thumbnailWrites = new Map(), thumbnailAttempts = new Map(), thumbnailCounters = new Map();
    const thumbnailStartedAt = now();
    let thumbnailBufferedBytes = 0;
    function thumbnailSnapshot(plan) {
        if (!thumbnailCounters.has(plan.namespace)) thumbnailCounters.set(plan.namespace,{startedAt:thumbnailStartedAt,hits:0,savedBytes:0,networkRequests:0,bypasses:0,refreshes:0,refreshFailures:0});
        return {...thumbnailCounters.get(plan.namespace)};
    }
    function thumbnailCount(plan, field, amount=1) {
        thumbnailSnapshot(plan);thumbnailCounters.get(plan.namespace)[field]+=amount;
    }
    async function notifyThumbnailStats(id,plan,generation) {
        const client=await validClient(id);
        if(generation===epoch && !missingPages.has(id))client?.postMessage({type:'tavern-sprint-thumbnail-status',stats:thumbnailSnapshot(plan)});
    }
    async function refreshThumbnail(id,plan,input,generation) {
        if (!plan?.enabled || !plan.thumbnails) throw new Error('缩略图缓存未启用');
        if (!input || typeof input.file !== 'string' || input.file.length > 1024) throw new Error('无效的缩略图');
        const url=new URL('/thumbnail',origin);url.search=new URLSearchParams({type:input.type,file:input.file});
        const thumbnail=thumbnailAddress(url);if(!thumbnail)throw new Error('无效的缩略图');
        const pending=[];
        try {
            const response=await thumbnailResource({clientId:id,request:new Request(url,{credentials:'same-origin',cache:'reload',priority:'low'}),waitUntil:job=>pending.push(job)},plan,thumbnail,generation,{background:true});
            if(response.body)void response.body.cancel().catch(()=>{});
            await Promise.all(pending);
        } catch(error) { thumbnailCount(plan,'refreshFailures');throw error; }
        finally { await notifyThumbnailStats(id,plan,generation); }
        return thumbnailSnapshot(plan);
    }
    const thumbnailWriteKey = (plan, type) => JSON.stringify([plan.namespace, type]);
    async function clearThumbnails(plan, type, generation) {
        const job = storageWrites.catch(() => {}).then(async () => {
            const data = await inventory(plan, generation);
            data.state.generation++;data.state.inventory++;await saveControl(data);
            for (const address of [...data.entries.keys()]) {
                const source = new URL(address).searchParams.get('source'), thumbnail = thumbnailAddress(new URL(source,origin));
                if (thumbnail?.type === type) await removeEntry(data,address);
            }
            await saveControl(data);
        });storageWrites = job;return job;
    }
    async function thumbnailWrite(event, type, generation) {
        let plan;
        try { plan = await getBinding(event.clientId); } catch { return fetchImpl(event.request); }
        if (generation !== epoch || !plan?.enabled || !plan.thumbnails) return fetchImpl(event.request);
        const id = thumbnailWriteKey(plan,type);
        thumbnailWrites.set(id,(thumbnailWrites.get(id) || 0) + 1);
        const clear = () => clearThumbnails(plan,type,generation).catch(() => { metrics.storageFailures=(metrics.storageFailures || 0)+1; });
        // Fence both sides of a write: requests during an upload cannot retain old bytes.
        try { await clear();return await fetchImpl(event.request); }
        finally { await clear();const remaining=thumbnailWrites.get(id)-1;if(remaining)thumbnailWrites.set(id,remaining);else thumbnailWrites.delete(id); }
    }
    async function thumbnailResource(event, plan, thumbnail, generation, {background=false}={}) {
        const request = event.request, mutationKey = thumbnailWriteKey(plan,thumbnail.type);
        const bypass = !['default','reload','no-cache'].includes(request.cache) || request.headers.has('authorization')
            || request.headers.has('range') || request.credentials === 'omit' || request.integrity
            || /no-store/i.test(request.headers.get('cache-control') || '');
        if (bypass || thumbnailWrites.has(mutationKey)) {
            if(background)return new Response(null,{status:204});
            thumbnailCount(plan,'bypasses');return fetchImpl(request);
        }
        let mutation;
        try {
            const data = await inventory(plan,generation), policy = policyFor(data.state,descriptor(thumbnail.url));
            if (policy.behavior === 'network-only') {
                if(background)return new Response(null,{status:204});
                thumbnailCount(plan,'bypasses');return fetchImpl(request);
            }
            mutation = data.state.generation;
            const force = request.cache !== 'default' || /no-cache|max-age\s*=\s*0/i.test(request.headers.get('cache-control') || '')
                || /no-cache/i.test(request.headers.get('pragma') || '');
            if (!force) for (const address of data.sources.get(thumbnail.url) || []) {
                const revision = new URL(address).searchParams.get('revision');
                if (!revision?.startsWith('thumbnail-v1:') || (thumbnail.stamp && revision !== 'thumbnail-v1:' + thumbnail.stamp)) continue;
                if (data.state.storedAt[address] == null || now() - data.state.storedAt[address] >= policy.ttlMs) continue;
                const cached = await data.cache.match(address);currentGeneration(generation);
                if (cached && mutation === data.state.generation && !thumbnailWrites.has(mutationKey) && !missingPages.has(event.clientId)) { metrics.hits++;thumbnailCount(plan,'hits');thumbnailCount(plan,'savedBytes',data.entries.get(address) || 0);return cached; }
            }
        } catch {
            metrics.storageFailures=(metrics.storageFailures || 0)+1;
            if(background)throw new Error('缩略图缓存不可用');
            thumbnailCount(plan,'bypasses');return fetchImpl(new Request(request,{cache:'no-store'}));
        }
        const attemptKey = JSON.stringify([plan.namespace,thumbnail.url]), attempt = {invalidated:false};
        const previous = thumbnailAttempts.get(attemptKey);if(previous)previous.invalidated=true;
        thumbnailAttempts.set(attemptKey,attempt);
        // Never refill from the browser's older HTTP copy after TTL, upload or clear.
        let response;
        try { thumbnailCount(plan,'networkRequests');response = await fetchImpl(new Request(request,{cache:'no-store'})); }
        catch(error) { if(thumbnailAttempts.get(attemptKey)===attempt)thumbnailAttempts.delete(attemptKey);throw error; }
        metrics.misses++;
        const retain = async () => {
            let stored=false, buffered=0, budgetExceeded=false;
            try {
                if (response.status !== 200 || response.redirected || !matchesExternalType(response,'image') || response.headers.has('content-range')) return;
                // Many small images fit where four large external bundles may not.
                // Bound their combined pending bodies, not the number of images;
                // storage remains serialized without delaying the visible response.
                const bytes = await boundedBody(response.clone(),MAX_FILE,{onBytes:length=>{
                    const additional=length-buffered;
                    if(thumbnailBufferedBytes+additional>MAX_FILE){budgetExceeded=true;throw new Error('Thumbnail buffer budget exceeded');}
                    thumbnailBufferedBytes+=additional;buffered=length;
                }});
                if (generation !== epoch || attempt.invalidated || missingPages.has(event.clientId) || thumbnailWrites.has(mutationKey)) return;
                const item = {url:thumbnail.url,revision:'thumbnail-v1:' + thumbnail.stamp,bytes:bytes.length};
                stored=await put(plan,item,normalizedResponse(bytes,response),generation,mutation,attempt);
            } catch { if(!budgetExceeded)metrics.storageFailures=(metrics.storageFailures || 0)+1; }
            finally {
                thumbnailBufferedBytes-=buffered;
                if(background && generation===epoch)thumbnailCount(plan,stored?'refreshes':'refreshFailures');
                if(thumbnailAttempts.get(attemptKey)===attempt)thumbnailAttempts.delete(attemptKey);
            }
        };
        event.waitUntil?.(retain());
        // Keep browser/edge caches out of this account-private representation,
        // including native Firefox responses that deliberately disable HTTP caching.
        const headers = new Headers(response.headers);headers.set('cache-control','private, no-store');
        return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
    }
    async function route(event, trace) {
        const network = input => trace ? trace.fetch(input) : fetchImpl(input);
        const generation=epoch,request=event.request,url=new URL(request.url);
        if(url.origin===origin && IDENTITY.has(url.pathname) && request.method==='POST'){
            identityChanges++;
            const cleaning=invalidate({purge:true,clientId:event.clientId});
            const network=Promise.resolve().then(()=>fetchImpl(request));
            void Promise.allSettled([cleaning,network]).then(()=>{identityChanges--;});
            // respondWith keeps the network alive; waitUntil owns independent cleanup.
            event.waitUntil?.(cleaning);
            return network;
        }
        if(url.origin===origin && request.method==='POST' && THUMBNAIL_WRITES.has(url.pathname))return thumbnailWrite(event,THUMBNAIL_WRITES.get(url.pathname),generation);
        if(request.method!=='GET'||url.pathname.startsWith(API+'/'))return network(request);
        const local=url.origin===origin, candidate=local?null:externalCandidate(request), thumbnail=local?thumbnailAddress(url):null;
        if(!local&&!candidate)return network(request);
        // These URLs are generated or overridden by ST middleware, not public files.
        if(local && ['/lib.js','/css/user.css'].includes(url.pathname))return network(request);
        if(local && !thumbnail && !['/script.js','/lib.js'].includes(url.pathname) && !['/scripts/','/css/','/lib/','/webfonts/'].some(prefix=>url.pathname.startsWith(prefix)))return network(request);
        let plan;try{plan=await getBinding(event.clientId);}catch(error){
            if(error.cleanup)event.waitUntil?.(error.cleanup);
            if(!local||thumbnail||!error.boundPage)return network(request);
            (await validClient(event.clientId))?.postMessage({type:'tavern-sprint-assets-updated',changes:[{url:request.url,requiresReload:true,prepared:false,unavailable:true}]});
            return new Response('Resource cache identity could not be confirmed; refresh SillyTavern',{status:error.status||503});
        }
        if(generation!==epoch||!plan?.enabled)return network(request);
        if(thumbnail) {
            if(!plan.thumbnails)return network(request);
            return thumbnailResource(event,plan,thumbnail,generation).finally(()=>event.waitUntil?.(notifyThumbnailStats(event.clientId,plan,generation)));
        }
        if (!local && plan.mvu && mvuUrl(request.url) && request.destination === 'script' && !candidate.opaque) {
            if (request.cache !== 'default' || candidate.revalidate) {
                const response = await network(request);
                // Explicit reloads supersede the warmed representation even when
                // general external caching is off, fencing older in-flight writes.
                try { await invalidateExternal(plan,{url:request.url,credentials:'omit',kind:'script'},generation); }
                catch { metrics.storageFailures=(metrics.storageFailures||0)+1; }
                return response;
            }
            try { return (await mvuResource(plan,request.url,{request,trace,generation,clientId:event.clientId})).response; }
            catch (error) { if (error.mvuFetchStarted) throw error;return network(request); }
        }
        if(!local)return external(request,plan,event,candidate,generation,trace);
        const item=assetMap(plan).get(url.pathname);if(!item)return network(request);
        if((plan.networkOnly||[]).includes(item.url))return network(request);
        const compressedSilence=plan.silencePreload===true && item.url==='/scripts/extensions/third-party/Extension-Silence/silence.m4a';
        if(item.kind==='media' && request.headers.has('range') && !compressedSilence){
            // A tiny cold media Range must not wait for an entire MP3/video download.
            // Reuse complete cached bodies, otherwise retain the original native Range.
            let stored;try{const {cache,state}=await inventory(plan,generation),policy=policyFor(state,descriptor(item.url)),target=key(plan,item);if(policy.behavior!=='network-only'&&(state.storedAt[target]!=null&&now()-state.storedAt[target]<policy.ttlMs))stored=await cache.match(target);}catch{}
            if(!stored || generation!==epoch || missingPages.has(event.clientId))return network(request);
            metrics.hits++;
            return rangeResponse(stored,request.headers.get('range'),request.headers.get('if-range'));
        }
        try {
            const response=await body(plan,item,{generation});
            if(generation!==epoch || missingPages.has(event.clientId))return network(request);
            if(event.resultingClientId)await saveBinding(event.resultingClientId,plan,generation);
            return rangeResponse(response,request.headers.get('range'),request.headers.get('if-range'));
        }catch(error){
            if([401,403].includes(error.status))await invalidate({purge:true});
            if(error.status===409 || ['script','style','document','data'].includes(item.kind)){(await validClient(event.clientId))?.postMessage({type:'tavern-sprint-assets-updated',changes:[{url:item.url,requiresReload:true,prepared:false,unavailable:error.status!==409}]});return new Response('Resource revision unavailable; refresh SillyTavern',{status:error.status||503});}
            return network(request);
        }
    }
    async function handle(event) {
        const trace = mvuTrace(event);
        try {
            const response = await route(event, trace);
            trace?.finish(response);
            return response;
        } catch (error) { trace?.finish(); throw error; }
    }
    async function refresh(id,generation=epoch) {
        currentGeneration(generation);
        const before=await getBinding(id),after=await readPlan();if(!before||before.namespace!==after.namespace){await invalidate({purge:true});return {changes:[],accountChanged:true};}
        if(generation!==epoch)return {changes:[],accountChanged:true};
        const previous=new Map(before.assets.map(item=>[item.url,item]));
        before.announced ||= {};
        const cache=await cacheStorage.open(PREFIX+before.namespace),changes=[];
        for(const item of after.assets) {
            const old=previous.get(item.url);if(!old||sameRevision(old,item)||!await cache.match(key(before,old)))continue;
            if(before.announced[item.url]===item.revision)continue;
            const requiresReload=['script','style','document','data'].includes(item.kind);
            let prepared=false;
            try{await body(after,item,{confirm:true,generation});await finishReplacement(after,item,generation);prepared=true;if(!requiresReload){const index=before.assets.findIndex(value=>value.url===item.url);before.assets[index]=item;assetMap(before).set(item.url,item);}}catch{}
            if(prepared)before.announced[item.url]=item.revision;
            changes.push({url:item.url,requiresReload,prepared});
        }
        const remaining=new Set(after.assets.map(item=>item.url));
        for(const old of before.assets)if(!remaining.has(old.url)&&before.announced[old.url]!=='removed'&&await cache.match(key(before,old))){before.announced[old.url]='removed';changes.push({url:old.url,requiresReload:true,prepared:false,removed:true});}
        if(generation!==epoch)return {changes:[],accountChanged:true};
        if(changes.length){await saveBinding(id,before,generation);(await validClient(id))?.postMessage({type:'tavern-sprint-assets-updated',changes});}
        return {changes};
    }
    async function message(event) {
        const generation=epoch;
        const id=event.source?.id,port=event.ports?.[0];if(!id)return;
        const {type,urls=[]}=event.data||{};
        // Register both background owners before client validation or binding.
        const preparation=['tavern-sprint-assets-prepare','tavern-sprint-mvu-prepare'].includes(type)
            ? {invalidated:false,controller:type==='tavern-sprint-mvu-prepare'?new AbortController():null} : null;
        if(preparation){if(!preparations.has(id))preparations.set(id,new Set());preparations.get(id).add(preparation);}
        if (preparation?.controller && port) port.onmessage=event=>{if(event.data?.cancel===true){preparation.invalidated=true;preparation.controller.abort();}};

        try {
            if(!await validClient(id))return;
            currentGeneration(generation);
            if(preparation?.invalidated){port?.postMessage({ok:true});return;}
            if (type === 'tavern-sprint-mvu-load') {
                const {url,after,before} = event.data;
                const matches = Number.isFinite(after) && Number.isFinite(before) ? mvuLoads.filter(({record}) => record.clientId === id && record.url === url && record.startedAt >= after && record.startedAt <= before) : [];
                const match = matches.length === 1 ? matches[0] : null;
                if (match) await match.done;
                currentGeneration(generation);
                port?.postMessage({load:match ? {...match.record,clientId:undefined} : null}); return;
            }
            if(type==='tavern-sprint-assets-manage'){const result=await management(id,event.data,generation,value=>{if(generation===epoch)port?.postMessage({type:'tavern-sprint-assets-progress',...value});});currentGeneration(generation);port?.postMessage({ok:true,managementVersion:1,...result});return;}
            if(type==='tavern-sprint-assets-clear'){const result=await management(id,{action:'remove',target:{level:'default'}},generation);currentGeneration(generation);port?.postMessage({ok:true,...result});return;}
            if(type==='tavern-sprint-assets-dispose' || type==='tavern-sprint-consent-suspend'){
                for(const preparation of preparations.get(id)||[]){preparation.invalidated=true;preparation.controller?.abort();}
                if(type==='tavern-sprint-consent-suspend') missingPages.add(id);
                for (const owner of backgroundOwners.values()) if (owner.clientId === id) { owner.attempt.invalidated=true;owner.controller?.abort(); }
                for (const [key,value] of compatibilityRequests) if (value.clientId === id) compatibilityRequests.delete(key);
                const plan=bindings.get(id);const job=storageWrites.catch(()=>{}).then(async()=>{
                    currentGeneration(generation);const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
                    if (type==='tavern-sprint-consent-suspend') await cache.put(bindingKey(id),Response.json({consentSuspended:true}));
                    else await cache.delete(bindingKey(id));
                    currentGeneration(generation);bindings.delete(id);dropPins(id);
                    if(plan && type!=='tavern-sprint-consent-suspend'){const data=await inventory(plan,generation);await collectDeferred(plan,data,await pins(plan,true,generation));}
                });storageWrites=job;await job;currentGeneration(generation);port?.postMessage({ok:true,consentVersion:CONSENT_VERSION});return;
            }
            if(type==='tavern-sprint-assets-external-refresh'){await refreshObservedExternal(id,generation);currentGeneration(generation);port?.postMessage({ok:true});return;}
            if(type==='tavern-sprint-assets-refresh'){const result=await refresh(id,generation);currentGeneration(generation);port?.postMessage({ok:true,...result});return;}
            if(type==='tavern-sprint-assets-sources'){await recordSources(id,event.data.entries,generation);currentGeneration(generation);port?.postMessage({ok:true});return;}
            const plan=await getBinding(id);
            if(generation!==epoch)throw new Error('Asset cache identity changed');
            if (type === 'tavern-sprint-thumbnail-refresh') {
                const stats=await refreshThumbnail(id,plan,event.data.thumbnail,generation);
                port?.postMessage({ok:true,thumbnails:stats});return;
            }
            if (type === 'tavern-sprint-mvu-prepare') {
                const url = mvuUrl(event.data.url), byteBudget=event.data.byteBudget ?? 8*1024*1024;
                if (!Number.isInteger(byteBudget) || byteBudget <= 0 || byteBudget > 16*1024*1024) throw new Error('无效的 MVU 预热预算');
                if (!plan?.enabled || !plan.mvu || !url || !['auto','reload'].includes(event.data.refreshMode || 'auto')) throw new Error('MVU 插件缓存未启用或地址不受支持');
                const result = await mvuResource(plan,url,{force:event.data.refreshMode==='reload',generation,clientId:id,byteBudget,operationSignal:preparation.controller.signal});
                if (result.response.body) void result.response.body.cancel().catch(()=>{});
                if (!result.stored) throw Object.assign(new Error('MVU 资源未保存到插件缓存'),{receivedBytes:result.receivedBytes,httpStatus:result.response.status});
                port?.postMessage({ok:true,stored:true,bytes:result.bytes,receivedBytes:result.receivedBytes,cacheHit:result.cacheHit});return;
            }
            if(type==='tavern-sprint-assets-prepare' && plan?.enabled) {
                const requested=new Set(urls.slice(0,2048)),queue=plan.assets.filter(item=>requested.has(item.url));
                const worker=async()=>{while(queue.length&&!preparation.invalidated){try{await body(plan,queue.shift(),{generation,attempt:preparation});}catch{}}};
                await Promise.all([worker(),worker()]);
            }
            const data=plan?await inventory(plan,generation):null;
            currentGeneration(generation);

            port?.postMessage({ok:true,mvuCacheVersion:1,sourceTracking:Boolean(plan?.external || plan?.characterResources || plan?.mvu),enabled:plan?.enabled,thumbnails:plan?.enabled && plan.thumbnails ? thumbnailSnapshot(plan) : undefined,...metrics,bytes:data?[...data.entries.values()].reduce((sum,bytes)=>sum+bytes,0):0});
        }catch(error){port?.postMessage({ok:false,...(['MVU_TIMEOUT','MVU_NETWORK'].includes(error.code)?{code:error.code}:{}),...(Number.isInteger(error.httpStatus)&&error.httpStatus>=100&&error.httpStatus<=599?{httpStatus:error.httpStatus}:{}),...(Number.isFinite(error.receivedBytes)?{receivedBytes:error.receivedBytes}:{}),error:generation!==epoch?'用户身份已变化，请刷新页面后重试':error.message});}
        finally {
            if (preparation?.controller && port) port.onmessage=null;
            if(preparation){const pending=preparations.get(id);pending?.delete(preparation);if(!pending?.size)preparations.delete(id);}
        }

    }
    return {handle,message,refresh,invalidate,metrics};
}
if(typeof ServiceWorkerGlobalScope!=='undefined' && globalThis instanceof ServiceWorkerGlobalScope) {
    const runtime=createAssetWorker({origin:location.origin});
    self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
    self.addEventListener('fetch',event=>event.respondWith(runtime.handle(event)));
    self.addEventListener('message',event=>event.waitUntil(runtime.message(event)));
}
