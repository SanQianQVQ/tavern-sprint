import { createFrontendUpdater, resolveFrontendUpdateTarget } from './update-frontend.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { UPDATE_ORIGIN,runCommand,runOfficialGit,installStagedDependencies,readJson,writeJson,ensureUpdateDirectory,updateDirectory,updateError,explainUpdateError,commandOptions,inspectRepository,updateFiles,ZIP_UNSUPPORTED } from './update-common.js';
import { updatePatchStatus } from './update-patch.js';
import { createPairUpdater } from './update-pair-service.js';
import { readUpdateReleaseNotes, releaseChanged } from './update-releases.js';

const packageRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DEFAULT_POLICY={checkEnabled:true,autoUpdate:false};
const CHECK_INTERVAL=6*60*60*1000;
function requireAdmin(user) {if(!user?.profile?.admin)throw updateError('仅管理员可以更改服务器更新策略或暂存服务器更新',403);}
function runningZipScope(user) {
    const root = user?.directories?.root;
    const profile = user?.profile;
    return root ? JSON.stringify([root, profile?.handle, profile?.created, profile?.admin === true]) : null;
}
export async function createUpdateService(root,{pluginRoot=packageRoot,runner=runCommand,fetchImpl,accountsEnabled,getDataRoot,runningBackendVersion}={}) {
    root=await fs.realpath(root);pluginRoot=await fs.realpath(pluginRoot);
    const directory=updateDirectory(root);
    let policy={...DEFAULT_POLICY},saved={},storageIssue='';
    try {
        await ensureUpdateDirectory(root);
        policy=await readJson(path.join(directory,'policy.json'),DEFAULT_POLICY);
        saved=await readJson(path.join(directory,'state.json'),{});
    }catch(error){storageIssue=`更新存储不可用 (${error.code||error.message})；修复酒馆目录权限后重启`;}

    const pkg=await readJson(path.join(pluginRoot,'package.json'));
    const compatibility=await readJson(path.join(pluginRoot,'server/update-release.json'),null);
    const controller=new AbortController();
    const frontend=createFrontendUpdater(root,{serverRoot:pluginRoot,runner});
    const bridge=compatibility?.pairProtocol===1;
    let nonGitPair=false;
    const runningZipIdentities=new Map();
    const patchStatus=({zip=false}={})=>updatePatchStatus(root,{pluginRoot,zip});
    const pair=bridge ? createPairUpdater(root,{
        directory,pluginRoot,packageVersion:pkg.version,runningBackendVersion,compatibility,runner,fetchImpl,signal:controller.signal,
        extensionTarget:(user,input)=>resolveFrontendUpdateTarget(root,pluginRoot,user,input),checkPatch:patchStatus,isZipSource:()=>nonGitPair,
        accountsEnabled,getDataRoot,
    }) : null;
    let busy=null,timer=null,closed=false,policyWrites=Promise.resolve();
    let repository=null,repositoryIssue='',gitIssue='',npmIssue='';
    async function failure(error) {
        const explained=explainUpdateError(error);
        if(explained.code==='GIT_UNAVAILABLE'&&!gitIssue) {
            // ENOENT also means the subprocess cwd vanished. Confirm the tool in
            // the stable host directory before disabling updates for every user.
            try {
                if((await fs.stat(root)).isDirectory()) {
                    try {await runner('git',['--version'],commandOptions(root,controller.signal));}
                    catch(probeError) {
                        if(explainUpdateError(probeError).code==='GIT_UNAVAILABLE'&&(await fs.stat(root)).isDirectory())gitIssue=explained.message;
                    }
                }
            }catch {} // A missing/inaccessible host directory is not missing Git.
            if(!gitIssue)return Object.assign(updateError('当前更新目录或 Git 执行环境已变化，请确认扩展目录仍存在后重试'),{code:'UPDATE_EXECUTION_UNAVAILABLE'});
        }
        if(explained.code==='NPM_UNAVAILABLE')npmIssue=explained.message;
        return explained;
    }
    try {
        repository=await inspectRepository(pluginRoot,runner,controller.signal,{requireClean:false,detectZip:bridge});
        nonGitPair=bridge&&repository===null;
    }catch(error){repositoryIssue=(await failure(error)).message;}
    let server={currentVersion:pkg.version,currentCommit:repository?.commit||'',latestCommit:saved.latestCommit||'',updateAvailable:false,state:saved.state==='staged'?'staged':saved.state==='failed'?'failed':'idle',stagedCommit:saved.stagedCommit||'',checkedAt:saved.checkedAt||null,requiresRestart:saved.state==='staged',failedCommit:saved.failedCommit||'',message:saved.message||storageIssue||repositoryIssue};
    server.updateAvailable=Boolean(server.latestCommit&&server.latestCommit!==server.currentCommit);
    const persist=async()=>writeJson(path.join(directory,'state.json'),server);
    async function status(user) {
        const isAdmin=user?.profile?.admin===true;
        // The ZIP marker only selects an update source; prepare must validate
        // the installed pair against the corresponding official release assets.
        let zip=false;
        if (nonGitPair) {
            const { zipManifestExists } = await import('./update-zip-identity.js');
            zip=await zipManifestExists(pluginRoot);
        }
        const patch=await patchStatus({zip:zip&&isAdmin});
        const sourceIssue=nonGitPair&&!zip?'未找到官方 Git 或 ZIP 安装信息；请按原安装方式更新':'';
        const pending=storageIssue?null:await readJson(path.join(directory,'pending.json'),null);
        const visible=pending?{...server,state:'staged',stagedCommit:pending.commit,requiresRestart:true}:server;
        const available=!closed&&!storageIssue&&!sourceIssue&&!gitIssue&&!repositoryIssue;
        const clean=!npmIssue&&!repository?.dirty;
        const reason=storageIssue||sourceIssue||repositoryIssue||gitIssue||npmIssue||(repository?.dirty?'插件目录有未提交修改；可以检测，处理本地修改后才能安装':'');
        const selected=pair&&!storageIssue?await pair.status():null;
        return {
            policy:zip?{checkEnabled:false,autoUpdate:false}:{...policy},isAdmin,server:{...visible},
            ...(bridge?{paired:selected||{channel:'stable',release:null,state:'idle'}}:{}),
            capabilities:{
                canCheck:available,canStage:!bridge&&available&&isAdmin&&clean&&patch.supported,
                frontend:{canCheck:!nonGitPair&&!closed&&!gitIssue,canUpdate:!bridge&&!closed&&!gitIssue,reason:gitIssue},
                reason:reason||patch.reason,
                canPair:bridge&&available&&isAdmin&&clean&&patch.pairedSupported===true&&(!zip||patch.zipSupported===true)&&!pending,
                canPairReason:!isAdmin?'仅管理员可以更新前后端':reason||patch.pairedReason
                    ||(zip&&!patch.zipSupported?(patch.reason||ZIP_UNSUPPORTED):'')||(pending?'请先完成已暂存的服务端更新':''),
                ...(zip?{canPairSchedule:false}:{}),
            },
        };
    }
    function exclusive(action) {
        if(closed)return Promise.reject(updateError('更新服务已关闭',503));
        if(storageIssue)return Promise.reject(updateError(storageIssue,503));
        if(busy)return Promise.reject(updateError('已有更新操作进行中'));
        busy=action().finally(()=>{busy=null;});return busy;
    }
    async function checkUnlocked() {
        server.state='checking';server.message='正在检测服务器更新';
        try {
            repository=await inspectRepository(pluginRoot,runner,controller.signal,{requireClean:false});repositoryIssue='';gitIssue='';
            if(repository.commit!==server.currentCommit)throw updateError('运行中的插件版本已在磁盘上变更，请先重启酒馆再更新');
            const output=await runOfficialGit(['ls-remote',UPDATE_ORIGIN,'refs/heads/main'],commandOptions(pluginRoot,controller.signal),runner);
            const commit=output.stdout.trim().split(/\s+/)[0];
            if(!/^[a-f0-9]{40}$/.test(commit))throw updateError('官方 main 分支没有返回有效提交');
            server.latestCommit=commit;server.checkedAt=new Date().toISOString();server.updateAvailable=commit!==server.currentCommit;
            const pending=await readJson(path.join(directory,'pending.json'),null);
            server.state=pending?'staged':'idle';server.requiresRestart=Boolean(pending);server.stagedCommit=pending?.commit||'';
            server.message=pending?'服务器更新已暂存，重启酒馆后应用':server.latestCommit===server.failedCommit?'此版本上次应用失败，旧版本已保留；处理问题后可手动重试':server.updateAvailable?'发现服务器更新':'服务器已是最新版本';
            await persist();
        }catch(error){error=await failure(error);server.state='failed';server.message=error.message;await persist();throw error;}
    }
    async function stageUnlocked(checked=false,automatic=false) {
        let staging;
        try {
            const patch=await updatePatchStatus(root,{pluginRoot});if(!patch.supported)throw updateError(patch.reason);
            await inspectRepository(pluginRoot,runner,controller.signal);
            if(!checked)await checkUnlocked();
            if(!server.updateAvailable)return;
            const existing=await readJson(path.join(directory,'pending.json'),null);
            if(existing) {server.state='staged';return;}
            server.state='staging';server.message='正在下载服务器更新并安装暂存依赖';
            staging=path.join(directory,`stage-${randomUUID()}`);
            await runOfficialGit(['clone','--no-checkout','--single-branch','--branch','main',UPDATE_ORIGIN,staging],commandOptions(directory,controller.signal),runner);
            await runner('git',['checkout','--detach',server.latestCommit],commandOptions(staging,controller.signal));
            try {await runner('git',['merge-base','--is-ancestor',server.currentCommit,server.latestCommit],commandOptions(staging,controller.signal));}
            catch(error){if(error.code===1)throw updateError('这不是快进更新：本地提交与官方历史分叉，请备份后手动迁移');throw error;}
            const stagedPackage=await readJson(path.join(staging,'package.json'));
            if(stagedPackage?.name!=='tavern-sprint')throw updateError('暂存内容不是 TavernSprint 插件');
            await updateFiles(staging);
            for(const file of ['tools/uninstall.js','tools/prepare-startup.js','package-lock.json'])await fs.access(path.join(staging,file));
            await installStagedDependencies(commandOptions(staging,controller.signal),runner);
            npmIssue='';
            await runner('git',['checkout','-B','main',server.latestCommit],commandOptions(staging,controller.signal));
            await runner('git',['branch','--set-upstream-to=origin/main','main'],commandOptions(staging,controller.signal));
            await inspectRepository(pluginRoot,runner,controller.signal);
            const pending={version:1,commit:server.latestCommit,previousCommit:server.currentCommit,pluginPath:path.relative(root,pluginRoot).split(path.sep).join('/'),stage:path.basename(staging)};
            const commit=policyWrites.catch(()=>{}).then(async()=>{
                if(automatic&&(!policy.checkEnabled||!policy.autoUpdate)) {
                    server.state='idle';server.stagedCommit='';server.requiresRestart=false;
                    server.message='自动更新已关闭，本次下载不再安排安装';await persist();return;
                }
                await writeJson(path.join(directory,'pending.json'),pending);
                staging=null;
                server.state='staged';server.stagedCommit=pending.commit;server.requiresRestart=true;server.message='服务器更新已暂存；请使用原启动方式或托管面板重启酒馆，再刷新页面';
                await persist();
            });
            policyWrites=commit;await commit;
        }catch(error){error=await failure(error);server.state='failed';server.message=error.message;await persist();throw error;}
        finally {if(staging)await fs.rm(staging,{recursive:true,force:true});}
    }
    const requireLegacy=()=>{if(bridge)throw updateError('当前版本需要同时更新前后端。请使用新版维护页；无法进入时请按手动更新说明恢复');};
    async function check(user) {requireLegacy();await exclusive(checkUnlocked);return status(user);}
    async function stage(user) {requireAdmin(user);requireLegacy();await exclusive(stageUnlocked);return status(user);}
    async function withPair(action) {
        if(!pair)throw updateError('当前安装不支持前后端更新通道',503);
        try {return await exclusive(()=>action(pair));}catch(error){throw await failure(error);}
    }
    function schedule(delay=CHECK_INTERVAL) {
        clearTimeout(timer);
        if(closed||storageIssue||nonGitPair||repositoryIssue||gitIssue||!policy.checkEnabled)return;
        timer=setTimeout(async()=>{
            try {await exclusive(async()=>{
                if(pair) {
                    const candidate=await pair.checkScheduled();
                    if(candidate&&policy.checkEnabled&&policy.autoUpdate&&!npmIssue) {
                        await pair.prepare(null,candidate,{automatic:true,beforeQueue:action=>{
                            const queued=policyWrites.catch(()=>{}).then(()=>policy.checkEnabled&&policy.autoUpdate?action():undefined);
                            policyWrites=queued;return queued;
                        }});
                    }
                } else {
                    await checkUnlocked();
                    if(policy.checkEnabled&&policy.autoUpdate&&!npmIssue&&server.updateAvailable&&server.latestCommit!==server.failedCommit)await stageUnlocked(true,true);
                }
            });}
            catch(error){if(!closed)console.warn('[TavernSprint update]',error.message);}
            finally {schedule();}
        },delay);timer.unref?.();
    }
    async function setPolicy(user,input) {
        requireAdmin(user);
        if(storageIssue)throw updateError(storageIssue,503);
        if(nonGitPair)throw updateError('ZIP 安装只支持手动检查和更新');
        if(typeof input?.checkEnabled!=='boolean'||typeof input?.autoUpdate!=='boolean'||(input.autoUpdate&&!input.checkEnabled))throw updateError('自动更新需要同时开启更新检测',400);
        const next={checkEnabled:input.checkEnabled,autoUpdate:input.autoUpdate};
        const write=policyWrites.catch(()=>{}).then(async()=>{
            if(closed)throw updateError('更新服务已关闭',503);
            await writeJson(path.join(directory,'policy.json'),next);
            policy=next;schedule();return status(user);
        });
        policyWrites=write;return write;
    }
    async function frontendAction(method,user,input) {
        requireLegacy();
        if(gitIssue)throw Object.assign(updateError(gitIssue,503),{code:'GIT_UNAVAILABLE'});
        try{return await frontend[method](user,input);}catch(error){throw await failure(error);}
    }
    async function readRunningZipIdentity(user,target,frontendVersion) {
        const scope = runningZipScope(user);
        if (closed || !scope || !pair) return null;
        const identity = await pair.readRunningZipIdentity(user,target,frontendVersion);
        if (closed) return null;
        // Only the provider can confirm a ZIP identity; disclose it solely within the same account and role.
        if (identity) runningZipIdentities.set(scope, identity);
        return identity;
    }
    async function requireStagedRelease({ tag, commit, releaseId }) {
        const release = (await pair?.pending())?.release;
        if (!release || tag !== release.tag || commit !== release.commit || releaseId !== String(release.id)) throw releaseChanged();
    }
    async function releaseNotes(user,input) {
        const { role, tag, commit } = input || {};
        if (role === 'running') {
            // A page can outlive an update or rollback; use this process's startup identity.
            const installed = server.currentCommit ? { tag: `v${server.currentVersion}`, commit: server.currentCommit }
                : runningZipIdentities.get(runningZipScope(user));
            if (!installed || commit !== installed.commit || tag !== installed.tag) throw releaseChanged();
        } else if (role === 'staged') {
            await requireStagedRelease(input);
        } else if (role !== 'target') {
            throw updateError('更新说明位置无效', 400);
        }
        const notes = await readUpdateReleaseNotes(input,{fetchImpl,signal:controller.signal});
        if (role === 'staged') await requireStagedRelease(input);
        return notes;
    }
    function start() {schedule(60_000);}
    async function dispose() {closed=true;clearTimeout(timer);controller.abort();await busy?.catch(()=>{});await policyWrites.catch(()=>{});await frontend.dispose();}
    return {status,check,stage,setPolicy,start,dispose,checkFrontend:(user,input)=>frontendAction('check',user,input),updateFrontend:(user,input)=>frontendAction('update',user,input),
        releaseNotes,
        checkPair:(user,input)=>withPair(manager=>manager.check(user,input)),
        async preparePair(user,input) {requireAdmin(user);await withPair(manager=>manager.prepare(user,input));return status(user);},
        async cancelPair(user) {requireAdmin(user);await withPair(manager=>manager.cancel(user));return status(user);},
        readRunningZipIdentity,
    };
}
const updateRoute=handler=>async(req,res)=>{try{res.json(await handler(req,res));}catch(error){res.status(error.status||500).json({error:error.message,...(error.code?{code:error.code}:{})});}};

