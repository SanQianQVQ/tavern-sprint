import test from 'node:test';
import assert from 'node:assert/strict';
import {MessageChannel} from 'node:worker_threads';
import {installAssetCache,assetCacheRequested} from '../frontend/asset-cache.js';
function fixture({foreign=false}={}) {
 const calls=[],listeners=new Map();let registered=0;
 const worker={scriptURL:foreign?'https://st.test/foreign.js':'https://st.test/api/plugins/tavern-sprint/asset-worker.js',postMessage(message,ports){calls.push(message);ports?.[0].postMessage({ok:true,managementVersion:1,enabled:true,hits:2,misses:1,bytes:10});}};
 const service={controller:worker,async getRegistrations(){return []},async register(){registered++;return {active:worker}},addEventListener(type,handler){listeners.set(type,handler)},removeEventListener(type){listeners.delete(type)}};
 const globals={location:{href:'https://st.test/'},isSecureContext:true,navigator:{serviceWorker:service},caches:{},MessageChannel,CustomEvent:class{},dispatchEvent(){},addEventListener(){},removeEventListener(){},setTimeout,clearTimeout};
 return {globals,calls,listeners,registered:()=>registered};
}
test('independent flags request resource caching',()=>{
 assert.equal(assetCacheRequested({assetCache:'native'}),false);
 for(const name of ['assetCache','silencePreload','littleWhiteBoxPreload','externalAssetCache','characterResourceCache'])assert.equal(assetCacheRequested({[name]:'tavern'}),true);
});
test('existing foreign service worker is never overwritten',async()=>{
 const f=fixture({foreign:true}),runtime=installAssetCache({globals:f.globals});assert.equal(await runtime.ready,false);assert.equal(f.registered(),0);assert.match(runtime.snapshot().reason,/已有其他/);runtime.dispose();
});
test('special prefetch requires an enabled extension entry and does not load unopened applications',async()=>{
 const f=fixture(),runtime=installAssetCache({globals:f.globals});try{
 assert.equal(await runtime.ready,true);
 await runtime.prepare({providers:{silencePreload:'tavern',littleWhiteBoxPreload:'tavern'},modules:[]});assert.equal(f.calls.filter(c=>c.type==='tavern-sprint-assets-prepare').length,0);
 await runtime.prepare({providers:{silencePreload:'tavern',littleWhiteBoxPreload:'tavern'},modules:['/scripts/extensions/third-party/Extension-Silence/index.js','/scripts/extensions/third-party/LittleWhiteBox/dist/host/plugin.js'],styles:['/scripts/extensions/third-party/LittleWhiteBox/style.css','/other.css']});
 assert.deepEqual(f.calls.find(c=>c.type==='tavern-sprint-assets-prepare').urls,['/scripts/extensions/third-party/Extension-Silence/silence.m4a','/scripts/extensions/third-party/LittleWhiteBox/dist/manifest.json','/scripts/extensions/third-party/LittleWhiteBox/style.css']);assert.equal('assets' in runtime.snapshot(),false);
 }finally{runtime.dispose();}
});
test('unavailable pinned resources are not misreported as a successful cache update',async()=>{
 const f=fixture(),notices=[];f.globals.toastr={info:message=>notices.push(message)};const runtime=installAssetCache({globals:f.globals});try{
 await runtime.ready;f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'/scripts/a.js',requiresReload:true,prepared:false,unavailable:true}]}});
 assert.match(notices[0],/无法读取固定版本/);assert.doesNotMatch(notices[0],/已变化|已更新/);
 }finally{runtime.dispose();}
});
test('clearing bytes keeps an outstanding code-refresh notice',async()=>{
 const f=fixture(),runtime=installAssetCache({globals:f.globals});try{
 await runtime.ready;f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'/scripts/a.js',requiresReload:true,prepared:true}]}});
 assert.equal(runtime.snapshot().pendingReload,true);await runtime.clear();assert.equal(runtime.snapshot().pendingReload,true);
 }finally{runtime.dispose();}
});
test('registration uses classic scripts while retaining an existing own controller and waiting update',async()=>{
 const f=fixture(),service=f.globals.navigator.serviceWorker,old=service.controller;let options,unregisters=0;
 service.register=async (url,value)=>{assert.equal(url,'/api/plugins/tavern-sprint/asset-worker.js');options=value;return {active:old,waiting:{scriptURL:old.scriptURL,state:'installed'},unregister(){unregisters++;}};};
 const runtime=installAssetCache({globals:f.globals});try{assert.equal(await runtime.ready,true);assert.deepEqual(options,{scope:'/',type:'classic',updateViaCache:'none'});assert.equal(service.controller,old);assert.equal(unregisters,0);}finally{runtime.dispose();}
});
test('registration authorization failures give a concise actionable message',async()=>{
 const f=fixture();f.globals.navigator.serviceWorker.register=async()=>{throw Error('Failed to register a ServiceWorker: A bad HTTP response code (401) was received when fetching the script.');};
 const runtime=installAssetCache({globals:f.globals});try{assert.equal(await runtime.ready,false);assert.match(runtime.snapshot().reason,/登录验证/);assert.match(runtime.snapshot().reason,/刷新/);assert.doesNotMatch(runtime.snapshot().reason,/Failed to register/);}finally{runtime.dispose();}
});

