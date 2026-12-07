import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { verifyInstalledFiles } from '../server/offline-install.js';
import { productionDependencyFiles } from '../tools/offline-package-dependencies.mjs';

const exec = promisify(execFile);
const repository = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t, platforms, files={}) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-offline-lock-'));
    t.after(() => fs.rm(temporary, {recursive:true, force:true}));
    const host = path.join(temporary, 'host'), staged = path.join(temporary, 'candidate');
    await fs.mkdir(host);
    await fs.mkdir(staged);
    for (const entry of ['package.json', 'server', 'shared', 'tools']) {
        await fs.cp(path.join(repository, entry), path.join(staged, entry), {recursive:true});
    }
    await fs.writeFile(path.join(staged, 'install-manifest.json'), JSON.stringify({
        schemaVersion:1, component:'backend', version:'0.1.31', tag:'v0.1.31',
        commit:'6d81b3e', pairProtocol:1, dataEpoch:1, platforms, files,
    }));
    const cli = (tool, ...args) => exec(process.execPath, [path.join(staged, 'tools', tool), host, ...args]);
    const refreshManifest = async () => {
        async function walk(dir, prefix = '') {
            for (const name of await fs.readdir(dir)) {
                const relative = prefix + name;
                if (relative === 'install-manifest.json') continue;
                const fullPath = path.join(dir, name), stat = await fs.stat(fullPath);
                if (stat.isDirectory()) await walk(fullPath, relative + '/');
                else files[relative] = {size:stat.size, executable:Boolean(stat.mode & 0o111),
                    sha256:createHash('sha256').update(await fs.readFile(fullPath)).digest('hex')};
            }
        }
        await walk(staged);
        const file = path.join(staged, 'install-manifest.json');
        const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({...manifest, files}));
    };
    return {host, staged, cli, refreshManifest};
}

test('offline preflight rejects unsupported targets before touching the host', async t => {
    const {host, cli} = await fixture(t, [{platform:'unsupported', arch:'unsupported'}]);
    await assert.rejects(cli('prepare-startup.js', '--check'), /ZIP.*(?:平台|platform)/);
    assert.deepEqual(await fs.readdir(host), []);
});

test('a supported Linux or Android ZIP requires its own flock binary', {skip:!['linux', 'android'].includes(process.platform)}, async t => {
    const {cli, refreshManifest} = await fixture(t, [{platform:process.platform, arch:process.arch}]);
    await refreshManifest();
    await assert.rejects(cli('prepare-startup.js', '--check'), /无法运行服务器 ZIP 的 flock/);
});

test('a ZIP promising native locking for a different Node ABI is rejected', async t => {
    const {host, cli} = await fixture(t, [{platform:process.platform, arch:process.arch, nodeModuleAbis:[0]}]);
    await assert.rejects(cli('prepare-startup.js', '--check'), /Node ABI/);
    assert.deepEqual(await fs.readdir(host), []);
});

test('manual ZIP preparation rejects a partial extraction before creating the host lock directory', async t => {
    const platform = {platform:process.platform, arch:process.arch};
    if (!['linux', 'android'].includes(process.platform)) platform.nodeModuleAbis = [Number(process.versions.modules)];
    const {host, staged, cli, refreshManifest} = await fixture(t, [platform]);
    await refreshManifest();
    await fs.unlink(path.join(staged, 'server/prepare-startup.js'));
    await assert.rejects(cli('prepare-startup.js', '--check'), /ZIP.*文件/);
    await assert.rejects(cli('prepare-startup.js'), /ZIP.*文件/);
    assert.deepEqual(await fs.readdir(host), []);
});

