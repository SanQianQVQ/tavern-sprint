import { createExperimentalSourcePatch } from './experimental-source-patch.js';

const marker = 'TavernSprint request upload';
const signature = `export async function compressRequest(request) {
    const plainRequest = { ...request };`;
const chat = '/api/chats/save';
const group = '/api/chats/group/save';
const settings = '/api/settings/save';

function callSite(original, url) {
    const indent = original.split('\n').at(-1).match(/^ +/)[0];
    const replacement = `${original}\n${indent}tavernSprintUploadPath: '${url}', // ${marker}`;
    return { original, replacement };
}

const patches = [
    { file: 'public/scripts/request-compression.js', records: [{
        original: signature,
        replacement: `export async function compressRequest(request, path) {
    const { tavernSprintUploadPath, ...plainRequest } = request;
    path ??= tavernSprintUploadPath;
    // ${marker}: give the active policy the unmodified native JSON snapshot.
    if (path && globalThis[Symbol.for('tavern-sprint.upload-compression')]?.(path, plainRequest)) return plainRequest;`,
    }] },
    { file: 'public/script.js', records: [
        callSite(`                        avatar_url: newAvatar,
                    }),
                    cache: 'no-cache',`, chat),
        callSite(`                force: force,
            }),`, chat),
        // Keep this anchor inside the request options so the confirmed settings adapter
        // can independently edit the code between compression and fetch.
        callSite(`            body: JSON.stringify(payload),
            cache: 'no-cache',`, settings),
    ] },
    { file: 'public/scripts/group-chats.js', records: [
        callSite(`        body: JSON.stringify({ id: chatId, chat: [chatHeader, ...chat], force: force }),`, group),
        callSite(`                            body: JSON.stringify({ id: chatId, chat: [...messages] }),`, group),
        callSite(`        body: JSON.stringify({ id: name, chat: [chatHeader, ...trimmedChat] }),`, group),
    ] },
    { file: 'public/scripts/bookmarks.js', records: [
        callSite(`        body: JSON.stringify({ id: chatName, chat: [chatHeader, ...groupChat] }),`, group),
    ] },
];

const adapter = createExperimentalSourcePatch({
    marker, record: '.tavern-sprint-upload-client-patch.json', label: '原生上传压缩', patches,
});
export const UPLOAD_CLIENT_PATCH_FILES = patches.map(patch => patch.file);
export const installUploadClientPatch = adapter.install;
export const uploadClientPatchStatus = adapter.status;
export const removeUploadClientPatch = adapter.remove;
export const UPLOAD_CLIENT_CODEC_ASSETS = [
    'frontend/vendor/brotli-wasm/brotli_wasm.js', 'frontend/vendor/brotli-wasm/brotli_wasm_bg.wasm',
    'frontend/vendor/zstd-wasm/zstd.js', 'frontend/vendor/zstd-wasm/zstd.wasm', 'frontend/vendor/zstd-wasm/module.js',
    'frontend/vendor/zstd-wasm/simple/compress.js', 'frontend/vendor/zstd-wasm/errors/index.js',
];