test('later media updates cannot dismiss an earlier pending script reload',async()=>{
 const f=fixture(),runtime=installAssetCache({globals:f.globals});try{
  await runtime.ready;
  f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'/scripts/a.js',requiresReload:true,prepared:true}]}});
  f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'/scripts/audio.mp3',requiresReload:false,prepared:true}]}});
  assert.equal(runtime.snapshot().pendingReload,true);
 }finally{runtime.dispose();}
});

function legacyFixture() {
 const f=fixture(),service=f.globals.navigator.serviceWorker,current=service.controller;
 const legacy={...current,postMessage(message,ports){f.calls.push(message);ports?.[0].postMessage({ok:true,enabled:true,hits:0,misses:0,bytes:0});}};
 const registration={scope:'https://st.test/',active:legacy,async update(){return registration;}};service.controller=legacy;
 service.getRegistrations=async()=>[registration];
 return {...f,service,current,legacy,registration};
}
test('management updates an existing legacy connect-only registration before sending a mutation',async()=>{
 const f=legacyFixture();let updates=0;
 f.service.register=async(url,options)=>{assert.equal(url,'/api/plugins/tavern-sprint/asset-worker.js');assert.deepEqual(options,{scope:'/',type:'classic',updateViaCache:'none'});return f.registration;};
 f.registration.update=async()=>{updates++;f.registration.active=f.current;f.service.controller=f.current;return f.registration;};
 const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
  await runtime.ready;assert.equal(updates,0);
  const result=await runtime.manage('remove',{target:{level:'default'}});
  assert.equal(result.managementVersion,1);assert.equal(updates,1);
  assert.deepEqual(f.calls.filter(call=>call.type==='tavern-sprint-assets-manage').map(call=>call.action),['summary','summary','remove']);
 }finally{runtime.dispose();}
});
test('a waiting update keeps the old controller and asks to close the current page too, then recovers on a new controller',async()=>{
 const f=legacyFixture();f.registration.waiting={...f.current,state:'installed'};
 f.service.register=async()=>f.registration;
 const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
  await runtime.ready;
  await assert.rejects(runtime.manage('setPolicy',{target:{level:'default'},patch:{ttlMs:60000}}),/包括当前页/);
  assert.equal(f.service.controller,f.legacy);
  assert.equal(f.calls.some(call=>call.action==='setPolicy'),false);
  f.registration.waiting=null;f.registration.active=f.current;f.service.controller=f.current;
  f.listeners.get('controllerchange')?.();
  assert.equal((await runtime.manage('summary')).managementVersion,1);
 }finally{runtime.dispose();}
});
test('legacy management distinguishes an unchanged server script from an authentication failure',async()=>{
 for(const auth of [false,true]){
  const f=legacyFixture();f.service.register=async()=>{if(auth)throw Error('Failed to register a ServiceWorker: 401');return f.registration;};
  const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
   await runtime.ready;
   await assert.rejects(runtime.manage('remove',{target:{level:'default'}}),auth?/登录验证/:/同步更新前端与服务端/);
   assert.equal(f.calls.some(call=>call.action==='remove'),false);
  }finally{runtime.dispose();}
 }
});
test('connect-only management does not install an absent registration',async()=>{
 const f=fixture(),runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
  assert.equal(await runtime.ready,false);await assert.rejects(runtime.manage('summary'),/不会安装/);assert.equal(f.registered(),0);
 }finally{runtime.dispose();}
});
test('legacy update waits for installation and disposal cancels the wait',async()=>{
 const f=legacyFixture(),worker=new EventTarget();Object.assign(worker,{scriptURL:f.current.scriptURL,state:'installing'});f.registration.installing=worker;
 f.service.register=async()=>f.registration;
 const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
  await runtime.ready;
  let settled=false;const pending=runtime.manage('summary');pending.then(()=>{settled=true;},()=>{settled=true;});
  for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);
  runtime.dispose();await assert.rejects(pending,error=>error.name==='AbortError');
 }finally{runtime.dispose();}
});
test('a cancelled management handshake never starts updating the registration',async()=>{
 const f=legacyFixture(),abort=new AbortController();let updates=0,probe;
 f.legacy.postMessage=(message,ports)=>{if(message.type==='tavern-sprint-assets-manage')probe=ports[0];else ports?.[0].postMessage({ok:true,enabled:true});};
 f.service.register=async()=>{updates++;return f.registration;};
 const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
  await runtime.ready;const pending=runtime.manage('remove',{target:{level:'default'},signal:abort.signal});
  while(!probe)await new Promise(resolve=>setImmediate(resolve));
  abort.abort();await assert.rejects(pending,error=>error.name==='AbortError');assert.equal(updates,0);
 }finally{runtime.dispose();}
});
test('management still rejects an unconfirmed result after the worker passed negotiation',async()=>{
 const f=fixture(),worker=f.globals.navigator.serviceWorker.controller;
 worker.postMessage=(message,ports)=>{ports?.[0].postMessage({ok:true,...(message.action==='remove'?{}:{managementVersion:1}),enabled:true});};
 const runtime=installAssetCache({globals:f.globals});try{
  await runtime.ready;await assert.rejects(runtime.manage('remove',{target:{level:'default'}}),/不支持缓存管理/);
 }finally{runtime.dispose();}
});

