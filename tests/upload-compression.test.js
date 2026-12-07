import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as zlib from 'node:zlib';
import { installCompressionPatch, removeCompressionPatch } from '../server/compression-patch.js';
import * as patch from '../server/upload-compression-patch.js';
const serverMain = JSON.parse(zlib.gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz', import.meta.url))))['src/server-main.js'];
const runtimeHasZstd = typeof zlib.createZstdDecompress === 'function';
const normalOffer = runtimeHasZstd ? ['zstd', 'br', 'gzip'] : ['br', 'gzip'];
const nativeRoot = process.env.SILLYTAVERN_TEST_ROOT;
const nativeRequire = nativeRoot && createRequire(path.join(nativeRoot, 'package.json'));
const skipHttp = !nativeRequire && 'Set SILLYTAVERN_TEST_ROOT to exercise native Express/body-parser';
const user = { profile: { handle: 'fixture' } };

async function fixture(t, source = serverMain) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-save-codec-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'src/server-main.js');
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, source);
    return { root, file };
}

test('upload patch only installs at the guarded auth seam, is idempotent, and removes only its own changes', async t => {
    const { root, file } = await fixture(t);
    const globals = {};
    assert.equal((await patch.uploadCompressionStatus(root, { globals })).supported, false);
    assert.deepEqual((await patch.uploadCompressionStatus(root, { globals })).encodings, ['gzip']);
    await installCompressionPatch(root);
    const withResponseCompression = await fs.readFile(file, 'utf8');
    assert.notEqual(withResponseCompression, serverMain);

    const prepared = await patch.installUploadCompressionPatch(root, { globals });
    assert.equal(prepared.supported, false);
    assert.equal(prepared.requiresRestart, true);
    assert.deepEqual(prepared.encodings, ['gzip']);
    const installed = await fs.readFile(file, 'utf8');
    assert.notEqual(installed, withResponseCompression);
    assert.deepEqual(await patch.installUploadCompressionPatch(root, { globals }), prepared);
    assert.equal(await fs.readFile(file, 'utf8'), installed);
    await patch.removeUploadCompressionPatch(root);
    assert.equal(await fs.readFile(file, 'utf8'), withResponseCompression);
    await removeCompressionPatch(root);
    assert.equal(await fs.readFile(file, 'utf8'), serverMain);

    await fs.writeFile(file, serverMain.replace('app.use(requireLoginMiddleware);', '').replace(
        'app.use(bodyParser.json', 'app.use(requireLoginMiddleware);\napp.use(bodyParser.json',
    ));
    const unsafe = await fs.readFile(file, 'utf8');
    const incompatible = await patch.installUploadCompressionPatch(root, { globals });
    assert.equal(incompatible.supported, false);
    assert.equal(incompatible.requiresRestart, false);
    assert.equal(await fs.readFile(file, 'utf8'), unsafe);

    const commented = serverMain.replace('app.use(requireLoginMiddleware);', '// app.use(requireLoginMiddleware);');
    await fs.writeFile(file, commented);
    assert.equal((await patch.installUploadCompressionPatch(root, { globals })).requiresRestart, false);
    assert.equal(await fs.readFile(file, 'utf8'), commented);

    await fs.writeFile(file, installed.replace('tavernSprintUploadCompression.handle', 'tavernSprintUploadCompression.changed'));
    assert.equal((await patch.uploadCompressionStatus(root, { globals })).supported, false);
    await assert.rejects(patch.removeUploadCompressionPatch(root));
});

