import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, incompatibleCapability, patchFailure } from './patch.js';
import { verifiedSourceFiles } from './graph.js';

export const CHARACTER_WORKER_FILES = ['src/endpoints/characters.js'];
export const CHARACTER_WORKER_RECORD = '.tavern-sprint-character-worker-patch.json';
const HOOK = Symbol.for('tavern-sprint.character-worker');
const MARKER = 'TavernSprint foreground character worker';
const EXPORT = `\n// ${MARKER} capability\nexport const tavernSprintCharacterWorkerVersion = 1;\n`;
const INCOMPATIBLE = 'Native single-character route is not supported';
const ORIGINAL = `router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);
        const item = request.body.avatar_url;
        const filePath = path.join(request.user.directories.characters, item);

        if (!fs.existsSync(filePath)) {
            return response.sendStatus(404);
        }

        const data = await processCharacter(item, request.user.directories, { shallow: false });

        return response.send(data);
    } catch (err) {
        console.error(err);
        response.sendStatus(500);
    }
});`;
const REPLACEMENT = ORIGINAL.replace('        const data = await processCharacter', `        // ${MARKER} begin
        if (await globalThis[Symbol.for('tavern-sprint.character-worker')]?.(request, response)) return;
        // ${MARKER} end
        const data = await processCharacter`);
export function stripCharacterWorkerPatch(source) {
    if (!source.includes(MARKER)) return source;
    if (source.split(REPLACEMENT).length !== 2 || source.split(EXPORT).length !== 2) throw new Error('Character worker adapter changed; inspect before removal');
    const normalized = source.replace(REPLACEMENT, ORIGINAL).replace(EXPORT, '');
    if (normalized.includes(MARKER)) throw new Error('Character worker adapter changed; inspect before removal');
    return normalized;
}
async function inspect(root) {
    const file = path.join(root, CHARACTER_WORKER_FILES[0]), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('Character worker consumer is not a regular file');
    const source = await fs.readFile(file, 'utf8'), normalized = stripCharacterWorkerPatch(source);
    if (normalized.split(ORIGINAL).length !== 2) return {source, replacement:null};
    // stripCharacterWorkerPatch already checked the exact hook and single
    // capability export. Other adapters may append after it; do not reorder them.
    return { file, stat, source, replacement: source.includes(EXPORT) ? source : normalized.replace(ORIGINAL, REPLACEMENT) + EXPORT };
}
export async function installCharacterWorkerPatch(root) {
    try {
        const target = await inspect(root);
        if (target.replacement===null) return {supported:false,failureKind:'incompatible',reason:INCOMPATIBLE};
        await atomicWrite(path.join(root, CHARACTER_WORKER_RECORD), JSON.stringify({ version: 1, file: CHARACTER_WORKER_FILES[0], original: ORIGINAL, replacement: REPLACEMENT, export: EXPORT }, null, 2));
        if (target.source !== target.replacement) await atomicWrite(target.file, target.replacement, target.stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}
export async function characterWorkerPatchStatus(root) {
    try {
        const target = await inspect(root), supported = target.source === target.replacement;
        if (target.replacement===null) return target.source.trim() && await verifiedSourceFiles(root,...CHARACTER_WORKER_FILES)
            ? incompatibleCapability(INCOMPATIBLE) : {supported:false,reason:INCOMPATIBLE};
        return { supported, reason: supported ? '' : '完整角色工作线程入口尚未安装' };
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}
export function characterWorkerCapability(installed, charactersModule) {
    if (!installed.supported) return installed;
    return charactersModule?.tavernSprintCharacterWorkerVersion === 1 ? { supported: true, reason: '' }
        : { supported: false, requiresRestart: true, reason: '完整角色工作线程入口已准备；需要重启酒馆加载' };
}
export async function removeCharacterWorkerPatch(root) {
    try {
        const file = path.join(root, CHARACTER_WORKER_FILES[0]), stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error('Character worker consumer is not a regular file');
        const source = await fs.readFile(file, 'utf8'), normalized = stripCharacterWorkerPatch(source);
        if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rm(path.join(root, CHARACTER_WORKER_RECORD), { force: true });
}

/** Auth and avatar validation remain in the native router; only explicitly opted-in users enter here. */
export function createCharacterReadRegistry({ readCharacter }) {
    const users = new Map();
    const read = async (request, response) => {
        const root = request.user?.directories?.root;
        const entry = root && users.get(path.resolve(root));
        if (!entry) return false;
        const controller = new AbortController();
        const abort = () => { if (!response.writableEnded) controller.abort(); };
        request.once?.('aborted', abort);response.once('close', abort);
        try {
            if (request.aborted || response.destroyed) controller.abort();
            const result = await readCharacter(request.user, request.body.avatar_url, { signal: controller.signal });
            if (controller.signal.aborted || response.destroyed) return true;
            if (users.get(path.resolve(root)) !== entry) return false;
            response.type('application/json').send(Buffer.from(result.serialized.buffer, result.serialized.byteOffset, result.serialized.byteLength));
            return true;
        } catch (error) {
            if (controller.signal.aborted || response.destroyed) return true;
            // processCharacter owns the native invalid-card payload and logging.
            // A malformed PNG/JSON returns there; worker/queue failures do not.
            if (error.nativeProjection === true) return false;
            throw error;
        } finally { request.off?.('aborted', abort);response.off('close', abort); }
    };
    return {
        read,
        configure(user, enabled) {
            if (!user.directories?.root) return;
            const root = path.resolve(user.directories.root);
            if (enabled) { if (!users.has(root)) users.set(root, {}); } else users.delete(root);
        },
        attach() {
            if (globalThis[HOOK] === read) return;
            if (globalThis[HOOK] !== undefined) throw new Error('Another character worker is active');
            globalThis[HOOK] = read;
        },
        dispose() { if (globalThis[HOOK] === read) delete globalThis[HOOK];users.clear(); },
    };
}
