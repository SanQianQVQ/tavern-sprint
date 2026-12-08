import { removeChatRenderPatch } from './chat-render-patch.js';
import { removeHelperResourcePatch } from './helper-resource-patch.js';
import { removeMarkdownSpanPatch } from './markdown-span-patch.js';
import { removeChatDepthPatch } from './chat-depth-patch.js';
import { removeActiveApiStatusPatch } from './active-api-status-patch.js';
import { removeCompressionPatch } from './compression-patch.js';
import { removeUploadCompressionPatch } from './upload-compression-patch.js';
import { removeUploadClientPatch } from './upload-client-patch.js';
import { removeCdnPatch } from './cdn-patch.js';
import { removeCharacterBackgroundPatch } from './character-background-patch.js';
import { removeCharacterPngPatch } from './character-png-patch.js';
import { removePrivateDataPatch } from './private-data-patch.js';
import { removeStartupParallelPatch } from './startup-parallel-patch.js';
import { removeUpdatePatches } from './update-patch.js';
import { removeMacroTextPatch } from './macro-text-patch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { removeQuickReplyCatalogPatch } from './quick-reply-catalog-patch.js';
import { removePresetCatalogPatches } from './preset-catalog-patch.js';
import { removeCharacterBehaviorPatches } from './character-behavior-patch.js';
import { removeWorldNamesPatch } from './world-names.js';
import { removeChatIndexPatch } from './chat-index-patch.js';
import { removeStartupPatches } from './startup-patch.js';
import { removeStartupReadAheadPatch } from './startup-read-ahead-patch.js';
import { removeBackgroundGalleryPatch } from './background-gallery-patch.js';
import { removeCharacterWorkerPatch } from './character-worker-patch.js';
import { randomUUID } from 'node:crypto';
import { QR_FILE, QR_ORIGINAL, QR_PATCHED, QR_PREVIOUS, quickReplyAdapter } from './quick-replies.js';

