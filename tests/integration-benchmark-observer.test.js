import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promisify } from 'node:util';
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
