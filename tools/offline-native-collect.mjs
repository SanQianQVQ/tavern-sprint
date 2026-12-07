import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runNative } from './offline-native-errors.mjs';

const [inputs, output] = process.argv.slice(2);
await runNative('collect', process.platform, process.arch, () => {
    const platforms = new Map();
    for (const entry of readdirSync(inputs)) {
        const input = path.join(inputs, entry);
        const [target] = JSON.parse(readFileSync(path.join(input, 'platforms.json'), 'utf8'));
        const key = `${target.platform}-${target.arch}`;
        const existing = platforms.get(key);
        if (!existing) platforms.set(key, target);
        else {
            assert(target.nodeModuleAbis && existing.nodeModuleAbis, 'duplicate flock target');
            existing.nodeModuleAbis.push(...target.nodeModuleAbis);
        }
        for (const folder of ['binaries', 'native-lock']) {
            const source = path.join(input, folder);
            if (!existsSync(source)) continue;
            for (const file of readdirSync(source, {recursive: true, withFileTypes: true})) {
                if (file.isDirectory()) continue;
                assert(file.isFile(), 'expected a regular native input file');
                const from = path.join(file.parentPath, file.name);
                const to = path.join(output, path.relative(input, from));
                mkdirSync(path.dirname(to), {recursive: true});
                if (existsSync(to)) {
                    assert(readFileSync(from).equals(readFileSync(to)), 'duplicate native input differs');
                } else {
                    copyFileSync(from, to);
                    // Actions artifact round trips don't preserve POSIX modes.
                    if (file.name === 'flock') chmodSync(to, 0o755);
                }
            }
        }
    }
    for (const arch of ['x64', 'arm64']) {
        for (const platform of ['android', 'linux', 'darwin', 'win32']) {
            const target = platforms.get(`${platform}-${arch}`);
            assert(target, `missing native result for ${platform}/${arch}`);
            if (platform === 'darwin' || platform === 'win32') {
                assert.deepEqual(target.nodeModuleAbis.sort((a,b) => a-b), [115, 120, 127, 131, 137, 141, 147]);
            }
        }
    }
    writeFileSync(path.join(output, 'platforms.json'), JSON.stringify([...platforms.values()]));
});
