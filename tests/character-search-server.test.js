import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import Fuse from 'fuse.js';
const api=await import('../server/character-search.js').catch(()=>({}));
const source=JSON.parse(await fs.readFile(new URL('./fixtures/character-native.json',import.meta.url),'utf8'))['public/scripts/power-user.js'];
const tags={'A.png':['测试','harbor'],'C.png':['magic']};
const cards=[
 {avatar:'A.png',name:'Alice',data:{name:'Alice',description:'hiddenneedle at the distant harbor',creator_notes:'赤色观测站',tags:['wizard'],alternate_greetings:['Hello at the bridge','Welcome to the garden']}},
 {avatar:'B.png',name:'Bob',data:{name:'Bob',description:'hiddenneedle hiddenneedle',scenario:'Northern observatory',personality:'patient archivist',creator:'Aster'}},
 {avatar:'C.png',name:'Alison',data:{name:'Alison',description:'garden bridge',mes_example:'The harbor records',first_mes:'Hello',tags:['archivist','quiet']}},
 {avatar:'D.png',name:'Alicia',data:{name:'Alicia',description:'x '.repeat(10000)+'hiddenneedle',creator_notes:'archive',tags:[]}},
];
function harness({readCharacter}={}){
 const checked=[];let active=0,max=0,reads=0;
 const catalog={directories:{characters:'isolated'},searchSnapshot:async()=>({status:200,body:{generation:'g1',items:cards.map(card=>({id:card.avatar,revision:`r-${card.avatar}`}))}}),
 assertRevision:async(id,revision)=>checked.push([id,revision]),assertGeneration:async generation=>assert.equal(generation,'g1')};
 const reader=async(id,dirs,options)=>{active++;max=Math.max(max,active);reads++;try{assert.equal(dirs,catalog.directories);assert.deepEqual(options,{shallow:false,throwOnReadError:true});await new Promise(resolve=>setImmediate(resolve));return readCharacter?await readCharacter(id):cards.find(card=>card.avatar===id);}finally{active--;}};
 return {catalog,reader,checked,metrics:()=>({max,reads}),input:query=>({query,tags:cards.map(card=>({id:card.avatar,names:tags[card.avatar]||[]}))})};
}
const queries=['hiddenneedle','Alce','harbor','测试','赤色','archivist','^Ali','!Bob',"'garden",'harbor | observatory','"hiddenneedle"','bridge garden','magic'];
test('per-card server search matches actual native Fuse keys, scores and ordering for 13 query forms without returning bodies',async()=>{
 assert.equal(typeof api.createCharacterSearchAdapter,'function');const h=harness(),adapter=api.createCharacterSearchAdapter(Fuse,h.reader);
 const native=new Function('Fuse','characters','getTagsList','fuzzySearchCategories',source.replaceAll('export ','')+'\nreturn fuzzySearchCharacters;')(Fuse,cards,c=>(tags[c]||[]).map(name=>({name})),{characters:'characters'});
 for(const query of queries){const result=await adapter.search(h.catalog,h.input(query));assert.equal(result.status,200);assert.equal(result.body.query,query);
  assert.deepEqual(result.body.items,native(query).map(({item,score})=>({id:item.avatar,score})));
 }
 assert.equal(h.metrics().max,1);assert.equal(h.metrics().reads,cards.length*queries.length);assert.equal(h.checked.length,cards.length*queries.length*2);
});
test('search waits for a ready snapshot and detects incomplete browser directories or modified revisions',async()=>{
 assert.equal(typeof api.createCharacterSearchAdapter,'function');const h=harness(),adapter=api.createCharacterSearchAdapter(Fuse,h.reader);
 h.catalog.searchSnapshot=async()=>({status:202,body:{state:'building',progress:{done:1,total:4}}});
 assert.equal((await adapter.search(h.catalog,h.input('x'))).status,202);assert.equal(h.metrics().reads,0);
 const other=harness();const changed=api.createCharacterSearchAdapter(Fuse,other.reader);
 await assert.rejects(changed.search(other.catalog,{query:'x',tags:[]}),error=>error.code==='CATALOG_CHANGED');
 other.catalog.assertRevision=async()=>{throw Object.assign(Error('changed'),{status:409,code:'CHARACTER_CHANGED'});};
 await assert.rejects(changed.search(other.catalog,other.input('x')),error=>error.code==='CHARACTER_CHANGED');assert.equal(other.metrics().reads,0);
});
test('cancellation, reader EIO and final generation drift never produce partial successful matches',async()=>{
 assert.equal(typeof api.createCharacterSearchAdapter,'function');const controller=new AbortController();
 const h=harness({readCharacter:async id=>{controller.abort();return cards.find(card=>card.avatar===id);}}),adapter=api.createCharacterSearchAdapter(Fuse,h.reader);
 await assert.rejects(adapter.search(h.catalog,h.input('x'),{signal:controller.signal}),{name:'AbortError'});assert.equal(h.metrics().reads,1);
 const failing=harness({readCharacter:async()=>{throw Object.assign(Error('disk error'),{code:'EIO'});}});
 await assert.rejects(api.createCharacterSearchAdapter(Fuse,failing.reader).search(failing.catalog,failing.input('x')),error=>error.code==='EIO');
 const drift=harness();drift.catalog.assertGeneration=async()=>{throw Object.assign(Error('changed'),{status:409,code:'CATALOG_CHANGED'});};
 await assert.rejects(api.createCharacterSearchAdapter(Fuse,drift.reader).search(drift.catalog,drift.input('hiddenneedle')),error=>error.code==='CATALOG_CHANGED');
});
test('request tags use current UI names and invalid request structures fail before reading cards',async()=>{
 assert.equal(typeof api.createCharacterSearchAdapter,'function');const h=harness(),adapter=api.createCharacterSearchAdapter(Fuse,h.reader),input=h.input('unsaved-special-tag');input.tags[1].names=['unsaved-special-tag'];
 assert.deepEqual((await adapter.search(h.catalog,input)).body.items.map(item=>item.id),['B.png']);
 for(const input of [{query:12,tags:[]},{query:'x',tags:{}},{query:'x',tags:[{id:'A.png',names:[{}]}]}])await assert.rejects(adapter.search(h.catalog,input),error=>error.status===400);
});
test('adapter resolves the host Fuse and requires actual native source semantics rather than a version whitelist',async t=>{
 assert.equal(typeof api.loadCharacterSearchAdapter,'function');const root=await fs.mkdtemp(path.join(os.tmpdir(),'search-adapter-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.mkdir(path.join(root,'public/scripts'),{recursive:true});await fs.mkdir(path.join(root,'node_modules'));
 await fs.writeFile(path.join(root,'package.json'),'{"type":"module"}');await fs.writeFile(path.join(root,'public/lib.js'),"import Fuse from 'fuse.js';");await fs.writeFile(path.join(root,'public/scripts/power-user.js'),source);
 const require=createRequire(import.meta.url);await fs.symlink(path.dirname(path.dirname(require.resolve('fuse.js'))),path.join(root,'node_modules/fuse.js'));
 assert.equal((await api.loadCharacterSearchAdapter(root,{readCharacter:harness().reader})).supported,true);
 await fs.writeFile(path.join(root,'public/scripts/power-user.js'),source.replace('threshold: 0.2','threshold: 0.3'));
 assert.equal((await api.loadCharacterSearchAdapter(root,{readCharacter:harness().reader})).supported,false);
});

test('ready results are bounded id/score cache entries, freshly checked against metadata before every reuse',async()=>{
 assert.equal(typeof api.createCharacterSearchCoordinator,'function');
 const h=harness();let snapshots=0,generation='g1';const original=h.catalog.searchSnapshot;
 h.catalog.searchSnapshot=async()=>{snapshots++;const snapshot=await original();snapshot.body.generation=generation;return snapshot;};h.catalog.assertGeneration=async value=>assert.equal(value,generation);
 const coordinator=api.createCharacterSearchCoordinator({maxEntries:1}),adapter=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator});
 const first=await adapter.search(h.catalog,h.input('hiddenneedle'));assert.equal(h.metrics().reads,4);
 assert.deepEqual(await adapter.search(h.catalog,h.input('hiddenneedle')),first);assert.equal(h.metrics().reads,4);assert.equal(snapshots,2);
 generation='g2';await adapter.search(h.catalog,h.input('hiddenneedle'));assert.equal(h.metrics().reads,8);
 const changedTags=h.input('hiddenneedle');changedTags.tags[0].names=['changed'];await adapter.search(h.catalog,changedTags);assert.equal(h.metrics().reads,12);
 await adapter.search(h.catalog,h.input('hiddenneedle'));assert.equal(h.metrics().reads,16,'single-entry cache evicted earlier tag state');
 coordinator.dispose();
});

