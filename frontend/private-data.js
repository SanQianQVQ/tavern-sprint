import { invalidateExtensionSession } from './consent.js';
import { createPrivateStore } from './private-store.js';
import { emptyOperation, privateKey } from './cache-policy.js';

const API = '/api/plugins/tavern-sprint/private-data';
const INSTANCE = '__tavernSprintPrivateData';
const WRITES = new Set(['/api/worldinfo/edit', '/api/worldinfo/delete', '/api/worldinfo/import']);
const IDENTITY = new Set(['/api/users/login', '/api/users/logout']);
const aborted = () => new DOMException('私人缓存已关闭，请刷新后继续', 'AbortError');

/** Persist bodies, not authority: each persistent hit requires a current server revision. */
export function installPrivateDataCache({ globals = globalThis, plan, fetchImpl = globals.fetch?.bind(globals), store,
    onNotice = message => globals.toastr?.warning(message, '本地正文缓存', { escapeHtml: true }),
} = {}) {
    if (globals[INSTANCE]?.snapshot().active) return globals[INSTANCE];
    const worldEnabled = plan?.providers?.worldCache === 'tavern' && plan?.capabilities?.worldCache?.supported === true;
    const presetEnabled = plan?.providers?.presetCache === 'tavern' && plan?.capabilities?.presetCache?.supported === true
        && plan?.providers?.presetLazy === 'tavern' && plan?.capabilities?.presetLazy?.supported === true;
    const scope = plan?.privateData?.scope;
    if ((!worldEnabled && !presetEnabled) || typeof scope !== 'string' || !scope) return null;
    store ||= createPrivateStore({ indexedDB: globals.indexedDB });
    const lifetime = new AbortController(), pending = new Map(), writes = new Set(), storageWrites = new Set();
    const revisions = new Map(), drafts = new Map();
    const metrics = { persistentHits: 0, downloadedBodies: 0, versionChecks: 0, invalidations: 0, oversizedBypasses: 0 };
    let active = true, storageError = '', epoch = 0, draftSequence = 0, phase, nativeWorlds, disposed;
    const channel = typeof globals.BroadcastChannel === 'function' ? new globals.BroadcastChannel('tavern-sprint-private-v1') : null;
    const check = () => { lifetime.signal.throwIfAborted(); };
    function storageFailure(error) {
        if (!storageError && active) { storageError = error.message || String(error); onNotice(`本地缓存不可用，将继续从服务器读取：${storageError}`); }
    }
    async function local(action, fallback) {
        if (storageError) return fallback;
        try { return await action(); } catch (error) { storageFailure(error); return fallback; }
    }
    function persist(key, value, observedEpoch, token) {
        const job = Promise.resolve().then(async () => {
            check(); if (observedEpoch !== null && epoch !== observedEpoch) return;
            return local(() => store.put(scope, key, value, { token }), false);
        });
        storageWrites.add(job); job.then(() => storageWrites.delete(job), () => storageWrites.delete(job));
        return job;
    }
    function invalidate(name, broadcast = false) {
        epoch++; metrics.invalidations++;
        if (typeof name === 'string') {
            revisions.delete(name);
            if (!drafts.has(name)) nativeWorlds?.delete(name);
            const job = local(() => store.remove(scope, `world:${name}`));
            storageWrites.add(job); job.finally(() => storageWrites.delete(job));
        } else {
            revisions.clear();
            for (const key of nativeWorlds?.keys() || []) if (!drafts.has(key)) nativeWorlds.delete(key);
            const job = local(() => store.clear(scope, 'world:'));
            storageWrites.add(job); job.finally(() => storageWrites.delete(job));
        }
        if (broadcast) channel?.postMessage({ type: 'world-write', scope, name });
    }
    function confirmedMismatch(response, failure, message = '用户身份已变化，请刷新酒馆页面；未读取旧账号缓存') {
        if (response.status !== 409 || failure?.code !== 'PRIVATE_CACHE_IDENTITY_CHANGED') return;
        const error = Object.assign(new Error(message), {status:response.status, code:failure.code});
        invalidateExtensionSession(globals,error);
        return error;
    }
    channel?.addEventListener('message', event => {
        if (!active) return;
        if (event.data?.type === 'identity-change') {
            invalidateExtensionSession(globals); void runtime.dispose({ purge:true }); return;
        }
        if (event.data?.type === 'world-write' && event.data.scope === scope) invalidate(event.data.name);
    });
    function verifyScope(response) {
        const received = response.headers.get('X-TavernSprint-Scope');
        if (received !== scope) {
            const error = new Error('用户身份已变化，请刷新酒馆页面；未读取旧账号缓存');
            if (received) invalidateExtensionSession(globals,error);
            throw error;
        }
    }
    async function readBody(kind, body, options, signal, attempt = 0) {
        const current = () => { check(); signal.throwIfAborted(); };
        current();
        await Promise.allSettled([...writes]); current();
        const observedEpoch = epoch;
        const key = kind === 'world' ? `world:${body.name}` : `preset:${body.collection}:${body.id}`;
        const inspection = await local(() => store.inspect(scope, key), { cached: null, token: -1 }); current();
        const cached = options.refresh ? null : inspection.cached;
        const response = await fetchImpl(`${API}/${kind}`, { method: 'POST', headers: options.headers,
            credentials: options.credentials, cache: 'no-store', signal,
            body: JSON.stringify({ ...body, scope, ...(cached ? { cachedRevision: cached.revision } : {}) }) });
        current();
        if (!response.ok) {
            if (kind !== 'world') {
                if (response.status === 409) confirmedMismatch(response, await response.clone().json().catch(() => null));
                return { response };
            }
            const failure = await response.json().catch(() => null); current();
            const mismatch = confirmedMismatch(response, failure);
            if (mismatch) throw mismatch;
            if (response.status === 409 && failure?.code === 'WORLD_CHANGED' && attempt < 2) return readBody(kind, body, options, signal, attempt + 1);
            const message = failure?.code === 'PRIVATE_CACHE_IDENTITY_CHANGED'
                ? '用户身份已变化，请刷新酒馆页面；未读取旧账号缓存'
                : `世界书读取失败 (${response.status})，已停止本次操作，避免遗漏世界书；请重试`;
            throw Object.assign(new Error(message), { status: response.status, code: failure?.code });
        }
        verifyScope(response);
        if (kind === 'world' && response.headers.get('X-TavernSprint-Bypass') === 'body-limit') {
            metrics.oversizedBypasses++;
            const original = await fetchImpl('/api/worldinfo/get', { method: 'POST', headers: options.headers, credentials: options.credentials, signal, body: JSON.stringify({ name: body.name }) });
            if (!original.ok) throw new Error(`世界书读取失败 (${original.status})，已停止本次操作，避免遗漏世界书`);
            return { response: original };
        }
        const revision = response.headers.get('X-TavernSprint-Revision');
        let text;
        if (response.status === 204) {
            if (!cached || revision !== cached.revision) throw new Error('服务器未确认本地正文版本');
            text = cached.text; metrics.persistentHits++;
        } else {
            text = await response.text(); current(); metrics.downloadedBodies++;
        }
        // A local save/import began while this request was in flight. Its completion
        // must precede the retried read; the earlier body must not overwrite a draft.
        if (kind === 'world' && observedEpoch !== epoch) {
            if (attempt >= 2) throw new Error('世界书在读取期间持续变化，请完成编辑后重试');
            return readBody(kind, body, options, signal, attempt + 1);
        }
        let stored = false;
        if (revision && response.status !== 204) {
            const writing = persist(key, { text, revision }, observedEpoch, inspection.token);
            if (options.refresh) stored = await writing;
        }
        if (!revision) await local(() => store.remove(scope, key));
        return { text, stored, revision, observedEpoch };
    }
    function consume(job, signal, residentName) {
        return new Promise((resolve, reject) => {
            const consumer = {};
            const cleanup = () => { job.consumers.delete(consumer); signal?.removeEventListener('abort', cancel); };
            const cancel = () => {
                cleanup(); reject(signal.reason);
                if (!job.consumers.size) job.controller.abort(signal.reason);
            };
            job.consumers.add(consumer);
            signal?.addEventListener('abort', cancel, { once: true });
            job.promise.then(result => {
                cleanup();
                if (signal?.aborted) { reject(signal.reason); return; }
                // Only the native loading path can associate these bytes with a resident world.
                if (residentName !== undefined && result.observedEpoch === epoch) revisions.set(residentName, result.revision);
                resolve(result.response ? result.response.clone() : new Response(result.text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } }));
            }, error => { cleanup(); reject(error); });
        });
    }
    async function fetch(input, init) {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, globals.location.origin);
        const method = (init?.method || input?.method || 'GET').toUpperCase();
        if (!active || method !== 'POST' || url.origin !== globals.location.origin || url.search || url.hash) return fetchImpl(input, init);
        if (IDENTITY.has(url.pathname)) {
            const response = await fetchImpl(input, init);
            if (response.ok) { channel?.postMessage({ type: 'identity-change' }); invalidateExtensionSession(globals); void runtime.dispose({ purge:true }); }
            return response;
        }
        let kind;
        if (worldEnabled && url.pathname === '/api/worldinfo/get') kind = 'world';
        const entity = presetEnabled && url.pathname.match(/^\/api\/plugins\/tavern-sprint\/catalog\/entities\/(novelai|openai|textgen|koboldai|instruct|context|sysprompt|reasoning)\/get$/);
        if (entity) kind = 'entity';
        if (!kind && !(worldEnabled && WRITES.has(url.pathname))) return fetchImpl(input, init);
        const request = typeof input === 'string' || input instanceof URL ? null : input;
        const options = { headers: init?.headers || request?.headers, credentials: init?.credentials || request?.credentials, signal: init?.signal || request?.signal };
        let releaseWrite, writeGate;
        if (!kind) {
            writeGate = new Promise(resolve => { releaseWrite = resolve; });
            // Fence in-flight reads immediately, even while a streamed Request body
            // is still decoding. Do not evict unrelated worlds before its name is known.
            writes.add(writeGate); epoch++;
        }
        let body;
        try { body = JSON.parse(typeof init?.body === 'string' ? init.body : request ? await request.clone().text() : ''); } catch {}
        if (!kind) {
            const name = url.pathname !== '/api/worldinfo/import' && typeof body?.name === 'string' ? body.name : undefined;
            const draft = drafts.get(name);
            // remove/clear also advance the persistent store generation, so an older
            // response from another tab cannot write the invalidated body back.
            invalidate(name);
            const job = Promise.resolve().then(() => fetchImpl(input, init));
            try {
                const response = await job;
                if (response.ok && active) {
                    if (drafts.get(name) === draft) drafts.delete(name);
                    invalidate(name, true);
                }
                return response;
            } finally { writes.delete(writeGate); releaseWrite(); }
        }
        if (!body || typeof body !== 'object' || (kind === 'world' && (typeof body.name !== 'string' || Object.keys(body).some(key => key !== 'name')))
            || (kind === 'entity' && Object.keys(body).some(key => !['id', 'revision'].includes(key)))) return fetchImpl(input, init);
        if (entity) body = { ...body, collection: entity[1] };
        return requestBody(kind, body, options, kind === 'world' ? body.name : undefined);
    }
    function requestBody(kind, body, options, residentName) {
        const key = JSON.stringify([kind, body, [...new Headers(options.headers)].sort(), options.credentials]);
        options.signal?.throwIfAborted();
        let job = pending.get(key);
        if (job?.controller.signal.aborted) { pending.delete(key); job = null; }
        if (!job) {
            job = { controller: new AbortController(), consumers: new Set() };
            job.promise = readBody(kind, body, options, AbortSignal.any([lifetime.signal, job.controller.signal])).catch(error => {
                if (kind === 'world') {
                    if (!(error instanceof Error)) error = new Error(String(error));
                    error.tavernSprintWorldReadFailure = true;
                }
                throw error;
            }); pending.set(key, job);
            const clear = () => { if (pending.get(key) === job) pending.delete(key); };
            job.promise.then(clear, clear);
        }
        return consume(job, options.signal, residentName);
    }
    const runtime = {
        fetch,
        async readSavedWorld(name, headers, signal) {
            check();
            const response = await requestBody('world', { name }, { headers, signal });
            return response.json();
        },
        markWorldDraft(name) { if (active && worldEnabled) drafts.set(name, ++draftSequence); },
        hasWorldDraft(name) { return active && worldEnabled && drafts.has(name); },
        async beforeWorldPhase(cache, headers) {
            if (!active || !worldEnabled) return;
            nativeWorlds = cache;
            if (phase) return phase;
            phase = (async () => {
                await Promise.allSettled([...writes]); check();
                const keys = [...cache.keys()].filter(name => cache.has(name) && !drafts.has(name));
                const startEpoch = epoch;
                for (let offset = 0; offset < keys.length; offset += 512) {
                    const response = await fetchImpl(`${API}/versions`, { method: 'POST', headers, cache: 'no-store', signal: lifetime.signal, body: JSON.stringify({ scope, names: keys.slice(offset, offset + 512) }) });
                    check();
                    if (!response.ok) {
                        const message = `世界书版本确认失败 (${response.status})，未使用可能过期的正文`;
                        const mismatch = response.status === 409 && confirmedMismatch(response, await response.json().catch(() => null), message);
                        throw mismatch || new Error(message);
                    }
                    verifyScope(response);
                    const data = await response.json(); check(); metrics.versionChecks++;
                    if (!Array.isArray(data.versions) || data.versions.length !== Math.min(512, keys.length - offset)) throw new Error('世界书版本响应不完整');
                    for (const [index, entry] of data.versions.entries()) {
                        if (entry?.name !== keys[offset + index] || (entry.revision !== null && typeof entry.revision !== 'string')) throw new Error('世界书版本响应不匹配');
                        if (drafts.has(entry.name)) continue;
                        if (startEpoch !== epoch || !revisions.has(entry.name) || revisions.get(entry.name) !== entry.revision) {
                            cache.delete(entry.name); revisions.delete(entry.name); metrics.invalidations++;
                        }
                    }
                }
            })();
            try { await phase; } finally { phase = null; }
        },
        async refreshItem(id, headers) {
            check();
            const key = privateKey(id), item = JSON.parse(id);
            if ((item[0] === 'world' && !worldEnabled) || (item[0] === 'preset' && !presetEnabled)) throw new Error('该类正文缓存未启用');
            await store.fence(scope);
            const result = emptyOperation();
            const kind = item[0] === 'world' ? 'world' : 'entity';
            const body = kind === 'world' ? { name: item[1] } : { collection: item[1], id: item[2] };
            const read = await readBody(kind, body, { headers, refresh: true }, lifetime.signal);
            if (!read.stored) throw new Error(storageError || '正文已读取但未保存：策略禁止缓存、超出容量或操作期间缓存已变化');
            // A manual refresh can find different bytes with the same file stamp.
            // Recheck the resident world next time, without touching an open draft.
            if (kind === 'world') revisions.delete(body.name);
            result.updatedEntries = 1; return result;
        },
        async clear() { check(); return store.clear(scope); },
        async stats() { return { ...await local(() => store.stats(scope), { entries: 0, bytes: 0 }), ...metrics, storageError }; },
        snapshot: () => ({ active, scope, worldEnabled, presetEnabled, storageError, ...metrics }),
        dispose({ purge = false } = {}) {
            if (disposed) return disposed;
            active = false; lifetime.abort(aborted());
            nativeWorlds?.clear(); nativeWorlds = null; revisions.clear(); drafts.clear();
            channel?.close(); globals.removeEventListener?.('pagehide', onPageHide);
            if (globals.fetch === fetch) globals.fetch = originalFetch;
            const cleanup = Promise.allSettled([...storageWrites]).then(async () => {
                if (purge) {
                    try { await store.clear(scope); }
                    catch { onNotice('浏览器未能清除当前账号的本地正文缓存，请在浏览器站点设置中清除本站数据'); }
                }
                await store.close().catch(() => {});
            });
            let timer;
            disposed = Promise.race([cleanup, new Promise(resolve => {
                timer = setTimeout(() => { if (purge) onNotice('本地缓存清理仍在等待浏览器，请在站点设置中确认清除数据'); resolve(); }, 5000);
            })]).finally(() => clearTimeout(timer));
            return disposed;
        },
    };
    const originalFetch = globals.fetch;
    const onPageHide = () => { void runtime.dispose(); };
    globals.addEventListener?.('pagehide', onPageHide, { once: true });
    globals.fetch = fetch; globals[INSTANCE] = runtime;
    return runtime;
}
