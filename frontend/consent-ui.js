import { TERMS_VERSION, TERMS_TITLE, TERMS_SECTIONS } from '../shared/terms.js';
import { LANGUAGES } from './i18n.js';

export function createConsentUi({ document = globalThis.document, i18n, onAccept, onRetry, onRetryDeployment, onRecovery, onReload = () => globalThis.location.reload() }) {
    const t = i18n.t;
    const launcher = document.createElement('section');
    launcher.id = 'tavern-sprint-consent';
    const reopen = document.createElement('button'); reopen.type = 'button'; reopen.className = 'menu_button ts-consent-reopen';
    launcher.append(reopen);
    (document.querySelector('#extensions_settings2, #extensions_settings') || document.body).append(launcher);
    const dialog = document.createElement('dialog'); dialog.className = 'ts-consent-dialog'; dialog.setAttribute('aria-labelledby','ts-consent-title');
    dialog.innerHTML = `<header><h2 id="ts-consent-title" tabindex="-1"></h2><select class="text_pole ts-consent-language"></select></header><p class="ts-consent-intro"></p><div class="ts-consent-body" tabindex="0"></div><p class="ts-consent-status" role="status" aria-live="polite"></p><p class="ts-consent-reason" dir="auto" hidden></p><label class="ts-consent-deployment ts-consent-ack" hidden><input type="checkbox" class="ts-consent-deployment-check"><span></span></label><label class="ts-consent-personal ts-consent-ack"><input type="checkbox" class="ts-consent-check"><span></span></label><footer><button type="button" class="menu_button ts-consent-decline"></button><button type="button" class="menu_button ts-consent-recovery" hidden></button><button type="button" class="menu_button ts-consent-deployment-retry" hidden></button><button type="button" class="menu_button ts-consent-retry" hidden></button><button type="button" class="menu_button ts-consent-reload" hidden></button><button type="button" class="menu_button ts-consent-accept" disabled></button></footer>`;
    document.body.append(dialog);
    const find = selector => dialog.querySelector(selector);
    const deploymentCheck = find('.ts-consent-deployment-check');
    const check = find('.ts-consent-check'), accept = find('.ts-consent-accept'), status = find('.ts-consent-status'), language = find('select');
    let blocked = false, busy = false, accepted = false, deploymentRequired = false, message = '', failureReason = '', recoveryAvailable = false, focusBefore;
    const automatic = document.createElement('option'); automatic.value = 'auto'; language.append(automatic);
    for (const [code,label] of Object.entries(LANGUAGES)) { const option=document.createElement('option'); option.value=code; option.textContent=label; language.append(option); }
    function render() {
        dialog.dir = i18n.direction; dialog.lang = i18n.locale; language.value = i18n.preference || 'auto';
        automatic.textContent = t('自动（跟随酒馆 / 浏览器）');
        language.dir = i18n.direction; find('h2').dir = i18n.direction;
        reopen.textContent = `TavernSprint · ${t('阅读使用条款')}`;
        find('h2').textContent = t(TERMS_TITLE);
        language.setAttribute('aria-label', t('插件语言'));
        find('.ts-consent-intro').textContent = `${t('请阅读以下条款，并勾选同意后确认。拒绝不影响使用酒馆；CDN 和全局压缩由部署者统一管理。')} (${TERMS_VERSION})`;
        const body = find('.ts-consent-body'); body.replaceChildren();
        for (const section of TERMS_SECTIONS) {
            const heading = document.createElement('h3'); heading.textContent=t(section.title); body.append(heading);
            for (const paragraph of section.paragraphs) { const p=document.createElement('p'); p.textContent=t(paragraph); body.append(p); }
        }
        find('.ts-consent-deployment span').textContent = t('我确认有权代表本部署方同意上述条款，包括 CDN 和全局压缩等全站功能的使用。');
        find('.ts-consent-deployment').hidden = !deploymentRequired || accepted;
        find('.ts-consent-personal span').textContent = t('我已阅读并同意上述条款。');
        find('.ts-consent-decline').textContent=t(accepted ? '关闭' : '拒绝，继续使用酒馆');
        accept.textContent=t('确认'); find('.ts-consent-retry').textContent=t('重试'); find('.ts-consent-deployment-retry').textContent=t('重试部署准备'); find('.ts-consent-reload').textContent=t('刷新页面');
        find('.ts-consent-recovery').textContent=t('管理员维护');
        find('.ts-consent-recovery').hidden=!recoveryAvailable;
        const detail = find('.ts-consent-reason');
        detail.textContent = failureReason; detail.hidden = !failureReason;
        status.textContent=t(message); accept.disabled=blocked || busy || !check.checked || deploymentRequired && !deploymentCheck.checked; accept.hidden=accepted; find('.ts-consent-personal').hidden=accepted;
    }
    function close() { if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open'); focusBefore?.focus?.(); }
    function open() { focusBefore=document.activeElement; check.checked=false; deploymentCheck.checked=false; render(); if (!dialog.open) { if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open',''); } find('h2').focus(); }
    check.addEventListener('change', render);
    deploymentCheck.addEventListener('change', render);
    find('.ts-consent-decline').addEventListener('click',close);
    dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
    reopen.addEventListener('click',open);
    find('.ts-consent-reload').addEventListener('click',onReload);
    find('.ts-consent-recovery').addEventListener('click',async()=>{
        if (!recoveryAvailable) return;
        close();
        try { await onRecovery?.(); } catch(error) { message=error.message;open(); }
    });
    find('.ts-consent-retry').addEventListener('click',()=>onRetry?.());
    find('.ts-consent-deployment-retry').addEventListener('click',async()=>{
        if (busy) return;busy=true;render();
        try { await onRetryDeployment?.(); } catch(error) {message=error.message;}
        finally {busy=false;render();}
    });
    language.addEventListener('change',async()=>{try{await i18n.setLanguage(language.value,{persist:true});render();}catch{message='语言包加载失败，请重试。';render();}});
    accept.addEventListener('click',async()=>{
        if (blocked || busy || !check.checked || deploymentRequired && !deploymentCheck.checked) return;
        busy=true; message='正在保存确认…';failureReason='';render();
        try { const result=await onAccept(); accepted=true;recoveryAvailable=result?.isAdmin === true;failureReason=result?.activation?.state !== 'active' ? result?.activation?.reason || '' : '';find('.ts-consent-deployment-retry').hidden=!(result?.isAdmin === true && result.activation?.state === 'failed');message=result?.activation?.requiresRestart ? '确认已保存。请先重启酒馆服务器，再刷新页面启用 TavernSprint。' : result?.activation && result.activation.state !== 'active' ? '部署尚未启用。请管理员检查服务器状态后重试。' : result?.onboardingPending ? '确认已保存。正在检查可开启的优化…' : '确认已保存。请刷新页面后启用 TavernSprint。';find('.ts-consent-reload').hidden=result?.onboardingPending === true; }
        catch(error) {message=error.message;}
        finally {busy=false;render();}
    });
    render();
    return {open, close(){if (dialog.open) close();}, setState({error='',reason='',disabled=false,reloadRequired=false,confirmed=false,deploymentRequired:needsDeployment=false,retryDeployment=false,recoveryAvailable:canRecover=false}={}) { find('.ts-consent-deployment-retry').hidden=!retryDeployment; deploymentRequired=needsDeployment;recoveryAvailable=canRecover;message=error;failureReason=reason;blocked=disabled;accepted=confirmed;find('.ts-consent-retry').hidden=!disabled;find('.ts-consent-reload').hidden=!reloadRequired;render(); }, removeLauncher(){launcher.remove();}};
}
