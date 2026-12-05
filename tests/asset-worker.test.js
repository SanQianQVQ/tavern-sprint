import { TERMS_VERSION } from '../shared/terms.js';
const consent = {activation:{state:'active'},version:TERMS_VERSION,accepted:true,deploymentAccepted:true,scope:'test-user'};
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAssetWorker,rangeResponse} from '../frontend/asset-worker.js';
function storage(){const caches=new Map();return {async keys(){return [...caches.keys()];},async delete(name){return caches.delete(name);},async open(name){if(!caches.has(name)){const values=new Map();caches.set(name,{async match(key){return values.get(typeof key==='string'?key:key.url)?.clone();},async put(key,value){values.set(typeof key==='string'?key:key.url,value.clone());},async keys(){return [...values.keys()].map(url=>new Request(url));},async delete(key){return values.delete(typeof key==='string'?key:key.url);}});}return caches.get(name);}};}
function fixture({fetchAsset}={}){
 const calls=[],client={id:'one',url:'https://st.test/',postMessage(value){calls.push({message:value});}};
 const plan={version:1,consent,namespace:'user-a',enabled:true,external:false,assets:[{url:'/scripts/extensions/demo/audio.m4a',revision:'v1',bytes:10,kind:'media'}]};
 const caches=storage();
 const fetchImpl=async(input,options)=>{const url=typeof input==='string'?input:input.url;calls.push({url,options});if(url.includes('/static-assets/plan'))return Response.json(plan);if(url.includes('/static-assets/read'))return fetchAsset?fetchAsset():new Response('0123456789',{headers:{'content-type':'audio/mp4','content-encoding':'gzip','content-length':'30'}});return new Response('native');};
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:caches,fetchImpl,clients:{async get(id){return {...client,id};}}});
 const request=(range)=>worker.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a',{headers:range?{range}:{}})});
 return {worker,calls,plan,request,caches};
}
test('MVU observations report worker fetch timing without conflating forwarding with cache hits', async () => {
 const url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js';
 for (const [transferSize,responseStart,expected] of [[0,2,'http-cache'],[400,2,'network'],[300,2,'revalidated'],[0,0,'unknown']]) {
  let callback; const tasks=[], origin=Date.now();
  const timing={performance:{timeOrigin:origin,now:()=>1},setTimeout,clearTimeout,PerformanceObserver:class{constructor(fn){callback=fn;}observe(){}disconnect(){}}};
  const worker=createAssetWorker({origin:'https://st.test',timing,cacheStorage:storage(),clients:{async get(id){return {id,url:'https://st.test/'};}},fetchImpl:async input=>String(input?.url||input).includes('/plan')?Response.json({version:1,consent,enabled:false,assets:[],namespace:'a'}):new Response('ok')});
  const request=new Request(url);Object.defineProperty(request,'destination',{value:'script'});
  const response=await worker.handle({clientId:'one',request,waitUntil:task=>tasks.push(task)});
  assert.equal(await response.text(),'ok');
  callback({getEntries:()=>[{name:url,startTime:1,responseStart,transferSize,encodedBodySize:100,decodedBodySize:200}]});
  await Promise.all(tasks);
  let reply;
  await worker.message({source:{id:'one'},data:{type:'tavern-sprint-mvu-load',url,after:origin,before:origin+10},ports:[{postMessage:value=>reply=value}]});
  assert.equal(reply.load.source,expected);
  await worker.message({source:{id:'another'},data:{type:'tavern-sprint-mvu-load',url,after:origin,before:origin+10},ports:[{postMessage:value=>reply=value}]});
  assert.equal(reply.load,null);
 }
});

test('MVU cache-storage evidence preserves the response and stays separate from HTTP-cache evidence', async () => {
 const url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js', origin=Date.now();let tick=1,downloads=0;
 const timing={performance:{timeOrigin:origin,now:()=>tick},setTimeout,clearTimeout};
 const worker=createAssetWorker({origin:'https://st.test',timing,cacheStorage:storage(),clients:{async get(){return {url:'about:srcdoc',type:'window'};}},fetchImpl:async input=>{
  if(String(input?.url||input).includes('/plan'))return Response.json({version:1,consent,enabled:true,characterResources:true,namespace:'a',assets:[]});
  downloads++;return corsResponse(url,'module',{ 'cache-control':'public,max-age=600','content-type':'text/javascript' });
 }});
 for(let i=0;i<2;i++){
  const request=new Request(url),tasks=[];Object.defineProperty(request,'destination',{value:'script'});
  const response=await worker.handle({clientId:'frame',request,waitUntil:task=>tasks.push(task)});
  assert.equal(response.url,url);assert.equal(response.type,'cors');assert.equal(await response.text(),'module');await Promise.all(tasks);tick+=10;
 }
 let result;await worker.message({source:{id:'frame'},data:{type:'tavern-sprint-mvu-load',url,after:origin+10,before:origin+15},ports:[{postMessage:value=>result=value}]});
 assert.equal(downloads,1);assert.equal(result.load.source,'cache-storage');assert.equal(result.load.transferBytes,0);
 await worker.message({source:{id:'frame'},data:{type:'tavern-sprint-mvu-load',url,after:origin-100,before:origin+100},ports:[{postMessage:value=>result=value}]});
 assert.equal(result.load,null,'a wider clock window cannot choose between repeated loads');
});