test('identical concurrent consumers share work, but cancelling one does not abort another',async()=>{
 assert.equal(typeof api.createCharacterSearchCoordinator,'function');
 let release;const gate=new Promise(resolve=>{release=resolve;});const h=harness({readCharacter:async id=>{await gate;return cards.find(card=>card.avatar===id);}});
 const coordinator=api.createCharacterSearchCoordinator(),adapter=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator}),one=new AbortController();
 const a=adapter.search(h.catalog,h.input('hiddenneedle'),{signal:one.signal}),b=adapter.search(h.catalog,h.input('hiddenneedle'));
 await new Promise(resolve=>setImmediate(resolve));one.abort();await assert.rejects(a,{name:'AbortError'});release();
 assert.equal((await b).body.items.length>0,true);assert.equal(h.metrics().reads,4);assert.equal(h.metrics().max,1);coordinator.dispose();
});

test('global concurrency and queue size are bounded, cancelled queued requests release their slot',async()=>{
 assert.equal(typeof api.createCharacterSearchCoordinator,'function');
 let release;const gate=new Promise(resolve=>{release=resolve;});const h=harness({readCharacter:async id=>{await gate;return cards.find(card=>card.avatar===id);}});
 const coordinator=api.createCharacterSearchCoordinator({maxQueued:1}),adapter=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator}),queued=new AbortController();
 const first=adapter.search(h.catalog,h.input('one')),second=adapter.search(h.catalog,h.input('two'),{signal:queued.signal});
 await assert.rejects(adapter.search(h.catalog,h.input('three')),error=>error.status===429 && error.code==='CHARACTER_SEARCH_BUSY');
 queued.abort();await assert.rejects(second,{name:'AbortError'});
 const third=adapter.search(h.catalog,h.input('three'));release();await Promise.all([first,third]);assert.equal(h.metrics().max,1);assert.equal(h.metrics().reads,8);coordinator.dispose();
});