test('the shared ZIP verifier rejects same-size changes, extra files and nonportable paths', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-offline-files-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const file = path.join(root, 'worker.wasm');
    const entry = {size:3, executable:false, sha256:createHash('sha256').update('abc').digest('hex')};
    const manifest = {component:'frontend', files:{'worker.wasm':entry}};
    await fs.writeFile(path.join(root, 'install-manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(file, 'abc');
    await verifyInstalledFiles(root, manifest);
    await fs.writeFile(file, 'xyz');
    await assert.rejects(verifyInstalledFiles(root, manifest), /worker\.wasm/);
    await fs.writeFile(file, 'abc');
    if (process.platform !== 'win32') {
        await fs.chmod(file, 0o755);
        await assert.rejects(verifyInstalledFiles(root, manifest), /worker\.wasm/);
        await fs.chmod(file, 0o644);
    }
    await fs.mkdir(path.join(root, 'extra'));
    await assert.rejects(verifyInstalledFiles(root, manifest), /extra/);
    await fs.rmdir(path.join(root, 'extra'));
    await assert.rejects(verifyInstalledFiles(root, {files:{'../worker.wasm':entry}}), /\.\.\/worker\.wasm/);
});

const systemFlock = ['linux', 'android'].includes(process.platform);

test('offline candidate, host runner and manual tools use one permanent kernel gate', async t => {
    const hostTarget = {platform:process.platform, arch:process.arch};
    if (!systemFlock) hostTarget.nodeModuleAbis = [Number(process.versions.modules)];
    const helper = 'native-lock/' + process.platform + '-' + process.arch + '/flock';
    const native = 'node_modules/fs-ext-extra-prebuilt/dist/fs-ext.js';
    const input = systemFlock
        ? (await exec('sh', ['-c', 'command -v flock'])).stdout.trim()
        : path.join(repository, native);
    const sha256 = createHash('sha256').update(await fs.readFile(input)).digest('hex');
    const {host, staged, cli, refreshManifest} = await fixture(t, [hostTarget]);
    if (systemFlock) {
        await fs.mkdir(path.dirname(path.join(staged, helper)), {recursive:true});
        await fs.copyFile(input, path.join(staged, helper));
        await fs.chmod(path.join(staged, helper), 0o755);
    } else {
        const lock = JSON.parse(await fs.readFile(path.join(repository, 'package-lock.json'), 'utf8'));
        const dependencies = productionDependencyFiles(lock.packages);
        assert.ok(dependencies, 'test fixture requires an approved production dependency closure');
        const addon = 'binaries/fs-ext-' + process.platform + '-' + process.arch + '-node-abi' + process.versions.modules + '.node';
        dependencies['fs-ext-extra-prebuilt'] = [...dependencies['fs-ext-extra-prebuilt'], addon];
        for (const [name, files] of Object.entries(dependencies)) {
            for (const file of files) {
                const relative = path.join('node_modules', name, file);
                await fs.mkdir(path.dirname(path.join(staged, relative)), {recursive:true});
                await fs.copyFile(path.join(repository, relative), path.join(staged, relative));
            }
        }
    }
    await refreshManifest();
    const serverEntry = "    await import('./src/server-main.js');";
    const pluginRoot = path.join(host, 'plugins/tavern-sprint');
    await fs.mkdir(pluginRoot, {recursive:true});
    await fs.mkdir(path.join(host, 'src'));
    await fs.writeFile(path.join(host, 'server.js'), serverEntry);
    await fs.writeFile(path.join(host, 'src/plugin-loader.js'), '            const pluginRepo = git(pluginPath);');
    await cli('prepare-startup.js', '--check');
    assert.equal(await fs.readFile(path.join(host, 'server.js'), 'utf8'), serverEntry);

    const directory = path.join(host, '.tavern-sprint-updates');
    for (const [name, reason] of [
        ['pending.json', /已暂存/], ['pending-pair.json', /已暂存/],
        ['transaction.json', /未完成/], ['pair-transaction.json', /未完成/],
    ]) {
        const record = path.join(directory, name);
        await fs.writeFile(record, '{}');
        await assert.rejects(cli('prepare-startup.js', '--check'), reason);
        await assert.rejects(cli('uninstall.js'), reason);
        assert.equal(await fs.readFile(record, 'utf8'), '{}');
        await fs.unlink(record);
    }
    const install = () => exec(process.execPath, ['--input-type=module', '-e',
        'const mod = await import(process.argv[1]); const result = await mod.installUpdatePatches(process.argv[2], {pluginRoot:process.argv[3]}); if (!result.supported) throw new Error(result.reason);',
        pathToFileURL(path.join(staged, 'server/update-patch.js')).href, host, pluginRoot]);
    await install();
    const lockRecord = JSON.parse(await fs.readFile(path.join(directory, 'lock-dependencies.json'), 'utf8'));
    assert.ok(lockRecord.directory.startsWith('lock-deps-'));
    if (systemFlock) assert.equal(lockRecord.helper, sha256);
    else assert.equal(lockRecord.assets[native], sha256);
    await install();
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'lock-dependencies.json'), 'utf8')), lockRecord);

    const faultyBundle = path.join(directory, lockRecord.directory, systemFlock ? helper : native);
    await fs.truncate(faultyBundle, 0);
    await install();
    const replacement = JSON.parse(await fs.readFile(path.join(directory, 'lock-dependencies.json'), 'utf8'));
    assert.notEqual(replacement.directory, lockRecord.directory);
    assert.equal((await fs.stat(faultyBundle)).size, 0, 'older bundles must not be removed or modified');
    const runnerModule = pathToFileURL(path.join(directory, 'runner/server/update-lock.js')).href;
    // Keep the Windows native module in the child so it can be deleted after exit.
    const owner = spawn(process.execPath, ['--input-type=module', '-e',
        'const mod = await import(process.argv[1]); const lease = mod.acquireUpdateLock(process.argv[2]); process.on("message", () => { lease.release(); process.disconnect(); }); process.send("locked");',
        runnerModule, host], {stdio:['ignore', 'ignore', 'inherit', 'ipc']});
    const exited = once(owner, 'exit');
    try {
        assert.equal(await Promise.race([once(owner, 'message').then(([message]) => message), exited]), 'locked');
        await assert.rejects(cli('prepare-startup.js', '--check'), /已有酒馆或更新进程运行/);
        await assert.rejects(cli('uninstall.js'), /已有酒馆或更新进程运行/);
    } finally {
        if (owner.connected) owner.send('release');
        await exited;
    }
    await cli('prepare-startup.js', '--check');
    if (systemFlock) await fs.unlink(path.join(staged, helper));
    // The runner must not reach into the candidate tree or resolve a helper on PATH.
    await exec(process.execPath, ['--input-type=module', '-e',
        'const mod = await import(process.argv[1]); mod.acquireUpdateLock(process.argv[2]).release();',
        runnerModule, host],
    {env:{...process.env, PATH:''}});
});