export function mountRecoveryUpdateRoutes(router,getService) {
    const route=action=>updateRoute(async req=>{
        if (req.user?.profile?.admin !== true) throw Object.assign(updateError('仅管理员可以使用恢复维护',403),{code:'RECOVERY_ADMIN_REQUIRED'});
        return action(await getService(),req);
    });
    const base='/recovery/updates';
    const recoveryStatus=status=>status.paired ? {...status,pairedRecovery:true} : status;
    router.get(`${base}/status`,route(async(service,req)=>recoveryStatus(await service.status(req.user))));
    router.post(`${base}/check`,route((service,req)=>service.check(req.user)));
    router.post(`${base}/stage`,route((service,req)=>service.stage(req.user)));
    for (const [endpoint,action] of [['check','checkPair'],['prepare','preparePair']]) {
        router.post(`${base}/pair/${endpoint}`,route(async(service,req)=>{
            if (req.body?.channel !== 'stable') throw updateError('恢复维护仅支持正式版',400);
            const result=await service[action](req.user,req.body);
            return endpoint==='prepare' ? recoveryStatus(result) : result;
        }));
    }
    router.post(`${base}/pair/cancel`,route(async(service,req)=>recoveryStatus(await service.cancelPair(req.user))));
}

export function mountUpdateRoutes(router,service) {
    const route=updateRoute;
    router.post('/updates/frontend/check',route(req=>service.checkFrontend(req.user,req.body)));
    router.post('/updates/frontend/update',route(req=>service.updateFrontend(req.user,req.body)));
    router.get('/updates/status',route(req=>service.status(req.user)));
    router.get('/updates/release-notes',route((req,res)=>{
        res.set('Cache-Control','private, no-store');
        return service.releaseNotes(req.user,req.query);
    }));
    router.post('/updates/check',route(req=>service.check(req.user)));
    router.post('/updates/stage',route(req=>service.stage(req.user)));
    router.post('/updates/policy',route(req=>service.setPolicy(req.user,req.body)));
    router.post('/updates/pair/check',route(req=>service.checkPair(req.user,req.body)));
    router.post('/updates/pair/prepare',route(req=>service.preparePair(req.user,req.body)));
    router.post('/updates/pair/cancel',route(req=>service.cancelPair(req.user)));
    router.post('/updates/pair/running-zip-identity',route(req=>service.readRunningZipIdentity(req.user,req.body,req.body?.frontendVersion)));
}
