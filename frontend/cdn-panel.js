import { getI18n } from './i18n.js';
import { createSectionNavigation } from './workbench.js';

export function createCdnPanel({container,fetchImpl=globalThis.fetch,getHeaders=()=>({}),toastr,signal,expanded=false,i18n=getI18n(container.ownerDocument.defaultView)}) {
    const document=container.ownerDocument;
    const t=i18n.t;
    let state, visible=false, epoch=0, controller, busy=false, configDirty=false, credentialsDirty=false;
    container.innerHTML=`<p class="ts-cdn-status ts-note" role="status" aria-live="polite"></p><section class="ts-cdn-config"><div class="ts-cdn-fields"><label class="checkbox_label"><input name="enabled" type="checkbox">启用公共资源 CDN 策略</label><label>供应商<select name="provider" class="text_pole"><option value="cloudflare">Cloudflare</option><option value="aliyun">Aliyun</option><option value="edgeone">EdgeOne</option><option value="custom">自定义</option></select></label><label class="ts-cdn-custom">自定义名称<input name="customName" class="text_pole" maxlength="40"></label><label>公共源站<input name="publicOrigin" class="text_pole" type="url" placeholder="https://static.example.com"></label><label>公开资源路径（每行一个精确路径）<textarea name="publicPaths" class="text_pole" rows="4" placeholder="/scripts/example.js"></textarea></label><label>CDN 有效期（秒）<input name="edgeTtl" class="text_pole" type="number" min="60" max="2592000" step="1" value="3600"></label><label class="ts-cdn-zone">Zone ID<input name="zoneId" class="text_pole" maxlength="32" autocomplete="off"></label><label class="checkbox_label ts-cdn-risk"><input name="sharedRiskAccepted" type="checkbox">我确认这些路径仅包含公开静态资源，可由所有访问者共享，且不含角色、聊天、世界书或私人正文。</label></div><p class="ts-note">有效期为 1 分钟至 30 天。CDN 标记与真实命中不同；这里只设置明确列出的公共资源。凭据仅保存在服务端，不会回传浏览器。</p><button type="button" class="menu_button ts-cdn-save">保存 CDN 配置</button><p class="ts-cdn-config-feedback ts-note" role="status" aria-live="polite"></p></section><section class="ts-cdn-credentials"><p class="ts-cdn-credential-state ts-note"></p><div class="ts-cdn-credential-fields"><label>认证方式<select name="authMode" class="text_pole"><option value="token">API Token</option><option value="globalKey">Global API Key + Email</option></select></label><label class="ts-cdn-token">API Token<input name="token" type="password" class="text_pole" autocomplete="new-password"></label><label class="ts-cdn-email">Email<input name="email" type="email" class="text_pole" autocomplete="off"></label><label class="ts-cdn-key">Global API Key<input name="globalKey" type="password" class="text_pole" autocomplete="new-password"></label><div class="ts-update-actions"><button type="button" class="menu_button ts-cdn-save-credentials">保存凭据</button><button type="button" class="menu_button ts-cdn-delete-credentials">删除凭据</button><button type="button" class="menu_button ts-cdn-verify">验证连接</button></div></div><p class="ts-note">只写字段，留空不会显示已有凭据；更换认证方式时请重新填写。其他供应商暂不提供连接验证或远端清除 API。</p><p class="ts-cdn-credentials-feedback ts-note" role="status" aria-live="polite"></p></section><section class="ts-cdn-purge"><p class="ts-note">只清除已保存的公开路径，每次最多 30 项。服务商接受请求后仍需时间完成清除。</p><div class="ts-cdn-purge-paths"></div><button type="button" class="menu_button ts-cdn-purge-submit">清除所选 CDN 资源</button><p class="ts-cdn-purge-feedback ts-note" role="status" aria-live="polite"></p></section>`;
    i18n.translateTree(container);
    const navigation = createSectionNavigation({container,i18n,expanded,variant:'inline',panes:[
        {id:'ts-cdn-config',label:'CDN 配置',element:container.querySelector('.ts-cdn-config')},
        {id:'ts-cdn-credentials',label:'连接凭据',element:container.querySelector('.ts-cdn-credentials')},
        {id:'ts-cdn-purge',label:'清除 CDN 资源',element:container.querySelector('.ts-cdn-purge')},
    ]});
    for(const [selector,title] of [['.ts-cdn-config','CDN 配置'],['.ts-cdn-credentials','连接凭据'],['.ts-cdn-purge','清除 CDN 资源']]){
        const heading=document.createElement('h4');heading.className='ts-flat-only';i18n.bindText(heading,()=>t(title));container.querySelector(selector).prepend(heading);
    }
    const field=name=>container.querySelector(`[name="${name}"]`);
    for(const name of ['publicOrigin','publicPaths','zoneId','token','email','globalKey'])field(name).dir='ltr';
    const status=container.querySelector('.ts-cdn-status');
    function message(text,tone='off',target=status){i18n.bindText(target,typeof text==='function'?text:()=>t(text));target.dataset.tone=tone;}
    function sync(){
        const canConfigure=state?.capabilities?.canConfigure===true;
        for(const input of container.querySelectorAll(':scope > section input,:scope > section select,:scope > section textarea'))input.disabled=busy || !canConfigure;
        for(const button of container.querySelectorAll(':scope > section button'))button.disabled=busy || !canConfigure;
        container.querySelector('.ts-cdn-save-credentials').disabled=busy || state?.capabilities?.canSaveCredentials!==true;
        for(const name of ['authMode','token','email','globalKey'])field(name).disabled=busy || state?.capabilities?.canSaveCredentials!==true;
        container.querySelector('.ts-cdn-verify').disabled=busy || !state?.capabilities?.canVerify;
        container.querySelector('.ts-cdn-purge-submit').disabled=busy || !state?.capabilities?.canPurge;
        container.querySelector('.ts-cdn-delete-credentials').disabled=busy || !state?.capabilities?.canDeleteCredentials || !state?.credentials?.configured;
        const cf=field('provider').value==='cloudflare';
        container.querySelector('.ts-cdn-zone').hidden=!cf;
        container.querySelector('.ts-cdn-credential-fields').hidden=!cf && !state?.credentials?.configured;
        container.querySelector('.ts-cdn-custom').hidden=field('provider').value!=='custom';
        for(const name of ['token','email','key'])container.querySelector(`.ts-cdn-${name}`).hidden=name==='token'?field('authMode').value!=='token':field('authMode').value!=='globalKey';
        container.querySelector('.ts-cdn-risk').hidden=!field('enabled').checked;
    }
    function apply(value, updateConfig=true, updateCredentials=!credentialsDirty){
        state=value;
        for(const [name,value] of Object.entries(updateConfig ? state.config : {})){const input=field(name);if(!input)continue;if(input.type==='checkbox')input.checked=value;else input.value=Array.isArray(value)?value.join('\n'):value;}
        if(updateCredentials && state.credentials?.authMode)field('authMode').value=state.credentials.authMode;
        i18n.bindText(container.querySelector('.ts-cdn-credential-state'),()=>t(state.credentials?.configured?'已配置凭据（不显示内容）':'尚未配置凭据') + (state.capabilities?.credentialsProtected===true?'':t('。凭据保护入口需要重启酒馆后生效。')));
        const paths=container.querySelector('.ts-cdn-purge-paths');
        const selected=new Set([...paths.querySelectorAll(':checked')].map(input=>input.dataset.purgePath));paths.replaceChildren();
        for(const path of state.config.publicPaths || []){const label=document.createElement('label');label.className='checkbox_label';const input=document.createElement('input');input.type='checkbox';input.dataset.purgePath=path;input.checked=selected.has(path);const text=document.createElement('bdi');text.dir='ltr';text.textContent=path;label.append(input,text);paths.append(label);}
        message(state.storageIssue || state.capabilities?.reason || (state.capabilities?.requiresRestart?'公共资源策略需要重启服务器后生效':state.capabilities?.headersActive?'公共资源 CDN 策略运行中':state.config.enabled?'公共资源 CDN 策略等待生效':'公共资源 CDN 策略已关闭'),state.storageIssue?'error':state.capabilities?.headersActive?'running':state.config.enabled?'processing':'off');
        sync();
    }
    async function request(path,body){
        const response=await fetchImpl(`/api/plugins/tavern-sprint/cdn${path}`,{method:body===undefined?'GET':'POST',cache:'no-store',headers:getHeaders(),signal:controller.signal,...(body===undefined?{}:{body:JSON.stringify(body)})});
        const result=await response.json();
        if(!response.ok){const error=new Error(result.error || `CDN 操作失败 (${response.status})`);error.render=()=>result.error?t(result.error):t`CDN 操作失败 (${response.status})`;throw error;}
        return result;
    }
    async function action(group,task){
        const feedback=container.querySelector(`.ts-cdn-${group}-feedback`);
        if(busy || !visible || signal?.aborted)return;const token=epoch;busy=true;sync();message('处理中…','processing',feedback);
        try{const messageText=await task(()=>visible && token===epoch && !signal?.aborted);if(!visible||token!==epoch)return;if(messageText){message(messageText,'running',feedback);toastr?.success(typeof messageText==='function'?messageText():t(messageText),'TavernSprint',{escapeHtml:true});}}
        catch(error){if(error.name!=='AbortError' && visible && token===epoch){message(error.render || error.message,'error',feedback);toastr?.error(error.render?error.render():t(error.message),'TavernSprint',{escapeHtml:true});}}
        finally{if(token===epoch){busy=false;sync();}}
    }
    for(const event of ['input','change'])container.addEventListener(event,({target})=>{
        if(target.closest('.ts-cdn-config') && target.name)configDirty=true;
        if(target.closest('.ts-cdn-credentials') && target.name)credentialsDirty=true;
    });
    for(const name of ['provider','authMode','enabled'])field(name).addEventListener('change',sync);
    container.querySelector('.ts-cdn-save').addEventListener('click',()=>void action('config',async current=>{
        if(!field('edgeTtl').value||!field('edgeTtl').checkValidity())throw new Error('CDN 有效期必须为 60–2592000 秒');
        const config={enabled:field('enabled').checked,provider:field('provider').value,customName:field('customName').value.trim(),publicOrigin:field('publicOrigin').value.trim(),publicPaths:[...new Set(field('publicPaths').value.split('\n').map(v=>v.trim()).filter(Boolean))],edgeTtl:Number(field('edgeTtl').value),zoneId:field('zoneId').value.trim().toLowerCase()};
        if(config.enabled&&!field('sharedRiskAccepted').checked)throw new Error('请先确认公开路径可以由所有访问者共享');
        const result=await request('/config',{...config,sharedRiskAccepted:field('sharedRiskAccepted').checked});
        if(!result.config || Object.entries(config).some(([key,value])=>JSON.stringify(result.config[key])!==JSON.stringify(value)))throw new Error('服务器未确认 CDN 配置已保存');
        if(current()){configDirty=false;apply(result);}return 'CDN 配置已保存';
    }));
    container.querySelector('.ts-cdn-save-credentials').addEventListener('click',()=>void action('credentials',async current=>{
        const authMode=field('authMode').value;const body=authMode==='token'?{authMode,...(field('token').value?{token:field('token').value}:{})}:{authMode,...(field('email').value?{email:field('email').value}:{}),...(field('globalKey').value?{globalKey:field('globalKey').value}:{})};
        const result=await request('/credentials',body);
        if(!result.credentials?.configured || result.credentials.authMode!==authMode)throw new Error('服务器未确认凭据已保存');
        if(current()){for(const name of ['token','globalKey','email'])field(name).value='';credentialsDirty=false;apply(result,false,true);}return 'CDN 凭据已保存';
    }));
    container.querySelector('.ts-cdn-delete-credentials').addEventListener('click',()=>void action('credentials',async current=>{
        const result=await request('/credentials/delete',{});if(result.credentials?.configured!==false)throw new Error('服务器未确认凭据已删除');
        if(current()){for(const name of ['token','globalKey','email'])field(name).value='';credentialsDirty=false;apply(result,false,true);}return 'CDN 凭据已删除';
    }));
    container.querySelector('.ts-cdn-verify').addEventListener('click',()=>void action('credentials',async()=>{const result=await request('/verify',{});if(result.accepted!==true||!result.zone?.id)throw new Error('CDN 连接验证未通过');return ()=>t`CDN 连接已验证：${result.zone.name || result.zone.id}。清除权限仍由实际请求确认。`;}));
    container.querySelector('.ts-cdn-purge-submit').addEventListener('click',()=>void action('purge',async()=>{
        const paths=[...container.querySelectorAll('[data-purge-path]:checked')].map(input=>input.dataset.purgePath);if(!paths.length||paths.length>30)throw new Error('请选择 1–30 个已保存的公开路径');
        const result=await request('/purge',{paths});if(result.accepted!==true||result.count!==paths.length)throw new Error('CDN 未确认接受全部清除请求');return ()=>t`CDN 清除请求已接受（${result.count} 项），等待服务商完成。`;
    }));
    async function open(){if(signal?.aborted || visible)return;visible=true;busy=false;const token=++epoch;controller?.abort();controller=new AbortController();message('正在读取 CDN 配置…','processing');try{const value=await request('');if(visible&&token===epoch)apply(value,!configDirty);}catch(error){if(error.name!=='AbortError'&&visible&&token===epoch)message(error.render || error.message,'error');}}
    function close(){
        visible=false;epoch++;controller?.abort();
        for(const feedback of container.querySelectorAll('section [role=status][data-tone=processing]'))message('','off',feedback);
    }
    signal?.addEventListener('abort',close,{once:true});sync();return {open,close,setExpanded:navigation.setExpanded,status:()=>state && ({enabled:state.config.enabled, supported:state.capabilities ? !state.storageIssue && !state.capabilities.reason : null, headersActive:state.capabilities?.headersActive, requiresRestart:state.capabilities?.requiresRestart})};
}
