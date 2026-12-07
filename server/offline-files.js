import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

function invalid(file) {
    return new Error('ZIP 安装文件与清单不符：' + JSON.stringify(file));
}

export function isOfflineMemberPath(relative) {
    return relative.split('/').every(part =>
        /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/.test(part) && !part.endsWith('.') &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

export async function verifyFileTree(root, files, manifestName) {
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw invalid('files');
    const expected = new Map(Object.entries(files));
    const directories = new Set(['']);
    for (const [relative, info] of expected) {
        const parts = relative.split('/');
        if (relative === manifestName || !isOfflineMemberPath(relative) ||
            !Number.isSafeInteger(info?.size) || info.size < 0 ||
            typeof info.executable !== 'boolean' || typeof info.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(info.sha256)) {
            throw invalid(relative);
        }
        for (let count = 1; count < parts.length; count++) directories.add(parts.slice(0, count).join('/'));
    }
    if (manifestName) expected.set(manifestName, null);

    async function walk(directory, prefix) {
        if (!(await fs.lstat(directory)).isDirectory() || expected.has(prefix)) throw invalid(prefix || '.');
        for (const name of await fs.readdir(directory)) {
            const relative = prefix ? prefix + '/' + name : name;
            const file = path.join(directory, name);
            if (directories.has(relative)) {
                await walk(file, relative);
                continue;
            }
            if (!expected.has(relative)) throw invalid(relative);
            const info = expected.get(relative);
            const stat = await fs.lstat(file);
            if (!stat.isFile() || (info && (stat.size !== info.size ||
                (process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== info.executable) ||
                createHash('sha256').update(await fs.readFile(file)).digest('hex') !== info.sha256))) {
                throw invalid(relative);
            }
            expected.delete(relative);
        }
    }

    await walk(root, '');
    if (expected.size) throw invalid(expected.keys().next().value);
}

export function verifyInstalledFiles(root, manifest) {
    return verifyFileTree(root, manifest?.files, 'install-manifest.json');
}
