import test from 'node:test';
import assert from 'node:assert/strict';
import { readCharacterCatalog } from '../frontend/character-catalog.js';
const enabled={providers:{characterCatalog:'tavern'},capabilities:{characterCatalog:{supported:true}}};
const init={method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':'synthetic'},body:'{}'};
const item=id=>({id,revision:'rev-'+id,summary:{shallow:true,avatar:id,name:id,chat:'Chat',data:{creator_notes:'Full list notes',tags:['tag']}}});
const page=(items,nextCursor=null,generation='g1',total=items.length)=>Response.json({generation,total,items,nextCursor});
function harness(responses,plan=enabled){const calls=[];return {calls,options:{planPromise:Promise.resolve(plan),globals:{},wait:async()=>{},fetchImpl:async(url,options)=>{calls.push({url,options});const response=responses.shift();if(!response)throw Error('Unexpected request '+url);return response;}}};}

test('catalog returns the complete shallow directory across pages without loading full entities',async()=>{
 const h=harness([page([item('a.png')],'next','g1',2),page([item('b.png')],null,'g1',2)]);
 const result=await readCharacterCatalog(init,h.options);
 assert.equal(result.response.ok,true);assert.deepEqual(result.data,[item('a.png').summary,item('b.png').summary]);
 assert.equal(h.calls.length,2);assert.ok(h.calls.every(call=>call.url.endsWith('/query')));
 assert.deepEqual(JSON.parse(h.calls[0].options.body),{limit:50,cursor:null,sort:{field:'id',direction:'asc'},search:{mode:'name',text:''},filters:{fav:null}});
 assert.equal(JSON.parse(h.calls[1].options.body).cursor,'next');assert.equal(h.calls[1].options.headers['X-CSRF-Token'],'synthetic');
});

test('native choice is read-only and incompatible BaiBaoKu bridge cannot silently fall back',async()=>{
 const h=harness([],{...enabled,providers:{characterCatalog:'native'}});
 assert.equal(await readCharacterCatalog(init,h.options),null);
 h.options.planPromise=Promise.resolve(enabled);h.options.globals={__baibaokuEarlyBridge:{installed:true,characterListAccelerationEnabled:true}};
 await assert.rejects(readCharacterCatalog(init,h.options),/柏宝库角色接口不可用/);assert.equal(h.calls.length,0);
});

test('building progress is awaited, not exposed as an empty character list',async()=>{
 const h=harness([Response.json({state:'building',progress:{done:0,total:2,failed:0}},{status:202}),Response.json({state:'building',progress:{done:1,total:2,failed:0}}),Response.json({state:'ready',generation:'g1',progress:{done:2,total:2,failed:0}}),page([item('a.png'),item('b.png')])]);
 const progress=[];h.options.onProgress=value=>progress.push(value);
 const result=await readCharacterCatalog(init,h.options);
 assert.equal(result.data.length,2);assert.equal(progress[0].state,'building');assert.equal(progress.at(-1).state,'ready');
 assert.deepEqual(h.calls.map(call=>call.url.split('/').at(-1)),['query','status','status','query']);
});

test('changed generation restarts the directory without mixing old and new summaries',async()=>{
 const h=harness([page([item('old.png')],'next','g1',2),Response.json({code:'CATALOG_CHANGED'},{status:409}),page([item('fresh.png')],null,'g2',1)]);
 const result=await readCharacterCatalog(init,h.options);assert.deepEqual(result.data,[item('fresh.png').summary]);
 assert.equal(JSON.parse(h.calls[2].options.body).cursor,null);
});

test('repeated generation changes fail rather than exposing a partial directory',async()=>{
 const h=harness([Response.json({code:'CATALOG_CHANGED'},{status:409}),Response.json({code:'CATALOG_CHANGED'},{status:409})]);
 await assert.rejects(readCharacterCatalog(init,h.options),error=>error.code==='CATALOG_CHANGED');assert.equal(h.calls.length,2);
});

test('catalog rejects incomplete or duplicate pages and does not silently fetch full native cards',async()=>{
 for(const responses of [[page([item('a.png')],null,'g1',2)],[page([item('a.png')],'next','g1',2),page([item('a.png')],null,'g1',2)],[page([{...item('a.png'),summary:{name:'a'}}])]]){
  const h=harness(responses);await assert.rejects(readCharacterCatalog(init,h.options),/角色目录/);
  assert.ok(h.calls.every(call=>!call.url.endsWith('/all')));
 }
});

test('missing configuration allows native fallback but an explicitly selected catalog never silently falls back',async()=>{
 for(const status of [404,503]){const h=harness([new Response('',{status})]);h.options.planPromise=undefined;assert.equal(await readCharacterCatalog(init,h.options),null);}
 for(const status of [401,403,404,500,503]){const h=harness([new Response('',{status})]);await assert.rejects(readCharacterCatalog(init,h.options),error=>error.status===status);}
});

test('cancellation during index wait rejects without issuing another query',async()=>{
 const controller=new AbortController();const h=harness([Response.json({state:'building',progress:{done:0,total:2,failed:0}},{status:202})]);
 h.options.wait=async signal=>{controller.abort();signal.throwIfAborted();};
 await assert.rejects(readCharacterCatalog({...init,signal:controller.signal},h.options),{name:'AbortError'});assert.equal(h.calls.length,1);
});

test('standalone consumer fetches the plan and preserves config authentication errors',async()=>{
 const h=harness([Response.json(enabled),page([item('a.png')])]);h.options.planPromise=undefined;
 const result=await readCharacterCatalog(init,h.options);
 assert.equal(result.data[0].avatar,'a.png');assert.equal(h.calls[0].url,'/api/plugins/tavern-sprint/config');
 for(const status of [401,403,500]){
  const failure=harness([new Response('',{status})]);failure.options.planPromise=undefined;
  await assert.rejects(readCharacterCatalog(init,failure.options),error=>error.status===status);
  assert.equal(failure.calls.length,1);
 }
});

test('index build errors and malformed continuation snapshots remain visible failures',async()=>{
 for(const responses of [
  [Response.json({state:'error',error:'Disk full'},{status:202})],
  [page([item('a.png')],'next','g1',2),page([item('b.png')],null,'g2',2)],
  [page([item('a.png')],'next','g1',3),page([item('b.png')],'next','g1',3)],
 ]){
  const h=harness(responses);await assert.rejects(readCharacterCatalog(init,h.options),/角色目录/);
 }
});

test('the default build wait is abortable without leaving a pending timer',async()=>{
 const controller=new AbortController(),h=harness([Response.json({state:'building'},{status:202})]);
 delete h.options.wait;
 let signalStarted;const started=new Promise(resolve=>{signalStarted=resolve;});h.options.onProgress=()=>signalStarted();
 const read=readCharacterCatalog({...init,signal:controller.signal},h.options);
 await started;controller.abort();
 await assert.rejects(read,{name:'AbortError'});assert.equal(h.calls.length,1);
});

test('only a fully loaded catalog activates native behavior adapters, and native fallback disposes them',async()=>{
 const h=harness([page([item('a.png')])]);const globals={};h.options.globals=globals;
 await readCharacterCatalog(init,h.options);
 assert.equal(typeof globals.__tavernSprintCharacterSearch?.prepare,'function');
 let disposed=0;globals.__tavernSprintCharacterSearch={dispose:()=>disposed++};
 h.options.planPromise=Promise.resolve({...enabled,providers:{characterCatalog:'native'}});
 await readCharacterCatalog(init,h.options);assert.equal(disposed,1);assert.equal(globals.__tavernSprintCharacterSearch,undefined);
});


test('an unavailable build-status route does not fall back to the full native list', async () => {
 for (const status of [404, 503]) {
  const h = harness([Response.json({state:'building'},{status:202}),new Response('',{status})]);
  await assert.rejects(readCharacterCatalog(init,h.options),error=>error.status===status);
  assert.deepEqual(h.calls.map(call=>call.url.split('/').at(-1)),['query','status']);
 }
});
