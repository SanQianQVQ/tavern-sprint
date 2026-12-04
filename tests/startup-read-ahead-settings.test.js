import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../frontend/startup.js');
const plan={providers:{settingsStreaming:'native',presetLazy:'tavern'},capabilities:{presetLazy:{supported:true}}};
const init={method:'POST',headers:{'X-CSRF-Token':'token'},body:'{}',cache:'no-cache'};
const framed=()=>new Response([
 {type:'start',protocol:1,kind:'settings',shape:'object'},
 {type:'field',key:'settings',value:'{}'},
 {type:'end',fields:1,items:0,arrays:{}},
].map(value=>JSON.stringify(value)+'\n').join(''),{headers:{'Content-Type':'application/x-ndjson'}});

test('prefetched settings remain unactivated until the native consumer and are fetched once',async t=>{
 assert.equal(typeof api.prepareStartupSettings,'function');t.after(()=>api.disposeStartupSettings());
 let requests=0,activations=0;
 const options={planPromise:plan,fetchImpl:async()=>{requests++;return framed();},globals:{},activatePresets:()=>{activations++;}};
 api.prepareStartupSettings(init,options);await new Promise(resolve=>setImmediate(resolve));assert.equal(requests,1);assert.equal(activations,0);
 const result=await api.readStartup('settings',init,options);assert.equal(result.data.tavernSprintLazyPresets,true);assert.equal(activations,1);assert.equal(requests,1);
 await api.readStartup('settings',init,options);assert.equal(requests,2);assert.equal(activations,2);
});
test('an active external settings provider is not speculatively read',async()=>{
 assert.equal(typeof api.prepareStartupSettings,'function');
 const result=api.prepareStartupSettings(init,{globals:{__baibaokuEarlyBridge:{installed:true,settingsAccelerationEnabled:true}},fetchImpl:()=>assert.fail('external startup read')});assert.equal(result,false);
});