test('initial ownership checks every worker state, not just the active worker',async()=>{
 for(const state of ['active','waiting','installing']){
  const f=legacyFixture();f.registration[state]={scriptURL:'https://st.test/foreign.js'};
  const runtime=installAssetCache({globals:f.globals});try{
   assert.equal(await runtime.ready,false);assert.equal(f.registered(),0);assert.match(runtime.snapshot().reason,/已有其他 Service Worker/);
  }finally{runtime.dispose();}
 }
});
test('a foreign registration arriving after ready is never replaced during legacy recovery',async()=>{
 for(const state of ['active','waiting','installing','controller','missing']){
  const f=legacyFixture();let updates=0;f.registration.update=async()=>{updates++;return f.registration;};
  const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
   await runtime.ready;
   if(state==='controller')f.service.controller={scriptURL:'https://st.test/foreign.js'};
   else f.service.getRegistrations=async()=>state==='missing'?[]:[{...f.registration,[state]:{scriptURL:'https://st.test/foreign.js'}}];
   await assert.rejects(runtime.manage('remove',{target:{level:'default'}}),state==='missing'?/不会安装/:/已有其他|尚未接管/);
   assert.equal(f.registered(),0);assert.equal(updates,0);assert.equal(f.calls.some(call=>call.action==='remove'),false);
  }finally{runtime.dispose();}
 }
});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
test('cancellation or disposal releases browser registration waits without starting a later update',async()=>{
 for(const phase of ['register','update'])for(const stop of ['abort','dispose','identity']){
  const f=legacyFixture(),gate=deferred(),entered=deferred(),abort=new AbortController();let updates=0;
  f.service.register=async()=>{if(phase==='register'){entered.resolve();await gate.promise;}return f.registration;};
  f.registration.update=async()=>{updates++;if(phase==='update'){entered.resolve();await gate.promise;}return f.registration;};
  const runtime=installAssetCache({globals:f.globals,connectOnly:true});try{
   await runtime.ready;let settled=false;
   const operation=runtime.manage('remove',{target:{level:'default'},signal:abort.signal});
   operation.then(()=>{settled=true;},()=>{settled=true;});await entered.promise;
   if(stop==='abort')abort.abort();else if(stop==='dispose')runtime.dispose();else f.listeners.get('message')({data:{type:'tavern-sprint-assets-identity-changed'}});
   await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,true,`${phase}/${stop} must settle before browser work finishes`);
   await assert.rejects(operation,stop==='identity'?/身份/:error=>error.name==='AbortError');
   gate.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(updates,phase==='register'?0:1);assert.equal(f.calls.some(call=>call.action==='remove'),false);
  }finally{gate.resolve();runtime.dispose();}
 }
});
test('disposing startup releases a pending native registration without sending a status request',async()=>{
 const f=fixture(),gate=deferred(),entered=deferred();f.globals.navigator.serviceWorker.register=async()=>{entered.resolve();await gate.promise;return {active:f.globals.navigator.serviceWorker.controller};};
 const runtime=installAssetCache({globals:f.globals});try{
  let settled=false;runtime.ready.then(()=>{settled=true;});await entered.promise;runtime.dispose();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,true);assert.equal(await runtime.ready,false);
  gate.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(f.calls.some(call=>call.type==='tavern-sprint-assets-status'),false);
 }finally{gate.resolve();runtime.dispose();}
});

