import test from 'node:test';
import assert from 'node:assert/strict';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { createTransport } from '../frontend/transport.js';
import * as upload from '../frontend/upload-compression.js';

const origin = 'https://tavern.test';
const sample = '中文 – 🌙 '.repeat(4000);
const chat = '/api/chats/save';
const group = '/api/chats/group/save';
const settings = '/api/settings/save';
const bypass = Symbol.for('tavern-sprint.upload-compression');
const config = { policy: { mode: 'gzip' }, encodings: ['gzip', 'br', 'zstd'] };
const post = (body = { chat: [sample] }, extra = {}) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-CSRF-Token': 'existing' },
    body: JSON.stringify(body),
    ...extra,
});
const unsupported = encodings => new Response(null, { status: 415, headers: {
    'Accept-Encoding': encodings,
    'X-TavernSprint-Upload-Rejected': 'unsupported-content-encoding',
} });

test('browser keeps Gzip without WebAssembly and never advertises codecs the server omitted', () => {
    const { browserUploadEncodings } = upload;
    const withWorker = { Worker: function Worker() {} };
    assert.deepEqual(browserUploadEncodings(['gzip', 'br', 'zstd'], withWorker), ['gzip']);
    assert.deepEqual(browserUploadEncodings(['zstd'], { ...withWorker, WebAssembly }), ['zstd']);
    assert.deepEqual(browserUploadEncodings(['gzip'], {}), []);
    assert.deepEqual(browserUploadEncodings(null, withWorker), []);
});

test('managed encoder starts the Worker through the server assets route, independent of extension script location', async t => {
    let script;
    const globals = { Worker: class {
        constructor(url) { script = String(url); }
        postMessage({ id, bytes, level }) { this.onmessage({ data: { id, bytes: gzipSync(bytes, { level }) } }); }
        terminate() {}
    } };
    let sent;
    const transport = createTransport({ origin, globals, fetch(request) { sent = request; return Response.json({ ok: true }); } });
    t.after(() => transport.dispose());
    transport.configureUploadCompression(config);
    await transport.fetch(chat, post());
    assert.equal(script, '/api/plugins/tavern-sprint/assets/frontend/upload-compression-worker.js');
    assert.equal(encoding(sent), 'gzip');
});

function harness(send = () => Response.json({ result: 'ok' }), encode) {
    const calls = [];
    const encodes = [];
    const globals = {};
    const transport = createTransport({ origin, globals,
        encodeUpload(name, bytes, level, signal) {
            encodes.push([name, level]);
            return encode ? encode(name, bytes, level, signal) : name === 'br' ? brotliCompressSync(bytes) : gzipSync(bytes, { level });
        },
        fetch(input, init) {
            const request = new Request(typeof input === 'string' ? new URL(input, origin) : input, init);
            calls.push(request);
            return send(request, calls.length);
        },
    });
    return { ...transport, globals, calls, encodes };
}
const encoding = request => request.headers.get('Content-Encoding');
async function body(request) {
    if (!encoding(request)) return request.json();
    const bytes = new Uint8Array(await request.arrayBuffer());
    return JSON.parse((encoding(request) === 'br' ? brotliDecompressSync(bytes) : gunzipSync(bytes)).toString('utf8'));
}

test('configured compression uses Gzip 6 on only the same-origin private JSON saves', async t => {
    const h = harness();
    t.after(() => h.dispose());
    h.configureUploadCompression(config);
    const raw = post();
    for (const path of [chat, group, settings, '/api/worldinfo/edit', chat + '?x', origin.replace('tavern', 'other') + chat]) await h.fetch(path, raw);
    assert.deepEqual(h.calls.map(encoding), ['gzip', 'gzip', 'gzip', null, null, null]);
    assert.deepEqual(h.encodes, Array.from({ length: 3 }, () => ['gzip', 6]));
    for (const request of h.calls) {
        assert.deepEqual(await body(request), { chat: [sample] });
        assert.equal(request.headers.get('X-CSRF-Token'), 'existing');
    }
});

test('unconfigured and companion-owned saves preserve native compression and do not recompress encoded data', async t => {
    const h = harness();
    t.after(() => h.dispose());
    const raw = post();
    assert.equal(h.globals[bypass], undefined);
    await h.fetch(chat, raw);
    h.configureUploadCompression({ ...config, companionOwnsChat: true, companionOwnsSettings: true });
    assert.equal(Boolean(h.globals[bypass]?.(chat, raw)), false);
    await h.fetch(group, raw);
    await h.fetch(settings, raw);
    h.configureUploadCompression(config);
    assert.equal(h.globals[bypass](chat, raw), true);
    assert.equal(h.globals[bypass]('/api/chats/delete', raw), false);
    const headers = new Headers(raw.headers);
    headers.set('Content-Encoding', 'gzip');
    await h.fetch(chat, { ...raw, headers, body: gzipSync(raw.body) });
    await h.fetch(settings, post({ small: true }));
    assert.deepEqual(h.calls.map(encoding), [null, null, null, 'gzip', null]);
    assert.deepEqual(h.encodes, []);
    assert.deepEqual(await body(h.calls[3]), { chat: [sample] });
    h.configureUploadCompression({ ...config, policy: null });
    assert.equal(h.globals[bypass], undefined);
});

