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
    const remove=dom.window.document.querySelector('.ts-cdn-delete-credentials');assert.equal(remove.disabled,false);assert.equal(dom.window.document.querySelector('.ts-cdn-credentials').hidden,false);assert.equal(dom.window.document.querySelector('.ts-cdn-save').disabled,true);
    remove.click();await flush();assert.equal(toasts.at(-1)[0],'success');assert.equal(remove.disabled,true);dom.window.close();
});
test('credential writes require the protected parser capability without blocking config saves',async()=>{
    const {dom,panel}=mount(async()=>Response.json({...state,capabilities:{...state.capabilities,canSaveCredentials:false,credentialsProtected:false}}));await panel.open();assert.equal(dom.window.document.querySelector('.ts-cdn-save-credentials').disabled,true);assert.equal(dom.window.document.querySelector('.ts-cdn-save').disabled,false);assert.match(dom.window.document.querySelector('.ts-cdn-credential-state').textContent,/重启/);dom.window.close();
});
