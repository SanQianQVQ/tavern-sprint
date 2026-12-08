import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PAIR_JOURNAL as JOURNAL, PAIR_PENDING, PAIR_STATE, ZIP_PAIR_VERSION, ZIP_DIGEST, commandOptions, inspectRepository, readJson, replaceRunner, updateDirectory, updateError, updateFiles, writeJson, writeText } from './update-common.js';
import { acquirePairedToolLock } from './update-lock.js';
import { readPublishedZipRelease, verifyPublishedUpdateRelease } from './update-releases.js';

const COMMIT = /^[a-f0-9]{40}$/;
const STAGE = /^stage-[\w-]+$/;
const TRANSACTION = /^[a-f0-9-]{36}$/;
const PROTOCOL = 1;
export const PAIRED_BOOT = "globalThis[Symbol.for('TavernSprint.pairedBoot')]";

const app = 'const app = express();';
const listen = '    .then(() => new ServerStartup(app, cliArgs).start())';
const started = '    serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });';
const tasks = '    .then(postSetupTasks);';
export const pairedStartupRecords = [
    { original:app, replacement:`${app}
// TavernSprint paired startup admission
const tavernSprintPairedBoot = ${PAIRED_BOOT};
if (tavernSprintPairedBoot) app.use((req, res, next) => {
    if (tavernSprintPairedBoot.ready) return next();
    res.set('Cache-Control', 'no-store');
    return res.sendStatus(503);
});` },
    { original:listen, replacement:`    // TavernSprint paired startup activation
    .then(() => tavernSprintPairedBoot?.requirePlugin())
${listen}` },
    { original:started, replacement:`${started}
    // TavernSprint paired startup acknowledgement
    await tavernSprintPairedBoot?.listening();` },
    { original:tasks, replacement:`    .then(postSetupTasks)
    // TavernSprint paired startup failure
    .catch(error => {
        if (tavernSprintPairedBoot) return tavernSprintPairedBoot.fail(error);
        throw error;
    });` },
];