test('overlapping MVU fetches cannot misattribute another request resource timing', async () => {
 const url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js', callbacks=[], tasks=[], origin=Date.now();
 const timing={performance:{timeOrigin:origin,now:()=>1},setTimeout,clearTimeout,PerformanceObserver:class{constructor(fn){callbacks.push(fn);}observe(){}disconnect(){}}};
 const worker=createAssetWorker({origin:'https://st.test',timing,cacheStorage:storage(),clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async input=>String(input?.url||input).includes('/plan')?Response.json({version:1,consent,enabled:false,namespace:'a',assets:[]}):new Response('ok')});
 for(const id of ['one','two']){const request=new Request(url);Object.defineProperty(request,'destination',{value:'script'});await (await worker.handle({clientId:id,request,waitUntil:task=>tasks.push(task)})).text();}
 for(const fn of callbacks)fn({getEntries:()=>[{name:url,startTime:1,responseStart:2,transferSize:0,encodedBodySize:10,decodedBodySize:20}]});await Promise.all(tasks);
 let result;await worker.message({source:{id:'one'},data:{type:'tavern-sprint-mvu-load',url,after:origin,before:origin+10},ports:[{postMessage:value=>result=value}]});assert.equal(result.load.source,'unknown');
});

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
  const url=typeof input==='string'?input:input.url;if(url.includes('/static-assets/plan'))return Response.json({version:1,consent,namespace:'user-a',enabled:true,external:true,assets:[]});
  downloads++;return corsResponse(url,'data',{'content-length':'4',...headers});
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
// Node has no browser CORS filtering or CacheStorage. Supply the filtered
// network Response metadata which the CacheStorage harness must round-trip.
function corsResponse(url, body, headers = {}) {
 function withMetadata(value) {
  const clone = value.clone.bind(value);
  Object.defineProperties(value, { url: { value: url }, type: { value: 'cors' } });
  value.clone = () => withMetadata(clone());
  return value;
 }
 return withMetadata(new Response(body, { headers: { 'access-control-expose-headers': '*', ...headers } }));
}
function characterFixture({ headers = {}, body = 'entry', path = '/card/entry', extension = {}, client, time = 100000 } = {}) {
 const caches = storage(), plan = { version: 1,consent, namespace: 'character', enabled: true, characterResources: true, external: false, assets: [], ...extension };
 const url = 'https://cdn.test' + path;
 let downloads = 0, networkHeaders = { 'cache-control': 'public, max-age=60', 'content-type': 'text/javascript', ...headers }, text = body;
 const options = { origin: 'https://st.test', cacheStorage: caches, now: () => time,
  clients: { async get() { return { url: 'https://st.test/', type: 'window', postMessage() {}, ...client }; } },
  fetchImpl: async input => {
   if (String(input.url ?? input).includes('/static-assets/plan')) return Response.json(plan);
   downloads++;
   return corsResponse(input.url, text, networkHeaders);
  },
 };
 const worker = createAssetWorker(options);
 async function read({ runtime = worker, id = 'one', destination = 'script', requestOptions = {} } = {}) {
  const request = new Request(url, requestOptions), tasks = [];
  Object.defineProperty(request, 'destination', { value: destination });
  const response = await runtime.handle({ clientId: id, request, waitUntil: task => tasks.push(task) });
  const result = { text: await response.text(), url: response.url, type: response.type, contentType: response.headers.get('content-type') };
  await Promise.all(tasks);
  return result;
 }
 return { url, caches, plan, worker, options, read, downloads: () => downloads, advance: ms => { time += ms; },
  update: (next, head = {}) => { text = next; networkHeaders = { ...networkHeaders, ...head }; } };
}
test('character resource cache preserves the original response on warm reads and after worker restart', async () => {
 const f = characterFixture({ client: { url: 'about:srcdoc', type: 'window' } });
 const expected = { text: 'entry', url: f.url, type: 'cors', contentType: 'text/javascript' };
 assert.deepEqual(await f.read(), expected);
 const restarted = createAssetWorker(f.options);
 assert.deepEqual(await f.read({ runtime: restarted }), expected);
 assert.equal(f.downloads(), 1);
 assert.equal((await manage(restarted, 'list', { categoryId: 'external' })).bytes, 5);
});
test('character resources do not broaden the original immutable-only setting or remain active after reload when disabled', async () => {
 const f = characterFixture({ path: '/card/entry.js', extension: { external: true } });
 await f.read();
 f.plan.characterResources = false;
 await f.read({ id: 'after-reload' });
 await f.read({ id: 'after-reload' });
 assert.equal(f.downloads(), 3);
 f.update('immutable', { 'cache-control': 'public, max-age=60, immutable' });
 await f.read({ id: 'after-reload' });
 assert.equal((await f.read({ id: 'after-reload' })).text, 'immutable');
 assert.equal(f.downloads(), 4);
});
test('character external cache does not serve a script variant to incompatible requests', async () => {
 const f = characterFixture();
 await f.read();
 for (const options of [
  { destination: '' }, { destination: 'image' },
  { requestOptions: { credentials: 'omit' } }, { requestOptions: { credentials: 'include' } },
  { requestOptions: { cache: 'no-store' } },
  { requestOptions: { headers: { Authorization: 'Bearer sample' } } },
  { requestOptions: { headers: { Range: 'bytes=0-1' } } },
  { requestOptions: { headers: { 'If-None-Match': '"sample"' } } },
 ]) await f.read(options);
 assert.equal(f.downloads(), 9);
 await f.read();
 assert.equal(f.downloads(), 9);
 const listing = await manage(f.worker, 'list', { categoryId: 'external' });
 assert.equal(listing.items[0].revisionCount, 2);
});
test('character external cache preserves independent request variants through manual refresh and removal', async () => {
 const f = characterFixture({ path: '/card/index.html', headers: { 'content-type': 'text/html' } });
 for (const credentials of ['omit', 'same-origin']) await f.read({ destination: '', requestOptions: { credentials } });
 f.update('new page');
 const target = { level: 'category', id: 'external' };
 const refresh = await manage(f.worker, 'refresh', { target });
 assert.equal(refresh.ok, true, refresh.error);
 assert.deepEqual(refresh.failures, []);
 assert.equal(refresh.updatedEntries, 1);
 assert.equal(refresh.requiresReload, true);
 assert.equal((await f.read({ destination: '', requestOptions: { credentials: 'omit' } })).text, 'new page');
 assert.equal((await f.read({ destination: '' })).text, 'new page');
 assert.equal(f.downloads(), 4);
 assert.equal((await manage(f.worker, 'remove', { target })).removedEntries, 2);
});
test('refreshing an immutable copy after choosing character caching replaces the previously served copy', async () => {
 const f = characterFixture({ path: '/card/entry.js', extension: { characterResources: false, external: true },
  headers: { 'cache-control': 'public, max-age=60, immutable' } });
 await f.read();
 f.plan.characterResources = true;
 f.plan.external = false;
 assert.equal((await f.read({ id: 'after-reload' })).text, 'entry');
 assert.equal(f.downloads(), 1);
 f.update('new script', { 'cache-control': 'public, max-age=60' });
 const refresh = await manage(f.worker, 'refresh', { target: { level: 'category', id: 'external' } }, 'after-reload');
 assert.equal(refresh.updatedEntries, 1);
 assert.equal((await f.read({ id: 'after-reload' })).text, 'new script');
});
test('visible source restrictions stay native while hidden freshness uses distinct compatibility records', async () => {
 for (const headers of [
  { 'access-control-expose-headers': 'X-Other' },
  { 'access-control-expose-headers': '', vary: 'Accept-Encoding' },
  { vary: 'Accept-Language' },
  { 'cache-control': 'public, max-age=60, private' },
  { 'cache-control': 'public, max-age=60, no-store' },
  { 'cache-control': 'public, max-age=60, no-cache' },
  { 'cache-control': 'public, max-age=0' },
  { 'cache-control': 'public, max-age=60, max-age=30' },
  { age: '60' }, { date: new Date(40000).toUTCString() },
  { 'content-type': 'application/json' },
 ]) {
  const f = characterFixture({ headers });
  await f.read();
  await f.read();
  const hidden = ['X-Other',''].includes(headers['access-control-expose-headers']);
  assert.equal(f.downloads(), hidden ? 1 : 2, JSON.stringify(headers));
  if (hidden) assert.equal((await manage(f.worker,'list',{categoryId:'external'})).items[0].compatibility,true);
 }
 const fresh = characterFixture({ headers: { age: '58', date: new Date(41000).toUTCString() } });
 await fresh.read();
 fresh.advance(999);
 await fresh.read();
 assert.equal(fresh.downloads(), 1);
 fresh.advance(1);
 await fresh.read();
 assert.equal(fresh.downloads(), 2);
});
test('character external cache accepts inherited about:blank windows but not arbitrary opaque clients', async () => {
 for (const [client, expectedDownloads] of [
  [{ url: 'about:blank', type: 'window' }, 1],
  [{ url: 'about:srcdoc', type: 'worker' }, 2],
  [{ url: 'data:text/html,frame', type: 'window' }, 2],
  [{ url: 'https://foreign.test/frame', type: 'window' }, 2],
 ]) {
  const f = characterFixture({ client });
  await f.read();
  await f.read();
  assert.equal(f.downloads(), expectedDownloads, client.url);
 }
});
test('reload and no-cache invalidate an old external variant without admitting late downloads', async () => {
 for (const revalidation of [{ cache: 'reload' }, { cache: 'no-cache' }, { headers: { 'cache-control': 'max-age=0' } }]) {
  const f = characterFixture(), originalFetch = f.options.fetchImpl;
  let pending, captureOld = false;
  const started = new Promise(resolve => { pending = resolve; });
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  f.options.fetchImpl = async request => {
   if (captureOld && request.url === f.url && request.cache === 'default' && !request.headers.has('cache-control')) {
    pending();
    await wait;
    return corsResponse(f.url, 'old in-flight', { 'cache-control': 'public, max-age=60', 'content-type': 'text/javascript' });
   }
   return originalFetch(request);
  };
  const worker = createAssetWorker(f.options);
  await f.read({ runtime: worker });
  f.update('new source');
  assert.equal((await f.read({ runtime: worker, requestOptions: { cache: 'no-store' } })).text, 'new source');
  assert.equal((await f.read({ runtime: worker })).text, 'entry', 'no-store is only a bypass');
  f.advance(60000);
  captureOld = true;
  const inFlight = f.read({ runtime: worker });
  await started;
  assert.equal((await f.read({ runtime: worker, requestOptions: revalidation })).text, 'new source');
  captureOld = false;
  finish();
  await inFlight;
  const listing = await manage(worker, 'list', { categoryId: 'external' });
  assert.equal(listing.total, 0, 'revalidation drops its stale copy and fences in-flight writes');
  assert.equal((await f.read({ runtime: worker })).text, 'new source');
 }
});
test('revalidating a different URL or credential variant does not cancel a pending manual refresh', async () => {
 const f = characterFixture(), originalFetch = f.options.fetchImpl;
 let start, finish;
 const started = new Promise(resolve => { start = resolve; });
 const paused = new Promise(resolve => { finish = resolve; });
 f.options.fetchImpl = async request => {
  if (request.url === f.url && request.cache === 'no-store') { start(); await paused; }
  return originalFetch(request);
 };
 const worker = createAssetWorker(f.options);
 await f.read({ runtime: worker });
 f.update('new script');
 const refreshing = manage(worker, 'refresh', { target: { level: 'category', id: 'external' } });
 await started;
 try {
  await f.read({ runtime: worker, requestOptions: { cache: 'reload', credentials: 'omit' } });
  const request = new Request(f.url + '/another', { cache: 'reload' });
  Object.defineProperty(request, 'destination', { value: 'script' });
  assert.equal(await (await worker.handle({ clientId: 'one', request })).text(), 'new script');
 } finally { finish(); }
 const updated = await refreshing;
 assert.deepEqual(updated.failures, []);
 assert.equal(updated.updatedEntries, 1);
 assert.equal((await f.read({ runtime: worker })).text, 'new script');
});
test('the worker keeps at most 64 live bindings across concurrent inherited frame requests', async () => {
 const f = characterFixture(), originalFetch = f.options.fetchImpl;
 let plans = 0;
 f.options.fetchImpl = input => {
  if (String(input.url ?? input).includes('/static-assets/plan')) plans++;
  return originalFetch(input);
 };
 const closed = new Set();
 f.options.clients = { async get(id) { return closed.has(id) ? null : { url: 'about:srcdoc', type: 'window' }; } };
 const worker = createAssetWorker(f.options);
 const results = await Promise.all(Array.from({ length: 70 }, (_, id) => f.read({ runtime: worker, id: `frame-${id}` })));
 assert.ok(results.every(result => result.text === 'entry'));
 const bindings = await f.caches.open('tavern-sprint-assets-v1-clients');
 const before = await bindings.keys();
 assert.equal(before.length, 64);
 const full = plans;
 for (let index = 0; index < 10; index++) await f.read({ runtime: worker, id: 'new-frame' });
 assert.equal(plans, full, 'known-full preflight skips manifest generation');
 closed.add(new URL(before[0].url).pathname.split('/').at(-1));
 await f.read({ runtime: worker, id: 'new-frame' });
 const after = await bindings.keys();
 assert.equal(after.length, 64);
 assert.ok(after.some(request => request.url.endsWith('/new-frame')));
});
test('slow external cache writes leave foreground downloads unblocked and limit background clones', async () => {
 const f = characterFixture(), cache = await f.caches.open('tavern-sprint-assets-v1-character'), originalPut = cache.put;
 let release;
 const paused = new Promise(resolve => { release = resolve; });
 cache.put = async (key, response) => {
  if (String(key).includes('/body?')) await paused;
  return originalPut(key, response);
 };
 const tasks = [];
 const read = async n => {
  const request = new Request(f.url + '/' + n);
  Object.defineProperty(request, 'destination', { value: 'script' });
  return (await f.worker.handle({ clientId: 'one', request, waitUntil: job => tasks.push(job) })).text();
 };
 assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, n) => read(n))), Array(8).fill('entry'));
 release();
 await Promise.all(tasks);
 const before = await manage(f.worker, 'list', { categoryId: 'external' });
 assert.equal(before.total, 4);
 await read(8);
 await Promise.all(tasks);
 assert.equal((await manage(f.worker, 'list', { categoryId: 'external' })).total, 5);
});
test('legacy synthetic external entries are purged without clearing local revisions', async () => {
 const f = characterFixture({ path: '/card/entry.js', extension: { external: true } });
 const cache = await f.caches.open('tavern-sprint-assets-v1-character');
 const address = 'https://st.test/__tavern_sprint_assets__/';
 const old = address + 'body?source=' + encodeURIComponent(f.url) + '&revision=external&bytes=3';
 const local = address + 'body?source=%2Fscripts%2Flocal.js&revision=v1&bytes=4';
 await cache.put(old, new Response('old', { headers: { 'x-tavern-sprint-expires': '200000' } }));
 await cache.put(old.replace('/body?', '/time?') + '&storedAt=100000', new Response(null));
 await cache.put(local, new Response('code'));
 assert.equal((await f.read()).url, f.url);
 assert.equal((await manage(f.worker, 'list', { categoryId: 'external' })).bytes, 5);
 assert.equal(await cache.match(old), undefined);
 assert.equal(await cache.match(old.replace('/body?', '/time?') + '&storedAt=100000'), undefined);
 assert.equal(await (await cache.match(local)).text(), 'code');
});
test('more than four simultaneous pinned resources queue instead of failing startup or mixing versions',async()=>{
 let active=0,peak=0;const releases=[];const f=fixture({fetchAsset:()=>new Promise(resolve=>{active++;peak=Math.max(peak,active);releases.push(()=>{active--;resolve(new Response('0123456789'));});})});
 f.plan.assets=Array.from({length:12},(_,i)=>({url:`/scripts/module${i}.js`,revision:'v1',bytes:10,kind:'script'}));
 const pending=Promise.all(f.plan.assets.map(item=>f.worker.handle({clientId:'one',request:new Request('https://st.test'+item.url)})));
 let completed=false;pending.then(()=>completed=true);
 while(!completed){await new Promise(resolve=>setImmediate(resolve));for(const release of releases.splice(0))release();}
 const responses=await pending;assert.equal(peak,4);assert.ok(responses.every(response=>response.status===200));assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,12);
 assert.deepEqual(f.calls.filter(call=>call.url?.includes('/static-assets/read')).map(call=>new URL(call.url).searchParams.get('url')),f.plan.assets.map(item=>item.url));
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
 assert.ok((await f.caches.keys()).some(name=>name.endsWith('clients')));assert.equal(result.deferredBytes,10);
 assert.equal(await (await f.request()).text(),'0123456789');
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
   if(target.includes('/static-assets/plan'))return Response.json({version:1,consent,namespace:'user-a',enabled:true,silencePreload,assets:[{url,revision:'v1',bytes:32*1024*1024,kind:'media'}]});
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
  if(target.includes('/static-assets/plan'))return Response.json({version:1,consent,namespace:'user-a',enabled:true,silencePreload:true,assets:[{url,revision:'v1',bytes:10,kind:'media'}]});
  if(target.includes('/static-assets/read')){reads++;return new Response('0123456789',{headers:{'Content-Encoding':'gzip','Content-Length':'30'}});}
  native++;return new Response('native');
 }});
 for(const [range,expected]of [['bytes=0-1','01'],['bytes=7-9','789']]){
  const response=await worker.handle({clientId:'cold',request:new Request('https://st.test'+url,{headers:{range}})});assert.equal(response.status,206);assert.equal(await response.text(),expected);assert.equal(response.headers.get('content-encoding'),null);
 }
 assert.equal(reads,1);assert.equal(native,0);
});

