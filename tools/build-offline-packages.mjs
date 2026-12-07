import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPublicFile } from './check-public-files.mjs';

const ROOT = 'tavern-sprint';
const ROOT_FILES = ['LICENSE', 'NOTICE', 'manifest.json', 'package.json'];
const BACKEND_FILES = ['package-lock.json', 'tools/prepare-startup.js', 'tools/uninstall.js', 'tools/apply-update.js'];
const VENDOR_ASSETS = [
    'frontend/vendor/brotli-wasm/LICENSE',
    'frontend/vendor/brotli-wasm/LICENSE.rust-brotli',
    'frontend/vendor/brotli-wasm/brotli_wasm_bg.wasm',
    'frontend/vendor/zstd-wasm/LICENSE.emscripten',
    'frontend/vendor/zstd-wasm/LICENSE.wrapper',
    'frontend/vendor/zstd-wasm/LICENSE.zstd',
    'frontend/vendor/zstd-wasm/zstd.wasm',
];
const FLOCK_SOURCE = [
    'native-lock/util-linux-2.42.4.tar.xz',
    'native-lock/COPYING-util-linux-GPL-2.0-or-later',
    'native-lock/COPYING-util-linux-LGPL-2.1-or-later',
    'native-lock/COPYING-util-linux-BSD-3-Clause',
];
const MUSL_SOURCE = ['native-lock/musl-1.2.6.tar.gz', 'native-lock/LICENSE-musl'];
const NATIVE_PACKAGE = 'node_modules/fs-ext-extra-prebuilt';
const DEPENDENCIES = {
    'es-module-lexer': ['package.json', 'LICENSE', 'dist/lexer.js', 'dist/lexer.cjs', 'dist/lexer.asm.js', 'types/lexer.d.ts'],
    'fs-ext-extra-prebuilt': ['package.json', 'LICENSE.txt', 'dist/fs-ext.js', 'load-prebuilt.js'],
    nan: ['package.json', 'LICENSE.md', 'include_dirs.js'],
};

class BuildError extends Error {}

function run(command, args, options = {}) {
    // Do not relay subprocess diagnostics: npm/Git/zip errors can include checkout and home paths.
    const result = spawnSync(command, args, {maxBuffer:64 * 1024 * 1024, ...options});
    if (result.status !== 0) throw new BuildError(`${command} failed (${result.error?.code || result.status || result.signal})`);
    return result.stdout;
}

