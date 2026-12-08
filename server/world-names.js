import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, incompatibleCapability, patchFailure } from './patch.js';
import { verifiedSourceFiles } from './graph.js';

const FILE = 'public/scripts/world-info.js';
const SETTINGS_FILE = 'src/endpoints/settings.js';
const RECORD = '.tavern-sprint-world-names-patch.json';
const MARKER = 'TavernSprint world names';
const ORIGINAL = `export async function updateWorldInfoList() {
    const result = await fetch('/api/settings/get', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
    });`;
const REPLACEMENT = `export async function updateWorldInfoList() {
    // ${MARKER} begin
    let result = await fetch('/api/plugins/tavern-sprint/world-names', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
    });
    if (result.status === 404 || result.status === 503) {
        await result.body?.cancel();
        result = await fetch('/api/settings/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({}),
        });
    }
    // ${MARKER} end`;
const NATIVE_NAMES = `const worldFiles = fs
    .readdirSync(request.user.directories.worlds)
    .filter(file => path.extname(file).toLowerCase() === '.json')
    .sort((a, b) => a.localeCompare(b));
const world_names = worldFiles.map(item => path.parse(item).name);`;

/** Match settings/get's names exactly, without reading settings or any world body. */
export async function readWorldNames(user) {
    const directory = user.directories.worlds;
    const names = (await fs.readdir(directory))
        .filter(file => path.extname(file).toLowerCase() === '.json')
        .sort((a, b) => a.localeCompare(b));
    return { world_names: names.map(item => path.parse(item).name) };
}

function strip(source) {
    if (!source.includes(MARKER)) return source;
    if (source.split(REPLACEMENT).length !== 2) throw new Error('World names patch was modified; inspect it before removing');
    const normalized = source.replace(REPLACEMENT, ORIGINAL);
    if (normalized.includes(MARKER)) throw new Error('World names patch was modified; inspect it before removing');
    return normalized;
}

async function readConsumer(root) {
    const file = path.join(root, FILE), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('世界书列表消费者不是普通文件');
    return { file, stat, source: await fs.readFile(file, 'utf8') };
}

function compatible(settings, source) {
    const compact = value => value.replace(/\s+/g, '');
    return compact(settings).includes(compact(NATIVE_NAMES))
        && source.split(ORIGINAL).length === 2
        && source.includes('world_names = data.world_names?.length ? data.world_names : [];');
}

export async function worldNamesPatchStatus(root) {
    try {
        const { source } = await readConsumer(root), normalized = strip(source);
        if (source===normalized) return {supported:false,reason:'世界书名称读取或列表消费者尚未适配'};
        const settings=await fs.readFile(path.join(root,SETTINGS_FILE),'utf8');
        if (compatible(settings,normalized)) return {supported:true,reason:''};
        const reason='世界书名称筛选、排序或列表消费者结构不兼容';
        return settings.trim() && await verifiedSourceFiles(root,FILE,SETTINGS_FILE)
            ? incompatibleCapability(reason) : {supported:false,reason};
    } catch (error) { return { supported: false, reason: `${FILE}: ${error.code || error.message}` }; }
}

export async function installWorldNamesPatch(root) {
    try {
        const { file, stat, source } = await readConsumer(root), normalized = strip(source);
        const settings=await fs.readFile(path.join(root,SETTINGS_FILE),'utf8');
        if (!compatible(settings,normalized)) return { supported: false, reason: '世界书名称筛选、排序或列表消费者结构不兼容' };
        if (normalized !== source) return { supported: true, reason: '' };
        const record = { version: 1, file: FILE, original: ORIGINAL, replacement: REPLACEMENT, status: 'prepared' };
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        await atomicWrite(file, normalized.replace(ORIGINAL, REPLACEMENT), stat.mode);
        record.status = 'installed';
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: `${FILE}: ${error.code || error.message}` }; }
}

export async function removeWorldNamesPatch(root) {
    let consumer;
    try { consumer = await readConsumer(root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (consumer) {
        const { file, stat, source } = consumer, normalized = strip(source);
        if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