const manage = async (worker, action, extra = {}, id = 'one') => {
 let result; await worker.message({ source: { id }, ports: [{ postMessage: value => { result = value; } }], data: { type: 'tavern-sprint-assets-manage', action, ...extra } }); return result;
};
test('management removal fences in-flight downloads and reports actual retained metadata after restart', async () => {
 let release; const f = fixture({ fetchAsset: () => new Promise(resolve => { release = resolve; }) });
 const pending = f.request(); while (!release) await new Promise(resolve => setImmediate(resolve));
 const result = await manage(f.worker, 'remove', { target: { level: 'category', id: 'static' } });
 assert.equal(result.ok, true); assert.equal(result.removedBytes, 0);
 release(new Response('0123456789')); assert.equal(await (await pending).text(), '0123456789');
 const listing = await manage(f.worker, 'list', { categoryId: 'static' }); assert.equal(listing.total, 0);
 const next = f.request(); await new Promise(resolve => setImmediate(resolve)); release(new Response('0123456789')); await next; // New requests may cache again after a one-time removal.
 const restarted = createAssetWorker({ origin: 'https://st.test', cacheStorage: f.caches, fetchImpl: async () => Response.json(f.plan), clients: { async get() { return { url: 'https://st.test/' }; } } });
 const summary = await manage(restarted, 'summary'); assert.equal(summary.bytes, 10); assert.equal(summary.entries, 1);
});
test('management policies persist, inherit fields, and clearing affects only the authenticated namespace', async () => {
 const f = fixture(); await f.request();
 const other = await f.caches.open('tavern-sprint-assets-v1-other-user'); await other.put('https://st.test/untouched', new Response('other'));
 const update = await manage(f.worker, 'setPolicy', { target: { level: 'category', id: 'static' }, patch: { ttlMs: 60000, cdnProvider: 'custom', customLabel: 'my edge' } });
 assert.equal(update.ok, true);
 const items = await manage(f.worker, 'list', { categoryId: 'static' });
 assert.equal(items.items[0].effectivePolicy.ttlMs, 60000); assert.equal(items.items[0].effectivePolicy.source.ttlMs, 'category');
 assert.equal(items.items[0].effectivePolicy.customLabel, 'my edge');
 const remove = await manage(f.worker, 'remove', { target: { level: 'default' } }); assert.equal(remove.removedBytes, 10);
 assert.equal(await (await other.match('https://st.test/untouched')).text(), 'other');
});

test('manual refresh preserves old bytes on failure and atomically replaces non-code revisions on success', async () => {
 let value = '0123456789', status = 200; const f = fixture({ fetchAsset: () => new Response(value, { status }) });
 await f.request(); f.plan.assets[0].revision = 'v2'; status = 500;
 const failed = await manage(f.worker, 'refresh', { target: { level: 'category', id: 'static' } });
 assert.equal(failed.updatedEntries, 0); assert.equal(failed.failures.length, 1); assert.equal(await (await f.request()).text(), '0123456789');
 status = 200; value = 'abcdefghij';
 const refreshed = await manage(f.worker, 'refresh', { target: { level: 'category', id: 'static' } });
 assert.equal(refreshed.updatedEntries, 1); assert.equal(refreshed.failures.length, 0); assert.equal(await (await f.request()).text(), 'abcdefghij');
 const listing = await manage(f.worker, 'list', { categoryId: 'static' }); assert.equal(listing.bytes, 10); assert.equal(listing.items[0].revisionCount, 1);
});

test('a pinned script remains available after delete, and deferred bytes are reclaimed when its page leaves', async () => {
 const f = fixture(); f.plan.assets[0].kind = 'script'; await f.request();
 const removed = await manage(f.worker, 'remove', { target: { level: 'default' } }); assert.equal(removed.removedBytes, 0); assert.equal(removed.deferredBytes, 10);
 assert.equal(await (await f.request()).text(), '0123456789');
 f.plan.assets[0].revision = 'v2';
 await f.worker.message({ source: { id: 'one' }, data: { type: 'tavern-sprint-assets-dispose' } });
 const listing = await manage(f.worker, 'list', { categoryId: 'static' }); assert.equal(listing.bytes, 0);
});

test('network-only code policy waits for navigation rather than replacing a running module', async () => {
 const f = fixture(); f.plan.assets[0].kind = 'script'; await f.request();
 const changed = await manage(f.worker, 'setPolicy', { target: { level: 'category', id: 'static' }, patch: { behavior: 'network-only' } });
 assert.equal(changed.requiresReload, true); assert.equal(await (await f.request()).text(), '0123456789');
 const fresh = await f.worker.handle({ clientId: 'new', request: new Request('https://st.test/scripts/extensions/demo/audio.m4a') });
 assert.equal(await fresh.text(), 'native');
});

test('logout after a worker restart purges the requesting persisted account binding but keeps another account and policy', async () => {
 const f = fixture(); await f.request();
 await manage(f.worker, 'setPolicy', { target: { level: 'category', id: 'static' }, patch: { ttlMs: 60000 } });
 const other = await f.caches.open('tavern-sprint-assets-v1-other-user'); await other.put('https://st.test/other', new Response('other'));
 const restarted = createAssetWorker({ origin: 'https://st.test', cacheStorage: f.caches, fetchImpl: async input => String(typeof input === 'string' ? input : input.url).includes('/static-assets/plan') ? Response.json(f.plan) : new Response('logout'), clients: { async get() { return { url: 'https://st.test/' }; } } });
 const tasks = []; await restarted.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: job => tasks.push(job) }); await Promise.all(tasks);
 assert.ok(!(await f.caches.keys()).includes('tavern-sprint-assets-v1-user-a')); assert.equal(await (await other.match('https://st.test/other')).text(), 'other');
 const after = await manage(restarted, 'summary'); assert.equal(after.categories.find(item => item.id === 'static').effectivePolicy.ttlMs, 60000);
});

