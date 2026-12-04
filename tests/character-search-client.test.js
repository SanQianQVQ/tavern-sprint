import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../frontend/character-search.js').catch(()=>({}));
const cards=()=>[{avatar:'a.png',name:'A',shallow:true},{avatar:'b.png',name:'B',shallow:true}];
function filter(query){return {query,fuzzySearchCaches:{characters:{resultMap:new Map()}},getFilterData(){return this.query;}};}
const response=(query,items)=>Response.json({generation:'g',query,items});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('async preparation supplies native synchronous filters with current-index summary results and current UI tag names',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const characters=cards(),f=filter('hidden'),calls=[],tags={'a.png':['new unsaved tag'],'b.png':[]};
 const bridge=api.createCharacterSearch({getTagsList:id=>tags[id].map(name=>({name})),fetchImpl:async(url,init)=>{calls.push({url,init});return response('hidden',[{id:'b.png',score:0.2},{id:'a.png',score:0.2}]);}});
 f.query='';await bridge.prepare(f,characters,true,{});f.query='hidden';
 assert.throws(()=>bridge.results('hidden',characters,f.fuzzySearchCaches),/尚未完成/);
 assert.equal(await bridge.prepare(f,characters,true,{'X-CSRF-Token':'test'}),true);characters.reverse();
 assert.deepEqual(bridge.results('hidden',characters,f.fuzzySearchCaches),[{item:characters[0],refIndex:0,score:0.2},{item:characters[1],refIndex:1,score:0.2}]);
 assert.equal(calls[0].url,'/api/plugins/tavern-sprint/catalog/characters/search');assert.deepEqual(JSON.parse(calls[0].init.body),{query:'hidden',tags:[{id:'a.png',names:['new unsaved tag']},{id:'b.png',names:[]}]});
 assert.equal(calls[0].init.headers['X-CSRF-Token'],'test');assert.equal(characters[0].shallow,true);
 assert.equal(bridge.isCurrent(f,characters,true),true);tags['a.png']=['changed tag'];assert.equal(bridge.isCurrent(f,characters,true),false);
});
test('new input aborts old searches and late network results never replace the current query',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const characters=cards(),f=filter('old'),calls=[],pending=[];
 const bridge=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:(url,init)=>{calls.push({url,init});return new Promise(resolve=>pending.push(resolve));}});
 const old=bridge.prepare(f,characters,true,{});await tick();f.query='new';const current=bridge.prepare(f,characters,true,{});await tick();
 assert.equal(calls[0].init.signal.aborted,true);pending[1](response('new',[{id:'b.png',score:0.1}]));assert.equal(await current,true);
 pending[0](response('old',[{id:'a.png',score:0.1}]));assert.equal(await old,false);
 assert.equal(bridge.results('new',characters,f.fuzzySearchCaches)[0].item.avatar,'b.png');
});
test('same pending query is shared per filter, while other filter displays prepare independently',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const characters=cards(),f=filter('same'),other=filter('same');let calls=0;const pending=[];
 const bridge=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:()=>{calls++;return new Promise(resolve=>pending.push(resolve));}});
 const a=bridge.prepare(f,characters,true,{}),b=bridge.prepare(f,characters,true,{}),c=bridge.prepare(other,characters,true,{});await tick();assert.equal(calls,2);
 for(const resolve of pending)resolve(response('same',[]));assert.deepEqual(await Promise.all([a,b,c]),[true,true,true]);
});
test('202 index progress is awaited, errors are not replaced with empty native fuzzy results',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const characters=cards(),f=filter('hidden');
 const replies=[Response.json({state:'building'},{status:202}),Response.json({state:'ready'}),response('hidden',[{id:'a.png',score:0.1}])],calls=[];
 const bridge=api.createCharacterSearch({getTagsList:()=>[],wait:async()=>{},fetchImpl:async url=>{calls.push(url);return replies.shift();}});
 assert.equal(await bridge.prepare(f,characters,true,{}),true);assert.deepEqual(calls.map(url=>url.split('/').at(-1)),['search','status','search']);
 for(const status of [401,403,404,429,500,503]){
  const bad=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:async()=>new Response('',{status})});
  await assert.rejects(bad.prepare(f,characters,true,{}),error=>error.status===status);assert.equal(bad.isCurrent(f,characters,true),false);
  assert.throws(()=>bad.results('hidden',characters,f.fuzzySearchCaches),/尚未完成/);
 }
});
test('clearing input, disabling fuzzy, or disposing cancels pending work and native callers retain native behavior',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const characters=cards(),f=filter('x');let signal;
 const bridge=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:async(_url,init)=>{signal=init.signal;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}});
 const pending=bridge.prepare(f,characters,true,{});await tick();f.query='';assert.equal(await bridge.prepare(f,characters,true,{}),true);assert.equal(await pending,false);assert.equal(signal.aborted,true);
 assert.equal(bridge.results('external',characters,null),null);assert.equal(bridge.results('external',characters,{characters:{resultMap:new Map()}}),null);f.query='x';assert.equal(await bridge.prepare(f,characters,false,{}),true);
 const again=bridge.prepare(f,characters,true,{});await tick();bridge.dispose();assert.equal(await again,false);
});
test('invalid server identities, score values and query echoes are rejected before synchronous results can be read',async()=>{
 assert.equal(typeof api.createCharacterSearch,'function');const f=filter('query');
 for(const payload of [{generation:'g',query:'other',items:[]},{generation:'g',query:'query',items:[{id:'unknown.png',score:0.1}]},{generation:'g',query:'query',items:[{id:'a.png',score:'0.1'}]}]){
  const bridge=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:async()=>Response.json(payload)});
  await assert.rejects(bridge.prepare(f,cards(),true,{}),/角色搜索/);
 }
});

