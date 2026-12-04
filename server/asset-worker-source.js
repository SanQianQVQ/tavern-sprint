import fs from 'node:fs/promises';
import vm from 'node:vm';
import { init, parse } from 'es-module-lexer';

const EXPORTS = ['rangeResponse', 'createAssetWorker'];

/** Serve a classic worker from the same implementation imported by Node tests. */
export function createAssetWorkerSource(file) {
    let cached;
    return async function read() {
        const stat = await fs.stat(file, { bigint: true });
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (cached?.stamp === stamp) return cached.body;
        const source = await fs.readFile(file, 'utf8');
        await init;
        const [imports, exports] = parse(source);
        if (imports.length || exports.length !== EXPORTS.length || !EXPORTS.every(name => exports.some(entry => entry.n === name))) {
            throw new Error('资源缓存 Worker 必须保持无模块依赖的独立脚本，请同步更新服务端插件');
        }
        let body = source;
        for (const name of EXPORTS) {
            const declaration = `export function ${name}(`;
            if (body.split(declaration).length !== 2) throw new Error('资源缓存 Worker 独立脚本导出结构不兼容');
            body = body.replace(declaration, `function ${name}(`);
        }
        body = "'use strict';\n" + body;
        // Parsing, not executing: a future module-only construct must fail here,
        // rather than ship an invalid classic worker to every browser.
        new vm.Script(body, { filename: 'tavern-sprint-asset-worker.js' });
        cached = { stamp, body };
        return body;
    };
}
