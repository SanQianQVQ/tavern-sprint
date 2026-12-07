import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireOfflineInstallLock, acquirePairedToolLock, lockInstallManifest } from './update-lock.js';
import { ensureUpdateDirectory, PAIR_JOURNAL, PAIR_PENDING } from './update-common.js';

async function exists(file) {
    try { await fs.lstat(file); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Only the manual ZIP tools own this gate. Existing update runners already own
// process.lock and run their candidate tools under the transaction's own rules.
export async function withOfflineInstallLock(root, operation) {
    root = await fs.realpath(root);
    const directory = await ensureUpdateDirectory(root);
    const releaseProcess = acquireOfflineInstallLock(root);
    try {
        const release = acquirePairedToolLock(root);
        try {
            for (const name of ['transaction.json', PAIR_JOURNAL]) {
                if (await exists(path.join(directory, name))) {
                    throw new Error('存在未完成的更新事务；请先用当前已安装版本恢复，再更换 ZIP');
                }
            }
            for (const name of ['pending.json', PAIR_PENDING]) {
                if (await exists(path.join(directory, name))) {
                    throw new Error('存在已暂存的在线更新；请先用当前已安装版本取消，再更换 ZIP');
                }
            }
            return await operation();
        } finally { release(); }
    } finally { releaseProcess(); }
}

export function isOfflineInstall() {
    return Boolean(lockInstallManifest());
}

export { verifyInstalledFiles } from './offline-files.js';