test('ready redraws verify the current generation without repeating full-card work, including another native filter',async()=>{
 const {createCharacterSearchAdapter,createCharacterSearchCoordinator}=await import('../server/character-search.js');const {default:Fuse}=await import('fuse.js');
 let generation='g1',reads=0,fences=0;
 const catalog={directories:{},searchSnapshot:async()=>{fences++;return {status:200,body:{generation,items:[{id:'a.png',revision:generation},{id:'b.png',revision:generation}]}};},assertRevision:async()=>{},assertGeneration:async value=>assert.equal(value,generation)};
 const coordinator=createCharacterSearchCoordinator(),server=createCharacterSearchAdapter(Fuse,async id=>{reads++;return {avatar:id,name:id,data:{name:id,description:'hidden'}};},{coordinator});
 const bridge=api.createCharacterSearch({getTagsList:()=>[],fetchImpl:async(_url,init)=>{const result=await server.search(catalog,JSON.parse(init.body),{signal:init.signal});return Response.json(result.body,{status:result.status});}});
 const characters=cards(),one=filter('hidden'),two=filter('hidden');
 assert.equal(await bridge.prepare(one,characters,true,{}),true);assert.equal(reads,2);
 assert.equal(await bridge.prepare(one,characters,true,{}),true);assert.equal(reads,2);assert.equal(fences,2);
 assert.equal(await bridge.prepare(two,characters,true,{}),true);assert.equal(reads,2);assert.equal(fences,3);
 generation='g2';assert.equal(await bridge.prepare(one,characters,true,{}),true);assert.equal(reads,4);assert.equal(fences,4);
 bridge.dispose();await coordinator.dispose();
});

test('localized search failures retain HTTP status and use a localized escaped toast',async()=>{
 const {createI18n}=await import('../frontend/i18n.js');const fs=await import('node:fs/promises');
 const toasts=[],globals={toastr:{error:(...args)=>toasts.push(args)}};
 const localization=createI18n({globals,loadLocale:async code=>JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url),'utf8'))});
 await localization.setLanguage('en');
 const bridge=api.createCharacterSearch({globals,translate:localization.t,getTagsList:()=>[],fetchImpl:async()=>new Response('',{status:500})});
 await assert.rejects(bridge.prepare(filter('secret query'),cards(),true,{}),error=>{
  assert.equal(error.status,500);assert.match(error.message,/500/);assert.doesNotMatch(error.message,/[\u3400-\u9fff]/u);return true;
 });
 assert.doesNotMatch(toasts[0][1],/[\u3400-\u9fff]/u);assert.deepEqual(toasts[0][2],{escapeHtml:true});
});
