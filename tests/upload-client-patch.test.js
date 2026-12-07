import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
    installUploadClientPatch, removeUploadClientPatch, uploadClientPatchStatus,
} from '../server/upload-client-patch.js';
import { installSettingsSavePatch, settingsSavePatchStatus } from '../server/settings-save-patch.js';
import { installChatRenderPatch, removeChatRenderPatch, chatRenderPatchStatus } from '../server/chat-render-patch.js';

const settings = await fs.readFile(new URL('./fixtures/native-save-settings.js', import.meta.url), 'utf8');
const nativeCompression = `export async function compressRequest(request) {
    const plainRequest = { ...request };
    const requestBody = plainRequest?.body;
    return { ...plainRequest, body: gzip(requestBody) };
}`;
const invocation = (name, spacing, property, url, result) => `
${spacing}const ${name} = await compressRequest({
${spacing}    method: 'POST',
${spacing}    headers: getRequestHeaders(),
${spacing}    ${property}
${spacing}});
${spacing}const ${result} = await fetch('${url}', ${name});`;
const native = {
    'public/scripts/request-compression.js': nativeCompression,
    'public/script.js': settings + invocation('saveChatRequest', '                ',
        "body: JSON.stringify({\n                        avatar_url: newAvatar,\n                    }),\n                    cache: 'no-cache',",
        '/api/chats/save', 'saveChatResponse')
        + invocation('saveChatRequest', '        ', '    force: force,\n            }),', '/api/chats/save', 'result'),
    'public/scripts/group-chats.js': [
        invocation('saveGroupChatRequest', '    ', 'body: JSON.stringify({ id: chatId, chat: [chatHeader, ...chat], force: force }),', '/api/chats/group/save', 'response'),
        invocation('saveChatRequest', '                        ', 'body: JSON.stringify({ id: chatId, chat: [...messages] }),', '/api/chats/group/save', 'saveChatResponse'),
        invocation('saveChatRequest', '    ', 'body: JSON.stringify({ id: name, chat: [chatHeader, ...trimmedChat] }),', '/api/chats/group/save', 'response'),
    ].join('\n'),
    'public/scripts/bookmarks.js': invocation('createChatRequest', '    ', 'body: JSON.stringify({ id: chatName, chat: [chatHeader, ...groupChat] }),', '/api/chats/group/save', 'createChatResponse'),
};

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-upload-client-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'public/scripts'), { recursive: true });
    await Promise.all(Object.entries(native).map(([file, source]) => fs.writeFile(path.join(root, file), source)));
    return { root, read: file => fs.readFile(path.join(root, file), 'utf8') };
}

test('upload source adapter composes with native settings confirmation and reverses its own changes', async t => {
    const { root, read } = await fixture(t);
    assert.equal((await installSettingsSavePatch(root)).supported, true);
    const withConfirmedSave = await read('public/script.js');
    assert.equal((await installUploadClientPatch(root)).supported, true);
    assert.equal((await settingsSavePatchStatus(root)).supported, true);
    assert.equal((await uploadClientPatchStatus(root)).supported, true);
    const script = await read('public/script.js');
    await installUploadClientPatch(root);
    assert.equal(await read('public/script.js'), script);

    const source = await read('public/scripts/request-compression.js');
    const key = Symbol.for('tavern-sprint.upload-compression');
    const context = { [key]: url => url === '/api/settings/save' };
    const gzip = body => 'gzip:' + body;
    const compress = new Function('globalThis', 'gzip', source.replace('export ', '') + '\nreturn compressRequest;')(context, gzip);
    assert.deepEqual(await compress({ body: '{}', tavernSprintUploadPath:'/api/settings/save' }), {body:'{}'});
    assert.equal((await compress({ body: '{}' }, '/api/chats/save')).body, 'gzip:{}');
    assert.equal((await compress({ body: '{}' })).body, 'gzip:{}');
    assert.match(script, /tavernSprintUploadPath: '\/api\/settings\/save'/);
    await removeUploadClientPatch(root);
    assert.equal(await read('public/script.js'), withConfirmedSave);
    assert.equal(await read('public/scripts/request-compression.js'), nativeCompression);
    assert.equal(await read('public/scripts/group-chats.js'), native['public/scripts/group-chats.js']);
    assert.equal(await read('public/scripts/bookmarks.js'), native['public/scripts/bookmarks.js']);
});

test('unknown native save structure is left intact rather than partially installed', async t => {
    const { root, read } = await fixture(t);
    const file = 'public/scripts/bookmarks.js';
    await fs.writeFile(path.join(root, file), '// A new native parameter contract');
    assert.equal((await installUploadClientPatch(root)).supported, false);
    assert.equal(await read('public/scripts/request-compression.js'), nativeCompression);
    assert.equal(await read('public/script.js'), native['public/script.js']);
});

test('native upload selection and experimental chat batching compose and are removed independently', async t => {
    const original = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-native.json.gz', import.meta.url))));
    const {root,read} = await fixture(t);
    for (const [file,source] of Object.entries(original)) {
        await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});
        await fs.writeFile(path.join(root,file),source);
    }
    assert.equal((await installChatRenderPatch(root)).supported,true);
    assert.equal((await installUploadClientPatch(root)).supported,true);
    assert.equal((await chatRenderPatchStatus(root)).supported,true);
    await removeChatRenderPatch(root);
    assert.equal((await uploadClientPatchStatus(root)).supported,true);
    assert.equal((await installChatRenderPatch(root)).supported,true);
    await removeUploadClientPatch(root);
    assert.equal((await chatRenderPatchStatus(root)).supported,true);
    await removeChatRenderPatch(root);
    assert.equal(await read('public/script.js'), original['public/script.js']);
    assert.equal(await read('public/scripts/group-chats.js'), original['public/scripts/group-chats.js']);
});
