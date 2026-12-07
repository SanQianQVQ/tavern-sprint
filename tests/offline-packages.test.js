import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isOfflineMemberPath } from '../server/offline-files.js';

const builder = fileURLToPath(new URL('../tools/build-offline-packages.mjs', import.meta.url));
const repo = path.dirname(path.dirname(builder));
const hasZipTools = process.platform !== 'win32' && ['zip', 'unzip'].every(name => !spawnSync(name, ['-v']).error);

function command(name, args, cwd = repo) {
    const result = spawnSync(name, args, {cwd, maxBuffer:64 * 1024 * 1024});
    assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message);
    return result.stdout;
}

function fixture(t, platform = {platform:'linux',arch:'x64'}) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-package-test-'));
    t.after(() => fs.rmSync(work, {recursive:true, force:true}));
    const input = path.join(work, 'input');
    fs.mkdirSync(input);
    fs.writeFileSync(path.join(input, 'platforms.json'), JSON.stringify([platform]));
    // Structural test fixture, not a real lock implementation or platform acceptance.
    const elf = Buffer.alloc(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(0x3e, 18);
    const lock = path.join(input,'native-lock/linux-x64/flock');
    fs.mkdirSync(path.dirname(lock), {recursive:true});
    fs.writeFileSync(lock, elf, {mode:0o755});
    for (const file of [
        'util-linux-2.42.4.tar.xz','musl-1.2.6.tar.gz', 'LICENSE-musl',
        'COPYING-util-linux-GPL-2.0-or-later', 'COPYING-util-linux-LGPL-2.1-or-later',
        'COPYING-util-linux-BSD-3-Clause',
    ]) fs.writeFileSync(path.join(input,'native-lock',file), 'Test-only source/permission fixture');
    return {input,lock,output:path.join(work,'output')};
}

function build(input, output, ref = 'HEAD') {
    return spawnSync(process.execPath, [builder, ref, input, output], {cwd:repo, encoding:'utf8'});
}

test('validates portable ZIP paths before filesystem operations', () => {
    assert.equal(isOfflineMemberPath('frontend/locales/zh-CN.json'), true);
    for (const file of ['frontend/CON.json', 'shared/Lpt1', 'frontend/final.', 'shared/../package.json']) {
        assert.equal(isOfflineMemberPath(file), false);
    }
});

