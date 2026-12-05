import test from 'node:test';
import {MessageChannel} from 'node:worker_threads';
import {installMvuPreload} from '../frontend/mvu-preload.js';
import {installAssetCache} from '../frontend/asset-cache.js';
import assert from 'node:assert/strict';
import {createAssetWorker} from '../frontend/asset-worker.js';
import {TERMS_VERSION} from '../shared/terms.js';
const url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js';
function storage(){const all=new Map();return {keys:async()=>[...all.keys()],delete:async key=>all.delete(key),async open(name){if(!all.has(name)){const values=new Map();all.set(name,{match:async key=>values.get(key.url||key)?.clone(),put:async(key,value)=>{values.set(key.url||key,value.clone());},keys:async()=>[...values.keys()].map(url=>new Request(url)),delete:async key=>values.delete(key.url||key)});}return all.get(name);}};}
function cors(body,headers={},responseUrl=url){const response=new Response(body,{headers:{'content-type':'text/javascript','cache-control':'public,max-age=60',...headers}});const clone=response.clone.bind(response);Object.defineProperties(response,{type:{value:'cors'},url:{value:responseUrl},clone:{value:()=>{const r=clone();return tag(r);}}});return response;function tag(r){const copy=r.clone.bind(r);Object.defineProperties(r,{type:{value:'cors'},url:{value:responseUrl},clone:{value:()=>tag(copy())}});return r;}}
function fixture({timing={setTimeout,clearTimeout}}={}){let clock=100000,body='export const value=1;',headers={},fetches=0,fail=false,fetchOverride;
 const cacheStorage=storage(),plan={version:1,namespace:'a',enabled:true,mvu:true,assets:[],consent:{version:TERMS_VERSION,accepted:true,deploymentAccepted:true,activation:{state:'active'}}};
 const calls=[],clients={get:async id=>({id,type:'window',url:id==='frame'?'about:srcdoc':'https://st.test/',postMessage:m=>calls.push(m)})};
 const fetchImpl=async(input,options)=>{if((input.url||input).includes('/plan'))return Response.json(plan);fetches++;calls.push({request:input,options});if(fetchOverride)return fetchOverride(input);if(fail)throw Error('offline');return cors(body,headers);};
 const make=()=>createAssetWorker({origin:'https://st.test',cacheStorage,clients,fetchImpl,timing,now:()=>clock});let worker=make();
 const message=async(data,id='page')=>{let result;await worker.message({source:{id},data,ports:[{postMessage:v=>result=v}]});return result;};
 const warm=(refreshMode='auto')=>message({type:'tavern-sprint-mvu-prepare',url,refreshMode});
 const load=async(options={})=>{const request=new Request(url,options);Object.defineProperty(request,'destination',{value:'script'});const tasks=[];const response=await worker.handle({clientId:'frame',request,waitUntil:p=>tasks.push(p)});const text=await response.text();await Promise.all(tasks);return {text,type:response.type,url:response.url};};
 return {plan,calls,warm,load,message,dispatch:event=>worker.message(event),get fetches(){return fetches;},set body(v){body=v;},set headers(v){headers=v;},set fail(v){fail=v;},set fetchOverride(v){fetchOverride=v;},advance:v=>clock+=v,restart:()=>worker=make()};
}
test('MVU prewarm persists original CORS response and helper import reuses it across worker restarts',async()=>{
 const f=fixture();const result=await f.warm();assert.equal(result.ok,true);assert.equal(result.stored,true);assert.equal(f.fetches,1);
 assert.equal((await f.load()).text,'export const value=1;');assert.equal(f.fetches,1);
 f.restart();assert.deepEqual(await f.load(),{text:'export const value=1;',type:'cors',url});assert.equal(f.fetches,1);
 assert.equal((await f.warm()).cacheHit,true);assert.equal(f.fetches,1);
});
test('MVU expiration, forced startup refresh, inventory removal and body-change notices remain effective',async()=>{
 const f=fixture();await f.warm();f.advance(61000);f.body='export const value=2;';await f.warm();assert.equal(f.fetches,2);assert.equal((await f.load()).text,'export const value=2;');
 assert.ok(f.calls.some(c=>c.changes?.some(x=>x.changeKind==='changed')));
 await f.warm('reload');assert.equal(f.fetches,3);
 const list=await f.message({type:'tavern-sprint-assets-manage',action:'list',categoryId:'external'});assert.equal(list.items.length,1);
 await f.message({type:'tavern-sprint-assets-manage',action:'remove',target:{level:'item',id:list.items[0].id}});
 await f.load();assert.equal(f.fetches,4);
});
test('MVU disabled or unsafe response cannot claim a stored prewarm; author requests remain native',async()=>{
 let f=fixture();f.plan.mvu=false;assert.equal((await f.warm()).ok,false);assert.equal(f.fetches,0);
 f=fixture();f.headers={'cache-control':'no-store'};assert.equal((await f.warm()).ok,false);assert.equal((await f.load()).text,'export const value=1;');assert.equal(f.fetches,2);
 const result=await f.message({type:'tavern-sprint-mvu-prepare',url:'https://evil.test/bundle.js'});assert.equal(result.ok,false);assert.equal(f.fetches,2);
});
test('MVU expiry does not serve stale code when offline, and preload errors do not alter card network behavior',async()=>{
 const f=fixture();await f.warm();f.advance(61000);f.fail=true;assert.equal((await f.warm()).ok,false);await assert.rejects(f.load(),/offline/);
});

