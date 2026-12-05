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
