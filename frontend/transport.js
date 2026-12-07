import { UPLOAD_SAVE_PATHS } from '../shared/upload-compression.js';
import { createUploadCompression, UPLOAD_COMPRESSION_BYPASS } from './upload-compression.js';

const IDENTITY_CHANGES = new Set(['/api/users/login', '/api/users/logout']);
const CHAT_SAVES = new Set(UPLOAD_SAVE_PATHS.slice(0, 2));
const WORLD_WRITES = new Set(['/api/worldinfo/edit', '/api/worldinfo/delete', '/api/worldinfo/import']);
const BACKGROUND_READS = new Map([
    ['/api/backgrounds/all', '{}'],
    ['/api/backgrounds/folders', '{}'],
]);

function privatePath(input, init, origin) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, origin);
    const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();
    if (url.origin !== origin || url.search || url.hash || url.username || url.password || method !== 'POST') return null;
    return url.pathname;
}

function jsonBody(init) {
    if (typeof init?.body !== 'string') return null;
    try { return JSON.parse(init.body); } catch { return null; }
}

function signature(init, body = init.body) {
    const headers = [...new Headers(init.headers)].sort(([a], [b]) => a.localeCompare(b));
    const options = ['credentials', 'cache', 'mode', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'priority'];
    return JSON.stringify([headers, body, ...options.map(key => init[key])]);
}

