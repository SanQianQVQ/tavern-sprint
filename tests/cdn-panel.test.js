import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const {createCdnPanel}=await import('../frontend/cdn-panel.js').catch(()=>({}));
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const state={isAdmin:true,config:{enabled:false,provider:'cloudflare',customName:'',publicOrigin:'',publicPaths:[],edgeTtl:3600,zoneId:''},credentials:{configured:false,authMode:null},capabilities:{canConfigure:true,canSaveCredentials:true,credentialsProtected:true,canDeleteCredentials:true,canPurge:false,canVerify:false,headersActive:false}};
function mount(fetchImpl){const dom=new JSDOM('<section></section>');const toasts=[];const panel=createCdnPanel({container:dom.window.document.querySelector('section'),fetchImpl,getHeaders:()=>({'X-CSRF-Token':'test'}),toastr:{success:m=>toasts.push(['success',m]),error:m=>toasts.push(['error',m])}});return {dom,panel,toasts};}
test('CDN panel is available',()=>assert.equal(typeof createCdnPanel,'function'));
test('CDN credentials clear only after confirmed save and never read secrets back',async()=>{
    let saved=false;const calls=[];const {dom,panel,toasts}=mount(async(url,options)=>{calls.push({url,options});return Response.json(saved?{...state,credentials:{configured:true,authMode:'token'}}:state);});
    await panel.open();const input=dom.window.document.querySelector('[name=token]');input.value='write-only-secret';saved=true;dom.window.document.querySelector('.ts-cdn-save-credentials').click();await flush();
    assert.equal(input.value,'');assert.equal(toasts.at(-1)[0],'success');assert.equal(JSON.parse(calls.at(-1).options.body).token,'write-only-secret');dom.window.close();
});
test('CDN failure keeps draft and uses escaped error toast without success',async()=>{
    const {dom,panel,toasts}=mount(async(url,options)=>options?.method==='POST'?Response.json({error:'<b>failed</b>'},{status:500}):Response.json(state));
    await panel.open();const input=dom.window.document.querySelector('[name=token]');input.value='keep';dom.window.document.querySelector('.ts-cdn-save-credentials').click();await flush();assert.equal(input.value,'keep');assert.equal(toasts.at(-1)[0],'error');assert.equal(toasts.filter(t=>t[0]==='success').length,0);dom.window.close();
});
test('non-admin CDN panel is read-only',async()=>{
    const {dom,panel}=mount(async()=>Response.json({...state,isAdmin:false,capabilities:{canConfigure:false,canPurge:false,canVerify:false}}));await panel.open();assert.equal(dom.window.document.querySelector('.ts-cdn-save').disabled,true);assert.equal(dom.window.document.querySelector('[name=token]').disabled,true);dom.window.close();
});

test('missing-key recovery permits credential deletion independently of configuration writes',async()=>{
    const broken={...state,config:{...state.config,provider:'custom'},credentials:{configured:true,authMode:null},storageIssue:'密钥缺失',capabilities:{canConfigure:false,canDeleteCredentials:true,canPurge:false,canVerify:false}};
    const {dom,panel,toasts}=mount(async(url)=>Response.json(url.endsWith('/delete')?state:broken));await panel.open();
    dom.window.document.querySelector('[aria-controls=ts-cdn-credentials]').click();
    const remove=dom.window.document.querySelector('.ts-cdn-delete-credentials');assert.equal(remove.disabled,false);assert.equal(dom.window.document.querySelector('.ts-cdn-credentials').hidden,false);assert.equal(dom.window.document.querySelector('.ts-cdn-save').disabled,true);
    remove.click();await flush();assert.equal(toasts.at(-1)[0],'success');assert.equal(remove.disabled,true);dom.window.close();
});
test('credential writes require the protected parser capability without blocking config saves',async()=>{
    const {dom,panel}=mount(async()=>Response.json({...state,capabilities:{...state.capabilities,canSaveCredentials:false,credentialsProtected:false}}));await panel.open();assert.equal(dom.window.document.querySelector('.ts-cdn-save-credentials').disabled,true);assert.equal(dom.window.document.querySelector('.ts-cdn-save').disabled,false);assert.match(dom.window.document.querySelector('.ts-cdn-credential-state').textContent,/重启/);dom.window.close();
});