const PREVIOUS_PATCH = '\n<!-- TavernSprint bootstrap begin -->\n<script async src="/api/plugins/tavern-sprint/bootstrap.js"></script>\n<!-- TavernSprint bootstrap end -->\n';
export const PATCH = '\n<!-- TavernSprint bootstrap begin -->\n<script async type="module" src="/api/plugins/tavern-sprint/assets/frontend/early.js"></script>\n<!-- TavernSprint bootstrap end -->\n';
export async function atomicWrite(file, content, mode = 0o600) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try { await fs.writeFile(temporary, content, { flag: 'wx', mode }); await fs.rename(temporary, file); }
    catch (error) { error.patchWriteFailure = true; throw error; }
    finally { await fs.rm(temporary, {force:true}); }
}
// Missing/changed optional source is incompatibility; a failed installation write is not.
export function patchFailure(error) {
    const failed = error.patchWriteFailure || (error.code && error.code !== 'ENOENT') || error.name !== 'Error';
    return failed ? {failureKind:'error', errorCode:error.code || error.name} : {failureKind:'incompatible'};
}
// Only a successful inspection of the source can certify a contract mismatch.
export const incompatibleCapability = reason => ({supported:false,confirmedIncompatible:true,reason});
export async function installPatch(root) {
    const file = path.join(root, 'public/index.html');
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return {supported:false, reason:'index.html 不是普通文件，未安装早期入口'};
        const html = await fs.readFile(file, 'utf8');
        if (html.includes(PATCH)) return {supported:true, reason:''};
        const previous = html.includes(PREVIOUS_PATCH);
        if ((!previous && html.includes('TavernSprint bootstrap')) || !html.includes('<head>')) return {supported:false, reason:'index.html 早期入口结构无法识别'};
        await atomicWrite(path.join(root, '.tavern-sprint-patch.json'), JSON.stringify({version:1, file:'public/index.html', insertion:PATCH, anchor:'<head>'}, null, 2));
        await atomicWrite(file, previous ? html.replace(PREVIOUS_PATCH, PATCH) : html.replace('<head>', `<head>${PATCH}`), stat.mode);
        return {supported:true, reason:''};
    } catch (error) { return {supported:false, reason:`无法安装早期入口 (${error.code || error.name})`}; }
}
export async function installQuickReplyPatch(root) {
    const recordPath = path.join(root,'.tavern-sprint-quick-reply-patch.json');
    let record;
    try {
        const {consumer,supported} = await quickReplyAdapter(root);
        if (!supported) return {supported:false,reason:'Quick Reply 读取接口结构不兼容'};
        if (consumer.includes(QR_PATCHED)) return {supported:true,reason:''};
        const previous = consumer.includes(QR_PREVIOUS) ? QR_PREVIOUS : QR_ORIGINAL;
        if (consumer.split(previous).length !== 2) return {supported:false,reason:'Quick Reply consumer 补丁结构不兼容'};
        const file = path.join(root,QR_FILE);
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return {supported:false,reason:'Quick Reply consumer 不是普通文件'};
        record = {version:1,file:QR_FILE,original:QR_ORIGINAL,replacement:QR_PATCHED,status:'prepared'};
        await atomicWrite(recordPath, JSON.stringify(record,null,2));
        await atomicWrite(file,consumer.replace(previous,QR_PATCHED),stat.mode);
        record.status = 'installed';
        await atomicWrite(recordPath, JSON.stringify(record,null,2));
        return {supported:true,reason:''};
    } catch (error) {
        let reason = `无法安装 Quick Reply 读取优化 (${error.code || error.name})`;
        if (record) {
            // Retain recovery details without presenting a failed transaction as installed.
            record.status = record.status === 'installed' ? 'installed-record-incomplete' : 'failed';
            record.error = error.code || error.name;
            try { await atomicWrite(recordPath,JSON.stringify(record,null,2)); }
            catch (recordError) { reason += `；无法记录结果 (${recordError.code || recordError.name})`; }
        }
        return {supported:false,reason};
    }
}
export async function removePatch(root, {preserveUpdater = false} = {}) {
    await removeChatRenderPatch(root);
    await removeHelperResourcePatch(root);
    await removeStartupReadAheadPatch(root);
    await removeBackgroundGalleryPatch(root);
    await removeActiveApiStatusPatch(root);
    await removeChatDepthPatch(root);
    await removeMarkdownSpanPatch(root);
    await removeCharacterWorkerPatch(root);
    await removeCharacterBackgroundPatch(root);
    await removeCharacterPngPatch(root);
    await removeCompressionPatch(root);
    await removeUploadCompressionPatch(root);
    await removeUploadClientPatch(root);
    await removeCdnPatch(root);
    await removePrivateDataPatch(root);
    await removeStartupParallelPatch(root);
    await removeMacroTextPatch(root);
    await removeQuickReplyCatalogPatch(root);
    await removePresetCatalogPatches(root);
    await removeCharacterBehaviorPatches(root);
    await removeWorldNamesPatch(root);
    await removeStartupPatches(root);
    await removeChatIndexPatch(root);
    const qr = path.join(root,QR_FILE);
    try {
        const stat = await fs.lstat(qr);
        if (!stat.isFile()) throw new Error('Quick Reply consumer must be a regular file');
        const source = await fs.readFile(qr,'utf8');
        const installed = source.includes(QR_PATCHED) ? QR_PATCHED : QR_PREVIOUS;
        if (source.includes('TavernSprint quickReplyRead') && !source.includes(installed)) throw new Error('Quick Reply patch was modified; inspect it before removing');
        if (source.includes(installed)) await atomicWrite(qr,source.replace(installed,QR_ORIGINAL),stat.mode);
        await fs.rm(path.join(root,'.tavern-sprint-quick-reply-patch.json'),{force:true});
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const file = path.join(root, 'public/index.html');
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('index.html must be a regular file');
    const html = await fs.readFile(file, 'utf8');
    const installed = html.includes(PATCH) ? PATCH : PREVIOUS_PATCH;
    if (html.includes('TavernSprint bootstrap') && !html.includes(installed)) throw new Error('TavernSprint patch was modified; inspect index.html before removing it');
    if (html.includes(installed)) await atomicWrite(file, html.replace(installed, ''), stat.mode);
    await fs.rm(path.join(root, '.tavern-sprint-patch.json'), {force:true});
    if (!preserveUpdater) await removeUpdatePatches(root);
}
