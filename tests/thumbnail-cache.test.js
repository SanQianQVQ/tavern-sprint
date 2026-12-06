import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssetWorker } from '../frontend/asset-worker.js';
import { TERMS_VERSION } from '../shared/terms.js';
function storage() {
 const stores=new Map();return {async keys(){return [...stores.keys()];},async delete(name){return stores.delete(name);},async open(name){if(!stores.has(name)){const entries=new Map();stores.set(name,{async keys(){return [...entries.keys()].map(url=>new Request(url));},async match(key){return entries.get(key.url||key)?.clone();},async put(key,value){entries.set(key.url||key,value.clone());},async delete(key){return entries.delete(key.url||key);}});}return stores.get(name);}};
}
function fixture() {
 let time=1000, image='first', status=200, type='image/png', downloads=0, writes=0;
 const plan={version:1,namespace:'one',enabled:true,thumbnails:true,assets:[],consent:{version:TERMS_VERSION,accepted:true,deploymentAccepted:true,activation:{state:'active'}}};
 const caches=storage(), tasks=[];
 const fetchImpl=async input=>{const url=String(input.url||input);if(url.includes('/static-assets/plan'))return Response.json(plan);if(input.method==='POST'){writes++;return new Response('ok');}downloads++;return new Response(image,{status,headers:{'content-type':type}});};
 const clients={async get(){return {url:'https://st.test/',postMessage(){}};}};
 let worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,fetchImpl,clients,now:()=>time});
 const request=(url='/thumbnail?type=avatar&file=alice.png',init)=>worker.handle({clientId:'page',request:new Request('https://st.test'+url,init),waitUntil:job=>tasks.push(job)});
 return {plan,caches,clients,fetchImpl,get worker(){return worker;},request,async drain(){await Promise.all(tasks.splice(0));},set time(value){time=value;},set image(value){image=value;},set status(value){status=value;},set type(value){type=value;},get downloads(){return downloads;},get writes(){return writes;},restart(){worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,fetchImpl,clients,now:()=>time});},async manage(action,extra={}){let result;await worker.message({source:{id:'page'},data:{type:'tavern-sprint-assets-manage',action,...extra},ports:[{postMessage:value=>result=value}]});assert.equal(result.ok,true,JSON.stringify(result));return result;}};
}
test('thumbnail cache reuses image bytes, survives worker restart and reports separate inventory',async()=>{
 const f=fixture();assert.equal(await (await f.request()).text(),'first');await f.drain();f.restart();assert.equal(await (await f.request()).text(),'first');assert.equal(f.downloads,1);
 const summary=await f.manage('summary');assert.equal(summary.categories.find(row=>row.id==='thumbnails').entries,1);assert.equal(summary.categories.find(row=>row.id==='thumbnails').capabilities.refresh.allowed,false);
 const page=await f.manage('list',{categoryId:'thumbnails'});assert.match(page.items[0].label,/alice.png/);assert.equal(page.items[0].bytes,5);
});
test('thumbnail TTL and manual clear reuse existing category policies and fences',async()=>{
 const f=fixture();await f.request();await f.drain();const target={level:'category',id:'thumbnails'};
 await f.manage('setPolicy',{target,patch:{ttlMs:60000}});f.image='second';f.time=61001;assert.equal(await (await f.request()).text(),'second');await f.drain();assert.equal(f.downloads,2);
 const cleared=await f.manage('remove',{target});assert.equal(cleared.removedEntries,1);f.image='third';assert.equal(await (await f.request()).text(),'third');await f.drain();
 await f.manage('setPolicy',{target,patch:{behavior:'network-only'}});await f.request();await f.request();assert.equal(f.downloads,5);
});
test('native timestamp busts old thumbnail, updates normal URL, animated variants stay separate',async()=>{
 const f=fixture();await f.request();await f.drain();f.image='changed';assert.equal(await (await f.request('/thumbnail?type=avatar&file=alice.png&t=2')).text(),'changed');await f.drain();assert.equal(await (await f.request()).text(),'changed');assert.equal(f.downloads,2);
 await f.request('/thumbnail?type=avatar&file=alice.png&animated=true');await f.drain();assert.equal(f.downloads,3);
});
test('avatar mutations clear shared page thumbnail cache without consuming the upload',async()=>{
 const f=fixture();await f.request();await f.drain();f.image='changed';await f.request('/api/characters/edit-avatar',{method:'POST',body:'original-upload'});assert.equal(f.writes,1);assert.equal(await (await f.request()).text(),'changed');await f.drain();assert.equal(f.downloads,2);
});
test('disabled feature, explicit bypass and non-images do not become thumbnail hits',async()=>{
 const f=fixture();f.plan.thumbnails=false;await f.request();await f.request();assert.equal(f.downloads,2);
 const bad=fixture();bad.type='text/html';await bad.request();await bad.drain();await bad.request();assert.equal(bad.downloads,2);
 const bypass=fixture();await bypass.request(undefined,{cache:'no-store'});await bypass.drain();await bypass.request();assert.equal(bypass.downloads,2);
});
test('account switch after restart cannot serve another account thumbnail',async()=>{
 const f=fixture();await f.request();await f.drain();f.plan.namespace='two';f.image='other-user';f.restart();assert.equal(await (await f.request()).text(),'other-user');assert.equal(f.downloads,2);
});

