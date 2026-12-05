import { buildDebugBundle } from './debug-export.js';
import { createDebugContext } from './debug-context.js';

/** The export controls keep sensitive selections in this page only, never in settings. */
export function createDebugExport({container,read,environment,log,getContext,signal,globals,i18n}) {
    const document=container.ownerDocument,t=i18n.t;
    const button=document.createElement('button');button.type='button';button.className='menu_button ts-debug-export';
    i18n.bindText(button,()=>t('导出调试 ZIP'));
    const controls=document.createElement('div');controls.className='ts-debug-controls';
    controls.innerHTML=`<details><summary>调试包内容选项</summary><p class="ts-note">默认仅导出诊断状态和错误元数据。以下内容可能包含隐私，每次导出需单独选择。</p><label class="checkbox_label"><input type="checkbox" data-debug="chat">当前聊天内容</label><label class="checkbox_label"><input type="checkbox" data-debug="character">当前角色卡信息</label><label class="checkbox_label"><input type="checkbox" data-debug="requests">记录并包含生成请求</label><p class="ts-note">请求仅从勾选后开始记录生成参数，取消勾选或切换聊天会清空；不是完整网络抓包。不会收集认证头、Cookie 或密钥字段。</p><p class="ts-debug-recording ts-note" role="status"></p></details><p class="ts-debug-feedback ts-note" role="status" aria-live="polite"></p>`;
    i18n.translateTree(controls);
    const heading=container.querySelector('.ts-diagnostic-head'),actions=document.createElement('div');actions.className='ts-diagnostic-export-actions';
    actions.append(button,container.querySelector('.ts-diagnostic-refresh'));heading.append(actions);heading.after(controls);
    const feedback=controls.querySelector('.ts-debug-feedback'),recording=controls.querySelector('.ts-debug-recording');
    const inputs=[...controls.querySelectorAll('input')];
    let controller,disposed=false;
    const urls=new Map();
    const recorder=createDebugContext({getContext,onChange:()=>{
        i18n.bindText(recording,()=>recorder.recording?t('已记录 {0} 条生成请求；分享前请检查内容。',recorder.count):'');
    },onReset:()=>{controller?.abort();inputs.forEach(input=>{input.checked=false;});}});
    const change=event=>{
        if(event.target.dataset.debug!=='requests')return;
        if(!recorder.setRecording(event.target.checked) && event.target.checked) {
            event.target.checked=false;i18n.bindText(recording,()=>t('当前酒馆不提供生成请求事件，无法记录请求。'));
        }
    };
    controls.addEventListener('change',change);
    function message(text,tone){feedback.dataset.tone=tone;i18n.bindText(feedback,()=>t(text));}
    async function download() {
        if(disposed || signal?.aborted)return;
        const options=Object.fromEntries(inputs.map(input=>[input.dataset.debug,input.checked]));
        if(Object.values(options).some(Boolean)) {
            const names=inputs.filter(input=>input.checked).map(input=>t({chat:'当前聊天内容',character:'当前角色卡信息',requests:'记录并包含生成请求'}[input.dataset.debug]));
            if(!globals.confirm(t('此 ZIP 将包含：{0}。其中可能有私人内容或正文中的密钥，请检查后再分享。继续导出？',names.join('、'))))return;
        }
        button.disabled=true;inputs.forEach(input=>{input.disabled=true;});controller=new AbortController();
        message('正在生成调试 ZIP…','processing');
        try {
            const sensitive=recorder.collect(options);
            const bundle=await buildDebugBundle({diagnostics:read(),environment:environment?.(),log:log?.snapshot() || {entries:[],dropped:0},sensitive,fetchImpl:globals.fetch?.bind(globals),signal:controller.signal});
            controller.signal.throwIfAborted();
            const url=globals.URL.createObjectURL(new globals.Blob([bundle.bytes],{type:'application/zip'}));
            const link=document.createElement('a');link.href=url;link.download=bundle.filename;link.hidden=true;document.body.append(link);
            try {link.click();} finally {link.remove();urls.set(url,globals.setTimeout(()=>{globals.URL.revokeObjectURL(url);urls.delete(url);},60000));}
            recorder.setRecording(false);inputs.forEach(input=>{input.checked=false;});
            message(bundle.manifest.server.status==='included'?'已生成 ZIP 并请求下载；分享前请检查文件。':'已生成 ZIP；服务端诊断不可用，原因已写入包内。',bundle.manifest.server.status==='included'?'running':'warning');
        } catch(error) {
            if(!disposed)message(controller.signal.aborted?'导出已取消。':'导出失败，请重试。','error');
            log?.record('debug-export',error);
        } finally {if(!disposed){button.disabled=false;inputs.forEach(input=>{input.disabled=false;});}}
    }
    button.addEventListener('click',download);
    function dispose() {
        disposed=true;controller?.abort();recorder.dispose();
        button.disabled=true;inputs.forEach(input=>{input.checked=false;input.disabled=true;});
        for(const [url,timer] of urls){globals.clearTimeout(timer);globals.URL.revokeObjectURL(url);}urls.clear();
        button.removeEventListener('click',download);controls.removeEventListener('change',change);signal?.removeEventListener('abort',dispose);
    }
    signal?.addEventListener('abort',dispose,{once:true});if(signal?.aborted)dispose();
    return {dispose};
}