test('legacy unpinned resources without timestamps revalidate on first use instead of remaining fresh forever', async () => {
 const f = fixture(); const cache = await f.caches.open('tavern-sprint-assets-v1-user-a');
 await cache.put('https://st.test/__tavern_sprint_assets__/body?source=%2Fscripts%2Fextensions%2Fdemo%2Faudio.m4a&revision=v1&bytes=10', new Response('oldoldold!'));
 assert.equal(await (await f.request()).text(), '0123456789');
 assert.equal(f.calls.filter(call => call.url?.includes('/static-assets/read')).length, 1);
});

test('external manual refresh stores only revalidated public immutable bytes and retains old bytes on unsafe replies', async () => {
 const caches = storage(); let text = 'first', control = 'public, max-age=3600, immutable';
 const plan = { version: 1,consent, namespace: 'user', enabled: true, external: true, assets: [] };
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/', postMessage() {} }; } }, fetchImpl: async input => {
  const url = typeof input === 'string' ? input : input.url;
  return url.includes('/static-assets/plan') ? Response.json(plan) : corsResponse(url, text, { 'cache-control': control, 'content-length': String(text.length) });
 } });
 const tasks = []; await worker.handle({ clientId: 'one', request: new Request('https://cdn.test/font.woff2'), waitUntil: task => tasks.push(task) }); await Promise.all(tasks);
 text = 'updated'; const good = await manage(worker, 'refresh', { target: { level: 'category', id: 'external' } });
 assert.equal(good.updatedEntries, 1); assert.equal(good.failures.length, 0);
 assert.equal((await manage(worker, 'list', { categoryId: 'external' })).bytes, 7);
 control = 'private, no-store'; text = 'sensitive'; const failed = await manage(worker, 'refresh', { target: { level: 'category', id: 'external' } });
 assert.equal(failed.updatedEntries, 0); assert.equal(failed.failures.length, 1);
 const remaining = await manage(worker, 'list', { categoryId: 'external' }); assert.equal(remaining.bytes, 7); assert.equal(remaining.items[0].revisionCount, 1);
});

test('admitting many resources writes bounded metadata and indexes pins once per page binding', async () => {
 const caches = storage(), open = caches.open, wrapped = new WeakSet(); let controlBytes = 0, clientChecks = 0;
 caches.open = async name => { const cache = await open(name); if (!wrapped.has(cache)) { wrapped.add(cache); const put = cache.put; cache.put = async (key, response) => { if (String(key).endsWith('/control')) controlBytes += (await response.clone().text()).length; return put(key, response); }; } return cache; };
 const assets = Array.from({ length: 256 }, (_, i) => ({ url: `/scripts/module-${i}.js`, revision: 'v1', kind: 'script', bytes: 1 }));
 const plan = { version: 1,consent, namespace: 'one', enabled: true, assets };
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { clientChecks++; return { url: 'https://st.test/' }; } }, fetchImpl: async url => url.includes('/plan') ? Response.json(plan) : new Response('x') });
 for (let i = 0; i < assets.length; i += 4) await Promise.all(assets.slice(i, i + 4).map(item => worker.handle({ clientId: 'one', request: new Request('https://st.test' + item.url) })));
 assert.ok(controlBytes < 65536, `control metadata grew to ${controlBytes} bytes`);
 assert.ok(clientChecks < 280, `pins rescanned clients ${clientChecks} times`);
 assert.equal((await manage(worker, 'summary')).bytes, 256);
});

test('per-item timestamps survive worker restart without changing encoded resource identity', async () => {
 const caches = storage(), url = '/scripts/extensions/demo/a~!().png'; let time = 0, reads = 0;
 const plan = { version: 1,consent, namespace: 'user', enabled: true, assets: [{ url, revision: 'v1', kind: 'image', bytes: 1 }] };
 const options = { origin: 'https://st.test', cacheStorage: caches, now: () => time, clients: { async get() { return { url: 'https://st.test/' }; } }, fetchImpl: async value => { if (value.includes('/plan')) return Response.json(plan); reads++; return new Response('x'); } };
 let worker = createAssetWorker(options);
 await worker.handle({ clientId: 'one', request: new Request('https://st.test' + url) });
 worker = createAssetWorker(options); time = 1000;
 await worker.handle({ clientId: 'one', request: new Request('https://st.test' + url) });
 assert.equal(reads, 1);
 const listing = await manage(worker, 'list', { categoryId: 'static' }); assert.equal(listing.items[0].storedAt, 0);
});

test('incremental pin counts retain a deferred revision until every bound page leaves', async () => {
 const f = fixture(); f.plan.assets[0].kind = 'script'; await f.request();
 await f.worker.handle({ clientId: 'two', request: new Request('https://st.test/scripts/extensions/demo/audio.m4a') });
 await manage(f.worker, 'remove', { target: { level: 'default' } });
 f.plan.assets[0].revision = 'v2';
 await f.worker.message({ source: { id: 'one' }, data: { type: 'tavern-sprint-assets-dispose' } });
 assert.equal((await manage(f.worker, 'summary', {}, 'two')).bytes, 10);
 assert.equal(await (await f.worker.handle({ clientId: 'two', request: new Request('https://st.test/scripts/extensions/demo/audio.m4a') })).text(), '0123456789');
 await f.worker.message({ source: { id: 'two' }, data: { type: 'tavern-sprint-assets-dispose' } });
 assert.equal((await manage(f.worker, 'summary', {}, 'three')).bytes, 0);
});

test('logout during persisted binding write cannot restore the previous account in memory', async () => {
 const caches = storage(); let account = 'alice';
 const plan = () => ({ version: 1,consent, namespace: account, enabled: true, assets: [{ url: '/scripts/private.js', revision: 'r1', kind: 'script', bytes: 7 }] });
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/', postMessage() {} }; } }, fetchImpl: async input => {
  const url = String(input?.url || input); if (url.includes('/plan')) return Response.json(plan());
  if (url.includes('/api/users/logout')) { account = 'bob'; return new Response('logout'); }
  if (url.includes('/static-assets/read')) return account === 'alice' ? new Response('private') : new Response('denied', { status: 403 });
  return new Response('native');
 } });
 const read = id => worker.handle({ clientId: id, request: new Request('https://st.test/scripts/private.js') }); await read('first');
 const bindings = await caches.open('tavern-sprint-assets-v1-clients'), put = bindings.put;
 let release, entered; const started = new Promise(resolve => { entered = resolve; }), pause = new Promise(resolve => { release = resolve; });
 bindings.put = async (key, response) => { if (String(key).endsWith('/second')) { entered(); await pause; } return put(key, response); };
 const pending = read('second'); await started;
 const summary = manage(worker, 'summary', {}, 'first'); await new Promise(resolve => setImmediate(resolve));
 const tasks = []; await worker.handle({ clientId: 'first', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: task => tasks.push(task) });
 release(); await pending; await Promise.all(tasks);
 assert.equal((await summary).ok, false);
 assert.notEqual(await (await read('second')).text(), 'private');
 assert.ok(!(await caches.keys()).includes('tavern-sprint-assets-v1-alice'));
});

test('late immutable external downloads never recreate an account partition after logout', async () => {
 const caches = storage(); let release, entered; const started = new Promise(resolve => { entered = resolve; }), pause = new Promise(resolve => { release = resolve; });
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/' }; } }, fetchImpl: async input => {
  const url = String(input?.url || input); if (url.includes('/plan')) return Response.json({ version: 1,consent, namespace: 'alice', enabled: true, external: true, assets: [] });
  if (url.includes('/logout')) return new Response('logout'); entered(); return pause;
 } });
 const tasks = [], pending = worker.handle({ clientId: 'one', request: new Request('https://cdn.test/public.js'), waitUntil: task => tasks.push(task) }); await started;
 const cleaning = []; await worker.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: task => cleaning.push(task) }); await Promise.all(cleaning);
 release(corsResponse('https://cdn.test/public.js', 'public', { 'cache-control': 'public, immutable, max-age=3600', 'content-length': '6' })); await pending; await Promise.all(tasks);
 assert.ok(!(await caches.keys()).includes('tavern-sprint-assets-v1-alice'));
});

test('budget pressure releases dead-page pins without scanning clients on normal admissions', async () => {
 const caches = storage(), alive = new Set(['a', 'b']); let downloads = 0;
 const assets = Array.from({ length: 2048 }, (_, i) => ({ url: `/scripts/a${i}.js`, kind: 'script', revision: '1', bytes: 1 }));
 let plan = { version: 1,consent, namespace: 'one', enabled: true, assets };
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get(id) { return alive.has(id) ? { url: 'https://st.test/' } : undefined; } }, fetchImpl: async input => String(input?.url || input).includes('/plan') ? Response.json(plan) : (downloads++, new Response('x')) });
 const read = (id, url) => worker.handle({ clientId: id, request: new Request('https://st.test' + url) });
 for (let i = 0; i < assets.length; i += 4) await Promise.all(assets.slice(i, i + 4).map(item => read('a', item.url)));
 plan = { ...plan, assets: [{ url: '/scripts/media.png', kind: 'image', revision: '1', bytes: 1 }] };
 await read('b', '/scripts/unplanned.js'); alive.delete('a');
 await read('b', '/scripts/media.png'); const before = downloads; await read('b', '/scripts/media.png');
 assert.equal(downloads, before);
});