test('manual clearing fences a thumbnail transfer that finishes later',async()=>{
 const f=fixture();await f.request();await f.drain();await f.manage('remove',{target:{level:'category',id:'thumbnails'}});
 let finish, started;const ready=new Promise(resolve=>started=resolve);
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:f.clients,fetchImpl:async input=>{
  if(String(input.url||input).includes('/plan'))return Response.json(f.plan);
  started();await new Promise(resolve=>finish=resolve);return new Response('old',{headers:{'content-type':'image/png'}});
 }});
 const tasks=[],pending=worker.handle({clientId:'page',request:new Request('https://st.test/thumbnail?type=avatar&file=alice.png'),waitUntil:job=>tasks.push(job)});await ready;
 let result;await worker.message({source:{id:'page'},data:{type:'tavern-sprint-assets-manage',action:'remove',target:{level:'category',id:'thumbnails'}},ports:[{postMessage:value=>result=value}]});assert.equal(result.ok,true);
 finish();await pending;await Promise.all(tasks);
 await worker.message({source:{id:'page'},data:{type:'tavern-sprint-assets-manage',action:'list',categoryId:'thumbnails'},ports:[{postMessage:value=>result=value}]});assert.equal(result.total,0);
});
test('a changed timestamp cannot be overwritten by an older in-flight thumbnail',async()=>{
 const f=fixture();let finish, started, calls=0;const ready=new Promise(resolve=>started=resolve),tasks=[];
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:f.clients,fetchImpl:async input=>{
  const url=String(input.url||input);if(url.includes('/plan'))return Response.json(f.plan);calls++;
  if(!url.includes('t=2')){started();await new Promise(resolve=>finish=resolve);}
  return new Response(url.includes('t=2')?'new':'old',{headers:{'content-type':'image/png'}});
 }});
 const request=suffix=>worker.handle({clientId:'page',request:new Request('https://st.test/thumbnail?type=avatar&file=alice.png'+suffix),waitUntil:job=>tasks.push(job)});
 const old=request('');await ready;assert.equal(await (await request('&t=2')).text(),'new');finish();await old;await Promise.all(tasks);
 assert.equal(await (await request('')).text(),'new');assert.equal(calls,2);
});
test('uploads invalidate only their thumbnail type and never treat read APIs as mutations',async()=>{
 const f=fixture();await f.request();await f.request('/thumbnail?type=bg&file=room.png');await f.drain();
 await f.request('/api/characters/get',{method:'POST'});await f.request();assert.equal(f.downloads,2);
 await f.request('/api/avatars/upload',{method:'POST'});await f.request();assert.equal(f.downloads,2);
 await f.request('/api/characters/edit',{method:'POST'});await f.request();await f.request('/thumbnail?type=bg&file=room.png');assert.equal(f.downloads,3);
});
test('errors, unknown parameters and range requests retain native loading',async()=>{
 const f=fixture();f.status=404;await f.request();await f.drain();f.status=200;await f.request();await f.drain();assert.equal(f.downloads,2);
 await f.request('/thumbnail?type=avatar&file=alice.png&custom=1');await f.request('/thumbnail?type=avatar&file=alice.png&custom=1');
 await f.request(undefined,{headers:{range:'bytes=0-2'}});assert.equal(f.downloads,5);
});

test('same filenames in different thumbnail types have distinct inventory and policy keys',async()=>{
 const f=fixture();await f.request('/thumbnail?type=avatar&file=same.png');f.image='background';await f.request('/thumbnail?type=bg&file=same.png');await f.drain();
 const rows=(await f.manage('list',{categoryId:'thumbnails'})).items;assert.equal(rows.length,2);assert.notEqual(rows[0].id,rows[1].id);
 await f.manage('remove',{target:{level:'item',id:rows.find(x=>x.groupId==='bg').id}});
 assert.equal(await (await f.request('/thumbnail?type=avatar&file=same.png')).text(),'first');
});
test('logout clears thumbnail bytes before a new account uses the same browser',async()=>{
 const f=fixture();await f.request();await f.drain();await f.request('/api/users/logout',{method:'POST'});await f.drain();f.plan.namespace='two';f.image='other';f.restart();assert.equal(await (await f.request()).text(),'other');await f.drain();
 assert.equal((await f.caches.keys()).includes('tavern-sprint-assets-v1-one'),false);
});

test('thumbnail storage read failure falls back to native loading rather than breaking images',async()=>{
 const f=fixture();await f.request();await f.drain();const cache=await f.caches.open('tavern-sprint-assets-v1-one'),match=cache.match;cache.match=async key=>{if(String(key.url||key).includes('/body?'))throw new Error('storage unavailable');return match(key);};
 f.image='network';assert.equal(await (await f.request()).text(),'network');
});

