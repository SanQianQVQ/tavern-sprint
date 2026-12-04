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