/** Only the explicitly recognized private POST contracts are intercepted. */
export function createTransport({ fetch: originalFetch, origin, enabled = {}, metrics = {}, onIdentityChanged = () => {}, onThumbnailSaved = () => {}, FormDataClass = globalThis.FormData, globals = globalThis, encodeUpload }) {
    const reads = new Map();
    const prefetched = new Map();
    const saves = [];
    let runningSave = false;
    let active = true;
    let drainResolve;
    let disposed;
    let identityChanging = false;
    let protectsSettingsIdentity = Boolean(enabled.saveQueue);
    let protectsChatIdentity = false;
    let chatSaves;
    let identityRequest;
    let settingsConfirmation;
    const idleWaiters = [];
    const count = key => { metrics[key] = (metrics[key] || 0) + 1; };
    const upload = createUploadCompression({ globals, encode: encodeUpload });
    const bypassNativeCompression = (path, request) => active && !identityChanging && upload.shouldBypass(path, request);
    function removeUploadBypass() {
        if (globals[UPLOAD_COMPRESSION_BYPASS] === bypassNativeCompression) delete globals[UPLOAD_COMPRESSION_BYPASS];
    }
    function configureUploadCompression(state) {
        upload.configure(state);
        const chat = active && !identityChanging && upload.owns('/api/chats/save');
        const settings = active && !identityChanging && upload.owns('/api/settings/save');
        protectsChatIdentity ||= chat;
        protectsSettingsIdentity ||= settings;
        if (chat || settings) globals[UPLOAD_COMPRESSION_BYPASS] = bypassNativeCompression;
        else removeUploadBypass();
    }

    function discardPrefetch() {
        for (const entry of prefetched.values()) {
            clearTimeout(entry.timer);
            entry.controller.abort();
            entry.promise.then(result => result.response?.body?.cancel().catch(() => {}));
        }
        prefetched.clear();
    }

    function startPrefetch(path, init) {
        const controller = new AbortController();
        const body = BACKGROUND_READS.get(path);
        const options = { ...init, headers: new Headers(init.headers), body, signal: controller.signal };
        const entry = { controller, key: signature(options), timer: null };
        // Speculative errors are observed immediately and rethrown only to the real caller.
        entry.promise = Promise.resolve(originalFetch(path, options)).then(response => ({ response }), error => ({ error }));
        entry.timer = setTimeout(() => {
            if (prefetched.get(path) !== entry) return;
            prefetched.delete(path);
            controller.abort();
            entry.promise.then(result => result.response?.body?.cancel().catch(() => {}));
        }, 5000);
        prefetched.set(path, entry);
    }

    function runNextSave() {
        if (runningSave) return;
        const item = saves.shift();
        if (!item) {
            for (const resolve of idleWaiters.splice(0)) resolve();
            drainResolve?.();
            return;
        }
        runningSave = true;
        let result;
        // The caller may stop waiting, but aborting an accepted write cannot prove the server
        // stopped writing. Keep its network request alive before dispatching the next snapshot.
        const send = request => {
            request.signal.throwIfAborted();
            const submit = encoded => originalFetch(new Request(request, { ...encoded, signal: null }));
            return item.encode ? item.encode(submit, request.signal) : submit();
        };
        try {
            result = item.prepare ? Promise.resolve(item.prepare(item.request)).then(send) : send(item.request);
        } catch (error) { result = Promise.reject(error); }
        Promise.resolve(result).then(item.resolve, item.reject).finally(() => {
            item.request.signal.removeEventListener('abort', item.abort);
            runningSave = false;
            runNextSave();
        });
    }

    function enqueueSave(input, init, prepare, encode) {
        // Request captures the body, headers and signal at submission, including gzip Blob bodies.
        let request;
        try { request = new Request(typeof input === 'string' ? new URL(input, origin) : input, init); }
        catch (error) { return Promise.reject(error); }
        if (request.signal.aborted) return Promise.reject(request.signal.reason);
        count('savesQueued');
        return new Promise((resolve, reject) => {
            const item = { request, resolve, reject, prepare, encode };
            item.abort = () => {
                const index = saves.indexOf(item);
                if (index !== -1) saves.splice(index, 1);
                request.signal.removeEventListener('abort', item.abort);
                reject(request.signal.reason);
            };
            request.signal.addEventListener('abort', item.abort, { once: true });
            saves.push(item);
            runNextSave();
        });
    }

    function sendChat(input, init, encode) {
        let request;
        try { request = new Request(typeof input === 'string' ? new URL(input, origin) : input, init); }
        catch (error) { return Promise.reject(error); }
        const send = encoded => originalFetch(encoded ? new Request(request, encoded) : request);
        const start = () => encode ? encode(send, request.signal) : send();
        const save = chatSaves ? chatSaves.then(start) : Promise.resolve().then(start);
        const tail = save.then(() => {}, () => {});
        chatSaves = tail;
        void tail.then(() => { if (chatSaves === tail) chatSaves = undefined; });
        return save;
    }

    function changeIdentity(input, init) {
        if (identityChanging) return Promise.reject(new DOMException('账号正在切换，请等待页面重新载入', 'InvalidStateError'));
        identityChanging = true;
        reads.clear();
        discardPrefetch();
        const send = () => originalFetch(input, init);
        // Native ST navigates after this response. Drain accepted snapshots under the old
        // identity; do not permit a new old-page snapshot to be sent under the next account.
        const waiting = runningSave || saves.length;
        const ready = waiting ? new Promise(resolve => idleWaiters.push(resolve)) : Promise.resolve();
        identityRequest = Promise.all([ready, chatSaves]).then(send).then(response => {
            if (!response.ok) identityChanging = false;
            else {
                removeUploadBypass();
                upload.reset();
                onIdentityChanged();
            }
            return response;
        }, error => {
            identityChanging = false;
            throw error;
        }).finally(() => {
            reads.clear();
            discardPrefetch();
        });
        return identityRequest;
    }

    function thumbnailSave(input,init) {
        if(!enabled.thumbnailCache || !active || identityChanging || !FormDataClass || !(init?.body instanceof FormDataClass))return null;
        const url=new URL(typeof input === 'string' || input instanceof URL ? input : input.url,origin);
        if(url.origin!==origin || url.username || url.password || url.hash || (init.method || input.method || 'GET').toUpperCase()!=='POST')return null;
        const path=url.pathname, form=init.body;
        if(['/api/characters/edit','/api/characters/edit-avatar'].includes(path)) {
            const image=form.get('avatar'),file=form.get('avatar_url');
            if(!image || typeof image==='string' || !image.size || typeof file!=='string')return null;
            return async () => ({type:'avatar',file});
        }
        if(path==='/api/avatars/upload')return async response=>({type:'persona',file:(await response.clone().json()).path});
        if(path==='/api/backgrounds/upload')return async response=>({type:'bg',file:await response.clone().text()});
        return null;
    }
    function dispatch(input, init, prepare) {
        // Once this page owns settings writes, releasing the queue must not reopen
        // an old-account save path after login/logout. Read-only callers remain native.
        protectsSettingsIdentity ||= Boolean(enabled.saveQueue || settingsConfirmation);
        let saved;
        try { saved=thumbnailSave(input,init); } catch { /* Non-native input retains its original fetch behavior. */ }
        let path;
        try { path = privatePath(input, init, origin) || (saved ? new URL(typeof input === 'string' || input instanceof URL ? input : input.url,origin).pathname : null); }
        catch { return originalFetch(input, init); }
        if (!path) return originalFetch(input, init);
        if (IDENTITY_CHANGES.has(path) && active) return changeIdentity(input, init);
        if (identityChanging && ((protectsSettingsIdentity && path === '/api/settings/save') || (protectsChatIdentity && CHAT_SAVES.has(path)))) return Promise.reject(new DOMException('账号切换期间不能提交设置或聊天，请等待页面重新载入', 'InvalidStateError'));
        const encode = active && !identityChanging ? upload.prepare(path, init) : null;
        // Keep the write gate while disposing so later writes cannot overtake accepted ones.
        if (((enabled.saveQueue && active) || encode || settingsConfirmation || runningSave || saves.length) && path === '/api/settings/save') return enqueueSave(input, init, prepare, encode);
        if (CHAT_SAVES.has(path) && (encode || chatSaves)) return sendChat(input, init, encode);
        if (!active || identityChanging) return originalFetch(input, init);
        if (WORLD_WRITES.has(path)) reads.clear();
        if ((path.startsWith('/api/backgrounds/') || path.startsWith('/api/image-metadata/')) && !BACKGROUND_READS.has(path)) discardPrefetch();
        if(saved)return Promise.resolve(originalFetch(input,init)).then(response=>{
            if(response.ok && active && !identityChanging)void saved(response).then(thumbnail=>{
                if(active && !identityChanging)return onThumbnailSaved(thumbnail);
            }).catch(()=>{});
            return response;
        });
        const simple = (typeof input === 'string' || input instanceof URL) && !init?.signal;
        const worldRead = enabled.readCoalescing && simple && path === '/api/worldinfo/get';
        const backgroundRead = enabled.parallelBackgrounds && simple && BACKGROUND_READS.has(path);
        if (!worldRead && !backgroundRead) return originalFetch(input, init);
        const body = jsonBody(init);
        if (worldRead && body && typeof body.name === 'string' && Object.keys(body).length === 1) {
            const key = signature(init);
            let pending = reads.get(key);
            if (!pending) {
                pending = Promise.resolve(originalFetch(input, init));
                reads.set(key, pending);
                const clear = () => { if (reads.get(key) === pending) reads.delete(key); };
                pending.then(clear, clear);
            } else count('readsCoalesced');
            return pending.then(response => response.clone());
        }
        if (backgroundRead && body && JSON.stringify(body) === BACKGROUND_READS.get(path)) {
            if (path === '/api/backgrounds/all') {
                discardPrefetch();
                const response = originalFetch(input, init);
                startPrefetch('/api/backgrounds/folders', init);
                // /backgrounds/all generates image metadata before responding.
                // Its metadata consumer must retain the original happens-after edge.
                // Failure before the dependent calls leaves no reusable speculative data.
                const entries = [...prefetched.values()];
                const discardOwn = () => { if (entries.some(entry => [...prefetched.values()].includes(entry))) discardPrefetch(); };
                Promise.resolve(response).then(result => { if (!result.ok) discardOwn(); }, discardOwn);
                return response;
            }
            const entry = prefetched.get(path);
            if (entry && entry.key === signature(init)) {
                prefetched.delete(path);
                clearTimeout(entry.timer);
                count('backgroundReadsReused');
                return entry.promise.then(result => {
                    if (result.error) throw result.error;
                    return result.response;
                });
            }
        }
        return originalFetch(input, init);
    }

    async function observeSettingsSave(input, init, confirmation) {
        let matched = false;
        // Enqueue synchronously; decoding belongs to this item's preparation, so a
        // faster plain-body request cannot overtake an earlier gzip snapshot.
        const prepare = async request => {
            let body = request.clone().body;
            const encoding = request.headers.get('content-encoding');
            if (encoding) {
                if (encoding !== 'gzip' || typeof DecompressionStream !== 'function') throw new Error('当前浏览器无法确认压缩的设置保存请求，请更新浏览器或安装服务器保存适配');
                body = body.pipeThrough(new DecompressionStream('gzip'));
            }
            const payload = await new Response(body).json();
            if (payload?.extension_settings?.tavernSprint?.saveRequestId !== confirmation.id) return request;
            confirmation.signal?.throwIfAborted();
            matched = true;
            confirmation.matched = true;
            return new Request(request, { signal: confirmation.signal });
        };
        try {
            const response = await dispatch(input, init, prepare);
            if (!matched) return response;
            if (!response.ok) throw new Error(`酒馆设置保存失败 (${response.status})`);
            if (response.headers.has('x-baibaoku-frontend-save-cache')) throw new Error('本次设置响应来自柏宝库前端缓存，尚未确认新的服务器保存，请重试');
            const saved = await response.clone().json().catch(() => null);
            confirmation.signal?.throwIfAborted();
            if (saved?.result !== 'ok') throw new Error('酒馆未确认本次设置保存成功，请检查服务器存储或连接后重试');
            confirmation.response = response;
            return response;
        } catch (error) {
            confirmation.error = error;
            throw error;
        }
    }
    function fetch(input, init) {
        let path;
        try { path = privatePath(input, init, origin); } catch {}
        if (settingsConfirmation && path === '/api/settings/save') return observeSettingsSave(input, init, settingsConfirmation);
        return dispatch(input, init);
    }
    async function confirmSettingsSave(id, invoke, signal) {
        signal?.throwIfAborted();
        if (settingsConfirmation) throw new Error('已有配置正在保存，请等待完成');
        const confirmation = { id, signal, matched: false, response: null, error: null };
        settingsConfirmation = confirmation;
        let abort, invocation;
        const cancelled = new Promise((resolve, reject) => { abort = () => reject(signal.reason); signal?.addEventListener('abort', abort, { once: true }); });
        try {
            invocation = Promise.resolve().then(() => { signal?.throwIfAborted(); return invoke(); });
            confirmation.invocation = invocation;
            await Promise.race([invocation, cancelled]);
            signal?.throwIfAborted();
            if (confirmation.error) throw confirmation.error;
            if (!confirmation.matched) throw new Error('酒馆未发出本次设置保存请求；请等待初始化或当前生成结束后重试');
            if (!confirmation.response) throw new Error('酒馆未确认本次设置保存成功，请重试');
        } finally {
            signal?.removeEventListener('abort', abort);
            const clear = () => { if (settingsConfirmation === confirmation) settingsConfirmation = undefined; };
            // A native save may still be compressing. Keep matching it until it settles so
            // a cancelled old-page snapshot never escapes without its aborted signal.
            if (signal?.aborted && invocation) invocation.then(clear, clear);
            else clear();
        }
    }

    return {
        fetch,
        confirmSettingsSave,
        configureUploadCompression,
        uploadHandlers: () => ({
            chat:active && !identityChanging && upload.owns('/api/chats/save'),
            settings:active && !identityChanging && upload.owns('/api/settings/save'),
        }),
        snapshot: () => ({ pendingSaves: saves.length + Number(runningSave), inflightReads: reads.size, prefetchedReads: prefetched.size, identityChanging }),
        dispose() {
            if (disposed) return disposed;
            active = false;
            removeUploadBypass();
            reads.clear();
            discardPrefetch();
            // A native fallback can still be compressing before its fetch reaches us.
            // Keep the installed wrapper until that invocation settles, then drain any
            // accepted snapshots before runtime.dispose restores the previous fetch.
            disposed = Promise.resolve(settingsConfirmation?.invocation).catch(() => {}).then(() =>
                new Promise(resolve => { drainResolve = resolve; if (!runningSave && !saves.length) resolve(); })
            ).then(async () => {
                while (chatSaves) await chatSaves;
                upload.reset();
                await identityRequest?.then(() => {}, () => {});
            });
            return disposed;
        },
    };
}
