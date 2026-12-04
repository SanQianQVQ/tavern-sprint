import test from 'node:test';
import assert from 'node:assert/strict';
import {createAssetWorker,rangeResponse} from '../frontend/asset-worker.js';
function storage(){const caches=new Map();return {async keys(){return [...caches.keys()];},async delete(name){return caches.delete(name);},async open(name){if(!caches.has(name)){const values=new Map();caches.set(name,{async match(key){return values.get(typeof key==='string'?key:key.url)?.clone();},async put(key,value){values.set(typeof key==='string'?key:key.url,value.clone());},async keys(){return [...values.keys()].map(url=>new Request(url));},async delete(key){return values.delete(typeof key==='string'?key:key.url);}});}return caches.get(name);}};}
function fixture({fetchAsset}={}){
 const calls=[],client={id:'one',url:'https://st.test/',postMessage(value){calls.push({message:value});}};
 const plan={version:1,namespace:'user-a',enabled:true,external:false,assets:[{url:'/scripts/extensions/demo/audio.m4a',revision:'v1',bytes:10,kind:'media'}]};
 const caches=storage();
 const fetchImpl=async(input,options)=>{const url=typeof input==='string'?input:input.url;calls.push({url,options});if(url.includes('/static-assets/plan'))return Response.json(plan);if(url.includes('/static-assets/read'))return fetchAsset?fetchAsset():new Response('0123456789',{headers:{'content-type':'audio/mp4','content-encoding':'gzip','content-length':'30'}});return new Response('native');};
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,fetchImpl,clients:{async get(id){return {...client,id};}}});
 const request=(range)=>worker.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a',{headers:range?{range}:{}})});
 return {worker,calls,plan,request,caches};
}
test('transparent media cache returns decoded bytes with correct full and Range headers',async()=>{
 const f=fixture();let response=await f.request();assert.equal(await response.text(),'0123456789');assert.equal(response.headers.get('content-encoding'),null);assert.equal(response.headers.get('content-length'),'10');
 response=await f.request('bytes=2-5');assert.equal(response.status,206);assert.equal(await response.text(),'2345');assert.equal(response.headers.get('content-range'),'bytes 2-5/10');assert.equal(response.headers.get('content-length'),'4');
 assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,1);
 response=await f.request('bytes=99-');assert.equal(response.status,416);
});
test('worker restart restores the current client version binding, but a new navigation gets a fresh plan',async()=>{
 const f=fixture();await f.request();f.plan.assets[0].revision='v2';
 const second=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,fetchImpl:async url=>{if(url.includes('/static-assets/plan'))return Response.json(f.plan);throw new Error('cached client should not fetch a body');},clients:{async get(){return {url:'https://st.test/'};}}});
 const response=await second.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')});assert.equal(await response.text(),'0123456789');
 const third=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,fetchImpl:async url=>url.includes('/static-assets/plan')?Response.json(f.plan):new Response('abcdefghij'),clients:{async get(){return {url:'https://st.test/'};}}});
 assert.equal(await (await third.handle({clientId:'two',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')})).text(),'abcdefghij');
});
test('logout prevents late cached responses and removes user data',async()=>{
 let release;const f=fixture({fetchAsset:()=>new Promise(resolve=>release=resolve)});
 const pending=f.request();while(!release)await new Promise(resolve=>setImmediate(resolve));
 await f.worker.handle({clientId:'one',request:new Request('https://st.test/api/users/logout',{method:'POST'})});
 release(new Response('0123456789'));
 assert.equal(await (await pending).text(),'native');
 assert.equal((await f.caches.keys()).filter(name=>name.includes('user-a')).length,0);
});
test('a changed pinned source never silently mixes a newer module into this page',async()=>{
 const f=fixture({fetchAsset:()=>new Response('changed',{status:409})});f.plan.assets[0].kind='script';
 assert.equal((await f.request()).status,409);assert.ok(f.calls.some(call=>call.message?.changes[0].requiresReload));
});
test('Range suffix and If-Range follow full representation semantics',async()=>{
 assert.equal(await (await rangeResponse(new Response('abcdef'), 'bytes=-2')).text(),'ef');
 assert.equal((await rangeResponse(new Response('abcdef',{headers:{etag:'"v1"'}}),'bytes=0-1','"v2"')).status,200);
});
test('login and logout still reach the server when persistent cleanup fails or stalls',async()=>{
 for(const fail of ['reject','stall']){
  const f=fixture();await f.request();let release;
  f.caches.keys=fail==='reject'?async()=>{throw Error('disk failure');}:()=>new Promise(resolve=>release=()=>resolve([]));
  for(const action of ['login','logout']){
   const result=await f.worker.handle({clientId:'one',request:new Request(`https://st.test/api/users/${action}`,{method:'POST'}),waitUntil(){}});
   assert.equal(await result.text(),'native');release?.();
  }
  assert.equal(f.calls.filter(call=>call.url?.includes('/api/users/')).length,2);
 }
});
test('pinned code does not fall back to a possibly newer original URL on 429 or 500',async()=>{
 for(const status of [429,500]){
  const f=fixture({fetchAsset:()=>new Response('busy',{status})});f.plan.assets[0].kind='script';
  assert.equal((await f.request()).status,status);assert.equal(f.calls.filter(call=>call.url==='https://st.test/scripts/extensions/demo/audio.m4a').length,0);
 }
});
test('a Basic Auth namespace change removes old partitions and rebinds the new navigation',async()=>{
 const f=fixture();await f.request();assert.ok((await f.caches.keys()).some(key=>key.endsWith('user-a')));
 f.plan.namespace='user-b';const response=await f.worker.handle({clientId:'new-navigation',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')});assert.equal(response.status,200);
 assert.ok(!(await f.caches.keys()).some(key=>key.endsWith('user-a')));assert.ok((await f.caches.keys()).some(key=>key.endsWith('user-b')));
});
function externalFixture(headers,{storageFailure=false}={}){
 const caches=storage(),originalOpen=caches.open;let downloads=0,time=0;
 if(storageFailure)caches.open=async name=>{if(name.endsWith('user-a'))throw Error('disk failure');return originalOpen(name);};
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,now:()=>time,clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async(input)=>{
  const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan'))return Response.json({version:1,namespace:'user-a',enabled:true,external:true,assets:[]});
  downloads++;return new Response('data',{headers:{'content-length':'4',...headers}});
 }});
 return {downloads:()=>downloads,advance:ms=>time+=ms,async read(){const tasks=[];const response=await worker.handle({clientId:'one',request:new Request('https://cdn.test/style.css',{headers:{accept:'text/css'}}),waitUntil:task=>tasks.push(task)});const text=await response.text();await Promise.all(tasks);return text;}};
}
test('external storage failure falls back to the original network request',async()=>{
 const f=externalFixture({'cache-control':'public, max-age=3600, immutable'},{storageFailure:true});assert.equal(await f.read(),'data');assert.equal(f.downloads(),1);
});
test('external cache honors public, Vary, no-cache and Age freshness',async()=>{
 for(const headers of [
  {'cache-control':'max-age=3600, immutable'},
  {'cache-control':'public, max-age=3600, immutable','vary':'Accept'},
  {'cache-control':'public, max-age=3600, immutable, no-cache'},
  {'cache-control':'public, max-age=3600, immutable','age':'3600'},
 ]){const f=externalFixture(headers);await f.read();await f.read();assert.equal(f.downloads(),2);}
 const f=externalFixture({'cache-control':'public, max-age=10, immutable','age':'9','vary':'Accept-Encoding'});await f.read();await f.read();assert.equal(f.downloads(),1);f.advance(1001);await f.read();assert.equal(f.downloads(),2);
});
test('more than four simultaneous pinned resources queue instead of failing startup or mixing versions',async()=>{
 let active=0,peak=0;const releases=[];const f=fixture({fetchAsset:()=>new Promise(resolve=>{active++;peak=Math.max(peak,active);releases.push(()=>{active--;resolve(new Response('0123456789'));});})});
 f.plan.assets=Array.from({length:12},(_,i)=>({url:`/scripts/module${i}.js`,revision:'v1',bytes:10,kind:'script'}));
 const pending=Promise.all(f.plan.assets.map(item=>f.worker.handle({clientId:'one',request:new Request('https://st.test'+item.url)})));
 let completed=false;pending.then(()=>completed=true);
 while(!completed){await new Promise(resolve=>setImmediate(resolve));for(const release of releases.splice(0))release();}
 const responses=await pending;assert.equal(peak,4);assert.ok(responses.every(response=>response.status===200));assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,12);
});
test('worker restart with an existing page binding cannot fall back to a new original version when identity plan fails',async()=>{
 for(const status of [500,503]){
  const f=fixture();f.plan.assets[0].kind='script';await f.request();let nativeCalls=0;
  const restarted=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:{async get(){return {url:'https://st.test/',postMessage(){}};}},fetchImpl:async input=>{const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan'))return new Response('unavailable',{status});nativeCalls++;return new Response('NEW VERSION');}});
  const bound=await restarted.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')});assert.equal(bound.status,status);assert.equal(nativeCalls,0);assert.match(await bound.text(),/identity could not be confirmed/);
  const fresh=await restarted.handle({clientId:'new-navigation',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')});assert.equal(await fresh.text(),'NEW VERSION');assert.equal(nativeCalls,1);
 }
});
test('generated lib and overridden user CSS bypass even an older persisted file binding',async()=>{
 const f=fixture({fetchAsset:()=>{throw Error('must not expose source instead of generated wire bytes');}});
 f.plan.assets=[{url:'/lib.js',revision:'old-source',bytes:10,kind:'script'},{url:'/css/user.css',revision:'old-fallback',bytes:10,kind:'style'}];
 await f.request();
 for(const url of ['/lib.js','/css/user.css']){
  const response=await f.worker.handle({clientId:'one',request:new Request('https://st.test'+url)});assert.equal(await response.text(),'native');
 }
 assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,0);
});
test('clearing downloaded bodies preserves the running page revision after a code update',async()=>{
 let changed=false;const f=fixture({fetchAsset:()=>changed?new Response('changed',{status:409}):new Response('0123456789')});f.plan.assets[0].kind='script';await f.request();
 changed=true;f.plan.assets[0].revision='v2';let result;
 await f.worker.message({source:{id:'one'},ports:[{postMessage:value=>result=value}],data:{type:'tavern-sprint-assets-clear'}});assert.equal(result.ok,true);
 assert.ok((await f.caches.keys()).some(name=>name.endsWith('clients')));assert.ok(!(await f.caches.keys()).some(name=>name.endsWith('user-a')));
 assert.equal((await f.request()).status,409);
 assert.equal(new URL(f.calls.filter(call=>call.url?.includes('/static-assets/read')).at(-1).url).searchParams.get('revision'),'v1');
 assert.equal(f.calls.filter(call=>call.url==='https://st.test/scripts/extensions/demo/audio.m4a').length,0);
});
test('missing server on a fresh navigation probes once, unregisters only itself, and keeps native requests working',async()=>{
 for(const foreign of [false,true]){
  const caches=storage(),tasks=[];await (await caches.open('another-plugin-cache')).put('https://st.test/other',new Response('other'));
  await (await caches.open('tavern-sprint-assets-v1-old')).put('https://st.test/old',new Response('old'));
  let plans=0,unregisters=0,native=0;
  const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,clients:{async get(){return {url:'https://st.test/'};}},registration:{active:{scriptURL:foreign?'https://st.test/another-worker.js':'https://st.test/api/plugins/tavern-sprint/asset-worker.js'},async unregister(){unregisters++;}},fetchImpl:async input=>{const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan')){plans++;return new Response('removed',{status:404});}native++;return new Response('native-'+url);}});
  for(const suffix of ['one.js','two.js','three.css'])assert.match(await (await worker.handle({clientId:'fresh',request:new Request('https://st.test/scripts/'+suffix),waitUntil:task=>tasks.push(task)})).text(),/^native-/);
  await Promise.all(tasks);assert.equal(plans,1);assert.equal(native,3);assert.equal(unregisters,foreign?0:1);assert.ok((await caches.keys()).includes('another-plugin-cache'));assert.ok(!(await caches.keys()).includes('tavern-sprint-assets-v1-old'));
 }
});
test('uninstall cleanup failure cannot block native loading; 503 does not unregister a worker',async()=>{
 for(const status of [404,503]){
  const caches=storage(),originalKeys=caches.keys;let failCleanup=false,plans=0,unregisters=0;const tasks=[];
  caches.keys=async()=>{if(failCleanup)throw Error('disk failed');return originalKeys();};
  const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,clients:{async get(){return {url:'https://st.test/'};}},registration:{active:{scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js'},async unregister(){unregisters++;}},fetchImpl:async input=>{const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan')){plans++;failCleanup=true;return new Response('unavailable',{status});}return new Response('native');}});
  for(let i=0;i<3;i++)assert.equal(await (await worker.handle({clientId:'fresh',request:new Request(`https://st.test/scripts/${i}.js`),waitUntil:task=>tasks.push(task)})).text(),'native');
  await Promise.all(tasks);assert.equal(unregisters,status===404?1:0);assert.equal(plans,status===404?1:3);
 }
});
test('a removed server does not let an already bound page mix new versions',async()=>{
 const f=fixture();f.plan.assets[0].kind='script';await f.request();let plans=0,native=0,unregisters=0;
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:{async get(){return {url:'https://st.test/',postMessage(){}};}},registration:{active:{scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js'},async unregister(){unregisters++;}},fetchImpl:async input=>{const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan')){plans++;return new Response('removed',{status:404});}native++;return new Response('NEW VERSION');}});
 for(let i=0;i<3;i++)assert.equal((await worker.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')})).status,404);
 assert.equal(plans,1);assert.equal(native,0);assert.equal(unregisters,0);
});
test('cold ordinary media ranges retain the original request without downloading the full cache body',async()=>{
 for(const [url,silencePreload,storageFailure]of [
  ['/scripts/extensions/demo/large.mp3',false,false],
  ['/scripts/extensions/demo/large.webm',true,false],
  ['/scripts/extensions/third-party/Extension-Silence/silence.m4a',false,false],
  ['/scripts/extensions/demo/large.mp3',false,true],
 ]){
  const caches=storage(),open=caches.open;let fullReads=0,nativeReads=0;
  if(storageFailure)caches.open=async name=>{if(name.endsWith('user-a'))throw Error('storage unavailable');return open(name);};
  const request=new Request('https://st.test'+url,{headers:{Range:'bytes=0-1','If-Range':'"native-v1"'},credentials:'include'});
  const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async input=>{
   const target=typeof input==='string'?input:input.url;
   if(target.includes('/static-assets/plan'))return Response.json({version:1,namespace:'user-a',enabled:true,silencePreload,assets:[{url,revision:'v1',bytes:32*1024*1024,kind:'media'}]});
   if(target.includes('/static-assets/read')){fullReads++;throw Error('must not download 32 MiB for a two-byte Range');}
   assert.equal(input,request);nativeReads++;return new Response('01',{status:206,headers:{'Content-Range':`bytes 0-1/${32*1024*1024}`}});
  }});
  const response=await worker.handle({clientId:'cold',request});assert.equal(response.status,206);assert.equal(await response.text(),'01');assert.equal(fullReads,0);assert.equal(nativeReads,1);
 }
});
test('explicit Silence specialization preserves decoded full-body compression and local warm Range reuse',async()=>{
 const url='/scripts/extensions/third-party/Extension-Silence/silence.m4a';let reads=0,native=0;
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:storage(),clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async input=>{
  const target=typeof input==='string'?input:input.url;
  if(target.includes('/static-assets/plan'))return Response.json({version:1,namespace:'user-a',enabled:true,silencePreload:true,assets:[{url,revision:'v1',bytes:10,kind:'media'}]});
  if(target.includes('/static-assets/read')){reads++;return new Response('0123456789',{headers:{'Content-Encoding':'gzip','Content-Length':'30'}});}
  native++;return new Response('native');
 }});
 for(const [range,expected]of [['bytes=0-1','01'],['bytes=7-9','789']]){
  const response=await worker.handle({clientId:'cold',request:new Request('https://st.test'+url,{headers:{range}})});assert.equal(response.status,206);assert.equal(await response.text(),expected);assert.equal(response.headers.get('content-encoding'),null);
 }
 assert.equal(reads,1);assert.equal(native,0);
});