test('external management refresh fails confirmation across logout without re-admitting old bytes', async () => {
 const caches = storage(); let refreshing = false, release, entered;
 const started = new Promise(resolve => { entered = resolve; }), paused = new Promise(resolve => { release = resolve; });
 const response = () => corsResponse('https://cdn.test/public.js', 'public', { 'cache-control': 'public, immutable, max-age=3600', 'content-length': '6' });
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/' }; } }, fetchImpl: async input => {
  const url = String(input?.url || input); if (url.includes('/plan')) return Response.json({ version: 1,consent, namespace: 'alice', enabled: true, external: true, assets: [] });
  if (url.includes('/logout')) return new Response('logout');
  if (refreshing) { entered(); return paused; } return response();
 } });
 const initial = []; await worker.handle({ clientId: 'one', request: new Request('https://cdn.test/public.js'), waitUntil: job => initial.push(job) }); await Promise.all(initial);
 refreshing = true; const pending = manage(worker, 'refresh', { target: { level: 'category', id: 'external' } }); await started;
 const cleanup = []; await worker.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: job => cleanup.push(job) }); await Promise.all(cleanup);
 release(response()); const result = await pending;
 assert.equal(result.ok, false); assert.match(result.error, /身份/); assert.equal('failures' in result, false);
 assert.ok(!(await caches.keys()).includes('tavern-sprint-assets-v1-alice'));
});

test('identity gate covers slow network and slow cleanup independently, including a failed logout', async () => {
 for (const order of ['cleanup-first', 'network-first', 'network-fails']) {
  const caches = storage(); let account = 'alice', releaseNetwork, releaseCleanup, cleanupStarted;
  const pausedNetwork = new Promise(resolve => { releaseNetwork = resolve; });
  const pausedCleanup = new Promise(resolve => { releaseCleanup = resolve; });
  const startedCleanup = new Promise(resolve => { cleanupStarted = resolve; });
  const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/', postMessage() {} }; } }, fetchImpl: async input => {
   const url = String(input?.url || input);
   if (url.includes('/plan')) return Response.json({ version: 1,consent, namespace: account, enabled: true, assets: [{ url: '/scripts/private.js', revision: 'r1', bytes: 5, kind: 'script' }] });
   if (url.includes('/logout')) { await pausedNetwork; if (order === 'network-fails') throw new Error('offline'); account = 'bob'; return new Response('logout'); }
   if (url.includes('/static-assets/read')) return new Response(account === 'alice' ? 'alice' : 'bob!!');
   return new Response('native');
  } });
  const read = () => worker.handle({ clientId: 'one', request: new Request('https://st.test/scripts/private.js') });
  assert.equal(await (await read()).text(), 'alice');
  const remove = caches.delete;
  caches.delete = async name => { if (name === 'tavern-sprint-assets-v1-clients') { cleanupStarted(); await pausedCleanup; } return remove(name); };
  const tasks = [], logout = worker.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: job => tasks.push(job) });
  const failure = order === 'network-fails' ? assert.rejects(logout, /offline/) : null;
  await startedCleanup;
  if (order === 'network-first') { releaseNetwork(); await logout; }
  else { releaseCleanup(); await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(await (await read()).text(), 'native');
  releaseNetwork(); releaseCleanup(); await (failure || logout); await Promise.all(tasks);
  assert.equal(await (await read()).text(), order === 'network-fails' ? 'alice' : 'bob!!');
 }
});

test('external cache read failure is a failed management refresh but preserves native read fallback', async () => {
 const caches = storage(); let downloads = 0;
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/' }; } }, fetchImpl: async input => {
  if (String(input?.url || input).includes('/plan')) return Response.json({ version: 1,consent, namespace: 'alice', enabled: true, external: true, assets: [] });
  downloads++; return corsResponse(input.url, 'data', { 'cache-control': 'public,max-age=3600,immutable', 'content-length': '4' });
 } });
 const tasks = [], read = () => worker.handle({ clientId: 'one', request: new Request('https://cdn.test/file.woff2'), waitUntil: job => tasks.push(job) });
 await read(); await Promise.all(tasks);
 const cache = await caches.open('tavern-sprint-assets-v1-alice'), match = cache.match;
 cache.match = async key => { if (String(key?.url || key).includes('/body?')) throw new Error('CacheStorage read failure'); return match(key); };
 const result = await manage(worker, 'refresh', { target: { level: 'category', id: 'external' } });
 assert.equal(result.updatedEntries, 0); assert.equal(result.failures.length, 1); assert.match(result.failures[0].message, /read failure/);
 const before = downloads; assert.equal(await (await read()).text(), 'data'); assert.equal(downloads, before + 1);
});

test('a new navigation reclaims prepared but unbound revisions after a later source revision appears', async () => {
 const f = fixture(); f.plan.assets[0].kind = 'script'; await f.request();
 await f.worker.handle({ clientId: 'two', request: new Request('https://st.test/scripts/extensions/demo/audio.m4a') });
 await manage(f.worker, 'remove', { target: { level: 'default' } });
 f.plan.assets[0].revision = 'prepared-v2'; await manage(f.worker, 'refresh', { target: { level: 'default' } });
 assert.equal((await manage(f.worker, 'list', { categoryId: 'static' })).items[0].revisionCount, 2);
 f.plan.assets[0].revision = 'navigation-v3';
 await f.worker.handle({ clientId: 'new', request: new Request('https://st.test/scripts/extensions/demo/audio.m4a') });
 for (const id of ['one', 'two']) await f.worker.message({ source: { id }, data: { type: 'tavern-sprint-assets-dispose' } });
 const listing = await manage(f.worker, 'list', { categoryId: 'static' }, 'new');
 assert.equal(listing.items[0].revisionCount, 1); assert.equal(listing.items[0].bytes, 10); assert.equal(listing.items[0].pinnedBytes, 10);
});

test('new revisions do not rescan unchanged deferred pins on every admission', async () => {
 const caches = storage(), assets = Array.from({ length: 64 }, (_, i) => ({ url: `/scripts/revision${i}.js`, kind: 'script', revision: 'v1', bytes: 1 }));
 let plan = { version: 1,consent, namespace: 'one', enabled: true, assets }, visits = 0;
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { return { url: 'https://st.test/' }; } }, fetchImpl: async input => String(input?.url || input).includes('/plan') ? Response.json(plan) : new Response('x') });
 const load = async id => { for (let offset = 0; offset < assets.length; offset += 4) await Promise.all(assets.slice(offset, offset + 4).map(item => worker.handle({ clientId: id, request: new Request('https://st.test' + item.url) }))); };
 await load('old'); plan = { ...plan, assets: assets.map(item => ({ ...item, revision: 'v2' })) };
 const keys = Object.keys;
 Object.keys = value => { const result = keys(value); if (result[0]?.includes('/__tavern_sprint_assets__/body?') && value[result[0]] === true) visits += result.length; return result; };
 try { await load('new'); } finally { Object.keys = keys; }
 assert.ok(visits <= assets.length, `ordinary admissions rescanned ${visits} deferred entries`);
 assert.equal((await manage(worker, 'summary', {}, 'new')).bytes, 128);
 await worker.message({ source: { id: 'old' }, data: { type: 'tavern-sprint-assets-dispose' } });
 assert.equal((await manage(worker, 'summary', {}, 'new')).bytes, 64);
});

test('final MessageChannel confirmation cannot reveal the old account paths while identity notifications are delayed', async t => {
 const { MessageChannel } = await import('node:worker_threads');
 const caches = storage(), source = '/scripts/extensions/third-party/alice-private-config/settings.js';
 let account = 'alice', refreshing = false, holdNotices = false, releaseRead, entered, releaseNotice;
 const started = new Promise(resolve => { entered = resolve; }), readWait = new Promise(resolve => { releaseRead = resolve; }), noticeWait = new Promise(resolve => { releaseNotice = resolve; });
 const worker = createAssetWorker({ origin: 'https://st.test', cacheStorage: caches, clients: { async get() { if (holdNotices) await noticeWait; return { url: 'https://st.test/', postMessage() {} }; } }, fetchImpl: async input => {
  const url = String(input?.url || input);
  if (url.includes('/plan')) return Response.json({ version: 1,consent, namespace: account, enabled: true, assets: [{ url: source, revision: 'r1', kind: 'script', bytes: 7 }] });
  if (url.includes('/logout')) { account = 'bob'; return new Response('logout'); }
  if (refreshing) { entered(); return readWait; } return new Response('private');
 } });
 await worker.handle({ clientId: 'one', request: new Request('https://st.test' + source) }); refreshing = true;
 const channel = new MessageChannel(); t.after(() => { releaseNotice(); channel.port1.close(); channel.port2.close(); });
 const reply = new Promise(resolve => channel.port1.once('message', resolve));
 const task = worker.message({ source: { id: 'one' }, ports: [channel.port2], data: { type: 'tavern-sprint-assets-manage', action: 'refresh', target: { level: 'default' } } }); await started;
 holdNotices = true; const cleanup = [];
 await worker.handle({ clientId: 'one', request: new Request('https://st.test/api/users/logout', { method: 'POST' }), waitUntil: job => cleanup.push(job) }); await Promise.all(cleanup);
 releaseRead(new Response('private')); await task; const result = await reply;
 assert.equal(result.ok, false); assert.match(result.error, /身份/); assert.equal('failures' in result, false); assert.doesNotMatch(JSON.stringify(result), /alice-private-config/);
});

