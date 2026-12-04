import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installChatIndexPatch, removeChatIndexPatch, CHAT_ANCHOR, createChatIndexRegistry } from '../server/chat-index-patch.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-chat-patch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'src/endpoints/chats.js');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const source = 'export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {\n' + CHAT_ANCHOR + '\n    return new Promise((res, rej) => {});\n}\n';
    await fs.writeFile(file, source);
    return { root, file, source };
}

test('chat source patch is idempotent, rejects ambiguous anchors and reverts only its fragment', async t => {
    const f = await fixture(t);
    assert.equal((await installChatIndexPatch(f.root)).supported, true);
    const changed = await fs.readFile(f.file, 'utf8');
    await installChatIndexPatch(f.root);
    assert.equal(await fs.readFile(f.file, 'utf8'), changed);
    await fs.appendFile(f.file, '// another edit\n');
    await removeChatIndexPatch(f.root);
    assert.equal(await fs.readFile(f.file, 'utf8'), f.source + '// another edit\n');
    await fs.writeFile(f.file, f.source + CHAT_ANCHOR);
    assert.equal((await installChatIndexPatch(f.root)).supported, false);
});

test('registry is opt-in per user, bypasses unknown files, keeps sidecars outside chat directories', async t => {
    const f = await fixture(t);
    const user = { directories: { root: path.join(f.root, 'alice'), chats: path.join(f.root, 'alice/chats'), groupChats: path.join(f.root, 'alice/group chats') } };
    await fs.mkdir(user.directories.chats, { recursive: true });
    const file = path.join(user.directories.chats, 'test.jsonl');
    await fs.writeFile(file, 'header\nmessage\n');
    const cacheRoot=path.join(f.root,'service-cache');await fs.mkdir(cacheRoot);
    const registry = createChatIndexRegistry({cacheRoot});
    assert.equal(await registry.read(file), null);
    registry.configure(user, true);
    assert.equal((await registry.read(file)).lastLine, 'message');
    assert.deepEqual(await fs.readdir(user.directories.chats), ['test.jsonl']);
    assert.equal(await registry.read(path.join(f.root, 'bob/chats/test.jsonl')), null);
    registry.configure(user, false);
    assert.equal(await registry.read(file), null);
});

test('native comparison tool rejects an indexed baseline instead of comparing the index to itself', async t => {
    const f = await fixture(t);
    await installChatIndexPatch(f.root);
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const tool = new URL('../tools/verify-chat-index.mjs', import.meta.url);
    await assert.rejects(promisify(execFile)(process.execPath, [tool.pathname, f.root]), error => {
        assert.match(error.stderr, /Baseline contains a TavernSprint chat index patch/);
        assert.doesNotMatch(error.stdout, /passed.*true/);
        return true;
    });
});

test('native comparison refuses a source with no exact insertion anchor', async t => {
    const f = await fixture(t);
    await fs.writeFile(f.file, f.source.replaceAll('\n', '\r\n') + '\nexport const router = {};');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await assert.rejects(promisify(execFile)(process.execPath, [new URL('../tools/verify-chat-index.mjs', import.meta.url).pathname, f.root]), error => {
        assert.match(error.stderr, /index anchor must match exactly once/);
        assert.doesNotMatch(error.stdout, /passed.*true/);
        return true;
    });
});

test('chat registry requires service storage and never writes into a legacy user cache symlink',async t=>{
    const f=await fixture(t),root=path.join(f.root,'alice'),chats=path.join(root,'chats'),cacheRoot=path.join(f.root,'service-cache'),outside=path.join(f.root,'outside');
    await Promise.all([fs.mkdir(chats,{recursive:true}),fs.mkdir(cacheRoot),fs.mkdir(outside)]);
    const user={directories:{root,chats}};
    await fs.symlink(outside,path.join(root,'.tavern-sprint'));
    const file=path.join(chats,'test.jsonl');await fs.writeFile(file,'header\nmessage\n');
    assert.throws(()=>createChatIndexRegistry(),{code:'TRUSTED_CACHE_ROOT_REQUIRED'});
    const registry=createChatIndexRegistry({cacheRoot});registry.configure(user,true);await registry.read(file);
    assert.deepEqual(await fs.readdir(outside),[]);assert.equal((await fs.readdir(cacheRoot)).length,1);
    const bad=createChatIndexRegistry({cacheRoot:chats});assert.throws(()=>bad.configure(user,true),{code:'UNSAFE_ENTITY_CACHE_ROOT'});
    registry.dispose();bad.dispose();
});

test('disabled chat indexing does not require an existing cache directory or user directory',()=>{
    const registry=createChatIndexRegistry({cacheRoot:'/nonexistent/tavern-sprint-test-cache'});
    assert.doesNotThrow(()=>registry.configure({directories:{root:'/nonexistent/user',chats:'/nonexistent/user/chats'}},false));
    registry.dispose();
});
