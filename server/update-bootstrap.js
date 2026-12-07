// Copied outside the plugin. Only built-ins are imported here; the standalone
// runner and its immutable native-lock bundle survive plugin directory swaps.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BOOTSTRAP_MARKER = 'TavernSprint kernel update lease v1';
export const PAIRED_BOOTSTRAP_MARKER = 'TavernSprint paired startup v1';

function pairedBoot(root, pair) {
    let activated = false, ready = false, failure;
    const expectedEntry = path.resolve(root,pair.pluginEntry);
    return {
        get ready() { return ready; },
        activate(url) {
            if (fileURLToPath(url) !== expectedEntry) throw new Error('配对更新的服务器插件加载位置不符');
            activated = true;
        },
        requirePlugin() {
            if (!activated) throw new Error('新版本 TavernSprint 服务器插件未成功激活');
        },
        async listening() {
            this.requirePlugin();
            await pair.commit();
            ready = true;
            console.log('[TavernSprint] 前端与服务器已配对更新');
        },
        fail(error) {
            if (ready) throw error;
            // The candidate's modules may already be in memory. Never fall back
            // within this process after a candidate reached native startup.
            return failure ??= (async () => {
                console.error('[TavernSprint] 候选版本启动失败:',error);
                try { await pair.rollback(error); }
                catch (restoreError) { console.error('[TavernSprint] 恢复未完成，下次启动将重试:',restoreError); }
                process.exit(1);
            })();
        },
    };
}

export async function beforeServerStart(pluginPath) {
    try {
        const root = process.cwd();
        const directory = path.join(root, '.tavern-sprint-updates');
        const runner = fs.existsSync(path.join(directory, 'runner')) ? 'runner' : 'runner-previous';
        const { applyBeforeServerStart } = await import(pathToFileURL(path.join(directory, runner, 'server/update-transaction.js')).href);
        const result = await applyBeforeServerStart(root, {pluginRoot:path.resolve(root, pluginPath)});
        if (result.applied) console.log('[TavernSprint] 服务器更新已应用');
        if (result.rolledBack) console.error('[TavernSprint] 更新失败，已恢复旧版本并继续启动');
        if (result.pair) {
            return globalThis[Symbol.for('TavernSprint.pairedBoot')] = pairedBoot(root,result.pair);
        }
    } catch (error) {
        process.exitCode = 1;
        throw error;
    }
}