function validatePath(name) {
    if (!name.split('/').every(segment =>
        /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/.test(segment) && !segment.endsWith('.') &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
        throw new BuildError('Unsafe package path');
    }
}

function assertUniquePaths(names) {
    const folded = new Map();
    for (const name of names) {
        validatePath(name);
        const parts = name.split('/');
        for (let i = 1; i <= parts.length; i++) {
            const part = parts.slice(0, i).join('/');
            const key = part.toLowerCase();
            const previous = folded.get(key);
            if (previous && previous !== part) throw new BuildError('Case-colliding package paths');
            folded.set(key, part);
        }
    }
}

function regularStat(root, name) {
    const parts = name.split('/');
    for (let index = 0; index < parts.length; index++) {
        const file = path.join(root, ...parts.slice(0, index + 1));
        const stat = fs.lstatSync(file, {throwIfNoEntry:false});
        if (index === parts.length - 1 && stat?.isFile()) return stat;
        if (index === parts.length - 1 || !stat?.isDirectory()) break;
    }
    throw new BuildError(`Expected a regular file without linked ancestors: ${name}`);
}

function readJson(root, name) {
    regularStat(root, name);
    try { return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')); }
    catch (error) {
        if (error instanceof SyntaxError) throw new BuildError(`Invalid JSON: ${name}`);
        throw error;
    }
}

function copyFile(source, destination, name, outputName = name) {
    const stat = regularStat(source, name);
    const file = path.join(destination, outputName);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.copyFileSync(path.join(source, name), file, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(file, stat.mode & 0o111 ? 0o755 : 0o644);
}

function sourceFiles(commit) {
    const frontend = [], backend = [];
    const entries = run('git', ['ls-tree', '-rz', '--full-tree', commit]).toString('utf8').split('\0').filter(Boolean);
    for (const entry of entries) {
        const i = entry.indexOf('\t');
        const name = entry.slice(i + 1);
        const [mode] = entry.slice(0, i).split(' ');
        const common = ROOT_FILES.includes(name) || VENDOR_ASSETS.includes(name) || /^(frontend|shared)\//.test(name);
        const server = BACKEND_FILES.includes(name) || /^server\//.test(name);
        if (!common && !server) continue;
        if (!isPublicFile(name)) throw new BuildError('Unexpected file in a packaged source directory');
        if (!['100644', '100755'].includes(mode)) throw new BuildError(`Expected a tracked regular file: ${name}`);
        (common ? frontend : backend).push(name);
    }
    const required = [
        ...ROOT_FILES, ...BACKEND_FILES, ...VENDOR_ASSETS,
        'frontend/consent-entry.js', 'frontend/style.css', 'frontend/asset-worker.js',
        'frontend/upload-compression-worker.js', 'shared/terms.js', 'server/index.js', 'server/update-release.json',
    ];
    const files = [...frontend, ...backend];
    assertUniquePaths(files);
    for (const name of required) {
        if (!files.includes(name)) throw new BuildError(`Missing required source file: ${name}`);
    }
    return {frontend, backend:files};
}

function dependencyFiles(source, destination) {
    run('npm', ['ci', '--omit=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd:source});
    const lock = readJson(source, 'package-lock.json');
    const production = Object.entries(lock.packages).filter(([name, pkg]) => name && !pkg.dev).map(([name]) => name).sort();
    const known = Object.keys(DEPENDENCIES).map(name => `node_modules/${name}`).sort();
    if (production.join('\n') !== known.join('\n')) throw new BuildError('Review the changed production dependency closure');

    const files = [];
    for (const [name, members] of Object.entries(DEPENDENCIES)) {
        const relative = `node_modules/${name}`;
        const pkg = readJson(source, `${relative}/package.json`);
        if (pkg.name !== name || pkg.version !== lock.packages[relative].version) {
            throw new BuildError(`Installed dependency disagrees with package-lock.json: ${name}`);
        }
        for (const member of members) {
            const file = `${relative}/${member}`;
            copyFile(source, destination, file);
            files.push(file);
        }
    }
    return files;
}

function nativeArch(bytes, platform) {
    if (platform === 'linux' || platform === 'android') {
        if (bytes.length < 52 || bytes.readUInt32BE(0) !== 0x7f454c46 ||
            bytes[5] !== 1 || ![2, 3].includes(bytes.readUInt16LE(16))) return undefined;
        return ({3:'ia32', 40:'arm', 62:'x64', 183:'arm64', 243:'riscv64'})[bytes.readUInt16LE(18)];
    }
    if (platform === 'darwin') {
        if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf) return undefined;
        return ({0x01000007:'x64', 0x0100000c:'arm64'})[bytes.readUInt32LE(4)];
    }
    if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return undefined;
    const pe = bytes.readUInt32LE(60);
    if (pe + 6 > bytes.length || bytes.readUInt32LE(pe) !== 0x00004550) return undefined;
    return ({0x8664:'x64', 0xaa64:'arm64'})[bytes.readUInt16LE(pe + 4)];
}

function hasAbsoluteCodeViewPath(bytes) {
    // The PE CodeView records point to a PDB even when the PDB is not shipped.
    for (const [signature, headerLength] of [['RSDS',24], ['NB10',16]]) {
        let record = bytes.indexOf(signature);
        while (record >= 0) {
            const first = record + headerLength;
            const end = bytes.indexOf(0, first);
            if (end >= first && /^(?:[a-z]:|[\\/]).*\.pdb$/i.test(bytes.toString('latin1', first, end))) {
                return true;
            }
            record = bytes.indexOf(signature, record + signature.length);
        }
    }
    return false;
}

function auditBinary(bytes, file) {
    // Check printable byte and UTF-16 path strings without printing their contents.
    const pathLeak = /[a-z]:[\\/][^\x00-\x1f]{1,1024}\.(?:pdb|cc|cpp|c|h)(?=\x00)|\/(?:Users|home|private\/tmp|__w|github\/workspace|tmp|workspace|builds?|usr\/src)\/[^\x00\r\n"' ]/i;
    if (pathLeak.test(bytes.toString('latin1')) || pathLeak.test(bytes.toString('utf16le')) ||
        pathLeak.test(bytes.subarray(1).toString('utf16le')) ||
        (file.endsWith('.node') && hasAbsoluteCodeViewPath(bytes))) {
        throw new BuildError(`Packaged binary contains a build path: ${file}`);
    }
}

function nativeFiles(input, destination) {
    if (!fs.lstatSync(input, {throwIfNoEntry:false})?.isDirectory()) {
        throw new BuildError('Native input must be a regular directory');
    }
    const platforms = readJson(input, 'platforms.json');
    if (!Array.isArray(platforms) || !platforms.length) throw new BuildError('Native platform inventory is empty');
    const expected = new Map(), targets = new Set();
    const requiredSource = new Set();
    for (const entry of platforms) {
        const {platform, arch, nodeModuleAbis} = entry ?? {};
        const usesFlock = platform === 'linux' || platform === 'android';
        const nativeAddon = platform === 'darwin' || platform === 'win32';
        if ((!usesFlock && !nativeAddon) || !['x64', 'arm64', 'arm', 'ia32', 'riscv64'].includes(arch) ||
            Object.keys(entry).some(key => !['platform','arch','nodeModuleAbis'].includes(key))) {
            throw new BuildError('Invalid native platform entry');
        }
        const target = `${platform}-${arch}`;
        if (targets.has(target)) throw new BuildError('Duplicate native platform entry');
        targets.add(target);
        if (usesFlock) {
            if (nodeModuleAbis !== undefined) throw new BuildError('System flock does not have a Node ABI');
            for (const file of FLOCK_SOURCE) requiredSource.add(file);
            if (platform === 'linux') for (const file of MUSL_SOURCE) requiredSource.add(file);
            const file = `native-lock/${target}/flock`;
            expected.set(file, {file, platform, arch, executable:true});
        } else {
            if (!['x64','arm64'].includes(arch) || !Array.isArray(nodeModuleAbis) || !nodeModuleAbis.length ||
                new Set(nodeModuleAbis).size !== nodeModuleAbis.length ||
                nodeModuleAbis.some(abi => !Number.isSafeInteger(abi) || abi < 1)) {
                throw new BuildError('Native addons require unique numeric Node ABIs');
            }
            for (const abi of nodeModuleAbis) {
                const file = `binaries/fs-ext-${target}-node-abi${abi}.node`;
                expected.set(file, {file:`${NATIVE_PACKAGE}/${file}`, platform, arch});
            }
        }
    }

    const files = [];
    function walk(directory = '') {
        for (const name of fs.readdirSync(path.join(input, directory), {withFileTypes:true})) {
            const member = directory ? `${directory}/${name.name}` : name.name;
            validatePath(member);
            if (name.isDirectory()) {
                if (![...expected.keys()].some(file => file.startsWith(member + '/'))) {
                    throw new BuildError(`Unexpected native input directory: ${member}`);
                }
                walk(member);
                continue;
            }
            const stat = regularStat(input, member);
            if (member === 'platforms.json') continue;
            const binary = expected.get(member);
            if (binary) {
                if (binary.executable && !(stat.mode & 0o111)) throw new BuildError(`flock is not executable: ${member}`);
                const bytes = fs.readFileSync(path.join(input, member));
                if (nativeArch(bytes, binary.platform) !== binary.arch) {
                    throw new BuildError(`Native binary architecture disagrees with inventory: ${member}`);
                }
                auditBinary(bytes, member);
                copyFile(input, destination, member, binary.file);
                files.push(binary.file);
                expected.delete(member);
            } else if (requiredSource.delete(member)) {
                copyFile(input, destination, member);
                files.push(member);
            } else {
                throw new BuildError(`Unexpected native input file: ${member}`);
            }
        }
    }
    walk();
    if (expected.size) throw new BuildError(`Missing native input: ${expected.keys().next().value}`);
    if (requiredSource.size) throw new BuildError(`Missing corresponding flock source or license: ${requiredSource.values().next().value}`);
    return {platforms, files};
}

function archive(work, component, names, manifest) {
    const parent = path.join(work, component);
    const root = path.join(parent, ROOT);
    names.sort();
    assertUniquePaths(names);
    const files = Object.fromEntries(names.map(name => {
        const stat = regularStat(root, name);
        const content = fs.readFileSync(path.join(root, name));
        return [name, {
            sha256:createHash('sha256').update(content).digest('hex'),
            size:content.length,
            executable:Boolean(stat.mode & 0o111),
        }];
    }));
    const manifestName = 'install-manifest.json';
    fs.writeFileSync(path.join(root, manifestName), JSON.stringify({...manifest, component, files}, null, 2) + '\n',
        {flag:'wx', mode:0o644});
    const entries = [...names, manifestName].sort().map(name => `${ROOT}/${name}`);
    const timestamp = new Date('1980-01-01T00:00:00Z');
    for (const entry of entries) fs.utimesSync(path.join(parent, entry), timestamp, timestamp);
    const filename = `${ROOT}-${manifest.tag}-${component}.zip`;
    run('zip', ['-q', '-X', '-D', path.join(work, filename), '-@'], {
        cwd:parent, input:entries.join('\n') + '\n', env:{...process.env, TZ:'UTC', ZIPOPT:''},
    });
    return filename;
}

function build(ref, nativeInput, output) {
    const commit = run('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('utf8').trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new BuildError('Expected a 40-digit Git commit ID');
    const lists = sourceFiles(commit);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-sprint-build-'));
    try {
        const source = path.join(work, 'source');
        fs.mkdirSync(source);
        const tar = run('git', ['archive', '--format=tar', commit, '--', ...lists.backend]);
        run('tar', ['-xf', '-', '-C', source], {input:tar});
        const pkg = readJson(source, 'package.json');
        const lock = readJson(source, 'package-lock.json');
        const version = pkg.version;
        const tag = `v${version}`;
        if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version) ||
            readJson(source, 'manifest.json').version !== version ||
            lock.version !== version || lock.packages?.['']?.version !== version ||
            (ref.startsWith('refs/tags/') && ref !== `refs/tags/${tag}`) ||
            (/^v\d/.test(ref) && ref !== tag)) {
            throw new BuildError('Release tag, manifest and package versions disagree');
        }
        const {pairProtocol, dataEpoch} = readJson(source, 'server/update-release.json');
        if (![pairProtocol, dataEpoch].every(value => Number.isSafeInteger(value) && value >= 1) ||
            typeof pkg.engines?.node !== 'string' || !pkg.engines.node) {
            throw new BuildError('Invalid package compatibility metadata');
        }
        const manifest = {schemaVersion:1, version, tag, commit, pairProtocol, dataEpoch,
            host:{sillyTavern:'1.19.1', node:pkg.engines.node}};
        for (const [component, names] of Object.entries(lists)) {
            const root = path.join(work, component, ROOT);
            for (const file of names) copyFile(source, root, file);
        }
        const backend = path.join(work, 'backend', ROOT);
        const {platforms, files} = nativeFiles(nativeInput, backend);
        for (const file of VENDOR_ASSETS.filter(name => name.endsWith('.wasm'))) {
            regularStat(source, file);
            auditBinary(fs.readFileSync(path.join(source, file)), file);
        }
        const dependencies = dependencyFiles(source, backend);
        const archives = [
            archive(work, 'frontend', lists.frontend, manifest),
            archive(work, 'backend', [...lists.backend, ...files, ...dependencies], {...manifest, platforms}),
        ];
        fs.mkdirSync(output, {recursive:true});
        for (const filename of archives) {
            if (fs.existsSync(path.join(output, filename))) throw new BuildError(`Output already exists: ${filename}`);
        }
        const published = [];
        try {
            for (const filename of archives) {
                const target = path.join(output, filename);
                fs.copyFileSync(path.join(work, filename), target, fs.constants.COPYFILE_EXCL);
                published.push(target);
            }
        } catch (error) {
            for (const file of published) fs.rmSync(file, {force:true});
            throw error;
        }
        for (const filename of archives) console.log(filename);
    } finally {
        fs.rmSync(work, {recursive:true, force:true});
    }
}

try {
    const [ref, nativeInput, output] = process.argv.slice(2);
    if (!ref || !nativeInput || !output || process.argv.length !== 5) {
        throw new BuildError('Usage: node tools/build-offline-packages.mjs <ref> <native-input-dir> <output-dir>');
    }
    build(ref, path.resolve(nativeInput), path.resolve(output));
} catch (error) {
    console.error(error instanceof BuildError ? error.message : `Offline package build failed (${error.code || error.name})`);
    process.exitCode = 1;
}