test('external update notices distinguish confirmed content changes from unreadable reacquisition',async()=>{
 const f=fixture(),notices=[];f.globals.toastr={info:message=>notices.push(message)};const runtime=installAssetCache({globals:f.globals});try{
 await runtime.ready;
 f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'https://cdn.test/a.js',external:true,changeKind:'unverifiable',requiresReload:true}]}});
 f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'https://cdn.test/b.png',external:true,changeKind:'unverifiable',requiresReload:false}]}});
 assert.equal(notices.length,0);
 await new Promise(resolve=>setTimeout(resolve,300));
 assert.equal(notices.length,1);assert.match(notices[0],/b.png/);assert.match(notices[0],/无法确认内容是否变化/);assert.doesNotMatch(notices[0],/已变化|确认变化/);assert.equal(runtime.snapshot().pendingReload,true);
 f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'https://cdn.test/a.js',external:true,changeKind:'changed',requiresReload:true}]}});
 await new Promise(resolve=>setTimeout(resolve,300));
 assert.match(notices[1],/已比较正文并确认变化/);assert.match(notices[1],/不会自动替换/);assert.match(notices[1],/保存工作后强制刷新页面/);
 f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'https://cdn.test/b.png',external:true,changeKind:'unverifiable',requiresReload:false}]}});
 await new Promise(resolve=>setTimeout(resolve,300));assert.doesNotMatch(notices[2],/强制刷新/);assert.match(notices[2],/重新加载对应内容/);
 }finally{runtime.dispose();}
});


test('external refresh polls visible active pages without accelerating the static refresh timer',async()=>{
 const f=fixture(),timers=[];f.globals.document={visibilityState:'visible'};
 f.globals.setTimeout=(fn,ms)=>{timers.push({fn,ms});return timers.length};f.globals.clearTimeout=()=>{};
 const runtime=installAssetCache({globals:f.globals});try{
 await runtime.ready;const tick=timers.find(item=>item.ms===60000);assert.ok(tick);assert.ok(timers.some(item=>item.ms===600000));
 await tick.fn();assert.equal(f.calls.filter(item=>item.type==='tavern-sprint-assets-external-refresh').length,1);assert.equal(f.calls.filter(item=>item.type==='tavern-sprint-assets-refresh').length,0);
 f.globals.document.visibilityState='hidden';await timers.filter(item=>item.ms===60000).at(-1).fn();assert.equal(f.calls.filter(item=>item.type==='tavern-sprint-assets-external-refresh').length,1);
 }finally{runtime.dispose();}
});

