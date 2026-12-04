// Copied outside the plugin. Only built-ins are imported here; the standalone
// runner and its immutable native-lock bundle survive plugin directory swaps.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BOOTSTRAP_MARKER = 'TavernSprint kernel update lease v1';

export async function beforeServerStart(pluginPath) {
    try {
        const root = process.cwd();
        const directory = path.join(root, '.tavern-sprint-updates');
        const runner = fs.existsSync(path.join(directory, 'runner')) ? 'runner' : 'runner-previous';
        const { applyBeforeServerStart } = await import(pathToFileURL(path.join(directory, runner, 'server/update-transaction.js')).href);
        const result = await applyBeforeServerStart(root, {pluginRoot:path.resolve(root, pluginPath)});
        if (result.applied) console.log('[TavernSprint] 服务器更新已应用');
        if (result.rolledBack) console.error('[TavernSprint] 更新失败，已恢复旧版本并继续启动');
    } catch (error) {
        process.exitCode = 1;
        throw error;
    }
}