async function serve(t, expectedOffer = normalOffer) {
    const { root, file } = await fixture(t);
    const globals = {};
    await patch.installUploadCompressionPatch(root, { globals });
    const source = await fs.readFile(file, 'utf8');
    const bodyParser = nativeRequire('body-parser');
    const app = nativeRequire('express')();
    const writes = [];
    // Execute the two real source splices with the host's own parser and
    // Express, preserving the auth/CSRF boundaries from the checked fixture.
    const early = source.slice(source.indexOf('// TavernSprint upload compression parser begin'),
        source.indexOf("app.use(bodyParser.urlencoded("));
    const late = source.slice(source.indexOf('app.use(requireLoginMiddleware);'),
        source.indexOf("app.post('/api/ping'"));
    const setup = new Function('app', 'bodyParser', 'serverDirectory', 'globalThis', 'requireLoginMiddleware', `
        ${early}
        app.use(bodyParser.urlencoded({ extended: true, limit: '500mb' }));
        app.use((req, res, next) => {
            if (req.headers['x-csrf-token'] !== 'fixture') return res.sendStatus(403);
            if (req.headers.cookie === 'test-session=valid') req.user = ${JSON.stringify(user)};
            next();
        });
        ${late}
    `);
    setup(app, bodyParser, root, globals, (req, res, next) => req.user ? next() : res.sendStatus(403));
    assert.deepEqual((await patch.uploadCompressionStatus(root, { globals })).encodings, ['gzip']);
    const active = await patch.installUploadCompressionPatch(root, { globals });
    assert.equal(active.supported, true);
    assert.deepEqual(active.encodings, expectedOffer);
    assert.equal(active.requiresRestart, false);
    assert.deepEqual(await patch.uploadCompressionStatus(root, { globals }), active);
    for (const route of ['/api/chats/save', '/api/chats/group/save', '/api/settings/save', '/api/test/save']) {
        app.post(route, (req, res) => {
            writes.push({ route, user: req.user.profile.handle, body: req.body });
            res.json({ result: 'ok' });
        });
    }
    app.use((error, _req, res, _next) => res.status(error.status || 500).end());
    const server = http.createServer(app);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return { url: `http://127.0.0.1:${server.address().port}`, writes };
}

function send(url, route, { encoding, bytes, cookie = true, csrf = true, contentType = 'application/json' }) {
    const headers = { 'content-type': contentType };
    if (encoding) headers['content-encoding'] = encoding;
    if (cookie) headers.cookie = 'test-session=valid';
    if (csrf) headers['x-csrf-token'] = 'fixture';
    return fetch(url + route, { method: 'POST', headers, body: bytes });
}

test('successful extra compression retains the native JSON parser, user and exact write routes', { skip: skipHttp }, async t => {
    const { url, writes } = await serve(t);
    const value = { text: '完整原文 🐉', nested: [{ a: 1 }] };
    const bytes = Buffer.from(JSON.stringify(value));
    const available = [
        ['br', zlib.brotliCompressSync(bytes)],
        ['gzip', zlib.gzipSync(bytes)],
        [null, bytes],
    ];
    if (runtimeHasZstd) available.push(['zstd', zlib.zstdCompressSync(bytes)]);
    for (const [encoding, encoded] of available) {
        for (const route of ['/api/chats/save', '/api/chats/group/save', '/api/settings/save']) {
            const response = await send(url, route + '?origin=test', { encoding, bytes: encoded });
            assert.equal(response.status, 200, `${encoding}: ${route}`);
            assert.deepEqual(await response.json(), { result: 'ok' });
            assert.deepEqual(writes.pop(), { route, user: 'fixture', body: value });
        }
    }
    const nonTarget = await send(url, '/api/test/save', { encoding: 'br', bytes: available[0][1] });
    assert.equal(nonTarget.status, 415);
    assert.equal(nonTarget.headers.has('x-tavernsprint-upload-rejected'), false);
    assert.deepEqual(writes, []);
});

test('unauthenticated and bad-CSRF uploads reach native rejection before extra decoding', { skip: skipHttp }, async t => {
    const { url, writes } = await serve(t);
    for (const options of [{ cookie: false }, { csrf: false }]) {
        const response = await send(url, '/api/settings/save', { encoding: 'br', bytes: Buffer.from('invalid'), ...options });
        assert.equal(response.status, 403);
        assert.equal(response.headers.has('x-tavernsprint-upload-rejected'), false);
    }
    assert.deepEqual(writes, []);
});