test('external notification phases never claim success or request reload before a successful write',async()=>{
 const f=fixture(),notices=[],timers=[];f.globals.toastr={info:message=>notices.push(message)};
 f.globals.setTimeout=(fn,ms)=>{timers.push({fn,ms});return timers.length};f.globals.clearTimeout=()=>{};
 const runtime=installAssetCache({globals:f.globals});
 const send=(phase,changeKind='changed')=>f.listeners.get('message')({data:{type:'tavern-sprint-assets-updated',changes:[{url:'https://cdn.test/a.js',external:true,phase,changeKind,requiresReload:true}]}});
 const show=()=>timers.filter(item=>item.ms===250).at(-1).fn();
 try{
  await runtime.ready;send('updating');assert.equal(Boolean(runtime.snapshot().pendingReload),false);show();
  assert.match(notices.at(-1),/检测到可读资源变化，正在更新缓存/);assert.doesNotMatch(notices.at(-1),/已更新|强制刷新/);
  send('updating','unverifiable');show();assert.match(notices.at(-1),/已重新获取不透明资源，正在替换缓存；内容变化无法确认/);
  send('failed');assert.equal(Boolean(runtime.snapshot().pendingReload),false);show();assert.match(notices.at(-1),/外部缓存更新未完成，请稍后重试/);assert.doesNotMatch(notices.at(-1),/已更新|强制刷新/);
  send('updating');send('updated');assert.equal(runtime.snapshot().pendingReload,true);show();
  assert.match(notices.at(-1),/已比较正文并确认变化/);assert.doesNotMatch(notices.at(-1),/正在更新|未完成/);assert.equal(notices.length,4);
  send('updating');runtime.dispose();show();assert.equal(notices.length,4);
 }finally{runtime.dispose();}
});

test('first installation is not ready until the activated worker controls this page',async()=>{
 const f=fixture(),service=f.globals.navigator.serviceWorker,worker=service.controller;
 service.controller=null;let settled=false;
 const runtime=installAssetCache({globals:f.globals});runtime.ready.then(()=>{settled=true;});
 try {
  await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);assert.equal(f.calls.some(call=>call.type==='tavern-sprint-assets-status'),false);
  service.controller=worker;f.listeners.get('controllerchange')?.();
  assert.equal(await runtime.ready,true);assert.equal(runtime.snapshot().active,true);
 } finally {runtime.dispose();}
});
test('disposal, abort and a foreign controller release a first-install handoff',async()=>{
 for(const stop of ['dispose','abort','foreign']){
  const f=fixture(),service=f.globals.navigator.serviceWorker,abort=new AbortController();service.controller=null;
  const runtime=installAssetCache({globals:f.globals,signal:abort.signal});
  try {
   await new Promise(resolve=>setImmediate(resolve));
   if(stop==='dispose')runtime.dispose();else if(stop==='abort')abort.abort();else {service.controller={scriptURL:'https://st.test/foreign.js'};f.listeners.get('controllerchange')?.();}
   assert.equal(await runtime.ready,false);assert.equal(f.calls.some(call=>call.type==='tavern-sprint-assets-status'),false);
  } finally {runtime.dispose();}
 }
});

test('a disconnected worker cannot prevent disposal from releasing startup',async()=>{
 const f=fixture(),service=f.globals.navigator.serviceWorker,entered=deferred();
 f.globals.setTimeout=(fn,ms)=>setTimeout(fn,ms===120000?100:ms);
 service.controller.postMessage=(message)=>{if(message.type==='tavern-sprint-assets-status')entered.resolve();else throw new Error('Worker disconnected');};
 const runtime=installAssetCache({globals:f.globals});
 await entered.promise;
 assert.doesNotThrow(()=>runtime.dispose());assert.equal(await runtime.ready,false);
});
test('a controller lost during status negotiation is not reported ready',async()=>{
 const f=fixture(),service=f.globals.navigator.serviceWorker,entered=deferred();let reply;
 service.controller.postMessage=(message,ports)=>{if(message.type==='tavern-sprint-assets-status'){reply=ports[0];entered.resolve();}};
 const runtime=installAssetCache({globals:f.globals});
 try {await entered.promise;service.controller=null;reply.postMessage({ok:true,enabled:true});assert.equal(await runtime.ready,false);assert.equal(runtime.snapshot().active,false);}
 finally {runtime.dispose();}
});

test('post-startup core preparation uses only same-origin planned module paths and the versioned prepare route',async()=>{
 const f=fixture(),runtime=installAssetCache({globals:f.globals});try{
  await runtime.ready;
  await runtime.prepare({core:['/script.js','/scripts/a.js?v=1','/scripts/a.js?v=2','https://other.test/scripts/a.js','/scripts/image.png'],providers:{assetCache:'tavern'}});
  assert.deepEqual(f.calls.slice(1),[{type:'tavern-sprint-assets-prepare',urls:['/script.js','/scripts/a.js']}]);
 }finally{runtime.dispose();}
});

