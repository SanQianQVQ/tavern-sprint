import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installObserver, requestObservation } from '../tools/observe-server.mjs';

test('observer counts completed reads and range bytes without recording names or payloads', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-observe-'));
    fs.mkdirSync(path.join(root, 'default-user/chats'), { recursive: true });
    const file = path.join(root, 'default-user/chats/private-name.jsonl');
    fs.writeFileSync(file, 'abcdef');
    const observer = await installObserver({ dataRoot: root, intervalMs: 10 });
    try {
        fs.readFileSync(file);
        await promisify(fs.readFile)(file);
        await fs.promises.readFile(file);
        await new Promise((resolve, reject) => fs.createReadStream(file, { start: 2, end: 4 }).on('error', reject).on('end', resolve).resume());
        const handle = await fs.promises.open(file, 'r');
        await handle.read(Buffer.alloc(2), 0, 2, 0);
        await handle.readv([Buffer.alloc(1), Buffer.alloc(1)], 0);
        await handle.readFile();
        await handle.close();
        assert.throws(() => fs.readFileSync(path.join(root, 'default-user/chats/missing')));
        const snapshot = observer.snapshot();
        assert.deepEqual(snapshot.reads.chat, { operations: 7, uniqueFiles: 1, returnedBytes: 31, failedOperations: 1 });
        assert.equal(snapshot.pendingReads, 0);
        assert.ok(snapshot.memory.sampledPeakRssBytes > 0);
        assert.ok(!JSON.stringify(snapshot).includes('private-name'));
        observer.reset('next-page');
        assert.deepEqual(observer.snapshot().reads, {});
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('observer counts synchronous descriptor ranges without double-counting whole-file reads or retaining reused descriptors', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-fd-'));
    fs.mkdirSync(path.join(root, 'data/default-user/characters'), { recursive: true });
    const file = path.join(root, 'data/default-user/characters/private.png');
    const outside = path.join(root, 'outside');
    fs.writeFileSync(file, 'abcdefgh'); fs.writeFileSync(outside, 'outside');
    const observer = await installObserver({ dataRoot: path.join(root, 'data') });
    try {
        const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(4);
        try {
            assert.equal(fs.readSync(fd, buffer, 0, 3, 1), 3);
            assert.equal(fs.readSync(fd, buffer, { offset: 0, length: 4, position: 6 }), 2);
            assert.equal(fs.readFileSync(fd, 'utf8'), 'abcdefgh');
            assert.throws(() => fs.readSync(fd, buffer, 99, 1, 0));
        } finally { fs.closeSync(fd); }
        fs.readFileSync(file);
        const reused = fs.openSync(outside, 'r');
        try { fs.readSync(reused, buffer, 0, 4, 0); } finally { fs.closeSync(reused); }
        assert.deepEqual(observer.snapshot().reads.character, { operations: 4, uniqueFiles: 1, returnedBytes: 21, failedOperations: 1 });
        assert.equal(observer.snapshot().pendingReads, 0);
        assert.ok(!JSON.stringify(observer.snapshot()).includes('private.png'));
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('descriptor identities follow callback, promise and stream close/reopen cycles', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-fd-lifecycle-'));
    fs.mkdirSync(path.join(root, 'data/default-user/characters'), { recursive: true });
    const file = path.join(root, 'data/default-user/characters/private.png'), outside = path.join(root, 'outside');
    fs.writeFileSync(file, 'abcdefgh'); fs.writeFileSync(outside, 'outside');
    const observer = await installObserver({ dataRoot: path.join(root, 'data') });
    try {
        const first = fs.openSync(file, 'r');
        await promisify(fs.close)(first);
        const callbackFd = await promisify(fs.open)(outside, 'r');
        try { fs.readSync(callbackFd, Buffer.alloc(4), 0, 4, 0); } finally { fs.closeSync(callbackFd); }
        assert.equal(observer.snapshot().reads.character, undefined, 'An outside fd must not inherit the closed character identity');
        const handle = await fs.promises.open(file, 'r');
        assert.equal(fs.readSync(handle.fd, Buffer.alloc(4), 0, 4, 0), 4);
        await handle.close();
        const streamFd = fs.openSync(file, 'r');
        await new Promise((resolve, reject) => fs.createReadStream(null, { fd: streamFd, autoClose: true }).on('error', reject).on('close', resolve).resume());
        const outsideHandle = await fs.promises.open(outside, 'r');
        try { fs.readSync(outsideHandle.fd, Buffer.alloc(4), 0, 4, 0); } finally { await outsideHandle.close(); }
        assert.deepEqual(observer.snapshot().reads.character, { operations: 2, uniqueFiles: 1, returnedBytes: 12, failedOperations: 0 });
        assert.equal(observer.snapshot().pendingReads, 0);
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('private socket acknowledges phase resets and exposes sampled memory', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-socket-'));
    const socketPath = path.join(root, 'metrics.sock');
    const observer = await installObserver({ dataRoot: root, socketPath });
    try {
        assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
        const reset = await requestObservation(socketPath, { command: 'reset', phase: 'search' });
        assert.equal(reset.phase, 'search');
        const result = await requestObservation(socketPath);
        assert.equal(result.phase, 'search');
        assert.ok(result.memory.samples >= 1);
        await assert.rejects(requestObservation(socketPath, { command: 'unknown' }), /Unknown/);
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('chat index sample is stratified, deterministic and retains boundary/long controls', async () => {
    const { selectChatSample } = await import('../tools/benchmark-chat-index.mjs');
    const { createRichPlan } = await import('../tools/seed-content-rich.mjs');
    const plan = createRichPlan();
    const sample = selectChatSample(plan, 6);
    assert.equal(sample.length, 22);
    for (const bucket of ['small', 'medium', 'large']) assert.equal(sample.filter(x => x.group === 'main' && x.bucket === bucket).length, 6);
    assert.equal(sample.filter(x => x.group === 'boundary').length, 3);
    assert.equal(sample.filter(x => x.group !== 'main' && x.group !== 'boundary').length, 1);
    assert.deepEqual(selectChatSample(plan, 6), sample);
});

test('observer can separate application source reads and metadata calls from content bodies', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-metadata-'));
    const dataRoot = path.join(root, 'data');
    const sourceRoot = path.join(root, 'app');
    fs.mkdirSync(path.join(dataRoot, 'default-user/chats'), { recursive: true }); fs.mkdirSync(sourceRoot);
    const chat = path.join(dataRoot, 'default-user/chats/a.jsonl'); const source = path.join(sourceRoot, 'script.js');
    fs.writeFileSync(chat, 'chat'); fs.writeFileSync(source, 'source');
    const observer = await installObserver({ dataRoot, sourceRoot });
    try {
        fs.readFileSync(source);
        fs.statSync(chat);
        await fs.promises.stat(source);
        await fs.promises.readdir(path.dirname(chat));
        const snapshot = observer.snapshot();
        assert.equal(snapshot.reads.source.returnedBytes, 6);
        assert.deepEqual(snapshot.metadataOperations, { chat: { stat: 1, readdir: 1 }, source: { stat: 1 } });
        observer.reset('again'); assert.deepEqual(observer.snapshot().metadataOperations, {});
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('global character disk cache is not mistaken for a user PNG body', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-cache-'));
    fs.mkdirSync(path.join(root, '_cache/characters'), { recursive: true });
    fs.writeFileSync(path.join(root, '_cache/characters/cache.json'), '{}');
    const observer = await installObserver({ dataRoot: root });
    try {
        fs.readFileSync(path.join(root, '_cache/characters/cache.json'));
        assert.throws(() => fs.readFileSync(path.join(root, '_cache/characters/missing.json')));
        assert.equal(observer.snapshot().reads.character, undefined);
        assert.deepEqual(observer.snapshot().reads.infrastructure, { operations: 1, uniqueFiles: 1, returnedBytes: 2, failedOperations: 1 });
    } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
});


test('disconnected clients and extra command data cannot disrupt the observed process', async t => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'sprint-disconnect-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = `
        import fs from 'node:fs';
        import net from 'node:net';
        import path from 'node:path';
        import assert from 'node:assert/strict';
        import { installObserver, requestObservation } from ${JSON.stringify(new URL('../tools/observe-server.mjs', import.meta.url).href)};
        const root = ${JSON.stringify(root)};
        const socketPath = path.join(root, 'metrics.sock');
        const observer = await installObserver({ dataRoot: root, socketPath });
        try {
            await new Promise((resolve, reject) => {
                const client = net.createConnection(socketPath);
                client.on('error', reject);
                client.once('connect', () => client.write(JSON.stringify({ command: 'snapshot' }) + '\\n', () => {
                    client.destroy(); resolve();
                }));
            });
            await new Promise(resolve => setImmediate(resolve));
            const reset = await requestObservation(socketPath, { command: 'reset', phase: 'after-disconnect' });
            assert.equal(reset.phase, 'after-disconnect');
            assert.equal((await requestObservation(socketPath)).phase, 'after-disconnect');
            await new Promise((resolve, reject) => {
                const client = net.createConnection({ path: socketPath, allowHalfOpen: true });
                client.on('error', reject);
                client.once('connect', () => client.write(JSON.stringify({ command: 'reset', phase: 'first-response' }) + '\\n'));
                client.once('data', () => {
                    observer.reset('server-work');
                    client.write('extra data\\n');
                });
                client.once('end', () => setImmediate(() => { client.destroy(); resolve(); }));
            });
            assert.equal((await requestObservation(socketPath)).phase, 'server-work');
        } finally { await observer.close(); fs.rmSync(root, { recursive: true, force: true }); }
    `;
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], { timeout: 10000 });
    assert.equal(result.stderr, '');
});
