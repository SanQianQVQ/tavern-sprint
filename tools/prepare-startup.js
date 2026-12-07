#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { lockInstallManifest } from '../server/update-lock.js';
import { verifyInstalledFiles, withOfflineInstallLock } from '../server/offline-install.js';

const [root, option, ...extra] = process.argv.slice(2);
if (!root || (option !== undefined && option !== '--check') || extra.length) {
    console.error('Usage: node tools/prepare-startup.js /absolute/path/to/SillyTavern [--check]\nConfirm deployment terms in the TavernSprint web page using a SillyTavern administrator account.');
    process.exitCode = 1;
} else {
    try {
        const offline = lockInstallManifest();
        if (option === '--check' && !offline) throw new Error('--check requires an official TavernSprint backend ZIP');
        const prepare = async () => {
            if (offline) {
                const { checkUpdatePatchSource } = await import('../server/update-patch.js');
                await checkUpdatePatchSource(root, {staged:option === '--check'});
            }
            if (option === '--check') {
                console.log('ZIP 平台、宿主更新锁与启动适配检查通过');
                return;
            }
            const { prepareStartup } = await import('../server/prepare-startup.js');
            const outcomes = await prepareStartup(root);
            if (outcomes.consentRequired && outcomes.prepared) console.error('Optimization adapters are prepared but remain inactive until consent. Start SillyTavern and open TavernSprint as an administrator to review and confirm in the web page.');
            console.log(JSON.stringify(outcomes, null, 2));
            if (!outcomes.prepared) process.exitCode = 1;
        };
        if (offline && (option === '--check' || !process.env.TAVERN_SPRINT_PAIR_BOOT_ID)) {
            await verifyInstalledFiles(fileURLToPath(new URL('../', import.meta.url)), offline);
            await withOfflineInstallLock(root, prepare);
        } else await prepare();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