test('a metadata burst cannot starve later scripts or styles and each class remains FIFO', async () => {
 let active=0,peak=0;const releases=[];
 const f=fixture({fetchAsset:()=>new Promise(resolve=>{
  peak=Math.max(peak,++active);releases.push(()=>{active--;resolve(new Response('0123456789'));});
 })});
 const asset=(name,kind)=>({url:`/scripts/${name}`,kind,revision:'v1',bytes:10});
 const initial=Array.from({length:4},(_,i)=>asset(`initial${i}.js`,'script'));
 const metadata=[...Array.from({length:6},(_,i)=>asset(`manifest${i}.json`,'data')),
  asset('view.html','document'),asset('audio.m4a','media'),asset('font.woff2','font'),asset('image.png','image')];
 const code=[asset('later.js','script'),asset('later.css','style')];
 f.plan.assets=[...initial,...metadata,...code];
 const read=item=>f.worker.handle({clientId:'one',request:new Request('https://st.test'+item.url)});
 const pendingReads=initial.map(read);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(releases.length,4);
 // Arrival order is explicit: non-code cache lookups can otherwise finish first.
 for(const item of [...metadata,...code]){pendingReads.push(read(item));await new Promise(resolve=>setImmediate(resolve));}
 const pending=Promise.all(pendingReads);
 let completed=false;pending.then(()=>completed=true);
 while(!completed){await new Promise(resolve=>setImmediate(resolve));releases.shift()?.();}
 const order=f.calls.filter(call=>call.url?.includes('/static-assets/read')).map(call=>new URL(call.url).searchParams.get('url'));
 assert.deepEqual(order,[...initial,metadata[0],code[0],metadata[1],code[1],...metadata.slice(2)].map(item=>item.url));
 assert.equal(peak,4);assert.ok((await pending).every(response=>response.status===200));
});

test('failed reads release fair-queue slots so all waiting resources can finish', async () => {
 let active=0,peak=0;const releases=[];
 const f=fixture({fetchAsset:()=>new Promise((resolve,reject)=>{
  peak=Math.max(peak,++active);releases.push(()=>{active--;reject(new Error('read offline'));});
 })});
 f.plan.assets=Array.from({length:10},(_,i)=>({url:`/scripts/resource${i}.js`,kind:i%2?'data':'script',revision:'v1',bytes:10}));
 const pending=Promise.all(f.plan.assets.map(item=>f.worker.handle({clientId:'one',request:new Request('https://st.test'+item.url)})));
 let completed=false;pending.then(()=>completed=true);
 while(!completed){await new Promise(resolve=>setImmediate(resolve));releases.shift()?.();}
 assert.equal(peak,4);assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,10);
 assert.ok((await pending).every(response=>response.status===503));
});

test('identity invalidation drains both queued classes without downloading old-account resources', async () => {
 let hold=true;const releases=[];
 const f=fixture({fetchAsset:()=>hold?new Promise(resolve=>releases.push(()=>resolve(new Response('0123456789')))):new Response('0123456789')});
 f.plan.assets=Array.from({length:12},(_,i)=>({url:`/scripts/resource${i}.js`,kind:i%2?'data':'script',revision:'v1',bytes:10}));
 const read=item=>f.worker.handle({clientId:'one',request:new Request('https://st.test'+item.url)});
 const pending=Promise.all(f.plan.assets.map(read));
 await new Promise(resolve=>setImmediate(resolve));assert.equal(releases.length,4);
 await f.worker.invalidate({purge:true,clientId:'one'});
 for(const release of releases)release();
 assert.ok((await pending).every(response=>response.status===503));
 assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,4);
 hold=false;f.plan.namespace='user-b';
 assert.ok((await Promise.all(f.plan.assets.slice(0,4).map(read))).every(response=>response.status===200));
 assert.equal(f.calls.filter(call=>call.url?.includes('/static-assets/read')).length,8);
});

