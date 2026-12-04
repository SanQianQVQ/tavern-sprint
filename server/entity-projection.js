import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const SAVE = `router.post('/save', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    writeFileAtomicSync(filename, JSON.stringify(request.body, null, 4), 'utf8');

    return response.sendStatus(200);
});`;
const DELETE = `router.post('/delete', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    if (fs.existsSync(filename)) {
        fs.unlinkSync(filename);
    }

    return response.sendStatus(200);
});`;
const loadedSources = new Map();

/** Resolve the same loaded sanitizer used by native save/delete; never copy it to the browser. */
export async function loadEntityProjectionAdapter(root) {
    const endpoint = path.join(root, 'src/endpoints/quick-replies.js');
    const files = [endpoint, path.join(root, 'package.json')];
    try {
        const source = await fs.readFile(endpoint, 'utf8');
        if (!source.includes("import sanitize from 'sanitize-filename';")
            || source.split(SAVE).length !== 2 || source.split(DELETE).length !== 2) {
            return { supported: false, reason: '快速回复原生保存或删除文件名规则未适配', files };
        }
        const hostRequire = createRequire(path.join(root, 'package.json'));
        const entry = hostRequire.resolve('sanitize-filename');
        const sanitize = hostRequire('sanitize-filename');
        if (typeof sanitize !== 'function') throw new Error('原生 sanitize-filename 未导出函数');
        const modules = new Map();
        function visit(module) {
            if (!module || modules.has(module.filename)) return;
            modules.set(module.filename, module);
            for (const child of module.children) visit(child);
        }
        visit(hostRequire.cache[entry]);
        const semantics = [SAVE, DELETE];
        for (const file of [...modules.keys()].sort()) {
            files.push(file);
            const content = await fs.readFile(file, 'utf8');
            if (loadedSources.has(file) && loadedSources.get(file) !== content) {
                return { supported: false, requiresRestart: true, reason: '文件名处理依赖已变更，需要重启酒馆以加载新的投影规则', files };
            }
            loadedSources.set(file, content);
            semantics.push(content);
        }
        // Semantic revision invalidates derived metadata, rather than asserting file integrity.
        const revision = 'qr-save-v1:' + createHash('sha256').update(JSON.stringify(semantics)).digest('hex');
        return { supported: true, reason: '', qrSaveId: name => sanitize(`${name}.json`), revision, files };
    } catch (cause) {
        return { supported: false, reason: cause.code || cause.message, files };
    }
}
