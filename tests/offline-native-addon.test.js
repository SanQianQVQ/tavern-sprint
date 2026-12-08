import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../tools/offline-native-addon.mjs', import.meta.url));
const localArch = ['x64', 'arm64'].includes(process.arch) ? process.arch : 'unknown';

function runInActions(...args) {
    return spawnSync(process.execPath, [tool, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ACTIONS: 'true' },
    });
}

function pe() {
    const bytes = Buffer.alloc(256);
    bytes.write('MZ');
    bytes.writeUInt32LE(0x40, 0x3c);
    bytes.writeUInt32LE(0x4550, 0x40);
    bytes.writeUInt16LE(0x20b, 0x40 + 24);
    return bytes;
}

function peWithDebugTypes(...types) {
    const bytes = Buffer.concat([pe(), Buffer.alloc(40 + types.length * 28)]);
    const sectionRva = 0x1000;
    const sectionRaw = 256 + 40;
    const size = types.length * 28;
    bytes.writeUInt16LE(1, 0x40 + 6); // Section count
    bytes.writeUInt16LE(168, 0x40 + 20); // Optional header size
    bytes.writeUInt32LE(sectionRva, 0x40 + 24 + 112 + 6 * 8);
    bytes.writeUInt32LE(size, 0x40 + 24 + 112 + 6 * 8 + 4);
    bytes.writeUInt32LE(sectionRva, 256 + 12);
    bytes.writeUInt32LE(size, 256 + 16);
    bytes.writeUInt32LE(sectionRaw, 256 + 20);
    types.forEach((type, index) => bytes.writeUInt32LE(type, sectionRaw + index * 28 + 12));
    return bytes;
}

test('Windows addon audit reports distinct privacy-safe failure codes', t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'addon-audit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'hidden-test-addon.node');
    const cases = [
        ['PE_DOS', Buffer.from('not a binary')],
        ['PE_SIGNATURE', Buffer.from('MZ')],
        ['PE_FORMAT', pe().fill(0, 0x40 + 24)],
        ['PE_FORMAT', pe().subarray(0, 0x40 + 24 + 112 + 6 * 8)],
        ['PE_DEBUG', pe().fill(1, 0x40 + 24 + 112 + 6 * 8)],
        ['PE_DEBUG', pe().fill(1, 0x40 + 24 + 112 + 6 * 8 + 4)],
        ['PE_DEBUG_CV_VC_POGO_ILTCG_REPRO_EXDLL_OTHER', peWithDebugTypes(13, 14, 2, 12, 16, 20, 13, 0xffff)],
        ['PE_PDB_PATH', Buffer.concat([pe(), Buffer.from('D:\\hidden-build-dir\\test.pdb\0')])],
        ['ADDON_BUILD_PATH_OTHER', Buffer.concat([pe(), Buffer.from('/home/hidden-build-dir/test\0')])],
        ['ADDON_BUILD_PATH_OTHER', Buffer.concat([pe(), Buffer.from('D:\\build-input\\node.h\0')])],
        ['ADDON_BUILD_PATH_FS_EXT_CC_NAN_H_OTHER', Buffer.concat([
            pe(),
            Buffer.from('D:\\build-input\\fs-ext.cc\0D:\\build-input\\private.cc\0'),
            Buffer.from([0]),
            Buffer.from('D:\\build-input\\nan.h\0', 'utf16le'),
        ])],
    ];
    for (const [code, bytes] of cases) {
        writeFileSync(file, bytes);
        const result = runInActions('audit', file, 'win32');
        assert.equal(result.status, 1, code);
        assert.ok(result.stdout === '', `${code}: unexpected stdout`);
        assert.ok(result.stderr === `Native input: audit-addon win32/${localArch} ${code}\n`,
            `${code}: unexpected stderr`);
    }
    writeFileSync(file, pe());
    const result = runInActions('audit', file, 'win32');
    assert.equal(result.status, 0);
    assert.ok(result.stdout === '', 'successful audit: unexpected stdout');
    assert.ok(result.stderr === '', 'successful audit: unexpected stderr');
});

test('staging reports which runtime target mismatched without echoing input values', () => {
    const wrongPlatform = process.platform === 'win32' ? 'darwin' : 'win32';
    const publicPlatform = ['linux', 'android', 'darwin', 'win32'].includes(process.platform) ? process.platform : 'unknown';
    const cases = [
        [[wrongPlatform, process.arch, process.versions.modules], `${wrongPlatform}/${localArch} TARGET_PLATFORM`],
        [[process.platform, 'private-arch', process.versions.modules], `${publicPlatform}/unknown TARGET_ARCH`],
        [[process.platform, process.arch, 'private-abi'], `${publicPlatform}/${localArch} TARGET_ABI`],
    ];
    for (const [args, diagnosis] of cases) {
        const result = runInActions('stage', ...args);
        assert.equal(result.status, 1);
        assert.ok(result.stdout === '', `${diagnosis}: unexpected stdout`);
        assert.ok(result.stderr === `Native input: stage-addon ${diagnosis}\n`,
            `${diagnosis}: unexpected stderr`);
    }
});
