import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';
import { createUploadCompressionHandler } from './upload-compression.js';

export const UPLOAD_COMPRESSION_PATCH_FILES = ['src/server-main.js'];

const parser = "app.use(bodyParser.json({ limit: '500mb' }));";
const authentication = 'app.use(requireLoginMiddleware);';
const marker = 'TavernSprint upload compression';
const early = `// ${marker} parser begin
const tavernSprintUploadCompression = { version: 1, root: serverDirectory, json: bodyParser.json({ limit: '500mb' }), handle: null };
globalThis.__tavernSprintUploadCompression = tavernSprintUploadCompression;
app.use((req, res, next) => {
    if (tavernSprintUploadCompression.handle?.defer(req)) return next();
    return tavernSprintUploadCompression.json(req, res, next);
});
// ${marker} parser end`;
const late = `${authentication}
// ${marker} authenticated decoder begin
app.use((req, res, next) => {
    const handle = tavernSprintUploadCompression.handle;
    return handle ? handle.decode(req, res, next) : next();
});
// ${marker} authenticated decoder end`;

const anchors = [
    "import { serverDirectory } from './server-directory.js';",
    'const app = express();',
    parser,
    "app.use(bodyParser.urlencoded({ extended: true, limit: '500mb' }));",
    'app.use(setUserDataMiddleware);',
    '    app.use(csrfSyncProtection.csrfSynchronisedProtection);',
    authentication,
    'setupPrivateEndpoints(app);',
];

function compatible(source, newline) {
    const lines = source.split(newline);
    let preceding = -1;
    return anchors.every(anchor => {
        const offset = lines.indexOf(anchor);
        if (offset <= preceding || lines.lastIndexOf(anchor) !== offset) return false;
        preceding = offset;
        return true;
    });
}

async function read(root) {
    const file = path.join(root, UPLOAD_COMPRESSION_PATCH_FILES[0]);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('上传解码入口不是普通文件');
    const source = await fs.readFile(file, 'utf8');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    let normalized = source;
    if (source.includes(marker) || source.includes('tavernSprintUploadCompression')) {
        const installedEarly = early.replaceAll('\n', newline);
        const installedLate = late.replaceAll('\n', newline);
        if (source.split(installedEarly).length !== 2 || source.split(installedLate).length !== 2) {
            throw new Error('上传解码适配已被修改，请检查安装源码');
        }
        normalized = source.replace(installedEarly, parser).replace(installedLate, authentication);
        if (normalized.includes(marker) || normalized.includes('tavernSprintUploadCompression')) {
            throw new Error('上传解码适配已被修改，请检查安装源码');
        }
    }
    return { file, stat, source, normalized, newline };
}

function unavailable(reason, requiresRestart = false) {
    return { supported: false, requiresRestart, encodings: ['gzip'], reason };
}

async function loadedSlot(root, globals) {
    const slot = globals.__tavernSprintUploadCompression;
    if (slot?.version !== 1 || typeof slot.root !== 'string' || typeof slot.json !== 'function') return null;
    const activeRoot = await fs.realpath(slot.root).catch(() => null);
    return activeRoot && activeRoot === await fs.realpath(root) ? slot : null;
}

async function status(root, globals) {
    const slot = await loadedSlot(root, globals);
    if (!slot?.handle) return unavailable('上传解码入口已安装；首次启用需要重启酒馆服务器', true);
    return { supported: true, requiresRestart: false, encodings: [...slot.handle.encodings], reason: '' };
}

export async function uploadCompressionStatus(root, { globals = globalThis } = {}) {
    try {
        const { source, normalized, newline } = await read(root);
        if (source === normalized || !compatible(normalized, newline)) return unavailable('上传解码入口尚未安装或结构不兼容');
        return await status(root, globals);
    } catch (error) {
        return unavailable(`无法检查上传解码入口 (${error.code || error.message})`);
    }
}

export async function installUploadCompressionPatch(root, { globals = globalThis } = {}) {
    try {
        const { file, stat, source, normalized, newline } = await read(root);
        if (!compatible(normalized, newline)) return unavailable('原生 JSON、身份验证或写入路由入口结构不兼容');
        if (source === normalized) {
            const replacements = new Map([[parser, early], [authentication, late]]);
            const installed = normalized.split(newline)
                .map(line => replacements.get(line)?.replaceAll('\n', newline) ?? line).join(newline);
            await atomicWrite(file, installed, stat.mode);
        }
        const slot = await loadedSlot(root, globals);
        if (!slot) return unavailable('上传解码入口已安装；首次启用需要重启酒馆服务器', true);
        slot.handle ??= createUploadCompressionHandler(slot.json);
        return { supported: true, requiresRestart: false, encodings: [...slot.handle.encodings], reason: '' };
    } catch (error) {
        return { ...unavailable(`无法安装上传解码入口 (${error.code || error.message})`), ...patchFailure(error) };
    }
}

export async function removeUploadCompressionPatch(root) {
    try {
        const { file, stat, source, normalized } = await read(root);
        if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}
