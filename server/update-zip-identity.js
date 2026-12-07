// Also copied into the standalone runner. Never load a plugin dependency here.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { updateError, ZIP_DIGEST, ZIP_MANIFEST } from './update-common.js';
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const COMMIT = /^[a-f0-9]{40}$/;
const INVALID_COMPONENT = /^(?:\.{1,2}|\.git|(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\..*)?)$/i;
const invalidManifest = () => updateError('ZIP 安装清单无效或与官方发布不符');
const fileChanged = () => updateError('ZIP 文件与官方安装清单不符；请备份本地修改后重新安装或暂存');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const validObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function portableZipPath(value) {
    return value.split('/').every(part => part && !INVALID_COMPONENT.test(part)
        && !/[\\<>:"|?*\x00-\x1f\x7f]|[. ]$/.test(part));
}

async function stat(file) {
    try { return await fs.lstat(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function zipManifestExists(root) {
    return (await stat(path.join(root, ZIP_MANIFEST)))?.isFile() === true;
}

export function parseZipManifest(bytes, {
    component, version, commit, pairProtocol, dataEpoch, sha256,
}) {
    if (bytes.length > MAX_MANIFEST_BYTES || (sha256 && digest(bytes) !== sha256)) throw invalidManifest();
    let manifest;
    try { manifest = JSON.parse(bytes.toString('utf8')); }
    catch { throw invalidManifest(); }
    if (manifest?.schemaVersion !== 1 || manifest.component !== component
        || typeof manifest.version !== 'string' || manifest.tag !== `v${manifest.version}`
        || !COMMIT.test(manifest.commit) || manifest.pairProtocol !== pairProtocol || manifest.dataEpoch !== dataEpoch
        || (version !== undefined && manifest.version !== version) || (commit !== undefined && manifest.commit !== commit)
        || typeof manifest.host?.node !== 'string' || !manifest.host.node
        || typeof manifest.host.sillyTavern !== 'string' || !manifest.host.sillyTavern
        || !validObject(manifest.files) || Object.keys(manifest.files).length === 0
        || (component === 'frontend' ? Object.hasOwn(manifest, 'platforms')
            : !Array.isArray(manifest.platforms) || !manifest.platforms.length || manifest.platforms.some(entry =>
                typeof entry?.platform !== 'string' || typeof entry.arch !== 'string'
                || (entry.nodeModuleAbis !== undefined && (!Array.isArray(entry.nodeModuleAbis) || !entry.nodeModuleAbis.length
                    || entry.nodeModuleAbis.some(abi => !Number.isSafeInteger(abi) || abi <= 0)))))) {
        throw invalidManifest();
    }
    return manifest;
}

// Matching exact spellings also detects archive collisions on case-insensitive
// and Unicode-normalizing filesystems, including collisions between directories.
export function zipManifestFiles(manifest) {
    const paths = new Map([[ZIP_MANIFEST.toLowerCase(), ZIP_MANIFEST]]);
    const directories = new Set();
    for (const [file, identity] of Object.entries(manifest.files)) {
        if (!portableZipPath(file) || file.toLowerCase() === ZIP_MANIFEST || !ZIP_DIGEST.test(identity?.sha256)
            || !Number.isSafeInteger(identity.size) || identity.size < 0 || typeof identity.executable !== 'boolean') {
            throw invalidManifest();
        }
        let entry = file;
        for (;;) {
            const folded = entry.normalize('NFC').toLowerCase();
            if (paths.has(folded) && paths.get(folded) !== entry) throw invalidManifest();
            paths.set(folded, entry);
            const separator = entry.lastIndexOf('/');
            if (separator < 0) break;
            entry = entry.slice(0, separator);
            if (Object.hasOwn(manifest.files, entry)) throw invalidManifest();
            directories.add(entry);
        }
    }
    return directories;
}

export async function readZipManifest(root, expected) {
    if (!(await stat(root))?.isDirectory()) throw fileChanged();
    const file = path.join(root, ZIP_MANIFEST);
    const entry = await stat(file);
    if (!entry?.isFile() || entry.nlink !== 1 || entry.size > MAX_MANIFEST_BYTES) throw invalidManifest();
    return parseZipManifest(await fs.readFile(file), expected);
}

export async function validateZipTree(root, expected, { signal } = {}) {
    const manifest = await readZipManifest(root, expected);
    const directories = zipManifestFiles(manifest);
    const files = new Set(Object.keys(manifest.files));
    async function inspect(directory, prefix) {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            signal?.throwIfAborted();
            const relative = prefix + entry.name;
            if (relative === ZIP_MANIFEST) continue;
            const file = path.join(directory, entry.name);
            if (entry.isDirectory() && directories.has(relative)) {
                await inspect(file, relative + '/');
                continue;
            }
            if (!entry.isFile() || !files.delete(relative)) throw fileChanged();
            const expectedFile = manifest.files[relative];
            const actual = await fs.lstat(file);
            if (!actual.isFile() || actual.nlink !== 1 || actual.size !== expectedFile.size
                || (process.platform !== 'win32' && Boolean(actual.mode & 0o111) !== expectedFile.executable)) throw fileChanged();
            const handle = await fs.open(file, 'r');
            try {
                const hash = createHash('sha256');
                for await (const bytes of handle.createReadStream({ autoClose: false, signal })) hash.update(bytes);
                if (hash.digest('hex') !== expectedFile.sha256) throw fileChanged();
            } finally {
                await handle.close();
            }
        }
    }
    await inspect(root, '');
    if (files.size) throw fileChanged();
    return manifest;
}

export async function zipRuntime(root) {
    const host = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    return {
        hostVersion: host.version, node: process.versions.node,
        platform: process.platform, arch: process.arch, abi: Number(process.versions.modules),
    };
}

export function sameZipRuntime(current, expected) {
    return Object.keys(current).every(key => current[key] === expected?.[key]);
}
