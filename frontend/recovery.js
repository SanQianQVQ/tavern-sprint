import { createUpdateClient } from './updates.js';

/** Manual recovery only: no optimizer imports, automatic checks or reloads. */
export function createRecoveryUi({document=globalThis.document,i18n,fetchImpl=globalThis.fetch,getHeaders=()=>({})}) {
    const controller=new AbortController();
    const client=createUpdateClient({api:'/api/plugins/tavern-sprint/recovery/updates',fetchImpl,getHeaders,signal:controller.signal});
    const dialog=document.createElement('dialog');dialog.className='ts-recovery-dialog';dialog.setAttribute('aria-labelledby','ts-recovery-title');
    dialog.innerHTML='<header><h2 id="ts-recovery-title" tabindex="-1"></h2></header><p class="ts-recovery-description"></p><dl><dt></dt><dd class="ts-recovery-version"></dd></dl><p class="ts-recovery-status" role="status" aria-live="polite"></p><p class="ts-recovery-error" role="alert" hidden></p><footer><button type="button" class="menu_button ts-recovery-close"></button><button type="button" class="menu_button ts-recovery-check"></button><button type="button" class="menu_button ts-recovery-stage"></button></footer>';
    document.body.append(dialog);
    const find=selector=>dialog.querySelector(selector),check=find('.ts-recovery-check'),stage=find('.ts-recovery-stage');
    let snapshot=null,busy=false,phase='',error='',unavailable=false,focusBefore;
    function render() {
        const t=i18n.t,server=snapshot?.server,capabilities=snapshot?.capabilities;
        dialog.lang=i18n.locale;dialog.dir=i18n.direction;
        find('h2').textContent=t('管理员维护');
        find('.ts-recovery-description').textContent=t('此处只检查和暂存服务端更新，不启用优化功能。');
        find('dt').textContent=t('服务端版本');find('.ts-recovery-version').textContent=server?.currentVersion||'—';
        find('.ts-recovery-close').textContent=t('关闭');check.textContent=t('检查更新');stage.textContent=t('准备服务端更新');
        check.disabled=busy||unavailable||capabilities?.canCheck===false;
        stage.disabled=busy||unavailable||!capabilities?.canStage||!server?.updateAvailable||server?.state==='staged';
        const status=phase || (server?.state==='staged' ? '服务端更新已准备；请在原终端或托管面板重启酒馆，完成安装后再刷新本页。' : server?.updateAvailable ? '服务器有更新可准备。' : server?.checkedAt ? '已是最新' : '尚未检测');
        find('.ts-recovery-status').textContent=t(status);
        const issue=error||capabilities?.reason||'';
        find('.ts-recovery-error').textContent=t(issue);find('.ts-recovery-error').hidden=!issue;
    }
    async function run(action,message) {
        if (busy) return;
        busy=true;phase=message;error='';render();
        try { snapshot=await client[action]();unavailable=false; }
        catch (failure) {
            if (controller.signal.aborted) return;
            unavailable=failure.status===404||failure.code==='DEPLOYMENT_RESTART_REQUIRED'||failure.code==='CONSENT_REQUIRED'||failure.code==='DEPLOYMENT_CONSENT_REQUIRED';
            if (action==='serverStatus'||unavailable) snapshot=null;
            error=unavailable ? '当前服务端不支持恢复更新。请部署管理员先升级服务端并重启；仅更新前端无法补齐此接口。' : failure.message;
        } finally { busy=false;phase='';render(); }
    }
    function close() { if (typeof dialog.close==='function') dialog.close();else dialog.removeAttribute('open');focusBefore?.focus?.(); }
    find('.ts-recovery-close').addEventListener('click',close);
    dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
    check.addEventListener('click',()=>run('checkServer','正在检查更新…'));
    stage.addEventListener('click',()=>run('stageServer','正在准备服务端更新…'));
    const unsubscribe=i18n.subscribe(render);render();
    return {
        async open() {
            focusBefore=document.activeElement;
            if (!dialog.open) { if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open',''); }
            find('h2').focus();await run('serverStatus','正在检查更新…');
        },
        dispose() { controller.abort();unsubscribe();dialog.remove(); },
    };
}
