import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { runNative } from './offline-native-errors.mjs';

const utilLinux = {
    name: 'util-linux-2.42.4',
    archive: 'util-linux-2.42.4.tar.xz',
    url: 'https://www.kernel.org/pub/linux/utils/util-linux/v2.42/util-linux-2.42.4.tar.xz',
    sha256: 'fbd62a100ab7bb8746ba0661255c3c48185b1e9021507c624da01fbc696330ec',
};
const musl = {
    name: 'musl-1.2.6',
    archive: 'musl-1.2.6.tar.gz',
    url: 'https://distfiles.alpinelinux.org/distfiles/v3.24/musl-1.2.6.tar.gz',
    sha256: 'd585fd3b613c66151fc3249e8ed44f77020cb5e6c1e635a616d3f9f82460512a',
};

function run(file, args, cwd, env) {
    const result = spawnSync(file, args, {cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
    if (result.status !== 0) {
        const diagnostic = (result.stderr || result.stdout || '').split(cwd).join('<build>')
            .replace(/\/(?:home|Users|runner|github\/workspace)\/[^\s"'()]*/g, '<local-path>');
        throw new Error(`${path.basename(file)} failed: ${diagnostic.trim().slice(-4000)}`);
    }
    return result.stdout;
}

async function unpack(source, build, output) {
    const response = await fetch(source.url);
    assert(response.ok, `failed to fetch ${source.name}: ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash('sha256').update(archive).digest('hex'), source.sha256, `wrong source for ${source.name}`);
    writeFileSync(path.join(output, source.archive), archive);
    run('tar', ['-xf', path.join(output, source.archive)], build);
    return path.join(build, source.name);
}

async function buildFlock(platform, arch, output) {
    assert.equal(process.platform, 'linux', 'build flock on Linux');
    assert(['linux', 'android'].includes(platform) && ['x64', 'arm64'].includes(arch), 'unknown flock target');
    const build = mkdtempSync(path.join(os.tmpdir(), 'flock-source-'));
    const sources = path.join(output, 'native-lock');
    const target = path.join(sources, `${platform}-${arch}`);
    mkdirSync(target, {recursive: true});
    try {
        const util = await unpack(utilLinux, build, sources);
        const makeJobs = ['-j', String(os.availableParallelism())];
        const cflags = `-O2 -ffile-prefix-map=${build}=.`;
        // Upstream has no --enable-flock override. Keep its normal feature
        // detection, then build only the flock target and its prerequisites.
        const configure = ['--disable-asciidoc', '--disable-nls', '--disable-shared',
            '--disable-pylibmount', '--disable-liblastlog2', '--without-systemd', '--without-udev',
            '--without-selinux', '--without-audit', '--without-cap-ng', '--without-ncursesw',
            '--without-ncurses', '--without-tinfo', '--without-readline'];
        const buildTriple = run('gcc', ['-dumpmachine'], build).trim();
        let env;
        let strip;
        let readelf;
        if (platform === 'linux') {
            assert.equal(process.arch, arch, 'Linux flock must be built on its native architecture');
            const libc = await unpack(musl, build, sources);
            const prefix = path.join(build, 'musl');
            run('./configure', [`--prefix=${prefix}`, '--disable-shared'], libc, {...process.env, CFLAGS: cflags});
            run('make', makeJobs, libc);
            run('make', ['install'], libc);
            copyFileSync(path.join(libc, 'COPYRIGHT'), path.join(sources, 'LICENSE-musl'));
            env = {...process.env, CC: path.join(prefix, 'bin/musl-gcc'),
                CFLAGS: `${cflags} -idirafter /usr/include -idirafter /usr/include/${buildTriple}`, LDFLAGS: '-static'};
            strip = 'strip';
            readelf = 'readelf';
        } else {
            const triple = arch === 'x64' ? 'x86_64-linux-android' : 'aarch64-linux-android';
            const toolchain = path.join(process.env.ANDROID_SDK_ROOT, 'ndk/28.2.13676358/toolchains/llvm/prebuilt/linux-x86_64/bin');
            env = {...process.env, CC: path.join(toolchain, `${triple}24-clang`), CFLAGS: cflags,
                AR: path.join(toolchain, 'llvm-ar'), RANLIB: path.join(toolchain, 'llvm-ranlib')};
            configure.push(`--build=${buildTriple}`, `--host=${triple}`);
            strip = path.join(toolchain, 'llvm-strip');
            readelf = path.join(toolchain, 'llvm-readelf');
        }
        run('./configure', configure, util, env);
        // Libtool's -static selects static libtool archives, not a static ELF.
        // Keep the compiler's -static for configure probes; use libtool's
        // -all-static only for the Linux target's actual build.
        const linkFlags = platform === 'linux' ? ['LDFLAGS=-all-static'] : [];
        run('make', [...makeJobs, ...linkFlags, 'flock'], util, env);
        const flock = path.join(target, 'flock');
        copyFileSync(path.join(util, 'flock'), flock);
        run(strip, ['--strip-all', flock], build);
        chmodSync(flock, 0o755);
        const binary = readFileSync(flock);
        assert.equal(binary.toString('binary', 0, 4), '\x7fELF', 'not ELF');
        assert.equal(binary.readUInt16LE(18), arch === 'x64' ? 62 : 183, 'wrong flock architecture');
        assert(!/\/(?:home|Users|github\/workspace|private\/(?:tmp|var)|tmp\/flock-source-)\//.test(binary.toString('latin1'))
            && !binary.includes(build), 'build-user directory in flock');
        const elf = run(readelf, ['-l', '-d', flock], build);
        const needed = Array.from(elf.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/g), match => match[1]);
        if (platform === 'linux') {
            assert(!elf.includes('INTERP') && !needed.length, 'Linux flock must be statically linked');
            checkFlock(flock);
        } else {
            assert(elf.includes('/system/bin/linker64') && needed.includes('libc.so')
                && needed.every(lib => ['libc.so', 'libdl.so', 'libm.so'].includes(lib)), 'Android flock must use only platform Bionic libraries');
        }
        for (const license of ['GPL-2.0-or-later', 'LGPL-2.1-or-later', 'BSD-3-Clause']) {
            copyFileSync(path.join(util, `Documentation/licenses/COPYING.${license}`), path.join(sources, `COPYING-util-linux-${license}`));
        }
        writeFileSync(path.join(output, 'platforms.json'), JSON.stringify([{platform, arch}]));
    } finally {
        rmSync(build, {recursive: true, force: true});
    }
}

function checkFlock(flock) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'flock-check-'));
    const file = path.join(dir, 'lock');
    const first = openSync(file, 'a+');
    const second = openSync(file, 'a+');
    function tryLock(fd, expected) {
        const attempt = spawnSync(flock, ['-n', '3'], {stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8'});
        assert.ifError(attempt.error);
        assert.equal(attempt.stderr, '');
        assert.equal(attempt.status, expected);
    }
    try {
        try {
            tryLock(first, 0);
            tryLock(second, 1);
        } finally {
            closeSync(first);
        }
        tryLock(second, 0);
    } finally {
        closeSync(second);
        rmSync(dir, {recursive: true, force: true});
    }
}

const [command, ...args] = process.argv.slice(2);
const stage = new Map([['build', 'build-flock'], ['check', 'check-flock']]);
const [platform, arch] = command === 'build' ? args : [process.platform, process.arch];
await runNative(stage.get(command) ?? 'flock-usage', platform, arch, async () => {
    if (command === 'build') {
        await buildFlock(args[0], args[1], path.resolve(args[2]));
    } else if (command === 'check') {
        checkFlock(path.resolve(args[0]));
    } else {
        throw new Error('unknown native flock operation');
    }
});
