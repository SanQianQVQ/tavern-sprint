import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { installChatRenderPatch, normalizeChatRenderPatch } from '../server/chat-render-patch.js';

// Exercise the actual service capability expression: losing this capability sends
// large libraries back through the full collection endpoint before chat rendering.
test('service single-card capability recognizes the installed chat batching adapter', async t => {
    const fixture = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-native.json.gz', import.meta.url))));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-service-capability-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [file, source] of Object.entries(fixture)) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), source);
    }
    const service = await fs.readFile(new URL('../server/index.js', import.meta.url), 'utf8');
    const begin = service.indexOf('        const catalogSource =');
    const end = service.indexOf('        const behavior=', begin);
    assert.ok(begin >= 0 && end > begin);
    const probe = new (Object.getPrototypeOf(async function() {}).constructor)('fs', 'path', 'root', 'normalizeChatRenderPatch', service.slice(begin, end) + '\nreturn singleCard;');
    assert.equal(await probe(fs, path, root, normalizeChatRenderPatch), true);
    assert.equal((await installChatRenderPatch(root)).supported, true);
    assert.equal(await probe(fs, path, root, normalizeChatRenderPatch), true);
    const file = path.join(root, 'public/script.js');
    const source = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, source.replace('TavernSprint chat render:', 'TavernSprint chat render: externally modified'));
    assert.equal(await probe(fs, path, root, normalizeChatRenderPatch), false);
});

test('known v0.1.21 adapter upgrades, normalizes, removes and reinstalls without trusting disk patch records', async t => {
    const { stripCharacterBackgroundConsumer } = await import('../server/character-background-patch.js');
    const { chatRenderPatchStatus, removeChatRenderPatch } = await import('../server/chat-render-patch.js');
    const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-native.json.gz', import.meta.url))));
    // Frozen source-controlled v0.1.21 definitions, independent of the current adapter.
    const previous = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-v0.1.21-patches.json.gz', import.meta.url))));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-progress-upgrade-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const patch of previous) {
        let source = native[patch.file];
        for (const change of patch.records) source = source.replace(change.original, () => change.replacement);
        await fs.mkdir(path.dirname(path.join(root, patch.file)), { recursive: true });
        await fs.writeFile(path.join(root, patch.file), source);
        assert.equal(normalizeChatRenderPatch(source, patch.file), native[patch.file]);
        assert.equal(stripCharacterBackgroundConsumer(source, patch.file), stripCharacterBackgroundConsumer(native[patch.file], patch.file));
    }
    await fs.writeFile(path.join(root, '.tavern-sprint-chat-render-patch.json'), JSON.stringify({ patches: [{ file: 'arbitrary', records: [] }] }));
    assert.equal((await chatRenderPatchStatus(root)).supported, false, 'old adapter lacks detailed progress boundaries');
    assert.equal((await installChatRenderPatch(root)).supported, true);
    assert.equal((await chatRenderPatchStatus(root)).supported, true);
    const upgraded = await fs.readFile(path.join(root, 'public/script.js'), 'utf8');
    assert.equal((await installChatRenderPatch(root)).supported, true);
    assert.equal(await fs.readFile(path.join(root, 'public/script.js'), 'utf8'), upgraded);
    for (const patch of previous) {
        const source = await fs.readFile(path.join(root, patch.file), 'utf8');
        assert.equal(normalizeChatRenderPatch(source, patch.file), native[patch.file]);
        assert.equal(stripCharacterBackgroundConsumer(source, patch.file), stripCharacterBackgroundConsumer(native[patch.file], patch.file));
    }
    await removeChatRenderPatch(root);
    for (const patch of previous) assert.equal(await fs.readFile(path.join(root, patch.file), 'utf8'), native[patch.file]);
    assert.equal((await installChatRenderPatch(root)).supported, true);
    await fs.writeFile(path.join(root, 'public/script.js'), upgraded.replace('TavernSprint chat render:', 'TavernSprint chat render: external modification'));
    assert.equal((await installChatRenderPatch(root)).supported, false);
    await assert.rejects(removeChatRenderPatch(root), /modified/);
});

test('detailed-progress adapter upgrades failure reporting without changing its native restoration', async t => {
    const { chatRenderPatchStatus, removeChatRenderPatch } = await import('../server/chat-render-patch.js');
    const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-native.json.gz', import.meta.url))));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-feedback-upgrade-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [file, source] of Object.entries(native)) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), source);
    }
    assert.equal((await installChatRenderPatch(root)).supported, true);
    for (const file of ['public/script.js', 'public/scripts/group-chats.js']) {
        const current = await fs.readFile(path.join(root, file), 'utf8');
        const previous = current.replace(/^ *if \(!response\.ok\) tavernSprintNavigation\?\.fail\?\.\(\);\n/gm, '').replace(/^ *tavernSprintNavigation\?\.fail\?\.\(\);\n/gm, '');
        assert.notEqual(previous, current);
        await fs.writeFile(path.join(root, file), previous);
        assert.equal(normalizeChatRenderPatch(previous, file), native[file]);
    }
    assert.equal((await chatRenderPatchStatus(root)).supported, false);
    assert.equal((await installChatRenderPatch(root)).supported, true);
    assert.equal((await chatRenderPatchStatus(root)).supported, true);
    await removeChatRenderPatch(root);
    for (const [file, source] of Object.entries(native)) assert.equal(await fs.readFile(path.join(root, file), 'utf8'), source);
});