test('external provenance uses observed sources, survives restart, and never infers ownership from a cache tier', async () => {
 const f=characterFixture(); await f.read();
 let page=await manage(f.worker,'list',{categoryId:'external'});
 assert.equal(page.items[0].sourceKind,'unknown');
 const report=async(worker,sources)=>{let result;await worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-sources',entries:[{url:f.url,sources}]},ports:[{postMessage:value=>{result=value;}}]});return result;};
 const alice={kind:'character',id:'alice.png',label:'Alice'};
 assert.equal((await report(f.worker,[alice])).ok,true);
 const restarted=createAssetWorker(f.options);
 page=await manage(restarted,'list',{categoryId:'external',sourceKind:'character'});
 assert.equal(page.total,1);assert.deepEqual(page.items[0].sources,[alice]);
 await report(restarted,[{kind:'page',id:'page',label:''}]);
 assert.equal((await manage(restarted,'list',{categoryId:'external',sourceKind:'character'})).total,0);
 page=await manage(restarted,'list',{categoryId:'external',sourceKind:'shared'});
 assert.equal(page.total,1);assert.equal(page.items[0].sources.length,2);
 await manage(restarted,'refresh',{target:{level:'category',id:'external'}});
 assert.equal((await manage(restarted,'list',{categoryId:'external'})).items[0].sourceKind,'shared');
 await manage(restarted,'remove',{target:{level:'category',id:'external'}});
 const cache=await f.caches.open('tavern-sprint-assets-v1-character');
 assert.equal((await cache.keys()).some(key=>key.url.includes('/provenance?')),false);
});
test('source reports arriving before a body are attached only to admitted caches and cleared on identity change',async()=>{
 const f=characterFixture();
 const report=async()=>{let result;await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-sources',entries:[{url:f.url,sources:[{kind:'character',id:'a.png',label:'A'}]}]},ports:[{postMessage:value=>{result=value;}}]});return result;};
 await report();
 const cache=await f.caches.open('tavern-sprint-assets-v1-character');assert.equal((await cache.keys()).some(key=>key.url.includes('/provenance?')),false);
 await f.read();assert.equal((await manage(f.worker,'list',{categoryId:'external'})).items[0].sourceKind,'character');
 await f.worker.invalidate({purge:true});f.plan.namespace='new-account';
 await f.read({id:'new-client'});assert.equal((await manage(f.worker,'list',{categoryId:'external'},'new-client')).items[0].sourceKind,'unknown');
});

test('unattributable signed URL does not poison a batch of valid observed resources',async()=>{
 const f=characterFixture();await f.read();let result;
 await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-sources',entries:[{url:f.url+'?token=secret',sources:[{kind:'page',id:'page',label:''}]},{url:f.url,sources:[{kind:'page',id:'page',label:''}]}]},ports:[{postMessage:value=>{result=value;}}]});
 assert.equal(result.ok,true);assert.equal((await manage(f.worker,'list',{categoryId:'external'})).items[0].sourceKind,'page');
});

test('source filtering precedes pagination and rejects cursors from another source view',async()=>{
 const f=characterFixture();
 for(const name of ['a','b','c']){
  const tasks=[],request=new Request(`https://cdn.test/${name}.js`);Object.defineProperty(request,'destination',{value:'script'});
  await (await f.worker.handle({clientId:'one',request,waitUntil:job=>tasks.push(job)})).text();await Promise.all(tasks);
 }
 let reply;await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-sources',entries:['a','b'].map(name=>({url:`https://cdn.test/${name}.js`,sources:[{kind:'character',id:'a.png',label:'A'}]}))},ports:[{postMessage:value=>{reply=value}}]});assert.equal(reply.ok,true);
 const first=await manage(f.worker,'list',{categoryId:'external',sourceKind:'character',limit:1});
 assert.equal(first.total,2);assert.equal(first.items.length,1);assert.ok(first.nextCursor);
 const second=await manage(f.worker,'list',{categoryId:'external',sourceKind:'character',limit:1,cursor:first.nextCursor});assert.equal(second.total,2);assert.notEqual(second.items[0].id,first.items[0].id);
 assert.match((await manage(f.worker,'list',{categoryId:'external',sourceKind:'unknown',cursor:first.nextCursor})).error,/inventory-changed/);
 assert.equal((await manage(f.worker,'list',{categoryId:'external',sourceKind:'unknown'})).total,1);
});

test('provenance bodies are read only by management, never on a warm resource startup read',async()=>{
 const f=characterFixture();await f.read();
 await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-sources',entries:[{url:f.url,sources:[{kind:'page',id:'page',label:''}]}]},ports:[{postMessage(){}}]});
 const cache=await f.caches.open('tavern-sprint-assets-v1-character'),match=cache.match;let metadataReads=0;
 cache.match=async key=>{if(String(key?.url||key).includes('/provenance?'))metadataReads++;return match(key)};
 const restarted=createAssetWorker(f.options);await f.read({runtime:restarted});assert.equal(metadataReads,0);
 assert.equal((await manage(restarted,'list',{categoryId:'external'})).items[0].sourceKind,'page');assert.equal(metadataReads,1);
});

// Native opaque filtering is exercised in Chrome separately; Node supplies only
// the metadata that CacheStorage must round-trip without reading the body.
function opaqueResponse(marker = 'image') {
 const response = new Response(null);
 Object.defineProperties(response, { type:{value:'opaque'}, status:{value:0}, ok:{value:false}, url:{value:''}, marker:{value:marker} });
 response.clone = () => opaqueResponse(marker);
 return response;
}
function compatibilityFixture({kind='image', mode='no-cors', credentials='include', path='/card/image.png', response=opaqueResponse()}={}) {
 const f=characterFixture({path}), tasks=[];let result=response,error,requests=0,configured=false;
 f.options.fetchImpl=async input=>{if(String(input.url||input).includes('/static-assets/plan'))return Response.json(f.plan);requests++;if(error)throw error;return result.clone();};
 const worker=createAssetWorker(f.options);
 async function read(options={}) {if(!configured){configured=true;await manage(worker,'setPolicy',{target:{level:'category',id:'external'},patch:{externalStrategy:'network-first'}});}const request=new Request(f.url,{mode,credentials,...options});Object.defineProperty(request,'destination',{value:kind});return worker.handle({clientId:'one',request,waitUntil:p=>tasks.push(p)});}
 return {...f,worker,read,settle:()=>Promise.all(tasks.splice(0)),setError:value=>{error=value;},setResponse:value=>{result=value;},requests:()=>requests};
}
test('ordinary opaque image, classic script and stylesheet retain native responses and use network-first fallback',async()=>{
 for(const kind of ['image','script','style']) {
  const f=compatibilityFixture({kind});
  assert.equal((await f.read()).type,'opaque');await f.settle();
  const listing=await manage(f.worker,'list',{categoryId:'external'});
  assert.equal(listing.total,1,kind);assert.equal(listing.items[0].bytes,null);assert.equal(listing.items[0].unknownSizeEntries,1);
  f.setResponse(opaqueResponse('new'));assert.equal((await f.read()).marker,'new');await f.settle();
  f.setError(new TypeError('network down'));assert.equal((await f.read()).marker,'new');
  assert.equal(f.requests(),3);assert.equal(f.worker.metrics.hits,1);
  assert.equal(listing.items[0].capabilities.refresh.allowed,false);
  assert.equal((await manage(f.worker,'remove',{target:{level:'category',id:'external'}})).removedEntries,1);
  await assert.rejects(f.read(),/network down/);
 }
});
test('opaque cache never bypasses original request mode, referrer, explicit reload, abort, TTL or disabled feature',async()=>{
 const f=compatibilityFixture();await f.read();await f.settle();f.setError(new TypeError('network down'));
 for(const options of [{cache:'reload'},{cache:'no-store'},{cache:'no-cache'},{mode:'cors',credentials:'omit'},{referrer:'https://st.test/another'}])await assert.rejects(f.read(options),/network down/);
 // Revalidation failure has not removed the usable fallback for native reads.
 assert.equal((await f.read()).type,'opaque');
 f.setError(new DOMException('cancelled','AbortError'));await assert.rejects(f.read(),/cancelled/);
 f.setError(new TypeError('network down'));f.advance(86400001);await assert.rejects(f.read(),/network down/);
 const disabled=compatibilityFixture();disabled.plan.characterResources=false;await disabled.read();await disabled.settle();assert.equal((await manage(disabled.worker,'list',{categoryId:'external'})).total,0);
});
test('readable fetched HTML without exposed freshness remains network-first and preserves HTTP errors',async()=>{
 const url='https://cdn.test/card/page.html';
 const f=compatibilityFixture({kind:'',mode:'cors',credentials:'same-origin',path:'/card/page.html',response:corsResponse(url,'<h1>card</h1>',{'content-type':'text/html','access-control-expose-headers':''})});
 assert.equal(await (await f.read()).text(),'<h1>card</h1>');await f.settle();assert.equal((await manage(f.worker,'list',{categoryId:'external'})).total,1);
 f.setError(new TypeError('offline'));assert.equal(await (await f.read()).text(),'<h1>card</h1>');
 f.setError(null);f.setResponse(new Response('not found',{status:404}));assert.equal((await f.read()).status,404);await f.settle();
 f.setError(new TypeError('offline'));await assert.rejects(f.read(),/offline/);
});
test('opaque storage has a separate small entry limit without fabricating payload size',async()=>{
 const f=compatibilityFixture();const worker=f.worker;
 for(let i=0;i<18;i++){const tasks=[],request=new Request(`https://cdn.test/${i}.png`,{mode:'no-cors',credentials:'include'});Object.defineProperty(request,'destination',{value:'image'});await worker.handle({clientId:'one',request,waitUntil:p=>tasks.push(p)});await Promise.all(tasks);}
 const summary=await manage(worker,'summary');assert.equal(summary.entries,16);assert.equal(summary.bytes,null);assert.equal(summary.knownBytes,0);assert.equal(summary.unknownSizeEntries,16);
});
test('compatibility cache defaults to cached reads and one low-priority update after the interval',async()=>{
 const f=compatibilityFixture();await f.read();await f.settle();
 await manage(f.worker,'setPolicy',{target:{level:'category',id:'external'},patch:{externalStrategy:null,externalRefreshMs:60000}});
 const original=f.options.fetchImpl, requests=[], messages=[];
 f.options.clients.get=async id=>({id,url:'https://st.test/',type:'window',postMessage:value=>messages.push(value)});
 // Restart tests persisted records, policy and response metadata together.
 f.options.fetchImpl=async(input,options)=>{requests.push({url:input.url||input,options});return original(input,options);};
 const restarted=createAssetWorker(f.options),tasks=[];
 async function read(){const request=new Request(f.url,{mode:'no-cors',credentials:'include'});Object.defineProperty(request,'destination',{value:'image'});return restarted.handle({clientId:'one',request,waitUntil:p=>tasks.push(p)});}
 assert.equal((await read()).marker,'image');assert.equal(f.requests(),1);
 f.setResponse(opaqueResponse('changed'));f.advance(60001);
 assert.equal((await read()).marker,'image');await Promise.all(tasks.splice(0));
 assert.equal((await read()).marker,'changed');assert.equal(f.requests(),2);
 assert.equal(requests.find(row=>row.url===f.url).options.priority,'low');
 assert.equal(messages.at(-1).changes[0].changeKind,'unverifiable');
});
test('readable compatibility checks compare content, notify only changed bytes and replace without changing response URL',async()=>{
 const f=compatibilityFixture({kind:'',mode:'cors',credentials:'same-origin',path:'/card/page.html',response:corsResponse('https://cdn.test/card/page.html','old',{'content-type':'text/html','access-control-expose-headers':''})});
 const messages=[];f.options.clients.get=async id=>({id,url:'about:srcdoc',type:'window',postMessage:value=>messages.push(value)});
 await f.read();await f.settle();
 await manage(f.worker,'setPolicy',{target:{level:'category',id:'external'},patch:{externalStrategy:'stale-while-revalidate',externalRefreshMs:60000}});
 f.advance(60001);await f.read();await f.settle();assert.equal(messages.length,0);
 f.advance(60001);f.setResponse(corsResponse(f.url,'a longer new body',{'content-type':'text/html','access-control-expose-headers':''}));
 assert.equal(await (await f.read()).text(),'old');await f.settle();
 assert.equal(messages.at(-1).changes[0].changeKind,'changed');assert.equal(messages.at(-1).changes[0].requiresReload,true);
 assert.deepEqual(messages.map(message=>message.changes[0].phase),['updating','updated']);
 assert.equal(messages[0].changes[0].prepared,false);assert.equal(messages[0].changes[0].requiresReload,false);
 const next=await f.read();assert.equal(next.url,f.url);assert.equal(await next.text(),'a longer new body');
});
test('observed external refresh updates active requests by interval but deletion fences pending writes',async()=>{
 const f=compatibilityFixture();await f.read();await f.settle();f.advance(600001);f.setResponse(opaqueResponse('refresh'));
 let reply;await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-external-refresh'},ports:[{postMessage:value=>reply=value}]});assert.equal(reply.ok,true);assert.equal(f.requests(),2);
 f.setError(new TypeError('offline'));assert.equal((await f.read()).marker,'refresh');
 f.setError(null);f.advance(600001);
 let release,started;const ready=new Promise(r=>started=r),original=f.options.fetchImpl;
 f.options.fetchImpl=async(input,options)=>{if(String(input.url||input).includes('/plan'))return original(input,options);started();await new Promise(r=>release=r);return opaqueResponse('late');};
 // Existing runtime closes over f.options.fetchImpl from construction. New one
 // must observe a request before it can schedule original-request refreshes.
 const next=createAssetWorker(f.options),tasks=[];
 const request=new Request(f.url,{mode:'no-cors',credentials:'include'});Object.defineProperty(request,'destination',{value:'image'});
 const pending=next.handle({clientId:'one',request,waitUntil:p=>tasks.push(p)});await ready;
 await manage(next,'remove',{target:{level:'category',id:'external'}});release();await pending;await Promise.all(tasks);
 assert.equal((await manage(next,'list',{categoryId:'external'})).total,0);
});
test('failed background checks still respect their interval independently of retention',async()=>{
 const f=compatibilityFixture();await f.read();await f.settle();await manage(f.worker,'setPolicy',{target:{level:'category',id:'external'},patch:{externalStrategy:'stale-while-revalidate'}});
 f.advance(600001);f.setError(new TypeError('offline'));
 for(let i=0;i<3;i++){await f.read();await f.settle();}
 assert.equal(f.requests(),2);
 f.advance(600001);await f.read();await f.settle();assert.equal(f.requests(),3);
});
test('disposing the request owner prevents a late background response from replacing cache',async()=>{
 const f=compatibilityFixture();await f.read();await f.settle();await manage(f.worker,'setPolicy',{target:{level:'category',id:'external'},patch:{externalStrategy:'stale-while-revalidate'}});f.advance(600001);
 let started,release;const ready=new Promise(r=>started=r),original=f.options.fetchImpl;
 f.options.fetchImpl=async(input,options)=>{if(String(input.url||input).includes('/plan'))return original(input,options);started();await new Promise(r=>release=r);return opaqueResponse('late');};
 const worker=createAssetWorker(f.options),tasks=[];const request=new Request(f.url,{mode:'no-cors',credentials:'include'});Object.defineProperty(request,'destination',{value:'image'});
 await worker.handle({clientId:'one',request,waitUntil:p=>tasks.push(p)});await ready;
 await worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-dispose'},ports:[{postMessage(){}}]});release();await Promise.all(tasks);
 f.setError(new TypeError('offline'));assert.equal((await f.read()).marker,'image');
});

test('unaccepted consent does not reuse a persisted worker binding',async()=>{
 const f=fixture();await f.request();f.plan.consent={version:'2026-12-05',accepted:false,deploymentAccepted:true,scope:'user-a'};
 const restarted=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async input=>String(input?.url||input).includes('/plan')?Response.json(f.plan):new Response('native')});
 const response=await restarted.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')});
 assert.equal(await response.text(),'native');assert.ok((await f.caches.keys()).some(name=>name.includes('user-a')));
});
test('consent suspension prevents rebinding without purging asset data',async()=>{
 const f=fixture();await f.request();let result;
 await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-consent-suspend'},ports:[{postMessage:value=>result=value}]});
 assert.equal(result.consentVersion,'2026-12-05');assert.equal(await (await f.request()).text(),'native');assert.ok((await f.caches.keys()).some(name=>name.includes('user-a')));
});
test('suspended page remains native after worker restart even after account accepts',async()=>{
 const f=fixture();await f.request();await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-consent-suspend'},ports:[{postMessage(){}}]});
 const restarted=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:{async get(){return {url:'https://st.test/'};}},fetchImpl:async input=>String(input?.url||input).includes('/plan')?Response.json(f.plan):new Response('native')});
 assert.equal(await (await restarted.handle({clientId:'one',request:new Request('https://st.test/scripts/extensions/demo/audio.m4a')})).text(),'native');
});