test('thumbnail summary reports actual hits and reused body bytes, isolated by account run',async()=>{
 const f=fixture();await f.request();await f.drain();await f.request();await f.request();
 const c=(await f.manage('summary')).categories.find(c=>c.id==='thumbnails');
 assert.equal(c.stats.hits,2);assert.equal(c.stats.savedBytes,10);assert.equal(c.stats.networkRequests,1);
 f.restart();assert.equal((await f.manage('summary')).categories.find(c=>c.id==='thumbnails').stats.hits,0);
});
test('disabled thumbnail cache has no inventory category',async()=>{
 const f=fixture();f.plan.thumbnails=false;const summary=await f.manage('summary');assert.equal(summary.categories.some(c=>c.id==='thumbnails'),false);
});
test('successful saved-image notification actively refreshes one thumbnail before its next use',async()=>{
 const f=fixture();await f.request();await f.drain();f.image='saved';
 let result;await f.worker.message({source:{id:'page'},data:{type:'tavern-sprint-thumbnail-refresh',thumbnail:{type:'avatar',file:'alice.png'}},ports:[{postMessage:value=>result=value}]});
 assert.equal(result.ok,true);assert.equal(f.downloads,2);assert.equal(await (await f.request()).text(),'saved');assert.equal(f.downloads,2);
 const stats=(await f.manage('summary')).categories.find(c=>c.id==='thumbnails').stats;assert.equal(stats.refreshes,1);assert.equal(stats.hits,1);
});
test('failed proactive reads are counted and leave native retry available',async()=>{
 const f=fixture();f.status=503;
 let result;await f.worker.message({source:{id:'page'},data:{type:'tavern-sprint-thumbnail-refresh',thumbnail:{type:'avatar',file:'alice.png'}},ports:[{postMessage:value=>result=value}]});
 assert.equal(result.thumbnails.refreshes,0);assert.equal(result.thumbnails.refreshFailures,1);
 f.status=200;f.image='recovered';assert.equal(await (await f.request()).text(),'recovered');await f.drain();assert.equal(f.downloads,2);
});
test('disabled optimization rejects proactive refresh and does not download',async()=>{
 const f=fixture();f.plan.thumbnails=false;let result;
 await f.worker.message({source:{id:'page'},data:{type:'tavern-sprint-thumbnail-refresh',thumbnail:{type:'avatar',file:'alice.png'}},ports:[{postMessage:value=>result=value}]});
 assert.equal(result.ok,false);assert.equal(f.downloads,0);
});

test('a burst of distinct small thumbnails is retained instead of repeatedly downloaded',async()=>{
 const f=fixture();
 const paths=Array.from({length:400},(_,i)=>`/thumbnail?type=avatar&file=card-${i}.png`);
 await Promise.all(paths.map(async path=>assert.equal(await (await f.request(path)).text(),'first')));
 await f.drain();
 const count=(await f.manage('summary')).categories.find(row=>row.id==='thumbnails').entries;
 assert.equal(count,paths.length,'every downloaded small thumbnail fits in the cache budget');
 await Promise.all(paths.map(async path=>assert.equal(await (await f.request(path)).text(),'first')));
 await f.drain();assert.equal(f.downloads,paths.length,'the next display must not redownload skipped writes');
});

test('slow thumbnail storage does not hold visible responses or drop a small burst',{timeout:5000},async()=>{
 const f=fixture(),cache=await f.caches.open('tavern-sprint-assets-v1-one'),put=cache.put;
 let release;const blocked=new Promise(resolve=>release=resolve);
 cache.put=async(key,value)=>{if(String(key.url||key).includes('/body?'))await blocked;return put(key,value);};
 const paths=Array.from({length:40},(_,i)=>`/thumbnail?type=persona&file=visible-${i}.png`);
 try {
  await Promise.all(paths.map(async path=>assert.equal(await (await f.request(path)).text(),'first')));
 } finally {release();}
 await f.drain();
 assert.equal((await f.manage('summary')).categories.find(row=>row.id==='thumbnails').entries,paths.length);
});

test('thumbnail buffering remains byte-bounded and releases capacity after storage',async()=>{
 const f=fixture(),cache=await f.caches.open('tavern-sprint-assets-v1-one'),put=cache.put;
 let release;const blocked=new Promise(resolve=>release=resolve);
 cache.put=async(key,value)=>{if(String(key.url||key).includes('/body?'))await blocked;return put(key,value);};
 f.image='x'.repeat(8*1024*1024);
 const paths=Array.from({length:5},(_,i)=>`/thumbnail?type=bg&file=large-${i}.png`);
 try {
  const responses=await Promise.all(paths.map(path=>f.request(path)));
  await Promise.all(responses.map(async response=>assert.equal((await response.arrayBuffer()).byteLength,8*1024*1024)));
 } finally {release();}
 await f.drain();
 assert.equal((await f.manage('summary')).categories.find(row=>row.id==='thumbnails').entries,4);
 f.image='small';await f.request('/thumbnail?type=avatar&file=next.png');await f.drain();
 assert.equal((await f.manage('summary')).categories.find(row=>row.id==='thumbnails').entries,5);
});