test('MVU retry metadata passes through the worker client only with bounded known values',async()=>{
 const f=fixture(),worker=f.globals.navigator.serviceWorker.controller;
 let metadata={code:'MVU_TIMEOUT',httpStatus:503,receivedBytes:1024};
 worker.postMessage=(message,ports)=>ports?.[0].postMessage(message.type==='tavern-sprint-mvu-prepare'?{ok:false,error:'failed',...metadata}:{ok:true,mvuCacheVersion:1,enabled:true});
 const cache=installAssetCache({globals:f.globals});
 try {await cache.ready;
  await assert.rejects(cache.warmMvu('https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js'),error=>error.code==='MVU_TIMEOUT'&&error.httpStatus===503&&error.receivedBytes===1024);
  metadata={code:'arbitrary',httpStatus:900,receivedBytes:-1};
  await assert.rejects(cache.warmMvu('https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js'),error=>error.code===undefined&&error.httpStatus===undefined&&error.receivedBytes===undefined);
 } finally {cache.dispose();}
});

test('a normal authorized connection replaces a startup-aborted cache instance and can serve cached resources', async () => {
 const f=fixture(),service=f.globals.navigator.serviceWorker,abort=new AbortController();
 f.globals.__tavernSprintConsentAccepted=true;
 service.getRegistrations=()=>new Promise(()=>{});
 const first=installAssetCache({globals:f.globals,signal:abort.signal});abort.abort();
 assert.equal(await first.ready,false);
 assert.equal(first.snapshot().closed,true);
 service.getRegistrations=async()=>[];
 const recovered=installAssetCache({globals:f.globals});
 try {
  assert.notEqual(recovered,first);assert.equal(await recovered.ready,true);
  await recovered.prepare({providers:{assetCache:'tavern'},core:['/script.js']});
  assert.equal(recovered.snapshot().active,true);assert.equal(recovered.snapshot().hits,2);
 } finally {recovered.dispose();}
});

test('a cache closed by consent revocation cannot reconnect through a late install request', async () => {
 const f=fixture(),abort=new AbortController();
 f.globals.__tavernSprintConsentAccepted=true;
 const first=installAssetCache({globals:f.globals,signal:abort.signal});await first.ready;
 f.globals.__tavernSprintConsentAccepted=false;abort.abort();
 assert.equal(installAssetCache({globals:f.globals}),first);
 assert.equal(f.registered(),1);assert.equal(first.snapshot().closed,true);
});

test('worker account-change notification invalidates an in-flight extension read and hides old status', async t => {
    const {installExtensionApi} = await import('../frontend/consent.js');
    const f = fixture(), globals = f.globals;
    const worker = installAssetCache({globals});
    t.after(()=>worker.dispose());
    await worker.ready;
    Object.assign(globals,{__tavernSprintConsent:{},__tavernSprintConsentAccepted:true,
        SillyTavern:{getContext:()=>({getRequestHeaders:()=>({})})},
        [Symbol.for('tavern-sprint.runtime')]:{configurationSignal:new AbortController().signal},
        [Symbol.for('tavern-sprint.extension-status')]:()=>({state:'active'})});
    let release, started;
    const waiting = new Promise(resolve=>{started=resolve;});
    globals.fetch = async (_url,{signal}) => { started(signal); await new Promise(resolve=>{release=resolve;}); return Response.json({old:true}); };
    const {createExtensionInitApi} = await import('../frontend/extension-init-tasks.js');
    let settle;
    globals.tavernSprintInit=createExtensionInitApi({globals,planPromise:new Promise(resolve=>{settle=resolve;})});
    const api=installExtensionApi(globals);
    const panel=api.registerPanel({id:'settings',mount:()=>assert.fail('old account panel mounted')});
    const batch=api.runBatch({id:'history',items:[1],run:()=>assert.fail('old account batch ran')});
    const read=api.readWorldBook('old');
    const signal = await waiting;
    f.listeners.get('message')({data:{type:'tavern-sprint-assets-identity-changed'}});
    release(); settle({});
    const rejectedRead=assert.rejects(read,{name:'AbortError'});
    await assert.rejects(panel.open(),{name:'AbortError'});
    await assert.rejects(batch.done,{name:'AbortError'});
    await rejectedRead;
    assert.equal(signal.aborted,true);
    assert.equal((await api.getStatus('worldCache')).state,'unknown');
    await assert.rejects(api.readWorldBook('old'),{code:'UNSUPPORTED'});
});
