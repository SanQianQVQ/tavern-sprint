import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runNative } from './offline-native-errors.mjs';

const dependency = 'node_modules/fs-ext-extra-prebuilt';
const [command, ...args] = process.argv.slice(2);

function audit(file, platform) {
    const bytes = readFileSync(file);
    const strings = [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')];
    if (platform === 'win32') {
        assert.equal(bytes.toString('ascii', 0, 2), 'MZ', 'expected a Windows PE addon');
        const header = bytes.readUInt32LE(0x3c);
        assert.equal(bytes.readUInt32LE(header), 0x4550, 'invalid PE signature');
        const optional = header + 24;
        assert.equal(bytes.readUInt16LE(optional), 0x20b, 'expected PE32+');
        assert.equal(bytes.readUInt32LE(optional + 112 + 6 * 8), 0, 'PE debug directory must be absent');
        assert(!strings.some(text => /(?:[A-Z]:[\\/]|\\\\)[^\0\r\n]*\.pdb/i.test(text)), 'absolute PDB location in addon');
    } else {
        assert.equal(bytes.readUInt32LE(), 0xfeedfacf, 'expected a 64-bit Mach-O addon');
    }
    assert(!strings.some(text => /\/(?:Users|home|github\/workspace|private\/(?:tmp|var))\//.test(text)), 'build-user directory in addon');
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
            assert.equal(source === readFileSync(path.join(dependency, file), 'utf8').replaceAll('\r\n', '\n'),
                true, 'locked npm build inputs differ from pinned upstream source');
            const destination = file === 'patch-nan-v8-14.js' ? 'patch-nan-v8-14.cjs' : file;
            writeFileSync(path.join(build, destination), source);
        }
        cpSync('node_modules/nan', path.join(build, 'node_modules/nan'), {recursive: true});
    } else if (command === 'stage') {
        const [platform, arch, expectedAbi, output, replacement] = args;
        assert.equal(process.platform, platform);
        assert.equal(process.arch, arch);
        assert.equal(process.versions.modules, expectedAbi);
        const name = `fs-ext-${platform}-${arch}-node-abi${expectedAbi}.node`;
        const bindings = path.join(dependency, 'binaries');
        const staged = path.join(output, 'binaries', name);
        assert.equal(Boolean(replacement), platform === 'win32', 'Windows must use the freshly built addon');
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
