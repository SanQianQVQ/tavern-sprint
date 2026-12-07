import { createUpdateClient, extensionUpdateTarget } from './updates.js';

const unavailableMessage='当前服务端不支持恢复更新。请部署管理员先升级服务端并重启；仅更新前端无法补齐此接口。';

/** Manual recovery only: no optimizer imports, automatic checks or reloads. */
export function createRecoveryUi({
    document=globalThis.document,i18n,fetchImpl=globalThis.fetch,getHeaders=()=>({}),
    moduleUrl=import.meta.url,loadRegistry=()=>import('/scripts/extensions.js'),
}) {
    const controller=new AbortController();
    const options={api:'/api/plugins/tavern-sprint/recovery/updates',fetchImpl,getHeaders,signal:controller.signal};
    const client=createUpdateClient(options);
    const dialog=document.createElement('dialog');dialog.className='ts-recovery-dialog';dialog.setAttribute('aria-labelledby','ts-recovery-title');
    dialog.innerHTML=`<header><h2 id="ts-recovery-title" tabindex="-1"></h2></header>
        <p class="ts-recovery-description"></p>
        <dl><div class="ts-recovery-frontend" hidden><dt></dt><dd><bdi class="ts-recovery-frontend-version"></bdi></dd></div>
        <div class="ts-recovery-backend"><dt></dt><dd><bdi class="ts-recovery-version"></bdi></dd></div></dl>
        <p class="ts-recovery-status" role="status" aria-live="polite"><strong></strong> <bdi class="ts-recovery-target-version" hidden></bdi></p>
        <p class="ts-recovery-next" hidden></p><p class="ts-recovery-error" role="alert" hidden></p>
        <footer><button type="button" class="menu_button ts-recovery-close"></button>
        <button type="button" class="menu_button ts-recovery-check"></button><button type="button" class="menu_button ts-recovery-stage"></button>
        <button type="button" class="menu_button ts-recovery-cancel" hidden></button></footer>`;
    document.body.append(dialog);
    const find=selector=>dialog.querySelector(selector);
    const check=find('.ts-recovery-check'), stage=find('.ts-recovery-stage'), cancel=find('.ts-recovery-cancel'), closeButton=find('.ts-recovery-close');
    let snapshot=null, pairClient, frontendVersion, checked, busy=false, phase='', error='', feedback='', unavailable=false, focusBefore;

    function render() {
        const { t, locale, direction }=i18n;
        const server=snapshot?.server, capabilities=snapshot?.capabilities, paired=snapshot?.paired;
        const supported=snapshot?.pairedRecovery===true;
        const zip=capabilities?.canPairSchedule===false;
        const canPrepare=supported&&Boolean(pairClient)&&capabilities?.canPair===true;
        const pending=paired?.pending, staged=paired?.state==='staged';
        const offer=checked?.current ? null : checked?.candidate;
        const release=pending || offer;
        dialog.lang=locale;dialog.dir=direction;
        find('h2').textContent=t('管理员维护');
        const description=find('.ts-recovery-description');
        description.textContent=t(paired ? '检查和暂存前后端正式版更新，不启用优化功能。' : '此处只检查和暂存服务端更新，不启用优化功能。');
        description.hidden=!snapshot;
        find('.ts-recovery-frontend').hidden=!paired;
        find('.ts-recovery-frontend dt').textContent=t('前端版本');
        find('.ts-recovery-frontend-version').textContent=frontendVersion||'—';
        find('.ts-recovery-backend dt').textContent=t('服务端版本');
        find('.ts-recovery-version').textContent=server?.currentVersion||'—';
        closeButton.textContent=t('关闭');check.textContent=t('检查更新');
        stage.textContent=t(paired?'确认并暂存':'准备服务端更新');cancel.textContent=t('取消暂存');
        check.disabled=busy||unavailable||capabilities?.canCheck===false||Boolean(paired&&(!supported||!pairClient||staged));
        stage.hidden=Boolean(paired&&(!canPrepare||!offer||staged));
        stage.disabled=busy||unavailable||(paired ? !canPrepare||!offer||staged
            : !capabilities?.canStage||!server?.updateAvailable||server?.state==='staged');
        cancel.hidden=!supported||!pending;
        cancel.disabled=busy||unavailable;
        let status='', note='', detail='', issue=error;
        if (paired) {
            if (staged) {
                status='待重启';
                note='正在运行的版本没有改变。保存聊天，按原方式重启酒馆，再刷新页面。';
                if (zip) detail='请保持联网，重启时会再次核对官方安装包。';
            } else if (offer) {
                status=!canPrepare?'有更新':zip?'发现版本':paired.channel==='preview'?'返回正式版':'可安装版本';
                if (canPrepare) {
                    note='前端和服务端将一起准备并在下次重启时安装。这会影响此酒馆部署。';
                    if (zip) detail='暂存时核对宿主和运行环境的兼容性。';
                }
            } else if (checked) status=checked.current?'已是最新':'没有可安装的版本';
            else if (feedback) status=feedback;
            else if (paired.message) {
                if (paired.failedBeforeSwap) status='更新未应用';
                note=paired.message;
            }
            else status='尚未检查远端';
            if (!issue && !supported) issue=unavailableMessage;
            if (!issue && !staged) {
                if (!pairClient) issue='无法确认前端安装目录，请通过酒馆扩展管理器检查更新';
                else if (!canPrepare) issue=capabilities?.canPairReason||capabilities?.reason||'当前部署无法准备前后端更新';
            }
        } else if (snapshot) {
            status=server?.state==='staged'?'服务端更新已准备；请在原终端或托管面板重启酒馆，完成安装后再刷新本页。'
                :server?.updateAvailable?'服务器有更新可准备。':server?.checkedAt?'已是最新':'尚未检测';
            issue ||= capabilities?.reason;
        }
        find('.ts-recovery-status strong').textContent=t(phase||status);
        const targetVersion=find('.ts-recovery-target-version');
        targetVersion.textContent=release?.version||'';
        targetVersion.hidden=!release;
        find('.ts-recovery-next').textContent=[note,detail].filter(Boolean).map(value=>t(value)).join(' ');
        find('.ts-recovery-next').hidden=!note;
        find('.ts-recovery-error').textContent=t(issue||'');find('.ts-recovery-error').hidden=!issue;
    }

    async function readStatus() {
        snapshot=null;
        snapshot=await client.serverStatus();
    }
    async function loadStatus() {
        checked=pairClient=frontendVersion=undefined;
        feedback='';
        await readStatus();
        if (snapshot.pairedRecovery!==true) return;
        const registry=await loadRegistry();
        const target=extensionUpdateTarget(moduleUrl,registry);
        if (!target) return;
        frontendVersion=registry.getExtensionManifest?.(`third-party/${target.extensionName}`)?.version;
        pairClient=createUpdateClient({...options,target});
    }
    async function mutatePair(action, didComplete) {
        checked=undefined;
        try { snapshot=await action(); }
        catch (failure) {
            if (controller.signal.aborted) throw failure;
            try { await readStatus(); } catch { throw failure; }
            if (!snapshot.pairedRecovery || !didComplete(snapshot.paired)) throw failure;
        }
    }
    async function run(action,message) {
        if (busy) return false;
        busy=true;phase=message;error='';render();
        try { await action();unavailable=false;return true; }
        catch (failure) {
            if (controller.signal.aborted) return false;
            unavailable=failure.status===404||failure.code==='DEPLOYMENT_RESTART_REQUIRED'||failure.code==='CONSENT_REQUIRED'||failure.code==='DEPLOYMENT_CONSENT_REQUIRED';
            if (unavailable) snapshot=null;
            error=unavailable?unavailableMessage:failure.message;
            return false;
        } finally { busy=false;phase='';render(); }
    }
    function close() { if (typeof dialog.close==='function') dialog.close();else dialog.removeAttribute('open');focusBefore?.focus?.(); }
    closeButton.addEventListener('click',close);
    dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
    check.addEventListener('click',()=>{
        if (!snapshot) return run(loadStatus,'正在检测');
        return run(async()=>{
            feedback='';
            if (snapshot.paired) {
                if (!pairClient) return;
                checked=undefined;
                let result;
                try { result=await pairClient.checkPair('stable'); }
                finally { await readStatus(); }
                if (!snapshot.paired?.pending) checked=result;
            } else snapshot=await client.checkServer();
        },'正在检查更新…');
    });
    stage.addEventListener('click',async()=>{
        if (!snapshot?.paired) return run(async()=>{ snapshot=await client.stageServer(); },'正在准备服务端更新…');
        if (!pairClient || !checked?.candidate) return;
        const release=checked.candidate;
        const completed=await run(()=>mutatePair(()=>pairClient.preparePair(release),({pending})=>pending?.id===release.id&&pending.commit===release.commit),'正在准备前后端更新…');
        if (completed && dialog.open) (cancel.hidden ? check : cancel).focus();
    });
    cancel.addEventListener('click',async()=>{
        const completed=await run(async()=>{
            await mutatePair(client.cancelPair,paired=>!paired.pending);
            feedback='已取消暂存';
        },'正在取消暂存…');
        if (completed && dialog.open) (check.disabled ? closeButton : check).focus();
    });
    const unsubscribe=i18n.subscribe(render);render();
    return {
        async open() {
            focusBefore=document.activeElement;
            if (!dialog.open) { if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open',''); }
            find('h2').focus();await run(loadStatus,'正在检测');
        },
        dispose() { controller.abort();unsubscribe();dialog.remove(); },
    };
}
