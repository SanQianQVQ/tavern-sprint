import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, incompatibleCapability, patchFailure } from './patch.js';
import { verifiedSourceFiles } from './graph.js';

export const PRIVATE_DATA_PATCH_FILES = ['public/scripts/world-info.js'];
export const PRIVATE_DATA_PATCH_RECORD = '.tavern-sprint-private-data-patch.json';
const MARKER = 'TavernSprint private data';
const runtime = 'globalThis.__tavernSprintPrivateData';
const LOAD = `export async function loadWorldInfo(name) {
    if (!name) {
        return;
    }

    if (worldInfoCache.has(name)) {
        return worldInfoCache.get(name);
    }

    const response = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ name: name }),
        cache: 'no-cache',
    });

    if (response.ok) {
        const data = await response.json();
        worldInfoCache.set(name, data);
        return data;
    }

    return null;
}`;
const SAVE = `export async function saveWorldInfo(name, data, immediately = false) {
    if (!name || !data) {
        return;
    }

    // Update cache immediately, so any future call can pull from this`;
const SORTED_CATCH = `        return structuredClone(entries);
    } catch (e) {
        console.error(e);
        return [];
    }
}`;
const records = [
    { original: SORTED_CATCH, replacement: SORTED_CATCH.replace('        console.error(e);', `        if (e?.tavernSprintWorldReadFailure === true) throw e; // ${MARKER} stop generation on failed lore reads\n        console.error(e);`) },
    ...['getWorldInfoPrompt(chat, maxContext, isDryRun, globalScanData)', 'showWorldEditor(name)'].map(signature => ({
        original: `export async function ${signature} {`,
        replacement: `export async function ${signature} {\n    await ${runtime}?.beforeWorldPhase(worldInfoCache, getRequestHeaders()); // ${MARKER} version boundary`,
    })),
    { original: SAVE, replacement: SAVE.replace('    // Update cache immediately', `    ${runtime}?.markWorldDraft(name); // ${MARKER} preserve debounced edits\n    // Update cache immediately`) },
    { original: LOAD, replacement: LOAD.replace('        worldInfoCache.set(name, data);', `        // ${MARKER} do not replace an edit made during the pending read\n        if (${runtime}?.hasWorldDraft(name) && worldInfoCache.has(name)) return worldInfoCache.get(name);\n        worldInfoCache.set(name, data);`) },
];
function strip(source) {
    for (const record of records) {
        if (!source.includes(record.replacement)) continue;
        if (source.split(record.replacement).length !== 2) throw new Error('私人正文适配已被修改，请检查世界书源码');
        source = source.replace(record.replacement, record.original);
    }
    if (source.includes(MARKER)) throw new Error('私人正文适配已被修改，请检查世界书源码');
    return source;
}
async function consumer(root) {
    const file = path.join(root, PRIVATE_DATA_PATCH_FILES[0]);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('世界书消费者不是普通文件');
    const source = await fs.readFile(file, 'utf8');
    return { file, stat, source, normalized: strip(source) };
}
const compatible = source => records.every(record => source.split(record.original).length === 2);
export async function privateDataPatchStatus(root) {
    try {
        const item = await consumer(root);
        const nativeCompatible=compatible(item.normalized);
        if (!nativeCompatible && item.normalized.trim() && await verifiedSourceFiles(root,...PRIVATE_DATA_PATCH_FILES)) {
            return incompatibleCapability('世界书生成、编辑或草稿源码结构不兼容');
        }
        const supported = nativeCompatible && records.every(record => item.source.includes(record.replacement));
        return { supported, reason: supported ? '' : '世界书生成、编辑或草稿生命周期尚未完整适配' };
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}
export async function installPrivateDataPatch(root) {
    try {
        const item = await consumer(root);
        if (!compatible(item.normalized)) return { supported: false, reason: '世界书生成、编辑或草稿源码结构不兼容' };
        let next = item.normalized;
        for (const record of records) next = next.replace(record.original, record.replacement);
        if (item.source === next) return { supported: true, reason: '' };
        await atomicWrite(path.join(root, PRIVATE_DATA_PATCH_RECORD), JSON.stringify({ version: 1, file: PRIVATE_DATA_PATCH_FILES[0], records }, null, 2));
        await atomicWrite(item.file, next, item.stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}
export async function removePrivateDataPatch(root) {
    let item;
    try { item = await consumer(root); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (item.source !== item.normalized) await atomicWrite(item.file, item.normalized, item.stat.mode);
    await fs.rm(path.join(root, PRIVATE_DATA_PATCH_RECORD), { force: true });
}
