import fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {atomicWrite, patchFailure} from './patch.js';
import {createCharacterPngReader, supportsNativeCharacterPngParser, supportsNativeCharacterPngWriter} from './character-png-reader.js';

export const CHARACTER_PNG_FILE = 'src/character-card-parser.js';
export const CHARACTER_PNG_CONSUMER_FILE = 'src/endpoints/characters.js';
export const CHARACTER_PNG_FILES = [CHARACTER_PNG_FILE, CHARACTER_PNG_CONSUMER_FILE];
export const CHARACTER_PNG_RECORD = '.tavern-sprint-character-png-patch.json';
const HOOK = Symbol.for('tavern-sprint.character-png-reader');
const ORIGINAL = 'export const parse = async (cardUrl, format) => {';
const PATCH = `${ORIGINAL}
    // TavernSprint character PNG reader begin
    const tavernSprintData = await globalThis[Symbol.for('tavern-sprint.character-png-reader')]?.(cardUrl, format);
    if (tavernSprintData !== undefined) return tavernSprintData;
    // TavernSprint character PNG reader end`;
const LEGACY_EXPORT = '\n// TavernSprint character PNG capability\nexport const tavernSprintCharacterPngVersion = 1;\n';
const EXPORT = LEGACY_EXPORT.replace('Version = 1', 'Version = 2');
const CONSUMER_EXPORT = '\n// TavernSprint character PNG consumer capability\nexport const tavernSprintCharacterPngConsumerVersion = 1;\n';
const codec = "globalThis[Symbol.for('tavern-sprint.character-png-reader')]?.forUser?.(request.user)";
export const characterPngConsumerRecords = [
    {original: '        const outputImage = write(inputImage, data);', replacement: `        // TavernSprint character PNG write begin
        const tavernSprintPngWriter = ${codec};
        const outputImage = (tavernSprintPngWriter?.write || write)(inputImage, data);
        // TavernSprint character PNG write end`},
    {original: '                const rawData = read(rawBuffer);', replacement: `                // TavernSprint character PNG export read begin
                const tavernSprintPngExport = ${codec};
                const rawData = (tavernSprintPngExport?.read || read)(rawBuffer);
                // TavernSprint character PNG export read end`},
    {original: '                const mutatedBuffer = write(rawBuffer, mutatedData);', replacement: `                // TavernSprint character PNG export write begin
                const mutatedBuffer = (tavernSprintPngExport?.write || write)(rawBuffer, mutatedData);
                // TavernSprint character PNG export write end`},
];
export function stripCharacterPngConsumers(source) {
    for (const {original, replacement} of characterPngConsumerRecords) {
        if (source.split(replacement).length > 2) throw new Error('Character PNG consumer was modified');
        source = source.replace(replacement, original);
    }
    source = source.replace(CONSUMER_EXPORT, '');
    if (source.includes('TavernSprint character PNG')) throw new Error('Character PNG consumer was modified');
    return source;
}
export function stripCharacterPngPatch(source) {
    if (!source.includes('TavernSprint character PNG')) return source;
    const exports = source.split(EXPORT).length - 1 + source.split(LEGACY_EXPORT).length - 1;
    if (source.split(PATCH).length !== 2 || exports !== 1) throw new Error('Character PNG adapter was modified');
    const normalized = source.replace(PATCH, ORIGINAL).replace(EXPORT, '').replace(LEGACY_EXPORT, '');
    if (normalized.includes('TavernSprint character PNG')) throw new Error('Character PNG adapter was modified');
    return normalized;
}
async function inspect(root) {
    const file = path.join(root, CHARACTER_PNG_FILE), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('Character PNG parser is not a regular file');
    const source = await fs.readFile(file, 'utf8'), normalized = stripCharacterPngPatch(source);
    if (normalized.split(ORIGINAL).length !== 2 || !supportsNativeCharacterPngParser(normalized) || !supportsNativeCharacterPngWriter(normalized)) throw new Error('Unsupported native character PNG parser');
    // A different adapter may append its own export after ours. Keep an
    // already validated capability in place instead of moving it on each install.
    const replacement = source.includes(EXPORT) ? source : source.includes(LEGACY_EXPORT)
        ? source.replace(LEGACY_EXPORT, EXPORT) : normalized.replace(ORIGINAL, PATCH) + EXPORT;
    return {file, stat, source, replacement};
}
async function inspectConsumers(root) {
    const file = path.join(root, CHARACTER_PNG_CONSUMER_FILE), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('Character PNG consumers are not a regular file');
    const source = await fs.readFile(file, 'utf8'), normalized = stripCharacterPngConsumers(source);
    // stripCharacterPngConsumers above validates every owned fragment. Reapply
    // only those fragments while preserving the position of an existing export.
    let replacement = source;
    for (const record of characterPngConsumerRecords) replacement = replacement.replace(record.replacement, record.original);
    for (const record of characterPngConsumerRecords) {
        if (normalized.split(record.original).length !== 2) throw new Error('Unsupported native character PNG consumer');
        replacement = replacement.replace(record.original, record.replacement);
    }
    if (!source.includes(CONSUMER_EXPORT)) replacement += CONSUMER_EXPORT;
    return {file, stat, source, replacement};
}
export async function installCharacterPngPatch(root) {
    try {
        const target = await inspect(root), consumer = await inspectConsumers(root);
        await atomicWrite(path.join(root, CHARACTER_PNG_RECORD), JSON.stringify({version: 2, file: CHARACTER_PNG_FILE, original: ORIGINAL, replacement: PATCH, export: EXPORT, consumer: {file: CHARACTER_PNG_CONSUMER_FILE, records: characterPngConsumerRecords, export: CONSUMER_EXPORT}}, null, 2));
        if (target.source !== target.replacement) await atomicWrite(target.file, target.replacement, target.stat.mode);
        if (consumer.source !== consumer.replacement) await atomicWrite(consumer.file, consumer.replacement, consumer.stat.mode);
        return {supported: true, reason: ''};
    } catch (error) { return {supported: false, ...patchFailure(error), reason: error.code || error.message}; }
}
export async function characterPngPatchStatus(root) {
    try {
        const target = await inspect(root), consumer = await inspectConsumers(root);
        const supported = target.source === target.replacement && consumer.source === consumer.replacement;
        return {supported, reason: supported ? '' : '角色 PNG 低分配读写与导出入口尚未完整安装'};
    } catch (error) { return {supported: false, reason: error.code || error.message}; }
}
export async function characterPngCapability(root, installed) {
    if (!installed.supported) return installed;
    const [parser, consumer] = await Promise.all(CHARACTER_PNG_FILES.map(file => import(pathToFileURL(path.join(root, file)).href)));
    return parser.tavernSprintCharacterPngVersion === 2 && consumer.tavernSprintCharacterPngConsumerVersion === 1 ? {supported: true, reason: ''}
        : {supported: false, requiresRestart: true, reason: '角色 PNG 读写及导出入口已准备；需要重启酒馆加载'};
}
export async function removeCharacterPngPatch(root) {
    for (const relative of [...CHARACTER_PNG_FILES].reverse()) {
        try {
            const file = path.join(root, relative), stat = await fs.lstat(file);
            if (!stat.isFile()) throw new Error('Character PNG source is not a regular file');
            const source = await fs.readFile(file, 'utf8');
            const normalized = relative === CHARACTER_PNG_FILE ? stripCharacterPngPatch(source) : stripCharacterPngConsumers(source);
            if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await fs.rm(path.join(root, CHARACTER_PNG_RECORD), {force: true});
}

/** Native is the default. Only the configured user's character directory opts in. */
export function createCharacterPngRegistry() {
    const users = new Map(), reader = createCharacterPngReader(nativeFs);
    const read = async (file, format) => {
        if (format !== undefined && format !== 'png') return undefined;
        file = path.resolve(file);
        const directory = path.dirname(file), entry = users.get(directory);
        if (!entry) return undefined;
        const [realDirectory, realFile] = await Promise.all([fs.realpath(directory), fs.realpath(file)]);
        if (path.dirname(realFile) !== realDirectory) throw Object.assign(new Error('Unsafe character path'), {code: 'UNSAFE_CHARACTER_PATH'});
        if (users.get(directory) !== entry) return undefined;
        return reader.parse(realFile, format);
    };
    read.forUser = user => {
        const directory = user?.directories?.characters;
        return directory && users.has(path.resolve(directory)) ? reader : undefined;
    };
    return {
        read,
        forUser: read.forUser,
        configure(user, enabled) {
            const directory = path.resolve(user.directories.characters);
            if (enabled) { if (!users.has(directory)) users.set(directory, {}); }
            else users.delete(directory);
        },
        attach() {
            if (globalThis[HOOK] === read) return;
            if (globalThis[HOOK] !== undefined) throw new Error('Another character PNG reader is active');
            globalThis[HOOK] = read;
        },
        dispose() { if (globalThis[HOOK] === read) delete globalThis[HOOK]; users.clear(); },
    };
}
