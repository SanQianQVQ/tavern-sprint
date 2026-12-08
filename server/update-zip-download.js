// Network and ZIP reader are needed only during explicit staging.
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import semver from 'semver';
import { updateError, ZIP_MANIFEST } from './update-common.js';
import { MAX_MANIFEST_BYTES, parseZipManifest, portableZipPath, zipManifestFiles } from './update-zip-identity.js';

const invalidArchive = () => updateError('官方 ZIP 的目录结构与安装清单不符');
const invalidDigest = () => updateError('下载内容的大小或 SHA-256 摘要与官方 ZIP 不符');
const allowedAssetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

async function download(asset, target, { fetchImpl = globalThis.fetch, signal }) {
    let response = await fetchImpl(asset.url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        const redirect = location && URL.canParse(location) ? new URL(location) : null;
        if (redirect?.protocol !== 'https:' || !allowedAssetHosts.has(redirect.hostname)
            || redirect.port || redirect.username || redirect.password) throw updateError('官方 ZIP 的下载地址无效');
        response = await fetchImpl(redirect, { redirect: 'error', signal });
    }
    if (response.status !== 200 || !response.body) throw updateError(`无法下载官方 ZIP (HTTP ${response.status})`, 502);
    const hash = createHash('sha256');
    let size = 0;
    const check = new Transform({
        transform(bytes, _encoding, next) {
            size += bytes.length;
            if (size > asset.size) return next(invalidDigest());
            hash.update(bytes);
            next(null, bytes);
        },
    });
    await pipeline(Readable.fromWeb(response.body), check, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
    if (size !== asset.size || `sha256:${hash.digest('hex')}` !== asset.digest) throw invalidDigest();
}

function requireZipCompatibility(manifest, runtime) {
    if (manifest.host.sillyTavern !== runtime.hostVersion || !semver.satisfies(runtime.node, manifest.host.node)) {
        throw updateError('官方 ZIP 不支持当前 SillyTavern 或 Node.js 版本');
    }
    if (manifest.component === 'backend' && !manifest.platforms.some(({ platform, arch, nodeModuleAbis }) =>
        platform === runtime.platform && arch === runtime.arch
        && (['linux', 'android'].includes(platform) ? nodeModuleAbis === undefined : nodeModuleAbis?.includes(runtime.abi)))) {
        throw updateError('官方服务器 ZIP 不支持当前平台、架构或 Node ABI');
    }
}

export async function prepareZipAsset(directory, asset, expected, { fetchImpl, signal, destination, runtime }) {
    const temporary = path.join(directory, `zip-${randomUUID()}.tmp`);
    try {
        await download(asset, temporary, { fetchImpl, signal });
        const zip = await yauzl.openPromise(temporary, { autoClose: false, strictFileNames: true });
        try {
            const entries = new Map(), directories = new Set();
            const prefix = 'tavern-sprint/';
            for await (const entry of zip.eachEntry()) {
                signal?.throwIfAborted();
                if (!entry.fileName.startsWith(prefix)) throw invalidArchive();
                const isDirectory = entry.fileName.endsWith('/');
                const name = entry.fileName.slice(prefix.length).replace(/\/$/, '');
                const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
                if (mode !== 0 && mode !== (isDirectory ? 0o040000 : 0o100000)) {
                    throw updateError('官方 ZIP 只允许普通文件和目录，不能包含符号链接或其他类型');
                }
                if ((isDirectory && entry.uncompressedSize !== 0) || (!isDirectory && (entry.externalFileAttributes & 0x10))
                    || (name && !portableZipPath(name)) || (!name && entry.fileName !== prefix)
                    || entries.has(name) || directories.has(name) || !entry.canDecodeFileData()) throw invalidArchive();
                if (isDirectory) directories.add(name);
                else entries.set(name, entry);
            }
            const marker = entries.get(ZIP_MANIFEST);
            if (!marker || marker.uncompressedSize > MAX_MANIFEST_BYTES) throw invalidArchive();
            const buffers = [];
            await pipeline(await zip.openReadStreamPromise(marker), new Writable({
                write(bytes, _encoding, complete) { buffers.push(bytes); complete(); },
            }), { signal });
            const bytes = Buffer.concat(buffers);
            const manifest = parseZipManifest(bytes, expected);
            if (destination) requireZipCompatibility(manifest, runtime);
            const expectedDirectories = zipManifestFiles(manifest);
            if ([...directories].some(name => name && !expectedDirectories.has(name)) || entries.size !== Object.keys(manifest.files).length + 1) {
                throw invalidArchive();
            }
            for (const [name, identity] of Object.entries(manifest.files)) {
                if (entries.get(name)?.uncompressedSize !== identity.size) throw invalidArchive();
            }
            if (destination) {
                await fs.mkdir(destination, { mode: 0o700 });
                for (const [name, identity] of Object.entries(manifest.files)) {
                    const file = path.join(destination, name);
                    await fs.mkdir(path.dirname(file), { recursive: true });
                    const hash = createHash('sha256');
                    const check = new Transform({
                        transform(chunk, _encoding, next) { hash.update(chunk); next(null, chunk); },
                    });
                    await pipeline(await zip.openReadStreamPromise(entries.get(name)), check,
                        createWriteStream(file, { flags: 'wx', mode: identity.executable ? 0o755 : 0o644 }), { signal });
                    if (hash.digest('hex') !== identity.sha256) throw invalidArchive();
                }
                await fs.writeFile(path.join(destination, ZIP_MANIFEST), bytes, { flag: 'wx' });
            }
            return createHash('sha256').update(bytes).digest('hex');
        } finally {
            zip.close();
        }
    } finally {
        await fs.rm(temporary, { force: true });
    }
}
