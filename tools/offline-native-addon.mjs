import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { binaryPathStrings, containsBuildPath } from './offline-binary-audit.mjs';
import { runNative } from './offline-native-errors.mjs';

const dependency = 'node_modules/fs-ext-extra-prebuilt';
const [command, ...args] = process.argv.slice(2);

function requireAddon(condition, code, message) {
    if (!condition) throw Object.assign(new Error(message), {code});
}

function peDebugCode(bytes, header, rva, size) {
    // Read only IMAGE_DEBUG_DIRECTORY.Type. Never log records, RVAs or paths.
    const recordSize = 28;
    if (!rva || !size || size % recordSize) return 'PE_DEBUG';
    const sectionCount = bytes.readUInt16LE(header + 6);
    const sectionTable = header + 24 + bytes.readUInt16LE(header + 20);
    if (sectionTable + sectionCount * 40 > bytes.length) return 'PE_DEBUG';
    for (let index = 0; index < sectionCount; index++) {
        const section = sectionTable + index * 40;
        const relative = rva - bytes.readUInt32LE(section + 12);
        const rawSize = bytes.readUInt32LE(section + 16);
        const offset = bytes.readUInt32LE(section + 20) + relative;
        if (relative < 0 || relative + size > rawSize || offset + size > bytes.length) continue;

        const names = new Map([[2, 'CV'], [12, 'VC'], [13, 'POGO'], [14, 'ILTCG'], [16, 'REPRO'], [20, 'EXDLL']]);
        const found = new Set();
        for (let record = offset; record < offset + size; record += recordSize) {
            found.add(names.get(bytes.readUInt32LE(record + 12)) ?? 'OTHER');
        }
        const types = [...names.values(), 'OTHER'].filter(name => found.has(name));
        return `PE_DEBUG_${types.join('_')}`;
    }
    return 'PE_DEBUG';
}

function audit(file, platform) {
    const bytes = readFileSync(file);
    const strings = binaryPathStrings(bytes);
    if (platform === 'win32') {
        requireAddon(bytes.toString('ascii', 0, 2) === 'MZ', 'PE_DOS', 'expected a Windows PE addon');
        requireAddon(bytes.length >= 0x40, 'PE_SIGNATURE', 'missing PE header offset');
        const header = bytes.readUInt32LE(0x3c);
        requireAddon(header + 4 <= bytes.length && bytes.readUInt32LE(header) === 0x4550,
            'PE_SIGNATURE', 'invalid PE signature');
        const optional = header + 24;
        const debugDirectory = optional + 112 + 6 * 8;
        requireAddon(debugDirectory + 8 <= bytes.length && bytes.readUInt16LE(optional) === 0x20b,
            'PE_FORMAT', 'expected a complete PE32+ header');
        const debugRva = bytes.readUInt32LE(debugDirectory);
        const debugSize = bytes.readUInt32LE(debugDirectory + 4);
        if (debugRva || debugSize) {
            requireAddon(false, peDebugCode(bytes, header, debugRva, debugSize), 'PE debug directory must be absent');
        }
        requireAddon(!strings.some(text => /(?:[A-Z]:[\\/]|\\\\)[^\0\r\n]*\.pdb/i.test(text)),
            'PE_PDB_PATH', 'absolute PDB location in addon');
    } else {
        requireAddon(bytes.length >= 4 && bytes.readUInt32LE() === 0xfeedfacf,
            'MACH_FORMAT', 'expected a 64-bit Mach-O addon');
    }
    requireAddon(!containsBuildPath(bytes, strings, true) &&
        !strings.some(text => /\/(?:Users|home|github\/workspace|private\/(?:tmp|var))\//.test(text)),
        'ADDON_BUILD_PATH', 'build-user directory in addon');
}

const stage = new Map([['audit', 'audit-addon'], ['prepare-win32', 'prepare-addon'], ['stage', 'stage-addon']]);
const platform = command === 'prepare-win32' ? 'win32' : command === 'audit' ? args[1] : args[0];
const arch = command === 'stage' ? args[1] : process.arch;
await runNative(stage.get(command) ?? 'addon-usage', platform, arch, () => {
    if (command === 'audit') {
        audit(args[0], args[1]);
    } else if (command === 'prepare-win32') {
        const [upstream, build] = args;
        mkdirSync(build);
        for (const file of ['binding.gyp', 'fs-ext.cc', 'patch-nan-v8-14.js']) {
            const source = readFileSync(path.join(upstream, file), 'utf8').replaceAll('\r\n', '\n');
            requireAddon(source === readFileSync(path.join(dependency, file), 'utf8').replaceAll('\r\n', '\n'),
                'ADDON_SOURCE', 'locked npm build inputs differ from pinned upstream source');
            const destination = file === 'patch-nan-v8-14.js' ? 'patch-nan-v8-14.cjs' : file;
            // Preserve source line numbers without embedding the checkout path in __FILE__.
            writeFileSync(path.join(build, destination), file === 'fs-ext.cc' ? `#line 1 "fs-ext.cc"\n${source}` : source);
        }
        const nan = path.join(build, 'node_modules/nan');
        cpSync('node_modules/nan', nan, {recursive: true});
        const header = path.join(nan, 'nan.h');
        writeFileSync(header, Buffer.concat([Buffer.from('#line 1 "nan.h"\n'), readFileSync(header)]));
    } else if (command === 'stage') {
        const [platform, arch, expectedAbi, output, replacement] = args;
        requireAddon(process.platform === platform, 'TARGET_PLATFORM', 'wrong platform for the addon');
        requireAddon(process.arch === arch, 'TARGET_ARCH', 'wrong architecture for the addon');
        requireAddon(process.versions.modules === expectedAbi, 'TARGET_ABI', 'wrong Node module ABI for the addon');
        const name = `fs-ext-${platform}-${arch}-node-abi${expectedAbi}.node`;
        const bindings = path.join(dependency, 'binaries');
        const staged = path.join(output, 'binaries', name);
        requireAddon(Boolean(replacement) === (platform === 'win32'),
            'ADDON_REPLACEMENT', 'only Windows must use the freshly built addon');
        const source = replacement ?? path.join(bindings, name);
        audit(source, platform);
        if (platform === 'win32') {
            // A native initializer can abort or write directly to stderr.
            // Probe the rebuilt file in a silent child before testing its package.
            const probe = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
                try {
                    const binding = require(process.argv[1]);
                    process.exitCode = typeof binding.flock === 'function' ? 0 : 11;
                } catch (error) {
                    process.exitCode = error?.code === 'ERR_DLOPEN_FAILED' ? 10 : 12;
                }
            `, '--', path.resolve(source)], {stdio: 'ignore'});
            const probeCode = {10: 'ERR_DLOPEN_FAILED', 11: 'ADDON_FLOCK_EXPORT'}[probe.status] ?? 'ADDON_LOAD';
            requireAddon(probe.status === 0, probeCode, 'could not load the rebuilt native flock addon');
        }
        mkdirSync(path.dirname(staged), {recursive: true});
        cpSync(source, staged);

        // Verify this exact addon using the package loader and TavernSprint's lock tests.
        rmSync(bindings, {recursive: true});
        mkdirSync(bindings);
        cpSync(staged, path.join(bindings, name));
        writeFileSync(path.join(output, 'platforms.json'), JSON.stringify([{ platform, arch, nodeModuleAbis: [Number(expectedAbi)] }]));
    } else {
        throw new Error('unknown native-addon operation');
    }
});
