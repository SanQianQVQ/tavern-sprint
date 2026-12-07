#!/usr/bin/env node
import path from 'node:path';
import { isOfflineInstall, withOfflineInstallLock } from '../server/offline-install.js';

const root = process.argv[2];
if (!root) {
    console.error('Usage: node tools/uninstall.js /absolute/path/to/SillyTavern\nStop SillyTavern, run this command, then remove its TavernSprint server plugin before restarting.');
    process.exitCode = 1;
} else {
    try {
        const preserveUpdater = process.env.TAVERN_SPRINT_UPDATE_APPLY === '1';
        const uninstall = async () => {
            const { removePatch } = await import('../server/patch.js');
            await removePatch(path.resolve(root), {preserveUpdater});
        };
        if (isOfflineInstall() && !preserveUpdater) await withOfflineInstallLock(root, uninstall);
        else await uninstall();
        console.log('TavernSprint source adapters removed. Remove the server plugin before restarting to prevent reinstalling it.');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