test('CDN peer groups preserve drafts through keyboard, RTL, locale and reopening without tab requests',async t=>{
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());
    const container=dom.window.document.querySelector('section');let requests=0;
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});
    const panel=createCdnPanel({container,i18n,fetchImpl:async()=>{requests++;return Response.json({...state,credentials:{configured:true,authMode:'token'}});}});
    await panel.open();
    const tabs=[...container.querySelectorAll('[role=tab]')];
    assert.equal(tabs.length,3);assert.equal(container.querySelectorAll('details').length,0);
    assert.deepEqual(tabs.map(tab=>tab.textContent),['CDN 配置','连接凭据','清除 CDN 资源']);
    const origin=container.querySelector('[name=publicOrigin]');origin.value='https://draft.example';origin.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
    tabs[0].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    assert.equal(tabs[1].getAttribute('aria-selected'),'true');
    const auth=container.querySelector('[name=authMode]');auth.value='globalKey';auth.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
    const secret=container.querySelector('[name=globalKey]');secret.value='unsaved-key';secret.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
    await i18n.setLanguage('ar');tabs[1].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    assert.equal(tabs[0].getAttribute('aria-selected'),'true');assert.equal(requests,1);
    tabs[0].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'End',bubbles:true}));assert.equal(tabs[2].getAttribute('aria-selected'),'true');
    await panel.open();assert.equal(requests,1);
    panel.close();await panel.open();
    assert.equal(origin.value,'https://draft.example');assert.equal(secret.value,'unsaved-key');assert.equal(auth.value,'globalKey');
    assert.equal(tabs[2].getAttribute('aria-selected'),'true');panel.close();
});

test('CDN feedback stays beside its controls and navigation remains usable for read-only users',async t=>{
    const {dom,panel}=mount(async(url,options)=>options?.method==='POST'?Response.json({error:'bad credential'},{status:400}):Response.json(state));t.after(()=>dom.window.close());
    await panel.open();const container=dom.window.document.querySelector('section');
    container.querySelector('[name=token]').value='draft';container.querySelector('.ts-cdn-save-credentials').click();await flush();
    const feedback=container.querySelector('.ts-cdn-credentials [role=status]');assert.ok(feedback);assert.equal(feedback.dataset.tone,'error');assert.equal(feedback.textContent,'bad credential');
    const readOnly=mount(async()=>Response.json({...state,capabilities:{canConfigure:false}}));t.after(()=>readOnly.dom.window.close());await readOnly.panel.open();
    for(const tab of readOnly.dom.window.document.querySelectorAll('[role=tab]'))assert.equal(tab.disabled,false);
    assert.equal(readOnly.dom.window.document.querySelector('.ts-group-picker'),null);
    assert.equal(readOnly.dom.window.document.querySelectorAll('.ts-inline-nav button').length,3);
});

test('closing CDN cancels pending feedback and stale responses cannot clear a credential draft',async t=>{
    let finish;const {dom,panel,toasts}=mount(async(url,options)=>options?.method==='POST'?new Promise(resolve=>{finish=resolve;}):Response.json(state));t.after(()=>dom.window.close());
    await panel.open();const container=dom.window.document.querySelector('section'),secret=container.querySelector('[name=token]');secret.value='keep-unconfirmed';
    container.querySelector('.ts-cdn-save-credentials').click();await flush();panel.close();await panel.open();
    const feedback=container.querySelector('.ts-cdn-credentials-feedback');assert.equal(feedback.textContent,'');
    finish(Response.json({...state,credentials:{configured:true,authMode:'token'}}));await flush();
    assert.equal(secret.value,'keep-unconfirmed');assert.equal(feedback.textContent,'');assert.equal(toasts.length,0);panel.close();
});