const name = value => typeof value === 'string' && Boolean(value) && !/^[.]|[/\\:\0]|[. ]$/.test(value);
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');
async function stat(file) {
    try { return await fs.lstat(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function directoryAt(root, file, { missing = false } = {}) {
    const location = path.resolve(root, file);
    const remainder = path.relative(root, location), parts = remainder.split(path.sep);
    if (parts[0] === '..' || path.isAbsolute(remainder) || !remainder) throw updateError('配对更新路径越界');
    let next = root;
    for (const part of parts) {
        next = path.join(next, part);
        const entry = await stat(next);
        if (!entry?.isDirectory()) {
            if (!entry && missing && next === location) return location;
            throw updateError('配对更新目标必须位于普通目录中，不能使用符号链接');
        }
    }
    return location;
}
async function readRecord(file, fallback) {
    const entry = await stat(file);
    if (!entry) return fallback;
    if (!entry.isFile()) throw updateError('配对更新记录必须是普通文件');
    return readJson(file, fallback);
}
async function effectiveDataRoot(dataRoot, root) {
    if (typeof dataRoot !== 'string' || !dataRoot) throw updateError('无法确认酒馆的数据目录');
    const location = path.resolve(root, dataRoot);
    if (!(await stat(location))?.isDirectory()) throw updateError('酒馆数据目录必须是普通目录，不能是符号链接');
    return fs.realpath(location);
}
export async function readPairedAccountsEnabled(root) {
    const { getConfigValue } = await import(pathToFileURL(path.join(root, 'src/util.js')).href);
    return Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
}
function frontendBase(root, frontend, dataRoot) {
    if (typeof frontend?.global !== 'boolean' || !name(frontend.extensionName)) throw updateError('配对更新前端扩展目录无效');
    return frontend.global ? [root, 'public/scripts/extensions/third-party'] : [dataRoot, 'default-user/extensions'];
}
const officialManifest = manifest => /^https:\/\/github\.com\/sanqianqvq\/tavern-sprint(?:\.git)?\/?$/i.test(manifest?.homePage);
async function rejectNamedShadow(extensions, extensionName) {
    const sameName = await stat(path.join(extensions, extensionName));
    if (sameName?.isDirectory() || sameName?.isSymbolicLink()) throw updateError('有用户扩展会覆盖全局 TavernSprint；请先移除重复安装');
}
async function rejectGlobalShadows(dataRoot, extensionName) {
    for (const user of await fs.readdir(dataRoot, { withFileTypes:true })) {
        if (!user.isDirectory() && !user.isSymbolicLink()) continue;
        const extensions = path.join(dataRoot, user.name, 'extensions');
        const entry = await stat(extensions);
        if (!entry) continue;
        if (!user.isDirectory() || !entry.isDirectory()) throw updateError('无法排除用户扩展覆盖：用户扩展目录使用了符号链接');
        await rejectNamedShadow(extensions, extensionName);
        for (const item of await fs.readdir(extensions, { withFileTypes:true })) {
            if (item.isSymbolicLink()) throw updateError('无法排除用户扩展覆盖：用户扩展使用了符号链接');
            if (!item.isDirectory()) continue;
            const manifest = await readRecord(path.join(extensions, item.name, 'manifest.json'), null).catch(error => {
                if (!(error instanceof SyntaxError)) throw error;
                return null;
            });
            if (officialManifest(manifest)) throw updateError('有用户单独安装了 TavernSprint；请先移除重复安装');
        }
    }
}
export async function resolvePairedFrontend(root, frontend, { dataRoot, accountsEnabled, currentUserExtensions } = {}) {
    const realDataRoot = await effectiveDataRoot(dataRoot, root);
    const [boundary, base] = frontendBase(root, frontend, realDataRoot);
    if (!frontend.global && accountsEnabled !== false) throw updateError('仅关闭用户账号时，才可配对更新默认用户的前端扩展');
    if (frontend.global) {
        if (currentUserExtensions === undefined) {
            await rejectGlobalShadows(realDataRoot, frontend.extensionName);
        } else {
            const relative = path.relative(path.resolve(root, dataRoot), path.resolve(root, currentUserExtensions));
            const extensions = await directoryAt(realDataRoot, relative, { missing: true });
            await rejectNamedShadow(extensions, frontend.extensionName);
        }
    }
    return directoryAt(boundary, path.join(base, frontend.extensionName));
}

export function pairRunnerOutput(directory, id) {
    if (!TRANSACTION.test(id)) throw updateError('配对更新事务编号无效');
    const recovery = path.join(directory, `pair-recovery-${id}`);
    return { recovery, nextRunner:path.join(recovery,'next-runner'), nextBootstrap:path.join(recovery,'next-bootstrap.mjs') };
}
export async function mainHasPairedStartup(root) {
    const file = path.join(root,'src/server-main.js');
    if (!(await stat(file))?.isFile()) return false;
    const source = (await fs.readFile(file,'utf8')).replaceAll('\r\n','\n');
    return pairedStartupRecords.every(record => source.includes(record.replacement));
}
function validatePending(pending) {
    if ((pending?.version !== PROTOCOL && pending?.version !== ZIP_PAIR_VERSION) || typeof pending.dataRoot !== 'string' || !path.isAbsolute(pending.dataRoot)
        || typeof pending.accountsEnabled !== 'boolean'
        || typeof pending.server?.pluginPath !== 'string' || !pending.server.pluginPath.startsWith('plugins/')
        || !name(pending.server.pluginPath.slice(8))
        || !STAGE.test(pending.server?.stage) || !STAGE.test(pending.frontend?.stage) || pending.frontend.stage === pending.server.stage
        || !COMMIT.test(pending.server?.previousCommit) || !COMMIT.test(pending.frontend?.previousCommit)
        || !COMMIT.test(pending.release?.commit) || !['stable','preview'].includes(pending.release?.channel)) {
        throw updateError('配对更新暂存记录无效');
    }
    if (pending.version === ZIP_PAIR_VERSION) {
        if (pending.server.previousCommit !== pending.frontend.previousCommit
            || typeof pending.runtime?.hostVersion !== 'string' || typeof pending.runtime.node !== 'string'
            || typeof pending.runtime.platform !== 'string' || typeof pending.runtime.arch !== 'string'
            || !Number.isSafeInteger(pending.runtime.abi)
            || [pending.server,pending.frontend].some(part =>
                !ZIP_DIGEST.test(part.previousManifest) || !ZIP_DIGEST.test(part.newManifest)
                || !Number.isSafeInteger(part.asset?.id) || part.asset.id <= 0
                || !Number.isSafeInteger(part.asset.size) || part.asset.size <= 0
                || !/^sha256:[a-f0-9]{64}$/.test(part.asset.digest))) {
            throw updateError('ZIP 配对更新暂存记录无效');
        }
    }
    frontendBase('', pending.frontend, '');
}
async function pairLocations(root, directory, pending, id, { dataRoot, pluginRoot, recovering = false }) {
    validatePending(pending);
    dataRoot = await effectiveDataRoot(dataRoot, root);
    if (dataRoot !== pending.dataRoot) throw updateError('暂存与本次启动的数据目录不同；请使用原启动配置恢复或重新暂存');
    const server = await directoryAt(root, pending.server.pluginPath, {missing:recovering});
    if (pluginRoot && server !== pluginRoot) throw updateError('配对更新与启动的服务器插件路径不一致');
    const [boundary, base] = frontendBase(root, pending.frontend, dataRoot);
    const frontend = await directoryAt(boundary, path.join(base,pending.frontend.extensionName), {missing:recovering});
    const worktree = async (target, stage, previousCommit) => {
        const parent = path.dirname(target), workspace = `.tavern-sprint-pair-${id}`;
        const work = await directoryAt(parent, workspace, {missing:true});
        return {
            target, workspace:work, stage:path.join(directory,stage), previousCommit,
            candidate:path.join(work,'candidate'), previous:path.join(work,'previous'),
            failed:path.join(work,'failed'),
        };
    };
    const outputs=pairRunnerOutput(directory,id);
    await directoryAt(directory,path.basename(outputs.recovery),{missing:!recovering});
    return {
        trees:[await worktree(server,pending.server.stage,pending.server.previousCommit),
            await worktree(frontend,pending.frontend.stage,pending.frontend.previousCommit)],
        ...outputs,
    };
}
async function rollbackTree(tree, runner, zip) {
    const previous = await stat(tree.previous);
    if (!previous) {
        if (zip) return;
        const installed = await inspectRepository(tree.target,runner,undefined,{requireClean:false});
        if (installed.commit !== tree.previousCommit) throw updateError('更新前的插件备份缺失；请从备份恢复后再启动');
        return;
    }
    if (!previous.isDirectory()) throw updateError('配对更新备份必须是普通目录');
    if (await stat(tree.target)) await fs.rename(tree.target, tree.failed);
    await fs.rename(tree.previous,tree.target);
}
async function cleanup(directory, locations) {
    await fs.rm(path.join(directory, PAIR_PENDING), {force:true});
    for (const tree of locations.trees) {
        await fs.rm(tree.workspace, {recursive:true,force:true});
        await fs.rm(tree.stage, {recursive:true,force:true});
    }
    await fs.rm(path.join(directory,JOURNAL), {force:true});
    await fs.rm(locations.recovery, {recursive:true,force:true});
}
async function promoteRunner(directory, locations) {
    if (await stat(locations.nextRunner)) await replaceRunner(directory,locations.nextRunner);
    await writeText(path.join(directory,'bootstrap.mjs'),await fs.readFile(locations.nextBootstrap));
}
async function finishReadyPair(directory, locations) {
    try {
        await promoteRunner(directory,locations);
        await cleanup(directory,locations);
    } catch (error) {
        console.error('[TavernSprint update] 配对已确认，更新文件整理将在下次启动重试:',error.message);
    }
}
async function failState(directory, previous, release, message, cause, { failedBeforeSwap = false } = {}) {
    const record = { ...previous, state:'failed', failedCommit:COMMIT.test(release?.commit) ? release.commit : '', message };
    if (failedBeforeSwap) record.failedBeforeSwap = true;
    else delete record.failedBeforeSwap;
    await writeJson(path.join(directory,PAIR_STATE), record);
    console.error('[TavernSprint update]', failedBeforeSwap ? `ZIP 更新未应用：${message}` : message, cause);
}

export async function runPairedTool(root, id, action) {
    if (!TRANSACTION.test(id) || !['uninstall','prepare-startup'].includes(action)) {
        throw updateError('配对更新工具参数无效');
    }
    // The launcher is the process that writes. Hold the descriptor until it
    // exits, even if the startup process has already died.
    acquirePairedToolLock(root);
    const journal = await readRecord(path.join(updateDirectory(root),JOURNAL),null);
    if (journal?.id !== id || journal.phase !== 'prepared') throw updateError('配对更新事务已结束，工具未运行');
    validatePending(journal.pending);
    const tools = await directoryAt(root,path.join(journal.pending.server.pluginPath,'tools'));
    const file = path.join(tools,`${action}.js`);
    if (!(await stat(file))?.isFile()) throw updateError('配对更新工具必须是普通文件');
    process.argv.splice(1,process.argv.length,file,root);
    await import(pathToFileURL(file).href);
}

/**
 * The live bootstrap and runner are never replaced before acknowledgement.
 * The journal lives outside both Git directories and is independent of the candidate.
 */
export async function applyPairedUpdate(root, directory, { pluginRoot, runner, dataRoot, boot, snapshot, restore, fetchImpl }) {
    const journalFile = path.join(directory,JOURNAL);
    const pendingFile = path.join(directory,PAIR_PENDING);
    const saved = await readRecord(journalFile,null);
    if (!boot) {
        if (saved || await stat(pendingFile)) throw updateError('配对更新必须由酒馆的正常启动流程应用或恢复');
        return null;
    }
    if (saved) {
        const locations = await pairLocations(root,directory,saved.pending,saved.id,{dataRoot,pluginRoot,recovering:true});
        if (saved.phase === 'committed') {
            await finishReadyPair(directory,locations);
            return {applied:true,rolledBack:false};
        }
        await recover(saved,locations,'上次配对更新未确认启动');
        return {applied:false,rolledBack:true};
    }
    if (!await stat(pendingFile)) return null;

    const previousState = await readRecord(path.join(directory,PAIR_STATE),{channel:'stable',release:null,state:'idle'});
    let pending, locations, journal;
    try {
        pending = await readRecord(pendingFile);
        if (await stat(path.join(directory,'pending.json')) || await stat(path.join(directory,'transaction.json'))) {
            throw updateError('已有旧版服务器更新等待应用；请先完成该更新后重新暂存配对版本');
        }
        const id = randomUUID();
        locations = await pairLocations(root,directory,pending,id,{dataRoot,pluginRoot});
        const accountsEnabled = await readPairedAccountsEnabled(root);
        if (accountsEnabled !== pending.accountsEnabled) throw updateError('酒馆用户账号设置已变化，请重新暂存');
        await resolvePairedFrontend(root,pending.frontend,{dataRoot,accountsEnabled});
        if (!await mainHasPairedStartup(root)) throw updateError('酒馆尚未安装配对更新启动适配');
        const signal = AbortSignal.timeout(15_000);
        if (pending.version === ZIP_PAIR_VERSION) {
            const published = await readPublishedZipRelease(pending.release,{signal,fetchImpl});
            const { sameZipRuntime, validateZipTree, zipRuntime } = await import('./update-zip-identity.js');
            if (!sameZipRuntime(await zipRuntime(root),pending.runtime)) {
                throw updateError('暂存后的 SillyTavern 或 Node.js 运行环境已变化，请重新暂存 ZIP');
            }
            if (published.release.version !== pending.release.version || published.release.channel !== pending.release.channel) {
                throw updateError('暂存的 ZIP 发布已变化，请重新检查');
            }
            for (const [index, component, part] of [[0,'backend',pending.server],[1,'frontend',pending.frontend]]) {
                const tree = locations.trees[index];
                await directoryAt(directory,path.basename(tree.stage));
                const official = published.assets[component];
                if (['id','size','digest'].some(key => part.asset[key] !== official[key])) {
                    throw updateError('暂存的官方 ZIP 资产已变化，请重新检查');
                }
                const expected = {component,pairProtocol:PROTOCOL,dataEpoch:PROTOCOL};
                await validateZipTree(tree.target,{...expected,commit:part.previousCommit,sha256:part.previousManifest});
                await validateZipTree(tree.stage,{...expected,commit:pending.release.commit,version:pending.release.version,sha256:part.newManifest});
            }
        } else {
            await verifyPublishedUpdateRelease(pending.release,root,{runner,signal,fetchImpl});
            for (const tree of locations.trees) {
                await directoryAt(directory,path.basename(tree.stage));
                await directoryAt(tree.target,'.git');
                await directoryAt(tree.stage,'.git');
                const installed = await inspectRepository(tree.target,runner,signal);
                if (installed.commit !== tree.previousCommit) throw updateError('暂存后已安装插件的版本发生变化，请重新暂存');
                const staged = await inspectRepository(tree.stage,runner,signal);
                if (staged.commit !== pending.release.commit) throw updateError('暂存插件与正式发布提交不符');
                const manifest = await readRecord(path.join(tree.stage,'manifest.json'));
                if (manifest?.version !== pending.release.version) throw updateError('暂存前端版本与正式发布不符');
            }
        }
        const [server] = locations.trees;
        const manifest = await readRecord(path.join(server.stage,'package.json'));
        const contract = await readRecord(path.join(server.stage,'server/update-release.json'));
        if (manifest?.version !== pending.release.version || contract?.pairProtocol !== PROTOCOL || contract?.dataEpoch !== PROTOCOL) {
            throw updateError('暂存服务器版本或数据兼容性与当前配对协议不符');
        }
        const files = [...new Set([...(await updateFiles(server.target)), ...(await updateFiles(server.stage)),
            'server.js', 'src/server-main.js', 'src/plugin-loader.js', '.tavern-sprint-update-patch.json',
            '.tavern-sprint-consent.json', '.tavern-sprint-updates/policy.json', '.tavern-sprint-updates/state.json',
            '.tavern-sprint-updates/lock-dependencies.json'])];
        const sources = await snapshot(root,files,{secure:true});
        await fs.mkdir(locations.recovery,{mode:0o700});
        await writeJson(path.join(locations.recovery,'sources.json'),sources);
        journal = {id,pending,previousState,phase:'prepared'};
        await writeJson(journalFile,journal);
    } catch (error) {
        const zip = pending?.version === ZIP_PAIR_VERSION;
        const message = zip ? '前后端继续运行原版本。请查看服务器日志，联网后重新检查并暂存。'
            : '配对更新未应用，原版本继续运行。请查看服务器日志后重试。';
        await failState(directory,previousState,pending?.release,message,error,{failedBeforeSwap:zip});
        await fs.rm(pendingFile,{force:true});
        for (const tree of locations?.trees ?? []) {
            try { await fs.rm(tree.stage,{recursive:true,force:true}); }
            catch (error) { console.error('[TavernSprint update] 暂存目录清理失败:',error.message); }
        }
        return {applied:false,rolledBack:false};
    }

    try {
        for (const tree of locations.trees) {
            await fs.mkdir(tree.workspace,{mode:0o700});
            // The data, plugins and global extensions can live on different native volumes.
            await fs.cp(tree.stage,tree.candidate,{recursive:true,verbatimSymlinks:true});
        }
        const options = commandOptions(root);
        const launcher = fileURLToPath(new URL('./update-pair-tool.js',import.meta.url));
        await runner(process.execPath,[launcher,root,journal.id,'uninstall'],{
            ...options, env:{...options.env,TAVERN_SPRINT_UPDATE_APPLY:'1'},
        });
        for (const tree of locations.trees) {
            await fs.rename(tree.target,tree.previous);
            await fs.rename(tree.candidate,tree.target);
        }
        await runner(process.execPath,[launcher,root,journal.id,'prepare-startup'],{
            ...options, env:{...options.env,TAVERN_SPRINT_PAIR_BOOT_ID:journal.id},
        });
        if (!await mainHasPairedStartup(root) || !(await stat(locations.nextRunner))?.isDirectory() || !(await stat(locations.nextBootstrap))?.isFile()
            || (pending.version === ZIP_PAIR_VERSION && !(await stat(path.join(locations.nextRunner,'server/update-zip-identity.js')))?.isFile())) {
            throw updateError('候选版本未安装完整的配对启动适配');
        }
        return {
            applied:false, rolledBack:false,
            pair: {
                pluginEntry:relative(root,path.join(locations.trees[0].target,'server/index.js')),
                async commit() {
                    const { release, frontend } = pending;
                    await writeJson(path.join(directory,PAIR_STATE), {
                        channel:release.channel, release, frontend:{global:frontend.global,extensionName:frontend.extensionName}, state:'idle',
                        message:'前后端更新已完成',
                    });
                    await writeJson(journalFile,{...journal,phase:'committed'});
                    await finishReadyPair(directory,locations);
                },
                rollback: error => recover(journal,locations,error),
            },
        };
    } catch (error) {
        await recover(journal,locations,error);
        return {applied:false,rolledBack:true};
    }

    async function recover(journal, locations, cause) {
        const release = acquirePairedToolLock(root);
        try {
            const records = await readRecord(path.join(locations.recovery,'sources.json'));
            if (!Array.isArray(records)) throw updateError('配对更新恢复快照缺失；请从备份恢复后再启动');
            const zip = journal.pending.version === ZIP_PAIR_VERSION;
            if (zip) {
                const { validateZipTree } = await import('./update-zip-identity.js');
                for (const [index, component, part] of [[0,'backend',journal.pending.server],[1,'frontend',journal.pending.frontend]]) {
                    const tree = locations.trees[index];
                    const previous = await stat(tree.previous);
                    const expected = {component,pairProtocol:PROTOCOL,dataEpoch:PROTOCOL};
                    await validateZipTree(previous ? tree.previous : tree.target, {
                        ...expected,commit:part.previousCommit,sha256:part.previousManifest,
                    });
                    // A previous tree proves what to restore, not what we may remove.
                    if (previous && await stat(tree.target)) {
                        const { release } = journal.pending;
                        try {
                            await validateZipTree(tree.target,{...expected,commit:release.commit,version:release.version,sha256:part.newManifest});
                        } catch (error) {
                            throw new Error('无法确认当前插件目录属于本次 ZIP 候选；已保留目录与备份，请检查后再启动',{cause:error});
                        }
                    }
                }
            }
            for (const tree of locations.trees) await rollbackTree(tree,runner,zip);
            await restore(root,records,{secure:true});
            await failState(directory,journal.previousState,journal.pending.release,'配对更新未完成，已恢复原版本。请查看服务器日志后重试。',cause);
            await cleanup(directory,locations);
        } finally {
            release();
        }
    }
}