test('adapter changes and service disposal invalidate cached work and reject pending consumers',async()=>{
 assert.equal(typeof api.createCharacterSearchCoordinator,'function');const h=harness(),coordinator=api.createCharacterSearchCoordinator();
 const first=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator});await first.search(h.catalog,h.input('x'));
 class ReloadedFuse extends Fuse {}
 const second=api.createCharacterSearchAdapter(ReloadedFuse,h.reader,{coordinator});await second.search(h.catalog,h.input('x'));assert.equal(h.metrics().reads,8);
 coordinator.dispose();await assert.rejects(second.search(h.catalog,h.input('x')),error=>error.status===503);
 const pendingCoordinator=api.createCharacterSearchCoordinator();let release;const gate=new Promise(resolve=>{release=resolve;});
 const pendingH=harness({readCharacter:async id=>{await gate;return cards.find(card=>card.avatar===id);}}),pendingAdapter=api.createCharacterSearchAdapter(Fuse,pendingH.reader,{coordinator:pendingCoordinator});
 const running=pendingAdapter.search(pendingH.catalog,pendingH.input('x')),waiting=pendingAdapter.search(pendingH.catalog,pendingH.input('y'));
 pendingCoordinator.dispose();await Promise.all([assert.rejects(running,error=>error.status===503),assert.rejects(waiting,error=>error.status===503)]);release();
});

test('cache byte budget, per-task subscriber bound and empty-query rejection keep retained work finite',async()=>{
 const h=harness(),tiny=api.createCharacterSearchCoordinator({maxCacheBytes:1}),adapter=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator:tiny});
 await adapter.search(h.catalog,h.input('x'));await adapter.search(h.catalog,h.input('x'));assert.equal(h.metrics().reads,8);
 await assert.rejects(adapter.search(h.catalog,h.input('')),error=>error.status===400);assert.equal(h.metrics().reads,8);await tiny.dispose();
 let release;const gate=new Promise(resolve=>{release=resolve;});const bounded=api.createCharacterSearchCoordinator({maxConsumers:1});
 const blocked=harness({readCharacter:async id=>{await gate;return cards.find(card=>card.avatar===id);}}),other=api.createCharacterSearchAdapter(Fuse,blocked.reader,{coordinator:bounded});
 const pending=other.search(blocked.catalog,blocked.input('x'));await assert.rejects(other.search(blocked.catalog,blocked.input('x')),error=>error.status===429);release();await pending;await bounded.dispose();
 const memory=api.createCharacterSearchCoordinator({maxPendingBytes:1}),limited=api.createCharacterSearchAdapter(Fuse,h.reader,{coordinator:memory});
 await assert.rejects(limited.search(h.catalog,h.input('x')),error=>error.status===413);await memory.dispose();
});
