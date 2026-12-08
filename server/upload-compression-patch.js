import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';
import { createUploadCompressionHandler } from './upload-compression.js';

export const UPLOAD_COMPRESSION_PATCH_FILES = ['src/server-main.js'];

const userContext = 'app.use(setUserDataMiddleware);';
const csrfProtection = 'app.use(csrfSyncProtection.csrfSynchronisedProtection);';
const authentication = 'app.use(requireLoginMiddleware);';
const marker = 'TavernSprint upload compression';
function bodyParserProfile(limit) {
    const json = `bodyParser.json({ limit: '${limit}' })`;
    const parser = `app.use(${json});`;
    const form = `app.use(bodyParser.urlencoded({ extended: true, limit: '${limit}' }));`;
    return {
        parser,
        form,
        anchors: [
            "import { serverDirectory } from './server-directory.js';",
            'const app = express();',
            parser,
            form,
            userContext,
            `    ${csrfProtection}`,
            authentication,
            'setupPrivateEndpoints(app);',
        ],
        early: `// ${marker} parser begin
const tavernSprintUploadCompression = { version: 1, root: serverDirectory, json: ${json}, handle: null };
globalThis.__tavernSprintUploadCompression = tavernSprintUploadCompression;
app.use((req, res, next) => {
    if (tavernSprintUploadCompression.handle?.defer(req)) return next();
    return tavernSprintUploadCompression.json(req, res, next);
});
// ${marker} parser end`,
    };
}
const stock = bodyParserProfile('500mb');
const raised = bodyParserProfile('1024mb');

const late = `${authentication}
// ${marker} authenticated decoder begin
app.use((req, res, next) => {
    const handle = tavernSprintUploadCompression.handle;
    return handle ? handle.decode(req, res, next) : next();
});
// ${marker} authenticated decoder end`;

function orderedAnchors(lines, anchors) {
    let preceding = -1;
    return anchors.every(anchor => {
        const offset = lines.indexOf(anchor);
        if (offset <= preceding || lines.lastIndexOf(anchor) !== offset) return false;
        preceding = offset;
        return true;
    });
}

function hasOnlyNativeParserBindings(node, allowed) {
    if (!node || typeof node !== 'object') return true;
    if (node.type === 'Identifier' && node.name === 'bodyParser') return allowed.has(node);
    return Object.values(node).every(child => hasOnlyNativeParserBindings(child, allowed));
}

async function raisedParserLayout(source, lines) {
    if (!orderedAnchors(lines, raised.anchors)) return null;
    // Only the opt-in 1024mb shape needs syntax verification. Read, never execute, the host module.
    const { parse } = await import('acorn');
    let program;
    try {
        program = parse(source, { sourceType: 'module', ecmaVersion: 'latest' });
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
    const text = node => source.slice(node.start, node.end);
    const topLevel = new Map(program.body.map(node => [text(node), node]));
    if (!raised.anchors.every(anchor => anchor === `    ${csrfProtection}` || topLevel.has(anchor))) return null;

    const login = topLevel.get(authentication);
    const csrf = program.body.filter(node => node.type === 'IfStatement' && text(node.test) === '!cliArgs.disableCsrf');
    if (csrf.length !== 1 || csrf[0].start < topLevel.get(userContext).end || csrf[0].end > login.start
        || csrf[0].consequent.type !== 'BlockStatement' || !csrf[0].consequent.body.some(node => text(node) === csrfProtection)) return null;

    const parserImport = topLevel.get("import bodyParser from 'body-parser';");
    if (!parserImport) return null;
    const json = topLevel.get(raised.parser);
    const form = topLevel.get(raised.form);
    const parserBinding = statement => statement.expression.arguments[0].callee.object;
    const allowed = new Set([parserImport.specifiers[0].local, parserBinding(json), parserBinding(form)]);
    return hasOnlyNativeParserBindings(program, allowed) ? { topLevel, form, login } : null;
}

async function compatibleProfile(source, newline) {
    const lines = source.split(newline);
    if (orderedAnchors(lines, stock.anchors)) return stock;
    return await raisedParserLayout(source, lines) ? raised : null;
}

function normalizeUploadPatch(source, newline) {
    if (!source.includes(marker) && !source.includes('tavernSprintUploadCompression')) return source;
    const installed = [stock, raised].find(profile => source.split(profile.early.replaceAll('\n', newline)).length === 2);
    const installedLate = late.replaceAll('\n', newline);
    if (!installed || source.split(installedLate).length !== 2) {
        throw new Error('上传解码适配已被修改，请检查安装源码');
    }
    const normalized = source.replace(installed.early.replaceAll('\n', newline), installed.parser).replace(installedLate, authentication);
    if (normalized.includes(marker) || normalized.includes('tavernSprintUploadCompression')) {
        throw new Error('上传解码适配已被修改，请检查安装源码');
    }
    return normalized;
}

/** The additional CDN entry requires the same verified pair before its public mount. */
export async function raisedUploadParsersBefore(source, precedingMount, mount) {
    if (!source.includes(raised.form)) return false;
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const normalized = normalizeUploadPatch(source, newline);
    const layout = await raisedParserLayout(normalized, normalized.split(newline));
    if (!layout) return false;
    const css = layout.topLevel.get(precedingMount), publicFile = layout.topLevel.get(mount);
    return Boolean(css && publicFile && css.start > layout.form.end && publicFile.start > css.end && publicFile.end < layout.login.start);
}

async function read(root) {
    const file = path.join(root, UPLOAD_COMPRESSION_PATCH_FILES[0]);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('上传解码入口不是普通文件');
    const source = await fs.readFile(file, 'utf8');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    return { file, stat, source, normalized: normalizeUploadPatch(source, newline), newline };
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
        if (source === normalized || !await compatibleProfile(normalized, newline)) return unavailable('上传解码入口尚未安装或结构不兼容');
        return await status(root, globals);
    } catch (error) {
        return unavailable(`无法检查上传解码入口 (${error.code || error.message})`);
    }
}

export async function installUploadCompressionPatch(root, { globals = globalThis } = {}) {
    try {
        const { file, stat, source, normalized, newline } = await read(root);
        const profile = await compatibleProfile(normalized, newline);
        if (!profile) return unavailable('原生 JSON、身份验证或写入路由入口结构不兼容');
        if (source === normalized) {
            const replacements = new Map([[profile.parser, profile.early], [authentication, late]]);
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
