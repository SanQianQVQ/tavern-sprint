import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireUpdateLock } from './update-lock.js';
import { PAIR_JOURNAL,PAIR_PENDING,PAIR_STATE,runCommand,readJson,writeJson,ensureUpdateDirectory,commandOptions,inspectRepository,updateFiles,updateError,replaceRunner,writeText } from './update-common.js';

async function exists(file) {try{await fs.lstat(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
const pairedSource = /^(?:server\.js$|public\/|src\/|\.tavern-sprint-[\w-]+\.json$|\.tavern-sprint-updates\/(?:policy|state|lock-dependencies)\.json$)/;
async function sourceTarget(root,file,secure) {
    if(secure) {
        if(typeof file!=='string'||file!==path.posix.normalize(file)||/[:\\\0]/.test(file)
            ||file.split('/').includes('..')||!pairedSource.test(file)) {
            throw updateError('恢复快照包含无效的适配文件路径');
        }
        let location=root;
        const parts=file.split('/');
        for(const [index,part] of parts.entries()) {
            location=path.join(location,part);
            let stat;
            try {stat=await fs.lstat(location);}catch(error){if(error.code==='ENOENT')break;throw error;}
            if(index===parts.length-1 ? !stat.isFile() : !stat.isDirectory())throw updateError(`更新适配目标不是普通文件路径：${file}`);
        }
    }
    return path.join(root,file);
}
async function snapshot(root,files,{secure=false}={}) {
    const records=[];
    for(const file of files) {
        const target=await sourceTarget(root,file,secure);
        let stat;
        try {stat=await fs.lstat(target);}catch(error){if(error.code==='ENOENT'){records.push({file,absent:true});continue;}throw error;}
        if(!stat.isFile() || !(await fs.realpath(target)).startsWith((await fs.realpath(root))+path.sep))throw updateError(`更新适配目标不是酒馆内的普通文件：${file}`);
        records.push({file,mode:stat.mode,data:(await fs.readFile(target)).toString('base64')});
    }
    return records;
}
async function restore(root,records,{secure=false}={}) {
    for(const record of records) {
        const file=await sourceTarget(root,record.file,secure);
        if(record.absent)await fs.rm(file,{force:true});
        else {await fs.mkdir(path.dirname(file),{recursive:true});await writeText(file,Buffer.from(record.data,'base64'),record.mode);}
    }
}
function resolveTransaction(root,directory,value) {
    if(value?.version!==1||typeof value.pluginPath!=='string'||!/^plugins\/[^/\\]+$/.test(value.pluginPath)||path.posix.normalize(value.pluginPath)!==value.pluginPath||!/^stage-[\w-]+$/.test(value.stage)||!/^backup-[\w-]+$/.test(value.backup)||!/^recovery-[\w-]+$/.test(value.recovery))throw updateError('更新事务记录无效，请检查更新目录');
    return {pluginRoot:path.join(root,value.pluginPath),stage:path.join(directory,value.stage),backup:path.join(directory,value.backup),recovery:path.join(directory,value.recovery)};
}
async function recover(root,directory,journal) {
    const locations=resolveTransaction(root,directory,journal);
    const records=await readJson(path.join(locations.recovery,'sources.json'));
    if(!Array.isArray(records))throw updateError('更新恢复快照缺失；请从备份恢复后再启动');
    if(await exists(locations.backup)) {
        if(await exists(locations.pluginRoot))await fs.rename(locations.pluginRoot,path.join(directory,`failed-${randomUUID()}`));
        await fs.rename(locations.backup,locations.pluginRoot);
    }
    await restore(root,records);
    if(await exists(path.join(locations.recovery,'runner'))) {
        const built=path.join(directory,`runner-restore-${randomUUID()}`);
        await fs.cp(path.join(locations.recovery,'runner'),built,{recursive:true});
        await replaceRunner(directory,built);
    }
    if(await exists(path.join(locations.recovery,'bootstrap.mjs')))await writeText(path.join(directory,'bootstrap.mjs'),await fs.readFile(path.join(locations.recovery,'bootstrap.mjs')));
    const previous=await readJson(path.join(directory,'state.json'),{});
    await writeJson(path.join(directory,'state.json'),{...previous,state:'failed',failedCommit:journal.commit,requiresRestart:false,stagedCommit:'',message:'更新未完成，已恢复更新前的插件与源码适配。请查看服务器日志后重试。'});
    await fs.rm(path.join(directory,'pending.json'),{force:true});await fs.rm(path.join(directory,'transaction.json'),{force:true});
    return {applied:false,rolledBack:true};
}
async function apply(root,{pluginRoot,runner=runCommand,boot=false,dataRoot=globalThis.DATA_ROOT,fetchImpl}={}) {
    const directory=await ensureUpdateDirectory(root),journalFile=path.join(directory,'transaction.json');
    if(await exists(path.join(directory,PAIR_JOURNAL)) || await exists(path.join(directory,PAIR_PENDING))) {
        // Keep migration from older lock implementations independent of the paired updater.
        const { applyPairedUpdate }=await import('./update-pair-transaction.js');
        const paired=await applyPairedUpdate(root,directory,{pluginRoot,runner,boot,dataRoot,snapshot,restore,fetchImpl});
        if(paired)return paired;
    }
    const interrupted=await readJson(journalFile,null);
    if(interrupted) {
        if(interrupted.phase!=='committed')return recover(root,directory,interrupted);
        await fs.rm(path.join(directory,'pending.json'),{force:true});await fs.rm(journalFile,{force:true});return {applied:true,rolledBack:false};
    }
    const pending=await readJson(path.join(directory,'pending.json'),null);
    if(!pending)return {applied:false,rolledBack:false};
    if((await readJson(path.join(directory,PAIR_STATE),null))?.release) {
        throw updateError('配对通道已接管更新；请取消残留的旧版服务器暂存后重启');
    }
    const id=randomUUID();
    const journal={...pending,backup:`backup-${id}`,recovery:`recovery-${id}`,phase:'prepared'};
    const locations=resolveTransaction(root,directory,journal);
    if(pluginRoot&&path.join(await fs.realpath(path.dirname(pluginRoot)),path.basename(pluginRoot))!==locations.pluginRoot)throw updateError('暂存目标与当前插件路径不一致');
    try {
        const repository=await inspectRepository(locations.pluginRoot,runner);
        if(repository.commit!==pending.previousCommit)throw updateError('暂存后插件版本发生变化，请取消旧暂存并重新检查');
        const staged=await inspectRepository(locations.stage,runner);
        if(staged.commit!==pending.commit)throw updateError('暂存版本发生变化，拒绝应用');
        const files=[...new Set([...(await updateFiles(locations.pluginRoot)),...(await updateFiles(locations.stage)),'server.js','src/plugin-loader.js','.tavern-sprint-update-patch.json'])];
        const sources=await snapshot(root,files);
        await fs.mkdir(locations.recovery,{mode:0o700});await writeJson(path.join(locations.recovery,'sources.json'),sources);
        if(await exists(path.join(directory,'runner')))await fs.cp(path.join(directory,'runner'),path.join(locations.recovery,'runner'),{recursive:true});
        if(await exists(path.join(directory,'bootstrap.mjs')))await fs.copyFile(path.join(directory,'bootstrap.mjs'),path.join(locations.recovery,'bootstrap.mjs'));
    }catch(error) {
        const previous=await readJson(path.join(directory,'state.json'),{});
        await writeJson(path.join(directory,'state.json'),{...previous,state:'failed',failedCommit:pending.commit,requiresRestart:false,stagedCommit:'',message:`暂存更新未应用：${error.message}。原版本继续运行，处理后可重新暂存。`});
        await fs.rm(path.join(directory,'pending.json'),{force:true});
        console.error('[TavernSprint update] 暂存更新未应用:',error.message);
        return {applied:false,rolledBack:false};
    }
    await writeJson(journalFile,journal);
    try {
        await runner(process.execPath,[path.join(locations.pluginRoot,'tools/uninstall.js'),root],{...commandOptions(root),env:{...commandOptions(root).env,TAVERN_SPRINT_UPDATE_APPLY:'1'}});
        journal.phase='uninstalled';await writeJson(journalFile,journal);
        await fs.rename(locations.pluginRoot,locations.backup);
        journal.phase='old-moved';await writeJson(journalFile,journal);
        await fs.rename(locations.stage,locations.pluginRoot);
        journal.phase='new-moved';await writeJson(journalFile,journal);
        await runner(process.execPath,[path.join(locations.pluginRoot,'tools/prepare-startup.js'),root],commandOptions(root));
        const previous=await readJson(path.join(directory,'state.json'),{});
        await writeJson(path.join(directory,'state.json'),{...previous,state:'idle',failedCommit:'',currentCommit:pending.commit,stagedCommit:'',requiresRestart:false,updateAvailable:false,message:'服务器更新已应用；请刷新浏览器以载入对应前端'});
        journal.phase='committed';await writeJson(journalFile,journal);
        await fs.rm(path.join(directory,'pending.json'),{force:true});await fs.rm(journalFile,{force:true});
        return {applied:true,rolledBack:false};
    }catch(error) {
        console.error('[TavernSprint update] 更新失败，正在恢复旧版本:',error.message);
        return recover(root,directory,journal);
    }
}

async function applyWithLease(root, options, lease) {
    lease.record('apply.json');
    try { return await apply(root, options); }
    finally { lease.clear('apply.json'); }
}

export async function applyPendingUpdate(root, options={}) {
    root = await fs.realpath(root);
    await ensureUpdateDirectory(root);
    const lease = acquireUpdateLock(root);
    try { return await applyWithLease(root, options, lease); }
    finally { lease.release(); }
}

// Startup applies in the owning process, then retains the same kernel lease
// across the handoff to server-main. There is no runtime-check/apply-lock gap.
export async function applyBeforeServerStart(root, options={}) {
    root = await fs.realpath(root);
    await ensureUpdateDirectory(root);
    const lease = acquireUpdateLock(root);
    const onExit = () => { try { lease.release(); } catch {} };
    process.once('exit', onExit);
    try {
        lease.record('runtime.json');
        return await applyWithLease(root, {...options,boot:true}, lease);
    } catch (error) {
        process.removeListener('exit', onExit);
        lease.release();
        throw error;
    }
}