test('manual Brotli uses its zero quality, then retries Gzip for an explicit write-before rejection only', async t => {
    const h = harness((request, n) => n === 1 ? unsupported('gzip,identity') : Response.json({ result: 'ok' }));
    t.after(() => h.dispose());
    h.configureUploadCompression({ ...config, policy: { mode: 'br', preset: 'custom', levels: { br: 0, gzip: 5 } } });
    const response = await h.fetch(group, post());
    assert.equal(response.status, 200);
    assert.deepEqual(h.calls.map(encoding), ['br', 'gzip']);
    assert.deepEqual(h.encodes, [['br', 0], ['gzip', 5]]);
    assert.deepEqual(await Promise.all(h.calls.map(body)), [{ chat: [sample] }, { chat: [sample] }]);
});

test('unavailable or ineffective compression sends the largest useful safe candidate or identity once', async t => {
    const h = harness(undefined, (name, bytes) => {
        if (name === 'zstd') throw new Error('No WebAssembly support');
        return gzipSync(bytes);
    });
    t.after(() => h.dispose());
    const broad = { mode: 'zstd', preset: 'small' };
    h.configureUploadCompression({ ...config, policy: broad });
    await h.fetch(chat, post());
    assert.deepEqual(h.encodes, [['zstd', 6], ['gzip', 9]]);
    assert.deepEqual(h.calls.map(encoding), ['gzip']);
    h.configureUploadCompression({ ...config, policy: broad, encodings: ['gzip'] });
    await h.fetch(chat, post());
    assert.deepEqual(h.encodes.slice(2), [['gzip', 9]]);

    const noGain = harness(undefined, (name, bytes) => bytes);
    t.after(() => noGain.dispose());
    noGain.configureUploadCompression(config);
    await noGain.fetch(chat, post());
    assert.deepEqual(noGain.calls.map(encoding), [null]);
});

test('arbitrary HTTP and network errors do not replay a save', async t => {
    for (const respond of [
        () => new Response(null, { status: 415, headers: { 'Accept-Encoding': 'gzip, identity' } }),
        () => unsupported('br, gzip, identity'),
        () => new Response(null, { status: 500 }),
    ]) {
        const h = harness(respond);
        t.after(() => h.dispose());
        h.configureUploadCompression({ ...config, policy: { mode: 'br' } });
        assert.equal((await h.fetch(chat, post())).status, respond().status);
        assert.equal(h.calls.length, 1);
    }
    const h = harness(() => { throw new Error('connection dropped'); });
    t.after(() => h.dispose());
    h.configureUploadCompression(config);
    await assert.rejects(h.fetch(group, post()), /connection dropped/);
    assert.equal(h.calls.length, 1);
});

test('settings confirmation parses the untouched id before encoding the original full settings snapshot', async t => {
    const h = harness();
    t.after(() => h.dispose());
    h.configureUploadCompression({ ...config, policy: { mode: 'br' } });
    const payload = { extension_settings: { tavernSprint: { saveRequestId: 'pending' }, other: sample } };
    await h.confirmSettingsSave('pending', () => h.fetch(settings, post(payload)));
    assert.deepEqual(h.calls.map(encoding), ['br']);
    assert.deepEqual(await body(h.calls[0]), payload);
    assert.equal(h.calls[0].signal.aborted, false);
});

test('an asynchronous managed upload cannot cross the login/logout boundary', async t => {
    let release;
    const h = harness(undefined, (_name, bytes) => new Promise(resolve => { release = () => resolve(gzipSync(bytes)); }));
    t.after(() => h.dispose());
    h.configureUploadCompression(config);
    const first = h.fetch(chat, post());
    const logout = h.fetch('/api/users/logout', { method: 'POST' });
    await assert.rejects(h.fetch(chat, post()), { name: 'InvalidStateError' });
    assert.equal(h.calls.length, 0);
    release();
    await first;
    await logout;
    assert.deepEqual(h.calls.map(request => new URL(request.url).pathname), [chat, '/api/users/logout']);
});

test('delayed identity fallback sends the accepted chat snapshot even if caller options change', async t => {
    let release;
    const h = harness(undefined, (_name, bytes) => new Promise(resolve => { release = () => resolve(bytes); }));
    t.after(() => h.dispose());
    h.configureUploadCompression(config);
    const options = post({ chat: [sample] }, { cache: 'no-cache' });
    const save = h.fetch(chat, options);
    options.body = JSON.stringify({ chat: ['different snapshot'] });
    options.headers['X-CSRF-Token'] = 'different';
    options.cache = 'reload';
    await Promise.resolve();
    release();
    await save;
    assert.deepEqual(await body(h.calls[0]), { chat: [sample] });
    assert.equal(h.calls[0].headers.get('X-CSRF-Token'), 'existing');
    assert.equal(h.calls[0].cache, 'no-cache');
});