test('native explicit reload invalidates MVU-only cached copy',async()=>{
 const f=fixture();await f.warm();f.body='export const value=2;';assert.equal((await f.load({cache:'reload'})).text,'export const value=2;');
 assert.equal((await f.load()).text,'export const value=2;');assert.equal(f.fetches,3);
});

test('forced prewarm waits for an automatic transfer then performs its own reload',async()=>{
 const f=fixture();let release,started;
 const begun=new Promise(resolve=>started=resolve);
 f.fetchOverride=async request=>{if(request.cache==='no-cache'){started();await new Promise(resolve=>release=resolve);}return cors('export const value=2;');};
 const auto=f.warm();await begun;const forced=f.warm('reload');release();
 assert.equal((await auto).stored,true);assert.equal((await forced).stored,true);
 assert.deepEqual(f.calls.filter(c=>c.request).map(c=>c.request.cache),['no-cache','reload']);
});
test('native helper import joins prewarm without another download',async()=>{
 const f=fixture();let release,started;const begun=new Promise(resolve=>started=resolve);
 f.fetchOverride=async()=>{started();await new Promise(resolve=>release=resolve);return cors('export const value=3;');};
 const warm=f.warm();await begun;const load=f.load();release();await warm;
 assert.equal((await load).text,'export const value=3;');assert.equal(f.fetches,1);
});
test('consent suspension aborts owned MVU warmup and prevents late persistence',async()=>{
 const f=fixture();let started;const begun=new Promise(resolve=>started=resolve);
 f.fetchOverride=request=>new Promise((resolve,reject)=>{started();request.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});});
 const warm=f.warm();await begun;await f.message({type:'tavern-sprint-consent-suspend'});assert.equal((await warm).ok,false);
});
test('prewarm streams enforce remaining page budget and report failed bytes',async()=>{
 const f=fixture();f.fetchOverride=async()=>cors('x'.repeat(128));
 const result=await f.message({type:'tavern-sprint-mvu-prepare',url,byteBudget:64});assert.equal(result.ok,false);assert.equal(result.receivedBytes,128);
 const list=await f.message({type:'tavern-sprint-assets-manage',action:'list'});assert.equal(list.items.length,0);
});

test('real worker timeout reaches the preload queue with streamed bytes before the next source starts',async()=>{
 const f=fixture({timing:{setTimeout:(fn,ms)=>setTimeout(fn,ms===15000?50:ms),clearTimeout}});
 f.fetchOverride=async request=>cors(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(8*1024*1024));request.signal.addEventListener('abort',()=>controller.error(new DOMException('Timed out','AbortError')),{once:true});}}),{},request.url);
 const native={scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js',postMessage:(data,ports)=>void f.dispatch({source:{id:'page'},data,ports})};
 const globals={location:{href:'https://st.test/'},isSecureContext:true,navigator:{serviceWorker:{controller:native,getRegistrations:async()=>[],register:async()=>({active:native}),addEventListener(){},removeEventListener(){}}},
 caches:{},MessageChannel,CustomEvent:class{},dispatchEvent(){},addEventListener(){},removeEventListener(){},fetch:()=>assert.fail('page fetch'),
 setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout};
 const cache=installAssetCache({globals});assert.equal(await cache.ready,true,cache.snapshot().reason);
 globals.setTimeout=(fn,ms)=>{assert.notEqual(ms,15000,'preload must wait for worker accounting');return setTimeout(fn,ms);};
 const runtime=installMvuPreload({globals,context:{}});
 try {await runtime.scan();assert.equal(runtime.snapshot().receivedBytes,16*1024*1024);assert.equal(runtime.snapshot().failed,2);assert.equal(runtime.snapshot().skipped,7);assert.equal(f.fetches,2);}
 finally {runtime.dispose();cache.dispose();}
});

