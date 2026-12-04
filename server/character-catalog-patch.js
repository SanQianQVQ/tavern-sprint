import { stripCharacterBackgroundConsumer } from './character-background-patch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const FILE = 'public/script.js';
const RECORD = '.tavern-sprint-character-catalog-patch.json';
const MARKER = 'TavernSprint character catalog';
const HELPER = '/api/plugins/tavern-sprint/assets/frontend/character-catalog.js';
const ORIGINAL = "    const tavernSprintResult = tavernSprintModule ? await tavernSprintModule.readStartup('characters', tavernSprintRequest) : null;";
const REPLACEMENT = `    // ${MARKER} begin
    const tavernSprintCatalogModule = await import('${HELPER}').catch(async error => {
        const probe = await fetch('${HELPER}', { cache: 'no-store' });
        if (probe.status === 404 || probe.status === 503) return null;
        throw error;
    });
    const tavernSprintCatalog = tavernSprintCatalogModule ? await tavernSprintCatalogModule.readCharacterCatalog(tavernSprintRequest) : null;
    const tavernSprintResult = tavernSprintCatalog || (tavernSprintModule ? await tavernSprintModule.readStartup('characters', tavernSprintRequest) : null);
    // ${MARKER} end`;

/** Remove only our exact fragment so the startup adapter can inspect/upgrade its own consumer. */
export function stripCharacterCatalogConsumer(source) {
    source = stripCharacterBackgroundConsumer(source, FILE);
    if (!source.includes(MARKER)) return source;
    if (source.split(REPLACEMENT).length !== 2) throw new Error('Character catalog patch was modified; inspect it before removing');
    const stripped = source.replace(REPLACEMENT, ORIGINAL);
    if (stripped.includes(MARKER)) throw new Error('Character catalog patch was modified; inspect it before removing');
    return stripped;
}

function compatible(source) {
    const header = 'export async function getCharacters() {\n    // TavernSprint startup read: characters\n';
    const response = "    const response = tavernSprintResult ? tavernSprintResult.response : await fetch('/api/characters/all', tavernSprintRequest);";
    const data = '        const getData = tavernSprintResult ? tavernSprintResult.data : await response.json();\n        for (let i = 0; i < getData.length; i++) {';
    return source.split(header).length === 2 && source.split(ORIGINAL).length === 2
        && source.includes(`${ORIGINAL}\n${response}`) && source.includes(data)
        && source.indexOf(header) < source.indexOf(ORIGINAL) && source.indexOf(ORIGINAL) < source.indexOf(data);
}

async function readConsumer(root) {
    const file = path.join(root, FILE), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('角色目录消费者不是普通文件');
    return { file, stat, source: await fs.readFile(file, 'utf8') };
}

export async function characterCatalogPatchStatus(root) {
    try {
        const { source } = await readConsumer(root);
        const normalized = stripCharacterCatalogConsumer(source);
        const supported = source !== normalized && compatible(normalized);
        return { supported, reason: supported ? '' : '角色目录直接消费者尚未适配' };
    } catch (error) { return { supported: false, reason: `${FILE}: ${error.code || error.message}` }; }
}

export async function installCharacterCatalogPatch(root) {
    try {
        const { file, stat, source } = await readConsumer(root);
        const normalized = stripCharacterCatalogConsumer(source);
        if (!compatible(normalized)) return { supported: false, reason: '角色目录需要兼容的 getCharacters 分帧消费者' };
        if (source !== normalized) return { supported: true, reason: '' };
        const record = { version: 1, file: FILE, original: ORIGINAL, replacement: REPLACEMENT, status: 'prepared' };
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        await atomicWrite(file, normalized.replace(ORIGINAL, REPLACEMENT), stat.mode);
        record.status = 'installed';
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: `${FILE}: ${error.code || error.message}` }; }
}

export async function removeCharacterCatalogPatch(root) {
    let consumer;
    try { consumer = await readConsumer(root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (consumer) {
        const { file, stat, source } = consumer;
        const normalized = stripCharacterCatalogConsumer(source);
        if (normalized !== source) await atomicWrite(file, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
