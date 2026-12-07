import fs from 'node:fs/promises';
import path from 'node:path';
import { UPDATE_ORIGIN,runCommand,runOfficialGit,commandOptions,inspectRepository,updateError } from './update-common.js';

export async function resolveFrontendUpdateTarget(root, serverRoot, user, input) {
    if(!user?.directories?.root||!user?.directories?.extensions)throw updateError('需要登录后更新前端',401);
    if(typeof input?.extensionName!=='string'||!input.extensionName||/[\\/\0]/.test(input.extensionName)||['.','..'].includes(input.extensionName)||typeof input.global!=='boolean')throw updateError('前端扩展目录无效',400);
    if(input.global&&!user.profile?.admin)throw updateError('仅管理员可以更新全局前端扩展',403);
    const base=input.global?path.join(root,'public/scripts/extensions/third-party'):user.directories.extensions;
    const boundary=await fs.realpath(input.global?root:user.directories.root);
    const baseStat=await fs.lstat(base),realBase=await fs.realpath(base);
    if(!baseStat.isDirectory()||baseStat.isSymbolicLink()||!realBase.startsWith(boundary+path.sep))throw updateError('前端扩展目录越界或使用了符号链接',403);
    const directory=path.join(realBase,input.extensionName),stat=await fs.lstat(directory);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw updateError('前端扩展必须是普通目录，不能更新符号链接',403);
    const resolved=await fs.realpath(directory);
    if(path.dirname(resolved)!==realBase||resolved===serverRoot||resolved.startsWith(path.join(root,'plugins')+path.sep))throw updateError('前端更新目标不在允许的扩展目录内',403);
    return resolved;
}

export function createFrontendUpdater(root,{serverRoot,runner=runCommand}={}) {
    const controller=new AbortController(),operations=new Map();
    let closed=false;
    async function inspect(directory,requireClean) {
        const repository=await inspectRepository(directory,runner,controller.signal,{requireClean});
        if(repository.branch!=='main')throw updateError('前端更新仅支持官方 main 分支');
        return repository;
    }
    async function operate(user,input,write) {
        if(closed)throw updateError('更新服务已关闭',503);
        const directory=await resolveFrontendUpdateTarget(root,serverRoot,user,input);
        if(closed)throw updateError('更新服务已关闭',503);
        if(operations.has(directory))throw updateError('此扩展已有更新操作进行中');
        const task=(async()=>{
            const before=await inspect(directory,write);
            let latest;
            if(write) {
                await runOfficialGit(['fetch','--no-tags',UPDATE_ORIGIN,'refs/heads/main'],commandOptions(directory,controller.signal),runner);
                latest=(await runner('git',['rev-parse','FETCH_HEAD'],commandOptions(directory,controller.signal))).stdout.trim();
            } else {
                latest=(await runOfficialGit(['ls-remote',UPDATE_ORIGIN,'refs/heads/main'],commandOptions(directory,controller.signal),runner)).stdout.trim().split(/\s+/)[0];
            }
            if(!/^[a-f0-9]{40}$/.test(latest))throw updateError('官方 main 分支没有返回有效提交');
            const updated=before.commit!==latest;
            if(write&&updated) {
                try {await runner('git',['merge-base','--is-ancestor',before.commit,latest],commandOptions(directory,controller.signal));}
                catch(error){if(error.code===1)throw updateError('前端历史不是快进更新，请保留本地提交并手动迁移');throw error;}
                const current=await inspect(directory,true);
                if(current.commit!==before.commit)throw updateError('前端版本在检查后发生变化，请重新检查');
                controller.signal.throwIfAborted();
                // Once the local checkout starts, shutdown waits for it instead of interrupting it.
                await runner('git',['merge','--ff-only','--no-edit',latest],commandOptions(directory));
            }
            const commit=write?latest:before.commit;
            return {currentCommitHash:commit,currentBranchName:before.branch,isUpToDate:!updated,remoteUrl:UPDATE_ORIGIN,originVerified:true,...(write?{shortCommitHash:commit.slice(0,7),updated}:{})};
        })();
        operations.set(directory,task);
        try{return await task;}finally{operations.delete(directory);}
    }
    async function dispose() {closed=true;controller.abort();await Promise.allSettled([...operations.values()]);}
    return {check:(user,input)=>operate(user,input,false),update:(user,input)=>operate(user,input,true),dispose};
}