test('bad framing, excess output and invalid JSON never write or opt into replay', { skip: skipHttp }, async t => {
    const { url, writes } = await serve(t);
    const br = zlib.brotliCompressSync(Buffer.from('{"value":"kept raw"}'));
    const payload = Buffer.from(`{"a":"${'x'.repeat(32 * 1024 * 1024)}"}`);
    const oversize = zlib.brotliCompressSync(payload, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    const rejected = [
        ['br', br.subarray(0, -1), 400],
        ['br', Buffer.concat([br, Buffer.from([0])]), 400],
        ['br', zlib.brotliCompressSync(Buffer.from('SECRET-PAYLOAD')), 400],
        ['br', oversize, 413],
        ['br, gzip', br, 415],
    ];
    if (runtimeHasZstd) {
        const sum = zlib.constants.ZSTD_c_checksumFlag;
        const checked = zlib.zstdCompressSync(Buffer.from('{"already":"valid JSON"}'), { params: { [sum]: 1 } });
        const plain = zlib.zstdCompressSync(Buffer.from('{"a":1}'));
        rejected.push(['zstd', checked.subarray(0, -1), 400], ['zstd', Buffer.concat([plain, plain]), 400]);
    }
    for (const [encoding, bytes, status] of rejected) {
        const response = await send(url, '/api/chats/save', { encoding, bytes });
        assert.equal(response.status, status, `${encoding}/${bytes.length}`);
        assert.equal(response.headers.has('x-tavernsprint-upload-rejected'), false);
        assert.equal((await response.text()).includes('SECRET-PAYLOAD'), false);
    }
    assert.deepEqual(writes, []);
});

test('missing Zstd is the explicit before-write codec rejection', { skip: skipHttp }, async t => {
    const builtin = createRequire(import.meta.url)('node:zlib');
    const descriptor = Object.getOwnPropertyDescriptor(builtin, 'createZstdDecompress');
    if (descriptor) {
        // Exercise the feature-detection branch even on a runtime with Zstd.
        Object.defineProperty(builtin, 'createZstdDecompress', { ...descriptor, value: undefined });
        syncBuiltinESMExports();
        t.after(() => {
            Object.defineProperty(builtin, 'createZstdDecompress', descriptor);
            syncBuiltinESMExports();
        });
    }
    const { url, writes } = await serve(t, ['br', 'gzip']);
    const response = await send(url, '/api/settings/save', { encoding: 'zstd', bytes: Buffer.from('unread body') });
    assert.equal(response.status, 415);
    assert.equal(response.headers.get('x-tavernsprint-upload-rejected'), 'unsupported-content-encoding');
    assert.equal(response.headers.get('accept-encoding'), 'br, gzip, identity');
    assert.deepEqual(writes, []);
});

test('an oversized compressed request is rejected from its declared length without receiving the body', { skip: skipHttp }, async t => {
    const { url, writes } = await serve(t);
    const result = await new Promise((resolve, reject) => {
        const request = http.request(url + '/api/settings/save', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-encoding': 'br',
                'content-length': 32 * 1024 * 1024 + 1,
                'x-csrf-token': 'fixture',
                cookie: 'test-session=valid',
            },
        }, response => {
            response.resume();
            response.once('end', () => resolve(response));
        });
        request.once('error', reject);
        request.setTimeout(2_000, () => request.destroy(new Error('upload decoder waited for oversized body')));
        request.flushHeaders();
    });
    assert.equal(result.statusCode, 413);
    assert.equal(result.headers.connection, 'close');
    assert.equal(result.headers['x-tavernsprint-upload-rejected'], undefined);
    assert.deepEqual(writes, []);
});