test('mixed-source prewarm keeps successful large scripts usable through the real worker and cache client', async () => {
 const f=fixture(), body='/*'+ 'x'.repeat(500*1024-4) +'*/';
 f.fetchOverride=async request=>request.url.includes('@master')
  ? new Response('unavailable',{status:503})
  : cors(body,{},request.url);
 const native={scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js',postMessage:(data,ports)=>void f.dispatch({source:{id:'page'},data,ports})};
 const globals={location:{href:'https://st.test/'},isSecureContext:true,navigator:{serviceWorker:{controller:native,getRegistrations:async()=>[],register:async()=>({active:native}),addEventListener(){},removeEventListener(){}}},
  caches:{},MessageChannel,CustomEvent:class{},dispatchEvent(){},addEventListener(){},removeEventListener(){},fetch:()=>assert.fail('page fetch'),
  setTimeout,clearTimeout,requestIdleCallback:fn=>setTimeout(fn,0),cancelIdleCallback:clearTimeout};
 const cache=installAssetCache({globals});
 let runtime;
 try {
  assert.equal(await cache.ready,true,cache.snapshot().reason);
  runtime=installMvuPreload({globals,context:{}});
  await runtime.scan();
  const state=runtime.snapshot();
  assert.equal(state.phase,'complete');assert.equal(state.completed,5);assert.equal(state.failed,4);assert.equal(state.skipped,0);
  assert.equal(state.bytes,5*500*1024);assert.equal(f.fetches,9);
  assert.ok(state.resources.filter(item=>item.status==='completed').every(item=>item.storage==='CacheStorage' && item.bytes===500*1024));
  assert.ok(state.resources.filter(item=>item.status==='failed').every(item=>item.httpStatus===503 && item.error.includes('HTTP 503')));
  assert.equal(cache.snapshot().active,true);
  assert.equal((await f.load()).text,body);assert.equal(f.fetches,9,'helper import reuses the successful source despite failed mirrors');
  await runtime.scan();assert.equal(f.fetches,9,'completed sources are not downloaded again');
  const failedUrl=state.resources.find(item=>item.status==='failed').url;
  f.fetchOverride=async()=>new Response('missing',{status:404});
  assert.equal(runtime.retry(failedUrl),true);
  assert.equal(runtime.snapshot().resources.find(item=>item.url===failedUrl).httpStatus,null);
  await runtime.scan();
  let failed=runtime.snapshot().resources.find(item=>item.url===failedUrl);
  assert.equal(failed.httpStatus,404);assert.match(failed.error,/HTTP 404/);assert.equal(failed.nextRetryAt,null);
  f.fetchOverride=async request=>cors(body,{'cache-control':'no-store'},request.url);
  assert.equal(runtime.retry(failedUrl),true);await runtime.scan();
  failed=runtime.snapshot().resources.find(item=>item.url===failedUrl);
  assert.equal(failed.httpStatus,null);assert.doesNotMatch(failed.error,/HTTP 200/);assert.equal(failed.nextRetryAt,null);
  f.fetchOverride=async request=>cors(body,{},request.url);
  assert.equal(runtime.retry(failedUrl),true);await runtime.scan();
  const recovered=runtime.snapshot().resources.find(item=>item.url===failedUrl);
  assert.equal(recovered.status,'completed');assert.equal(recovered.httpStatus,null);assert.equal(recovered.error,'');

 } finally {runtime?.dispose();cache.dispose();}
});

test('worker exposes bounded retry metadata for transient HTTP, network and download deadlines',async()=>{
 for (const status of [404,408,429,503]) {const f=fixture();f.fetchOverride=async()=>new Response('',{status});const result=await f.warm();assert.equal(result.httpStatus,status);assert.equal(result.receivedBytes,0);}
 const f=fixture();f.fetchOverride=async()=>{throw new TypeError('network failed');};assert.equal((await f.warm()).code,'MVU_NETWORK');
 const timed=fixture({timing:{setTimeout:fn=>setTimeout(fn,1),clearTimeout}});
 timed.fetchOverride=request=>new Promise((resolve,reject)=>request.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError'))));
 assert.equal((await timed.warm()).code,'MVU_TIMEOUT');
});
