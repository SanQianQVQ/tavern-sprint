import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson } from './update-common.js';

// Native libraries must not live inside a runner that can be renamed/replaced
// while they are loaded (notably Windows). Keep immutable dependency bundles;
// old runners and recovery snapshots continue to refer to their own bundle.
export async function prepareLockDependencies(directory) {
    // Linux uses the system flock command, including musl installations where
    // the optional native package has no usable prebuild.
    if (process.platform === 'linux') return null;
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
    const recordFile = path.join(directory, 'lock-dependencies.json');
    const previous = await readJson(recordFile, null);
    if (previous && /^lock-deps-[\w-]+$/.test(previous.directory) && JSON.stringify(previous.versions) === JSON.stringify(versions)) {
        await fs.access(path.join(directory, previous.directory, 'node_modules/fs-ext-extra-prebuilt/dist/fs-ext.js'));
        return previous.directory;
    }
    const bundle = `lock-deps-${randomUUID()}`;
    const target = path.join(directory, bundle, 'node_modules');
    await fs.mkdir(target, {recursive:true});
    try {
        for (const [name, pkg] of packages) await fs.cp(pkg.source, path.join(target, name), {recursive:true, dereference:true});
        await writeJson(recordFile, {directory:bundle, versions});
    } catch (error) {
        await fs.rm(path.join(directory, bundle), {recursive:true, force:true});
        throw error;
    }
    return bundle;
}