test('packages an exact committed pair and manifests the shipped bytes', {skip:!hasZipTools}, t => {
    const {input,output} = fixture(t);
    const commit = command('git', ['rev-parse', 'HEAD']).toString().trim();
    const version = JSON.parse(command('git', ['show', 'HEAD:package.json'])).version;
    const tag = `v${version}`;
    const result = build(input, output);
    assert.equal(result.status, 0, result.stderr);
    for (const component of ['frontend','backend']) {
        const archive = path.join(output, `tavern-sprint-${tag}-${component}.zip`);
        const names = command('unzip', ['-Z1', archive]).toString().trim().split('\n');
        const manifestPath = 'tavern-sprint/install-manifest.json';
        const installed = file => command('unzip', ['-p', archive, 'tavern-sprint/' + file]);
        const info = JSON.parse(installed('install-manifest.json'));
        assert.deepEqual({
            schemaVersion:info.schemaVersion, component:info.component, version:info.version, tag:info.tag, commit:info.commit,
            pairProtocol:info.pairProtocol, dataEpoch:info.dataEpoch, host:info.host,
        }, {
            schemaVersion:1, component, version, tag, commit,
            ...JSON.parse(command('git', ['show', 'HEAD:server/update-release.json'])),
            host:{sillyTavern:'1.19.1',node:JSON.parse(command('git', ['show', 'HEAD:package.json'])).engines.node},
        });
        assert.deepEqual(names.filter(name => name !== manifestPath).sort(),
            Object.keys(info.files).map(name => 'tavern-sprint/' + name).sort());
        for (const [name, {sha256, size, executable}] of Object.entries(info.files)) {
            assert.doesNotMatch(name, /(^|\/)(?:\.git|tests|docs)(\/|$)/);
            if (!['manifest.json','package.json','package-lock.json','LICENSE','NOTICE'].includes(name)
                && !name.startsWith('node_modules/') && !name.startsWith('native-lock/')) {
                assert.deepEqual(installed(name), command('git', ['show', `HEAD:${name}`]), name);
            }
            if (name.endsWith('/flock')) assert.equal(executable, true);
            const bytes = installed(name);
            assert.equal(bytes.length, size);
            assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
        }
        assert.ok(info.files['frontend/vendor/brotli-wasm/brotli_wasm_bg.wasm']);
        assert.ok(info.files['frontend/vendor/zstd-wasm/LICENSE.zstd']);
        assert.ok(info.files['frontend/asset-worker.js']);
        assert.ok(info.files['frontend/consent-entry.js']);
        assert.ok(info.files['shared/terms.js']);
        assert.ok(info.files['package.json']);
        if (component === 'frontend') {
            assert.equal(info.platforms, undefined);
            assert.ok(!Object.keys(info.files).some(name => /^(server|node_modules|native-lock|tools)\//.test(name)));
        } else {
            assert.deepEqual(info.platforms, [{platform:'linux',arch:'x64'}]);
            assert.ok(info.files['server/index.js']);
            assert.ok(info.files['tools/apply-update.js']);
            assert.ok(info.files['tools/uninstall.js']);
            assert.ok(info.files['tools/prepare-startup.js']);
            assert.ok(info.files['node_modules/es-module-lexer/dist/lexer.js']);
            assert.ok(info.files['node_modules/nan/LICENSE.md']);
            const installedRoot = path.join(output, 'tavern-sprint');
            command('unzip', ['-q', archive, '-d', output]);
            const require = createRequire(path.join(installedRoot, 'node_modules/fs-ext-extra-prebuilt/package.json'));
            assert.equal(require.resolve('nan'), fs.realpathSync(path.join(installedRoot, 'node_modules/nan/include_dirs.js')));
            assert.ok(fs.statSync(path.join(installedRoot,'native-lock/linux-x64/flock')).mode & 0o111);
            assert.ok(info.files['native-lock/LICENSE-musl']);
            assert.ok(info.files['native-lock/util-linux-2.42.4.tar.xz']);
            assert.ok(!Object.keys(info.files).some(name => name.endsWith('.node')));
        }
    }
});

test('rejects native symlinks before emitting either ZIP', {skip:process.platform==='win32'}, t => {
    const {input,lock,output} = fixture(t);
    fs.renameSync(lock, lock + '.actual');
    fs.symlinkSync('flock.actual', lock);
    const result = build(input, output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /regular file/);
    assert.ok(!fs.existsSync(output) || fs.readdirSync(output).length === 0);
});

test('rejects a Windows addon with an absolute CodeView filename', {skip:process.platform==='win32'}, t => {
    const {input,output} = fixture(t, {platform:'win32',arch:'x64',nodeModuleAbis:[127]});
    fs.rmSync(path.join(input,'native-lock'), {recursive:true});
    fs.mkdirSync(path.join(input,'binaries'));
    // A minimal PE header and CodeView record exercise the publication gate,
    // not Windows loader compatibility.
    const addon = Buffer.alloc(256);
    addon.writeUInt16LE(0x5a4d, 0);
    addon.writeUInt32LE(64, 60);
    addon.writeUInt32LE(0x00004550, 64);
    addon.writeUInt16LE(0x8664, 68);
    addon.write('RSDS', 100);
    addon.write('\\\\build-host\\work\\addon.pdb', 124);
    fs.writeFileSync(path.join(input,'binaries/fs-ext-win32-x64-node-abi127.node'), addon);
    const result = build(input, output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Packaged binary contains a build path/);
    assert.doesNotMatch(result.stderr, /build-host/);
    assert.ok(!fs.existsSync(output) || fs.readdirSync(output).length === 0);
});

test('recognizes only a complete, reviewed production dependency closure', async () => {
    const { productionDependencyFiles } = await import('../tools/offline-package-dependencies.mjs');
    const lock = (versions) => Object.fromEntries(Object.entries(versions).map(([name, version]) => [
        `node_modules/${name}`, {version},
    ]));
    const base = {'es-module-lexer':'1.7.0', 'fs-ext-extra-prebuilt':'2.2.17', nan:'2.30.0'};
    const recovery = {yauzl:'3.4.0', semver:'7.7.4', pend:'1.2.0'};
    assert.deepEqual(Object.keys(productionDependencyFiles(lock(base))).sort(), Object.keys(base).sort());
    assert.equal(productionDependencyFiles(lock({...base, yauzl:'3.4.0'})), null);
    assert.equal(productionDependencyFiles(lock({...base, ...recovery, semver:'7.7.3'})), null);
    assert.equal(productionDependencyFiles(lock({...base, ...recovery, extra:'1.0.0'})), null);
    const members = productionDependencyFiles(lock({...base, ...recovery}));
    assert.deepEqual(members.yauzl, ['package.json', 'LICENSE', 'index.js', 'crc32.js', 'fd-slicer.js']);
    assert.deepEqual(members.pend, ['package.json', 'LICENSE', 'index.js']);
    for (const file of ['LICENSE', 'index.js', 'functions/valid.js', 'internal/debug.js', 'ranges/subset.js']) {
        assert.ok(members.semver.includes(file), file);
    }
    for (const file of ['bin/semver.js', 'preload.js', 'range.bnf']) assert.ok(!members.semver.includes(file), file);
});
