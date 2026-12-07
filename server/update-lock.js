import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// The startup runner substitutes a path to its immutable host-side bundle.
const runnerLock = null;
let offlineInstall;

const runtimeLeases = globalThis[Symbol.for('TavernSprint.runtimeUpdateLeases')] ??= new Map();

export const usesSystemFlock = process.platform === 'linux' || process.platform === 'android';

export const packagedFlock = `native-lock/${process.platform}-${process.arch}/flock`;

export function lockInstallManifest() {
    if (offlineInstall !== undefined) return offlineInstall;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(new URL('../install-manifest.json', import.meta.url), 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT') return offlineInstall = null;
        throw error;
    }
    if (manifest?.schemaVersion !== 1 || manifest.component !== 'backend' ||
        !Array.isArray(manifest.platforms) || !manifest.files || typeof manifest.files !== 'object') {
        throw new Error('无法识别服务器 ZIP 安装清单；请重新解压官方服务器 ZIP');
    }
    const abi = Number(process.versions.modules);
    const supported = manifest.platforms.some(target => target?.platform === process.platform && target.arch === process.arch &&
        (usesSystemFlock ? target.nodeModuleAbis === undefined : Array.isArray(target.nodeModuleAbis) && target.nodeModuleAbis.includes(abi)));
    if (!supported) throw new Error(`此服务器 ZIP 不支持当前平台 ${process.platform}/${process.arch}（Node ABI ${abi}）`);
    return offlineInstall = manifest;
}

let systemFlock;
function flockCommand() {
    if (systemFlock) return systemFlock;
    if (runnerLock === 'flock') return systemFlock = runnerLock;
    if (runnerLock) return systemFlock = fileURLToPath(new URL(runnerLock, import.meta.url));
    if (!lockInstallManifest()) return systemFlock = 'flock';
    return systemFlock = fileURLToPath(new URL(`../${packagedFlock}`, import.meta.url));
}
export function hasRuntimeUpdateLease(root) { return runtimeLeases.has(fs.realpathSync(root)); }

function tryKernelLock(fd) {
    if (!usesSystemFlock) {
        try { require(runnerLock || 'fs-ext-extra-prebuilt').flockSync(fd, 'exnb'); return true; }
        catch (error) {
            if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return false;
            throw error;
        }
    }
    // flock locks the inherited open file description, not the helper PID.
    // Our descriptor keeps ownership after the short-lived helper exits.
    const command = flockCommand();
    const result = spawnSync(command, ['-n', '3'], {stdio:['ignore', 'ignore', 'pipe', fd], encoding:'utf8'});
    if (result.error && command !== 'flock') {
        throw new Error('无法运行服务器 ZIP 的 flock；请检查本机系统依赖和可执行权限，或换用支持此平台的包', {cause:result.error});
    }
    if (result.error?.code === 'ENOENT' && process.platform === 'android') {
        throw new Error('未找到系统 flock 命令，请确认酒馆启动环境的 PATH 包含 flock；使用 Termux 时可运行 pkg install util-linux', {cause:result.error});
    }
    if (result.error) throw result.error;
    if (result.status === 0) return true;
    if (result.status === 1 && !result.stderr.trim()) return false;
    throw new Error(`无法取得系统文件锁：${result.stderr.trim() || `flock exited ${result.status}`}`);
}

const busy = message => Object.assign(new Error(message), {status:409, code:'UPDATE_LOCK_BUSY'});

function acquireKernelLock(file, message) {
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
        if (!tryKernelLock(fd)) throw busy(message);
        return fd;
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

// A child may outlive the startup process that owns process.lock.
export function acquirePairedToolLock(root) {
    const fd = acquireKernelLock(path.join(root,'.tavern-sprint-updates/pair-tools.lock'),
        '配对更新工具仍在运行；请等待其退出后再启动酒馆以恢复原版本');
    return () => fs.closeSync(fd);
}

// Preparation checks the actual primitive before installing the startup hook.
// A busy gate is supported; do not inspect or alter the owner's diagnostics.
export function checkUpdateLockSupport(root) {
    const fd = fs.openSync(path.join(root, '.tavern-sprint-updates/process.lock'), 'a+', 0o600);
    try { tryKernelLock(fd); }
    finally { fs.closeSync(fd); }
}

function rejectLegacyRecords(directory) {
    for (const name of ['runtime.json', 'apply.json']) {
        let previous;
        try { previous = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (previous?.version === 2) continue; // Diagnostics, not ownership.
        // A bare PID cannot establish ownership across container namespaces,
        // even if it equals our PID or kill(pid, 0) reports ESRCH locally.
        throw busy(`旧版 ${name} 无法判断是否仍在运行；请先停止所有共享此酒馆目录的旧实例，再备份移走该旧记录，完成一次性内核锁迁移`);
    }
}

function acquireProcessLock(directory) {
    const fd = acquireKernelLock(path.join(directory, 'process.lock'), '已有酒馆或更新进程运行，请先停止该实例再操作');
    try { rejectLegacyRecords(directory); }
    catch (error) { fs.closeSync(fd); throw error; }
    return fd;
}

export function acquireOfflineInstallLock(root) {
    const fd = acquireProcessLock(path.join(root, '.tavern-sprint-updates'));
    return () => fs.closeSync(fd);
}

// The inode is permanent. Unlinking/replacing it would let two processes lock
// different files under the same name. The kernel releases ownership on exit,
// including SIGKILL, independently of PID and container namespaces.
export function acquireUpdateLock(root) {
    root = fs.realpathSync(root);
    const directory = path.join(root, '.tavern-sprint-updates');
    const fd = acquireProcessLock(directory);
    try {
        // We own the gate and have checked all legacy records before changing any.
        for (const name of ['runtime.json', 'apply.json']) fs.rmSync(path.join(directory, name), {force:true});
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
    const token = randomUUID();
    const owned = new Set();
    let released = false;
    function clear(name) {
        const file = path.join(directory, name);
        try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        owned.delete(name);
        if (name === 'runtime.json' && runtimeLeases.get(root) === lease) runtimeLeases.delete(root);
    }
    const lease = {
        record(name) {
            if (released) throw new Error('Update lease already released');
            owned.add(name);
            const file = path.join(directory, name), temporary = `${file}.${token}.tmp`;
            try {
                fs.writeFileSync(temporary, JSON.stringify({version:2,pid:process.pid,token}), {flag:'wx',mode:0o600});
                fs.renameSync(temporary, file);
                if (name === 'runtime.json') runtimeLeases.set(root, lease);
            } finally { fs.rmSync(temporary, {force:true}); }
        },
        clear,
        release() {
            if (released) return;
            released = true;
            if (runtimeLeases.get(root) === lease) runtimeLeases.delete(root);
            try { for (const name of owned) clear(name); }
            finally { fs.closeSync(fd); }
        },
    };
    return lease;
}
