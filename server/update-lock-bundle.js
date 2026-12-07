import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './update-common.js';
import { lockInstallManifest, packagedFlock, usesSystemFlock } from './update-lock.js';
import { verifyFileTree } from './offline-files.js';

const nativeEntry = 'node_modules/fs-ext-extra-prebuilt/dist/fs-ext.js';

// Native libraries must not live inside a runner that can be renamed/replaced
// while they are loaded (notably Windows). Keep immutable dependency bundles;
// old runners and recovery snapshots continue to refer to their own bundle.
export async function prepareLockDependencies(directory) {
    const manifest = lockInstallManifest();
    if (usesSystemFlock) {
        if (!manifest) return null;
        const files = {[packagedFlock]:manifest.files[packagedFlock]};
        const identity = files[packagedFlock]?.sha256;
        if (!identity) throw new Error('服务器 ZIP 的安装清单缺少 flock 制品');
        return prepareBundle(directory, packagedFlock, {helper:identity}, files, async target => {
            await fs.copyFile(fileURLToPath(new URL('../' + packagedFlock, import.meta.url)), target);
            await fs.chmod(target, 0o755);
        });
    }
    const packages = new Map();
    async function visit(name, from) {
        const require = createRequire(from);
        let source = path.dirname(require.resolve(name));
        let pkg;
        for (;;) {
            pkg = await readJson(path.join(source, 'package.json'), null);
            if (pkg?.name === name) break;
            const parent = path.dirname(source);
            if (parent === source) throw new Error(`无法定位更新锁依赖：${name}`);
            source = parent;
        }
        const existing = packages.get(name);
        if (existing) {
            if (existing.version !== pkg.version) throw new Error(`更新锁依赖版本冲突：${name}`);
            return;
        }
        packages.set(name, {source, version:pkg.version});
        for (const dependency of Object.keys(pkg.dependencies || {})) await visit(dependency, path.join(source, 'package.json'));
    }
    await visit('fs-ext-extra-prebuilt', import.meta.url);
    const versions = Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, pkg]) => [name, pkg.version]));
    const packagePaths = [...packages.keys()].map(name => 'node_modules/' + name + '/');
    const files = manifest && Object.fromEntries(Object.entries(manifest.files)
        .filter(([file]) => packagePaths.some(prefix => file.startsWith(prefix)))
        .sort(([a], [b]) => a.localeCompare(b)));
    if (files && !files[nativeEntry]) throw new Error('服务器 ZIP 的安装清单缺少原生锁制品');
    const identity = files ? {versions, assets:Object.fromEntries(Object.entries(files).map(([file, info]) => [file, info.sha256]))} : {versions};
    return prepareBundle(directory, nativeEntry, identity, files, async (_entry, bundle) => {
        for (const [name, pkg] of packages) {
            await fs.cp(pkg.source, path.join(bundle, 'node_modules', name), {recursive:true, dereference:true});
        }
    });
}

async function prepareBundle(directory, entry, identity, files, populate) {
    const recordFile = path.join(directory, 'lock-dependencies.json');
    const previous = await readJson(recordFile, null).catch(error => {
        if (files && error instanceof SyntaxError) return null;
        throw error;
    });
    if (previous && /^lock-deps-[\w-]+$/.test(previous.directory)) {
        const {directory:bundle, ...previousIdentity} = previous;
        if (JSON.stringify(previousIdentity) === JSON.stringify(identity)) {
            if (!files) {
                await fs.access(path.join(directory, bundle, entry));
                return '../../' + bundle + '/' + entry;
            }
            const verified = await verifyFileTree(path.join(directory, bundle), files).then(() => true, () => false);
            if (verified) return '../../' + bundle + '/' + entry;
        }
    }
    const bundle = `lock-deps-${randomUUID()}`;
    const target = path.join(directory, bundle);
    try {
        await fs.mkdir(path.dirname(path.join(target, entry)), {recursive:true});
        await populate(path.join(target, entry), target);
        if (files) await verifyFileTree(target, files);
        await writeJson(recordFile, {directory:bundle, ...identity});
    } catch (error) {
        await fs.rm(path.join(directory, bundle), {recursive:true, force:true});
        throw error;
    }
    return '../../' + bundle + '/' + entry;
}