async function corePreparationFixture({clientGet,planRead,readResource}={}){
 const f=fixture(),calls=[];
 f.plan.assets=[{url:'/scripts/a.js',revision:'v1',bytes:3,kind:'script'}];
 const worker=createAssetWorker({origin:'https://st.test',cacheStorage:f.caches,clients:{get:clientGet||async function(){return {url:'https://st.test/'};}},fetchImpl:async(input,options)=>{
  const url=String(input?.url||input);calls.push({url,options});
  if(url.endsWith('/static-assets/plan'))return planRead?planRead(f.plan):Response.json(f.plan);
  if(url.includes('/static-assets/read?'))return readResource?readResource(url):new Response('abc');
  throw Error('Preparation must retain authenticated versioned reads');
 }});
 async function prepare(urls=['/scripts/a.js']){let result;await worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-prepare',urls},ports:[{postMessage:value=>result=value}]});return result;}
 const bodyKeys=async()=>(await(await f.caches.open('tavern-sprint-assets-v1-user-a')).keys()).filter(key=>new URL(key.url).pathname.endsWith('/body'));
 return {...f,worker,calls,prepare,bodyKeys};
}
test('core preparation fills a native-first cache miss once and reuses the fixed version thereafter',async()=>{
 const f=await corePreparationFixture();assert.equal((await f.prepare()).ok,true);assert.equal((await f.bodyKeys()).length,1);
 assert.equal((await f.prepare()).ok,true);
 const reads=f.calls.filter(call=>call.url.includes('/static-assets/read?'));assert.equal(reads.length,1);
 assert.equal(new URL(reads[0].url).searchParams.get('revision'),'v1');assert.equal(reads[0].options.credentials,'same-origin');
});
test('disposing preparation before client validation or binding finishes prevents later background reads',async()=>{
 for(const phase of ['client','binding']){
  let release,enter;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});let first=true;
  const f=await corePreparationFixture({clientGet:async()=>{if(phase==='client'&&first){first=false;enter();await gate;}return {url:'https://st.test/'};},planRead:async plan=>{if(phase==='binding'){enter();await gate;}return Response.json(plan);}});
  const pending=f.prepare();await entered;
  await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-dispose'},ports:[{postMessage(){}}]});release();await pending;
  assert.equal(f.calls.some(call=>call.url.includes('/static-assets/read?')),false);assert.equal((await f.bodyKeys()).length,0);
 }
});
test('disposal or consent suspension during preparation pins wait prevents the body commit',async()=>{
 for(const stop of ['tavern-sprint-assets-dispose','tavern-sprint-consent-suspend']){
  let release,enter,armed=false;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const f=await corePreparationFixture({readResource:()=>{armed=true;return new Response('abc');},clientGet:async()=>{if(armed){armed=false;enter();await gate;}return {url:'https://st.test/'};}});
  const cache=await f.caches.open('tavern-sprint-assets-v1-user-a');
  for(let index=0;index<8;index++)await cache.put(`https://st.test/__tavern_sprint_assets__/body?source=%2Fscripts%2Fold${index}.js&revision=old&bytes=33554432`,new Response('old'));
  const pending=f.prepare();await entered;const stopping=f.worker.message({source:{id:'one'},data:{type:stop},ports:[{postMessage(){}}]});
  await new Promise(resolve=>setImmediate(resolve));release();await pending;await stopping;
  assert.equal((await f.bodyKeys()).some(key=>new URL(key.url).searchParams.get('source')==='/scripts/a.js'),false);
 }
});

test('a later core preparation does not cancel an existing optional-resource preparation',async()=>{
 let release,enter;const entered=new Promise(resolve=>{enter=resolve;});
 const f=await corePreparationFixture({readResource:url=>{if(new URL(url).searchParams.get('url')==='/scripts/a.js'){enter();return new Promise(resolve=>{release=()=>resolve(new Response('abc'));});}return new Response('abc');}});
 f.plan.assets.push({url:'/scripts/b.js',revision:'v1',bytes:3,kind:'script'});
 const first=f.prepare();await entered;await f.prepare(['/scripts/b.js']);release();await first;
 assert.equal((await f.bodyKeys()).length,2);
});

async function queuedPreparationFixture(){
 const pending=[],entered=[];
 const f=await corePreparationFixture({readResource:url=>{
  const source=new URL(url).searchParams.get('url');entered.push(source);
  if(source.startsWith('/scripts/block'))return new Promise(resolve=>pending.push(()=>resolve(new Response('abc'))));
  return new Response('abc');
 }});
 f.plan.assets.push(...Array.from({length:4},(_,index)=>({url:`/scripts/block${index}.js`,revision:'v1',bytes:3,kind:'script'})));
 const foreground=(url,id='foreground')=>f.worker.handle({clientId:id,request:new Request('https://st.test'+url)});
 const blockers=Array.from({length:4},(_,index)=>foreground(`/scripts/block${index}.js`));
 while(pending.length<4)await new Promise(resolve=>setImmediate(resolve));
 return {...f,entered,foreground,release:async()=>{for(const resolve of pending)resolve();await Promise.all(blockers);}};
}
test('cancelled preparation does not start a new versioned request when a full read queue releases',async()=>{
 for(const type of ['tavern-sprint-assets-dispose','tavern-sprint-consent-suspend']){
  const f=await queuedPreparationFixture(),prepared=f.prepare();
  await new Promise(resolve=>setImmediate(resolve));
  await f.worker.message({source:{id:'one'},data:{type},ports:[{postMessage(){}}]});
  await f.release();await prepared;
  assert.equal(f.entered.includes('/scripts/a.js'),false);
 }
});
test('background preparation skips network-only paths including a policy changed while queued',async()=>{
 for(const when of ['binding','before','queued']){
  const f=when==='queued'?await queuedPreparationFixture():await corePreparationFixture();
  if(when==='binding')await(await f.caches.open('tavern-sprint-assets-v1-clients')).put('https://st.test/__tavern_sprint_assets__/client/one',Response.json({...f.plan,networkOnly:['/scripts/a.js']}));
  const setPolicy=()=>manage(f.worker,'setPolicy',{target:{level:'item',id:JSON.stringify(['asset','/scripts/a.js'])},patch:{behavior:'network-only'}});
  if(when==='before')assert.equal((await setPolicy()).ok,true);
  const prepared=f.prepare();
  if(when==='queued'){await new Promise(resolve=>setImmediate(resolve));assert.equal((await setPolicy()).ok,true);await f.release();}
  await prepared;
  assert.equal(f.calls.some(call=>call.url.includes('/static-assets/read?')&&new URL(call.url).searchParams.get('url')==='/scripts/a.js'),false,when);
 }
});
test('cancelling one queued preparation preserves a foreground reader sharing the same version',async()=>{
 const f=await queuedPreparationFixture(),prepared=f.prepare();await new Promise(resolve=>setImmediate(resolve));
 const foreground=f.foreground('/scripts/a.js','another-page');await new Promise(resolve=>setImmediate(resolve));
 await f.worker.message({source:{id:'one'},data:{type:'tavern-sprint-assets-dispose'},ports:[{postMessage(){}}]});
 await f.release();await prepared;
 assert.equal(await(await foreground).text(),'abc');
 assert.equal(f.entered.filter(source=>source==='/scripts/a.js').length,1);
 assert.equal((await f.bodyKeys()).some(key=>new URL(key.url).searchParams.get('source')==='/scripts/a.js'),true);
});
