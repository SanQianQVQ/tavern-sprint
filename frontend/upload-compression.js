import {
    normalizeUploadPolicy, UPLOAD_COMPRESSION_MAX_BYTES, UPLOAD_ENCODINGS, UPLOAD_REJECTION_HEADER,
    UPLOAD_REJECTION_UNSUPPORTED_ENCODING, UPLOAD_PRESETS, UPLOAD_SAVE_PATHS,
} from '../shared/upload-compression.js';

export const UPLOAD_COMPRESSION_BYPASS = Symbol.for('tavern-sprint.upload-compression');
const MIN_BYTES = 16 * 1024;
const MIN_SAVED_BYTES = 1024;
const WORKER_TIMEOUT = 4000;
const WORKER_URL = '/api/plugins/tavern-sprint/assets/frontend/upload-compression-worker.js';

export function browserUploadEncodings(encodings = [], globals = globalThis) {
    if (typeof globals.Worker !== 'function' || !Array.isArray(encodings)) return [];
    const wasm = typeof globals.WebAssembly?.instantiate === 'function';
    return encodings.filter(name => UPLOAD_ENCODINGS.includes(name) && (name === 'gzip' || wasm));
}

function workerEncoder(globals) {
    let worker;
    let sequence = 0;
    const pending = new Map();
    const reset = () => {
        worker?.terminate();
        worker = undefined;
        for (const job of pending.values()) job.reject(new Error('Upload encoder stopped'));
    };
    const encode = (name, bytes, level, signal) => new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        if (!worker) {
            // Serve the encoder and its imports from the registered server asset route.
            worker = new globals.Worker(WORKER_URL, { type: 'module' });
            worker.onmessage = ({ data }) => {
                const job = pending.get(data.id);
                if (data.bytes) job?.resolve(data.bytes);
                else job?.reject(new Error('Upload encoder unavailable'));
            };
            worker.onerror = worker.onmessageerror = reset;
        }
        const id = ++sequence;
        const finish = callback => value => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abort);
            pending.delete(id);
            callback(value);
        };
        const abort = () => job.reject(signal.reason);
        const timeout = setTimeout(reset, WORKER_TIMEOUT);
        const job = { resolve: finish(resolve), reject: finish(reject) };
        pending.set(id, job);
        signal?.addEventListener('abort', abort, { once: true });
        try { worker.postMessage({ id, name, bytes, level }); }
        catch (error) { job.reject(error); }
    });
    return { encode, reset };
}

function withEncoding(headers, name, bytes) {
    const encoded = new Headers(headers);
    encoded.set('Content-Encoding', name);
    encoded.delete('Content-Length');
    return { headers: encoded, body: bytes };
}

function replacementEncodings(response, attempted) {
    if (response.status !== 415 || response.headers.get(UPLOAD_REJECTION_HEADER) !== UPLOAD_REJECTION_UNSUPPORTED_ENCODING) return null;
    const accepted = response.headers.get('Accept-Encoding')?.split(',').map(name => name.trim().toLowerCase());
    if (!accepted || accepted.includes(attempted)) return null;
    return accepted;
}

export function createUploadCompression({ globals, encode }) {
    const encoder = workerEncoder(globals);
    const canEncode = typeof encode === 'function' || typeof globals.Worker === 'function';
    encode ??= encoder.encode;
    let policy = normalizeUploadPolicy();
    let supported = [];
    let companionOwnsChat = false;
    let companionOwnsSettings = false;

    function owns(path) {
        return canEncode && supported.length > 0 && policy.mode !== 'native' && UPLOAD_SAVE_PATHS.includes(path)
            && !(path === '/api/settings/save' ? companionOwnsSettings : companionOwnsChat);
    }

    function plainJson(path, init) {
        if (!owns(path) || init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string') return null;
        const headers = new Headers(init.headers);
        if (headers.has('Content-Encoding') || headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
        return headers;
    }

    function prepare(path, init) {
        const headers = plainJson(path, init);
        if (!headers) return null;
        const text = init.body;
        const levels = policy.preset === 'custom' ? policy.levels : UPLOAD_PRESETS[policy.preset];
        const candidates = [policy.mode];
        if (policy.mode !== 'gzip') candidates.push('gzip');
        const names = candidates.filter(name => supported.includes(name));

        return async (send, signal) => {
            signal?.throwIfAborted();
            if (!names.length || text.length < MIN_BYTES / 3 || text.length > UPLOAD_COMPRESSION_MAX_BYTES) return send();
            const bytes = new TextEncoder().encode(text);
            if (bytes.length < MIN_BYTES || bytes.length > UPLOAD_COMPRESSION_MAX_BYTES) return send();
            let rejection;
            for (const name of names) {
                if (rejection && !rejection.accepted.includes(name)) continue;
                let compressed;
                try { compressed = await encode(name, bytes, levels[name], signal); }
                catch { /* No bytes have been sent for this encoding. */ }
                signal?.throwIfAborted();
                if (!compressed || bytes.length - compressed.length < Math.max(MIN_SAVED_BYTES, bytes.length * 0.05)) continue;
                if (rejection) void rejection.response.body?.cancel().catch(() => {});
                const response = await send(withEncoding(headers, name, compressed));
                const accepted = replacementEncodings(response, name);
                if (!accepted) return response;
                rejection = { response, accepted };
            }
            if (rejection) {
                if (!rejection.accepted.includes('identity')) return rejection.response;
                void rejection.response.body?.cancel().catch(() => {});
            }
            signal?.throwIfAborted();
            return send();
        };
    }

    return {
        configure(state = {}) {
            policy = normalizeUploadPolicy(state.policy);
            supported = Array.isArray(state.encodings) ? UPLOAD_ENCODINGS.filter(name => state.encodings.includes(name)) : [];
            companionOwnsChat = state.companionOwnsChat === true;
            companionOwnsSettings = state.companionOwnsSettings === true;
        },
        owns,
        prepare,
        shouldBypass: (path, request) => Boolean(plainJson(path, request)),
        reset: encoder.reset,
    };
}
