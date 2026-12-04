import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChatLineIndex } from '../server/chat-index.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-chat-index-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'chat.jsonl');
    return { root, file, create: () => new ChatLineIndex(path.join(root, 'index')) };
}

test('indexes exact readline boundaries including Unicode, CRLF, blank and unterminated lines', async t => {
    const f = await fixture(t);
    for (const [text, expected] of [
        ['', { firstLine: '', lastLine: '', itemCounter: 0 }],
        ['甲\n乙\n', { firstLine: '甲', lastLine: '乙', itemCounter: 2 }],
        ['甲\r\n乙\r丙', { firstLine: '甲', lastLine: '丙', itemCounter: 3 }],
        ['\n乙\n\n', { firstLine: '', lastLine: '', itemCounter: 3 }],
        ['头'.repeat(65536) + '\r\n尾😀', { firstLine: '头'.repeat(65536), lastLine: '尾😀', itemCounter: 2 }],
    ]) {
        await fs.writeFile(f.file, text);
        assert.deepEqual(await f.create().read(f.file), expected);
    }
});

test('persistent index reads only first and last line after process restart', async t => {
    const f = await fixture(t);
    const text = '{"chat_metadata":{"x":1}}\n' + ('{"mes":"' + 'x'.repeat(8192) + '"}\n').repeat(80) + '{"name":"A","mes":"end"}\n';
    await fs.writeFile(f.file, text);
    const first = f.create();
    const expected = await first.read(f.file);
    assert.ok(first.metrics.scannedBytes >= 500 * 1024);
    const restarted = f.create();
    assert.deepEqual(await restarted.read(f.file), expected);
    assert.equal(restarted.metrics.scannedBytes, 0);
    assert.ok(restarted.metrics.rangeBytes < 100);
    assert.equal(restarted.metrics.hits, 1);
});

test('replacement with same size and restored mtime invalidates; deleted file never returns stale index', async t => {
    const f = await fixture(t);
    await fs.writeFile(f.file, 'one\ntwo\n');
    const index = f.create();
    await index.read(f.file);
    const stat = await fs.stat(f.file);
    await fs.writeFile(f.file + '.tmp', 'new\nend\n');
    await fs.utimes(f.file + '.tmp', stat.atime, stat.mtime);
    await fs.rename(f.file + '.tmp', f.file);
    assert.deepEqual(await index.read(f.file), { firstLine: 'new', lastLine: 'end', itemCounter: 2 });
    await fs.unlink(f.file);
    await assert.rejects(index.read(f.file), { code: 'ENOENT' });
});

test('parallel readers share scanning but not mutable returned objects; users remain isolated', async t => {
    const f = await fixture(t);
    const other = path.join(f.root, 'other', 'chat.jsonl');
    await fs.mkdir(path.dirname(other));
    await fs.writeFile(f.file, 'a\nb\n');
    await fs.writeFile(other, 'secret\nother\n');
    const index = f.create();
    const [a, b] = await Promise.all([index.read(f.file), index.read(f.file)]);
    a.lastLine = 'changed';
    assert.equal(b.lastLine, 'b');
    assert.equal(index.metrics.builds, 1);
    assert.equal((await index.read(other)).lastLine, 'other');
    assert.equal((await index.read(f.file)).lastLine, 'b');
});


test('many distinct chats have a bounded scan queue', async t => {
    const f = await fixture(t);
    const files = Array.from({ length: 12 }, (_, i) => path.join(f.root, `chat-${i}.jsonl`));
    await Promise.all(files.map(file => fs.writeFile(file, 'header\n' + 'x'.repeat(600000) + '\nend\n')));
    const index = f.create();
    const results = await Promise.all(files.map(file => index.read(file)));
    assert.ok(results.every(result => result.lastLine === 'end'));
    assert.ok(index.metrics.peakActive <= 4);
    assert.ok(index.metrics.peakActive > 0);
});

test('unwritable or invalid cache storage cannot make readable chats unavailable', async t => {
    const f = await fixture(t);
    await fs.writeFile(f.file, 'header\nmessage\n');
    const notDirectory = path.join(f.root, 'file-not-directory');
    await fs.writeFile(notDirectory, 'keep');
    const index = new ChatLineIndex(notDirectory);
    assert.equal((await index.read(f.file)).lastLine, 'message');
    assert.equal(await fs.readFile(notDirectory, 'utf8'), 'keep');
    assert.ok(index.metrics.cacheErrors > 0);
});

test('cache directory symlinks never redirect reads or writes outside the user cache boundary', async t => {
    const f = await fixture(t);
    const outside = path.join(f.root, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(f.root, 'index'));
    await fs.writeFile(f.file, 'head\ntail\n');
    assert.equal((await f.create().read(f.file)).lastLine, 'tail');
    assert.deepEqual(await fs.readdir(outside), []);
});

test('an atomic save during scanning reopens the chat rather than losing its list entry', async t => {
    const f = await fixture(t);
    await fs.writeFile(f.file, 'old\ncontent\n');
    const index = f.create(), scan = index.scan.bind(index);
    let changed = false;
    index.scan = async (...args) => {
        const result = await scan(...args);
        if (!changed) {
            changed = true;
            await fs.writeFile(f.file + '.replacement', 'new\nsaved\n');
            await fs.rename(f.file + '.replacement', f.file);
        }
        return result;
    };
    assert.deepEqual(await index.read(f.file), { firstLine: 'new', lastLine: 'saved', itemCounter: 2 });
});
