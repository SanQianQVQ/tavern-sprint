import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runNative } from './offline-native-errors.mjs';

const dependency = 'node_modules/fs-ext-extra-prebuilt';
const [command, ...args] = process.argv.slice(2);

function requireAddon(condition, code, message) {
    if (!condition) throw Object.assign(new Error(message), {code});
}

function audit(file, platform) {
    const bytes = readFileSync(file);
    const strings = [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')];
    if (platform === 'win32') {
        requireAddon(bytes.toString('ascii', 0, 2) === 'MZ', 'PE_DOS', 'expected a Windows PE addon');
        requireAddon(bytes.length >= 0x40, 'PE_SIGNATURE', 'missing PE header offset');
        const header = bytes.readUInt32LE(0x3c);
        requireAddon(header + 4 <= bytes.length && bytes.readUInt32LE(header) === 0x4550,
            'PE_SIGNATURE', 'invalid PE signature');
        const optional = header + 24;
        const debugDirectory = optional + 112 + 6 * 8;
        requireAddon(debugDirectory + 4 <= bytes.length && bytes.readUInt16LE(optional) === 0x20b,
            'PE_FORMAT', 'expected a complete PE32+ header');
        requireAddon(bytes.readUInt32LE(debugDirectory) === 0, 'PE_DEBUG', 'PE debug directory must be absent');
        requireAddon(!strings.some(text => /(?:[A-Z]:[\\/]|\\\\)[^\0\r\n]*\.pdb/i.test(text)),
            'PE_PDB_PATH', 'absolute PDB location in addon');
    } else {
        requireAddon(bytes.length >= 4 && bytes.readUInt32LE() === 0xfeedfacf,
            'MACH_FORMAT', 'expected a 64-bit Mach-O addon');
    }
    requireAddon(!strings.some(text => /\/(?:Users|home|github\/workspace|private\/(?:tmp|var))\//.test(text)),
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
            writeFileSync(path.join(build, destination), source);
        }
        cpSync('node_modules/nan', path.join(build, 'node_modules/nan'), {recursive: true});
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
