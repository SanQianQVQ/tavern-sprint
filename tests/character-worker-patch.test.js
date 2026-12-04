import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
const api = await import('../server/character-worker-patch.js').catch(() => ({}));

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'character-worker-patch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'src/endpoints'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    const file = path.join(root, 'src/endpoints/characters.js'), original = await fs.readFile(new URL('./fixtures/character-worker-consumer.js', import.meta.url), 'utf8');
    await fs.writeFile(file, original);
    return { root, file, original };
}

test('native character worker hook is reversible, per user opt-in and behind existing validation', async t => {
    assert.equal(typeof api.installCharacterWorkerPatch, 'function');
    const f = await fixture(t);
    assert.equal((await api.installCharacterWorkerPatch(f.root)).supported, true);
    assert.equal((await api.installCharacterWorkerPatch(f.root)).supported, true);
    assert.equal((await api.characterWorkerPatchStatus(f.root)).supported, true);
    const host = await import(pathToFileURL(f.file).href);
    assert.equal(api.characterWorkerCapability({ supported: true }, host).supported, true);
    assert.equal(api.characterWorkerCapability({ supported: true }, {}).requiresRestart, true);
    let handler, nativeReads = 0, heavyReads = 0;
    const middleware = () => {};
    host.register({ post(route, validation, callback) { assert.equal(route, '/get'); assert.equal(validation, middleware); handler = callback; } }, middleware, nativeFs, path, async () => { nativeReads++; return { name: 'native' }; });
    const registry = api.createCharacterReadRegistry({ readCharacter: async () => { heavyReads++; return { serialized: Buffer.from('{"name":"worker","description":"full"}') }; } });
    t.after(() => registry.dispose());registry.attach();
    const user = { directories: { root: f.root, characters: f.root } };
    await fs.writeFile(path.join(f.root, 'one.png'), 'exists');
    const call = async (body, targetUser = user) => {
        const request = Object.assign(new EventEmitter(), { body, user: targetUser });
        const response = Object.assign(new EventEmitter(), { type() { return this; }, send(value) { this.value = value; this.writableEnded = true; return this; }, sendStatus(status) { this.status = status; return this; } });
        await handler(request, response);return response;
    };
    assert.deepEqual((await call({ avatar_url: 'one.png' })).value, { name: 'native' });
    registry.configure(user, true);
    assert.equal(JSON.parse((await call({ avatar_url: 'one.png' })).value).name, 'worker');
    assert.equal((await call(null)).status, 400);
    assert.equal((await call({ avatar_url: 'missing.png' })).status, 404);
    assert.equal(heavyReads, 1);assert.equal(nativeReads, 1);
    registry.configure(user, false);
    assert.deepEqual((await call({ avatar_url: 'one.png' })).value, { name: 'native' });
    await api.removeCharacterWorkerPatch(f.root);assert.equal(await fs.readFile(f.file, 'utf8'), f.original);
});

test('modified native handler is not patched and disconnected readers never send', async t => {
    const f = await fixture(t);
    await fs.writeFile(f.file, f.original.replace('shallow: false', 'shallow: true'));
    assert.equal((await api.installCharacterWorkerPatch(f.root)).supported, false);
    assert.equal(await fs.readFile(f.file, 'utf8'), f.original.replace('shallow: false', 'shallow: true'));
    let entered, release;
    const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
    const registry = api.createCharacterReadRegistry({ readCharacter: async (_user, _id, { signal }) => { entered();await gate;signal.throwIfAborted();return { serialized: Buffer.from('{}') }; } });
    const user = { directories: { root: f.root } };registry.configure(user, true);t.after(() => registry.dispose());
    const request = Object.assign(new EventEmitter(), { user, body: { avatar_url: 'one.png' } });
    const response = Object.assign(new EventEmitter(), { type() { return this; }, send() { assert.fail('disconnected request wrote a response'); } });
    const reading = registry.read(request, response);await ready;response.destroyed = true;response.emit('close');release();
    assert.equal(await reading, true);
});

test('native projection errors return to native handling; infrastructure errors remain visible', async t => {
    const user = { directories: { root: '/native-character-errors' } };
    let cause = Object.assign(new SyntaxError('Invalid character JSON'), { nativeProjection: true });
    const registry = api.createCharacterReadRegistry({ readCharacter: async () => { throw cause; } });
    t.after(() => registry.dispose());registry.configure(user, true);
    const request = Object.assign(new EventEmitter(), { user, body: { avatar_url: 'bad.png' } });
    const response = new EventEmitter();
    assert.equal(await registry.read(request, response), false);
    cause = Object.assign(new Error('Worker exited'), { code: 'SUMMARY_WORKER_EXITED' });
    await assert.rejects(registry.read(request, response), { code: 'SUMMARY_WORKER_EXITED' });
});
