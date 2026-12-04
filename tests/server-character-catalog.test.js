import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {EventEmitter} from 'node:events';
const api=await import('../server/character-catalog.js').catch(()=>({}));
function makeCatalog(t,options){
    const watcher=new EventEmitter();watcher.close=()=>watcher.emit('close');
    const catalog=new api.CharacterCatalog({watchDirectory:(_directory,_options,callback)=>{watcher.on('change',callback);return watcher;},...options});
    t.after(()=>catalog.dispose());return catalog;
}
async function fixture(t){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'catalog-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'catalog-service-cache-'));t.after(()=>fs.rm(cacheRoot,{recursive:true,force:true}));
    const directories={root,characters:path.join(root,'characters'),chats:path.join(root,'chats')};
    await fs.mkdir(directories.characters);await fs.mkdir(directories.chats);
    let reads=0,active=0,maxActive=0;
    const readCharacter=async(id,dirs,{shallow})=>{reads++;active++;maxActive=Math.max(active,maxActive);try{const value=JSON.parse(await fs.readFile(path.join(dirs.characters,id),'utf8'));return {...value,avatar:id,shallow};}finally{active--;}};
    const write=async(id,name,extra={})=>fs.writeFile(path.join(directories.characters,id),JSON.stringify({name,fav:false,date_added:1,create_date:'2026-01-01',data_size:12,data:{name,creator_notes:'完整说明'.repeat(200),tags:['long tag']},...extra}));
    return {root,cacheRoot,directories,readCharacter,write,metrics:()=>({reads,maxActive})};
}
async function ready(catalog){
    let timer,expired=false;
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new Error('catalog did not become ready within 5 seconds'));},5000);});
    const completed=(async()=>{
        while(!expired){
            const state=await catalog.status();
            if(state.state==='ready')return state;
            if(state.state==='error')throw new Error(state.error);
            if(catalog.job)await catalog.job;
            else await new Promise(resolve=>setImmediate(resolve));
        }
    })();
    try{return await Promise.race([completed,timeout]);}finally{clearTimeout(timer);}
}
const query={limit:1,sort:{field:'id',direction:'asc'},search:{mode:'name',text:''},filters:{fav:null}};
test('query snapshots share immutable metadata while retaining separate order and revision fences',async t=>{
    const f=await fixture(t);await f.write('a.png','Alpha');await f.write('b.png','Beta');
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
    await catalog.query(query);await ready(catalog);
    const first=await catalog.query(query),ascending=[...catalog.snapshots.values()][0];
    await catalog.query({...query,sort:{field:'id',direction:'desc'}});
    const descending=[...catalog.snapshots.values()][1];
    assert.notEqual(ascending.rows,descending.rows);
    assert.deepEqual(ascending.rows.map(row=>row.id),['a.png','b.png']);
    assert.deepEqual(descending.rows.map(row=>row.id),['b.png','a.png']);
    assert.equal(new Set([...ascending.rows,...descending.rows,...catalog.rows.values()]).size,2);
    first.body.items[0].summary.name='Client edit';
    assert.equal(catalog.rows.get('a.png').name,'Alpha');
    await f.write('a.png','Changed');await catalog.query(query);await ready(catalog);
    assert.equal(ascending.rows[0].name,'Alpha');
    await assert.rejects(catalog.query({...query,cursor:first.body.nextCursor}),error=>error.status===409);
    assert.equal((await catalog.query(query)).body.items[0].summary.name,'Changed');
});
test('catalog builds with explicit progress, keeps native summary fields and reads zero unchanged PNG bodies after restart',async t=>{
    assert.equal(typeof api.CharacterCatalog,'function');const f=await fixture(t);await f.write('a.png','Álpha');await f.write('b.png','Beta',{fav:true});
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'native-v1'});
    assert.equal((await catalog.query(query)).status,202);await ready(catalog);
    const page=await catalog.query(query);assert.equal(page.status,200);assert.equal(page.body.total,2);assert.equal(page.body.items[0].id,'a.png');assert.equal(page.body.items[0].summary.data.creator_notes,'完整说明'.repeat(200));assert.ok(page.body.nextCursor);
    assert.equal(f.metrics().maxActive,1);const reads=f.metrics().reads;
    const restarted=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'native-v1'});
    const warm=await restarted.query({...query,cursor:page.body.nextCursor});assert.equal(warm.status,200);assert.equal(warm.body.items[0].id,'b.png');assert.equal(f.metrics().reads,reads);
    assert.equal((await restarted.query({...query,search:{mode:'name',text:'alpha'}})).body.total,1);
    assert.equal((await restarted.query({...query,filters:{fav:true}})).body.items[0].id,'b.png');
});
test('same-size edits with restored mtime, atomic rename and deletion invalidate generations without stale summaries',async t=>{
    assert.equal(typeof api.CharacterCatalog,'function');const f=await fixture(t);await f.write('a.png','Alpha');await f.write('b.png','Bravo');
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});await catalog.query(query);await ready(catalog);const old=await catalog.query(query);
    const file=path.join(f.directories.characters,'a.png'),stat=await fs.stat(file);await f.write('a.png','Alphx');await fs.utimes(file,stat.atime,stat.mtime);
    assert.equal((await catalog.query(query)).status,202);await ready(catalog);assert.equal((await catalog.query(query)).body.items[0].summary.name,'Alphx');
    await assert.rejects(catalog.query({...query,cursor:old.body.nextCursor}),error=>error.status===409);
    await fs.rename(path.join(f.directories.characters,'b.png'),path.join(f.directories.characters,'c.png'));await fs.rm(file);
    await catalog.query(query);await ready(catalog);const changed=await catalog.query(query);assert.equal(changed.body.total,1);assert.equal(changed.body.items[0].id,'c.png');
});
test('entity get bypasses pending full index and uses the native full reader',async t=>{
    assert.equal(typeof api.CharacterCatalog,'function');const f=await fixture(t);await f.write('one.png','One',{description:'unabridged description'});
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
    const result=await catalog.get('one.png');assert.equal(result.character.description,'unabridged description');assert.equal(result.character.shallow,false);assert.equal(f.metrics().reads,1);
    await assert.rejects(catalog.get('../one.png'),error=>error.status===400);
});
test('bad cards are reported, not returned as successful empty summaries; user indexes remain isolated',async t=>{
    assert.equal(typeof api.CharacterCatalog,'function');const a=await fixture(t),b=await fixture(t);await a.write('same.png','Alice');await b.write('same.png','Bob');await fs.writeFile(path.join(a.directories.characters,'broken.png'),'bad JSON');
    const ca=makeCatalog(t,{cacheRoot:a.cacheRoot,directories:a.directories,readCharacter:a.readCharacter,adapterRevision:'v1'}),cb=makeCatalog(t,{cacheRoot:b.cacheRoot,directories:b.directories,readCharacter:b.readCharacter,adapterRevision:'v1'});
    await Promise.all([ca.query(query),cb.query(query)]);const status=await ready(ca);await ready(cb);
    assert.equal(status.progress.failed,1);assert.equal((await ca.query(query)).body.items[0].summary.name,'Alice');assert.equal((await cb.query(query)).body.items[0].summary.name,'Bob');
});
test('chat statistics refresh without rereading unchanged cards and opaque cursors bind their query',async t=>{
    assert.equal(typeof api.CharacterCatalog,'function');const f=await fixture(t);await f.write('a.png','A');await f.write('b.png','B');await fs.mkdir(path.join(f.directories.chats,'a'));await fs.writeFile(path.join(f.directories.chats,'a','chat.jsonl'),'12345');
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});await catalog.query(query);await ready(catalog);
    const page=await catalog.query(query);assert.equal(page.body.items[0].summary.chat_size,5);const reads=f.metrics().reads;
    await fs.appendFile(path.join(f.directories.chats,'a','chat.jsonl'),'6789');assert.equal((await catalog.query(query)).body.items[0].summary.chat_size,9);assert.equal(f.metrics().reads,reads);
    await assert.rejects(catalog.query({...query,cursor:page.body.nextCursor,search:{mode:'name',text:'B'}}),error=>error.status===400);
});
test('cache escape and PNG symlink escape cannot read another user; long legal avatar names remain supported',async t=>{
    const a=await fixture(t),b=await fixture(t);await b.write('private.png','Secret');
    await fs.symlink(path.join(b.directories.characters,'private.png'),path.join(a.directories.characters,'escape.png'));
    const id='x'.repeat(245)+'.png';await a.write(id,'Long');
    const catalog=makeCatalog(t,{cacheRoot:a.cacheRoot,directories:a.directories,readCharacter:a.readCharacter,adapterRevision:'v1'});
    await catalog.query(query);await ready(catalog);assert.equal((await catalog.query(query)).body.total,1);assert.equal(a.metrics().reads,1);
    await assert.rejects(catalog.get('escape.png'),error=>error.status===404);
    const c=await fixture(t);await fs.rm(c.cacheRoot,{recursive:true});await fs.symlink(b.root,c.cacheRoot);
    const unsafe=makeCatalog(t,{cacheRoot:c.cacheRoot,directories:c.directories,readCharacter:c.readCharacter,adapterRevision:'v1'});
    await assert.rejects(unsafe.query(query),error=>error.code==='UNSAFE_ENTITY_CACHE_ROOT');assert.equal(c.metrics().reads,0);
});
test('corrupt summary and native adapter changes rebuild only affected source bodies',async t=>{
    const f=await fixture(t);await f.write('a.png','A');await f.write('b.png','B');
    const create=revision=>makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:revision});
    const catalog=create('v1');await catalog.query(query);await ready(catalog);
    const cache=catalog.cache;
    for(const name of await fs.readdir(cache))if(name!=='manifest.json') {const file=path.join(cache,name);if(JSON.parse(await fs.readFile(file,'utf8')).avatar==='a.png')await fs.writeFile(file,'null');}
    const reads=f.metrics().reads;assert.equal((await catalog.query(query)).status,202);await ready(catalog);assert.equal(f.metrics().reads,reads+1);
    const changed=create('v2');await changed.query(query);await ready(changed);assert.equal(f.metrics().reads,reads+3);
});
test('a card changed during initial indexing is reread before a ready snapshot is returned',async t=>{
    const f=await fixture(t);await f.write('a.png','Old');let changed=false;
    const reader=async(...args)=>{const data=await f.readCharacter(...args);if(!changed){changed=true;await f.write('a.png','New');}return data;};
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:reader,adapterRevision:'v1'});
    await catalog.query(query);await ready(catalog);assert.equal((await catalog.query(query)).body.items[0].summary.name,'New');assert.equal(f.metrics().reads,2);
});
test('index write failure is visible to status polling, and a new query can retry after repair',async t=>{
    const f=await fixture(t);await f.write('a.png','A');
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
    const persist=catalog.persist.bind(catalog);catalog.persist=async()=>{throw Object.assign(new Error('disk full'),{code:'ENOSPC'});};
    await catalog.query(query);await catalog.job;
    const failed=await catalog.status();assert.equal(failed.state,'error');assert.match(failed.error,/ENOSPC/);
    catalog.persist=persist;assert.equal((await catalog.query(query)).status,200);
});
test('favorite filtering retains native FilterHelper truthiness including the string false',async t=>{
    const f=await fixture(t);await f.write('a.png','A',{fav:'false'});await f.write('b.png','B',{fav:false});
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
    await catalog.query(query);await ready(catalog);
    assert.deepEqual((await catalog.query({...query,limit:100,filters:{fav:true}})).body.items.map(item=>item.id),['a.png']);
    assert.deepEqual((await catalog.query({...query,limit:100,filters:{fav:false}})).body.items.map(item=>item.id),['b.png']);
});
test('a different chat-sort query does not invalidate an unchanged existing cursor',async t=>{
 const f=await fixture(t);await f.write('a.png','Alpha');await f.write('b.png','Beta');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});t.after(()=>catalog.dispose?.());await catalog.query(query);await ready(catalog);
 const ordered={...query,sort:{field:'chat_size',direction:'asc'}};const first=await catalog.query(ordered);
 await catalog.query({...ordered,search:{mode:'name',text:'Alpha'}});
 assert.equal((await catalog.query({...ordered,cursor:first.body.nextCursor})).body.items[0].id,'b.png');
});
test('cursor pages reuse the published snapshot without another whole-directory inventory scan',async t=>{
 const f=await fixture(t);for(let i=0;i<8;i++)await f.write(`${i}.png`,`${i}`);
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});t.after(()=>catalog.dispose?.());await catalog.query(query);await ready(catalog);
 const first=await catalog.query(query),readdir=fs.readdir,stat=fs.lstat;let scans=0,cardStats=0;
 t.mock.method(fs,'readdir',async(dir,...args)=>{if(dir===f.directories.characters)scans++;return readdir(dir,...args);});
 t.mock.method(fs,'lstat',async(file,...args)=>{if(String(file).endsWith('.png'))cardStats++;return stat(file,...args);});
 let cursor=first.body.nextCursor;while(cursor){const page=await catalog.query({...query,cursor});assert.equal(page.status,200);cursor=page.body.nextCursor;}
 assert.equal(scans,0);assert.ok(cardStats<=14,`expected current-page fences only, got ${cardStats}`);
});
test('an initialized cache path replaced by a symlink cannot write or delete outside the user root',async t=>{
 const f=await fixture(t),outside=await fixture(t);await f.write('a.png','Old');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});t.after(()=>catalog.dispose?.());await catalog.query(query);await ready(catalog);
 const cache=catalog.cache;await fs.rename(cache,cache+'-old');await fs.symlink(outside.root,cache);await fs.mkdir(path.join(outside.root,'v1/characters'),{recursive:true});
 await f.write('a.png','New');await assert.rejects(catalog.query(query),error=>error.code==='UNSAFE_INDEX_DIRECTORY');
 assert.deepEqual(await fs.readdir(path.join(outside.root,'v1/characters')),[]);
});
test('cache parent replacement during card reading fails the build before publishing any summary outside',async t=>{
 const f=await fixture(t),outside=await fixture(t);await f.write('a.png','A');let swapped=false;
 const reader=async(...args)=>{const value=await f.readCharacter(...args);if(!swapped){swapped=true;const dir=catalog.cache;await fs.rename(dir,dir+'-old');await fs.mkdir(path.join(outside.root,'escaped'),{recursive:true});await fs.symlink(path.join(outside.root,'escaped'),dir);}return value;};
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:reader,adapterRevision:'v1'});t.after(()=>catalog.dispose?.());await catalog.query(query);await catalog.job;
 assert.equal(catalog.state,'error');assert.deepEqual(await fs.readdir(path.join(outside.root,'escaped')),[]);
});
test('new first query detects edits without watcher delivery; cursor hints and failed watchers reconcile safely',async t=>{
 const f=await fixture(t);await f.write('a.png','A');await f.write('b.png','B');
 const watcher=new EventEmitter();watcher.close=()=>watcher.emit('close');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1',watchDirectory:(_directory,_options,callback)=>{watcher.on('change',callback);return watcher;}});
 await catalog.query(query);await ready(catalog);const first=await catalog.query(query);
 await f.write('a.png','Changed');assert.equal((await catalog.query(query)).status,202);await ready(catalog);
 await assert.rejects(catalog.query({...query,cursor:first.body.nextCursor}),error=>error.status===409);
 const before=await catalog.query(query);await f.write('b.png','Hint');watcher.emit('change','change','b.png');
 assert.equal((await catalog.query({...query,cursor:before.body.nextCursor})).status,202);await ready(catalog);
 watcher.emit('error',new Error('watch failed'));const readdir=fs.readdir;let scans=0;t.mock.method(fs,'readdir',async(dir,...args)=>{if(dir===f.directories.characters)scans++;return readdir(dir,...args);});
 const page=await catalog.query(query);await catalog.query({...query,cursor:page.body.nextCursor});assert.equal(scans,2);
});
test('disposing a catalog closes its watcher and rejects further queries',async t=>{
 const f=await fixture(t);await f.write('a.png','A');let closed=0;const watcher=new EventEmitter();watcher.close=()=>{closed++;watcher.emit('close');};
 const catalog=new api.CharacterCatalog({cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1',watchDirectory:(_directory,_options,callback)=>{watcher.on('change',callback);return watcher;}});
 await catalog.query(query);await ready(catalog);await catalog.dispose();assert.equal(closed,1);await assert.rejects(catalog.query(query),error=>error.code==='CATALOG_CLOSED');
});
test('transient source read failures are visible and retry without metadata changes instead of persisting invalid cards',async t=>{
 const f=await fixture(t);await f.write('a.png','A');let fail=true;
 const reader=(...args)=>{if(fail)throw Object.assign(new Error('temporary I/O failure'),{code:'EIO'});return f.readCharacter(...args);};
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:reader,adapterRevision:'v1'});await catalog.query(query);await catalog.job;
 assert.equal(catalog.state,'error');assert.match(catalog.error,/EIO/);
 fail=false;await catalog.query(query);await ready(catalog);assert.equal((await catalog.query(query)).body.total,1);
});
test('search snapshots expose stable ids and revision fences without leaking internal rows',async t=>{
 const f=await fixture(t);await f.write('a.png','A');const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v2'});
 assert.equal((await catalog.searchSnapshot()).status,202);await ready(catalog);const snapshot=(await catalog.searchSnapshot()).body;
 assert.deepEqual(Object.keys(snapshot.items[0]),['id','revision']);await catalog.assertRevision(snapshot.items[0].id,snapshot.items[0].revision);
 await f.write('a.png','Changed');await assert.rejects(catalog.assertRevision('a.png',snapshot.items[0].revision),error=>error.status===409);
 await assert.rejects(catalog.assertGeneration(snapshot.generation),error=>error.status===409);await catalog.job;
});
test('a transient failure after an existing index is built recovers on restart without persisting a hidden card',async t=>{
 const f=await fixture(t);await f.write('a.png','A');let fail=false;
 const reader=(...args)=>{if(fail)throw Object.assign(new Error('temporary I/O'),{code:'EIO'});return f.readCharacter(...args);};
 const first=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:reader,adapterRevision:'v2'});await first.query(query);await ready(first);
 await f.write('a.png','Edited');fail=true;await first.query(query);await first.job;assert.equal(first.state,'error');await first.dispose();
 fail=false;const restarted=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:reader,adapterRevision:'v2'});await restarted.query(query);await ready(restarted);
 assert.equal((await restarted.query(query)).body.items[0].summary.name,'Edited');
});

test('character cache is required service storage and ignores legacy user-controlled cache links',async t=>{
 const f=await fixture(t),outside=await fixture(t);await f.write('a.png','A');
 assert.throws(()=>new api.CharacterCatalog({directories:f.directories,readCharacter:f.readCharacter}),{code:'TRUSTED_CACHE_ROOT_REQUIRED'});
 await fs.symlink(outside.root,path.join(f.root,'tavern-sprint-index'));
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
 await catalog.query(query);await ready(catalog);assert.equal((await catalog.query(query)).body.total,1);
 assert.ok(catalog.cache.startsWith((await fs.realpath(f.cacheRoot))+path.sep));
 assert.deepEqual((await fs.readdir(outside.root)).sort(),['characters','chats']);
 const invalid=makeCatalog(t,{cacheRoot:f.directories.chats,directories:f.directories,readCharacter:f.readCharacter,adapterRevision:'v1'});
 await assert.rejects(invalid.query(query),{code:'UNSAFE_ENTITY_CACHE_ROOT'});
});

test('background bootstrap publishes only real ready summaries, prioritizes queued cards, and preserves full-query readiness', async t => {
    const f=await fixture(t);for(const id of ['a.png','b.png','z.png'])await f.write(id,id);
    let release;const first=new Promise(resolve=>{release=resolve;});const order=[];
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(...args)=>{order.push(args[0]);if(order.length===1)await first;return f.readCharacter(...args);}});
    const boot=await catalog.bootstrap({priorityIds:[],limit:12});
    assert.equal(boot.complete,false);assert.deepEqual(boot.items,[]);assert.deepEqual(boot.inventory,['a.png','b.png','z.png']);
    assert.equal((await catalog.query(query)).status,202);
    await catalog.bootstrap({priorityIds:['z.png'],limit:12});release();await ready(catalog);
    assert.deepEqual(order,['a.png','z.png','b.png']);
    const complete=await catalog.bootstrap({priorityIds:['z.png'],limit:1});assert.equal(complete.complete,true);assert.equal(complete.items[0].id,'z.png');
    assert.equal(complete.items[0].summary.shallow,true);assert.equal((await catalog.query(query)).body.total,3);
});
test('interrupted builds checkpoint completed summaries and resume without rereading them', async t => {
    const f=await fixture(t);for(let i=0;i<20;i++)await f.write(`${String(i).padStart(2,'0')}.png`,'Card '+i);
    let release,entered;const reached=new Promise(resolve=>{entered=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(id,...args)=>{if(id==='17.png'){entered();await blocked;}return f.readCharacter(id,...args);}});
    await catalog.query(query);await reached;
    const checkpoint=JSON.parse(await fs.readFile(catalog.manifest,'utf8'));assert.ok(checkpoint.records.length>=16);assert.ok(checkpoint.records.length<20);
    const closing=catalog.dispose();release();await closing;
    const before=f.metrics().reads;
    const resumed=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});
    await resumed.query(query);await ready(resumed);
    assert.equal(f.metrics().reads-before,20-catalog.rows.size);assert.equal((await resumed.query(query)).body.total,20);
});

test('bootstrap shares the complete query byte budget without skipping deferred priority or page rows',async t=>{
 const f=await fixture(t);for(const id of ['a.png','b.png','z.png'])await f.write(id,id,{data:{creator_notes:'x'.repeat(5*1024*1024)}});
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});
 await catalog.query(query);await ready(catalog);
 const first=await catalog.bootstrap({priorityIds:['z.png','b.png'],limit:12});
 assert.deepEqual(first.items.map(item=>item.id),['z.png']);assert.equal(first.nextOffset,0);
 const next=await catalog.bootstrap({priorityIds:['b.png'],offset:first.nextOffset,limit:12});
 assert.deepEqual(next.items.map(item=>item.id),['b.png']);assert.equal(next.nextOffset,0);
 const page=await catalog.bootstrap({offset:next.nextOffset,limit:100});
 assert.deepEqual(page.items.map(item=>item.id),['a.png']);assert.equal(page.nextOffset,1);
 const second=await catalog.bootstrap({offset:page.nextOffset,limit:100});
 const third=await catalog.bootstrap({offset:second.nextOffset,limit:100});
 assert.deepEqual([...page.items,...second.items,...third.items].map(item=>item.id),['a.png','b.png','z.png']);assert.equal(third.nextOffset,3);
});

test('disposing while the worker is cancelled checkpoints completed rows after the final batch boundary',async t=>{
 const f=await fixture(t);await f.write('a.png','A');await f.write('b.png','B');
 let entered,rejectRead;const started=new Promise(resolve=>{entered=resolve;});
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(id,...args)=>{if(id==='b.png'){entered();return new Promise((_,reject)=>{rejectRead=reject;});}return f.readCharacter(id,...args);}});
 await catalog.query(query);await started;
 const closing=catalog.dispose();rejectRead(Object.assign(new Error('Worker closed'),{code:'SUMMARY_WORKER_CLOSED'}));await closing;
 const saved=JSON.parse(await fs.readFile(catalog.manifest,'utf8'));assert.deepEqual(saved.records.map(row=>row.id),['a.png']);
 const resumed=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});const before=f.metrics().reads;
 await resumed.query(query);await ready(resumed);assert.equal(f.metrics().reads-before,1);
});

test('background delta omits unchanged inventory and final verification transfers only revision metadata',async t=>{
 const f=await fixture(t);for(const id of ['a.png','b.png'])await f.write(id,id,{data:{creator_notes:'x'.repeat(1024*1024)}});
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});
 await catalog.bootstrap();await ready(catalog);
 const first=await catalog.bootstrap();assert.equal(first.items.length,2);
 const stable=await catalog.bootstrap({offset:2,inventoryVersion:first.inventoryVersion});assert.equal(stable.inventory,undefined);assert.deepEqual(stable.items,[]);
 const final=await catalog.bootstrap({offset:2,inventoryVersion:first.inventoryVersion,finalize:true});
 assert.equal(final.inventory,undefined);assert.deepEqual(final.items,[]);assert.deepEqual(final.manifest.map(x=>x.id),['a.png','b.png']);assert.ok(JSON.stringify(final).length<2000);
 await f.write('a.png','Changed');
 const detecting=await catalog.bootstrap({offset:2,inventoryVersion:first.inventoryVersion,finalize:true});assert.equal(detecting.complete,false);assert.notEqual(detecting.inventoryVersion,first.inventoryVersion);
 await ready(catalog);const changed=await catalog.bootstrap({offset:2,inventoryVersion:detecting.inventoryVersion,finalize:true});assert.notEqual(changed.manifest.find(x=>x.id==='a.png').revision,final.manifest.find(x=>x.id==='a.png').revision);
 const missing=await catalog.bootstrap({priorityIds:['a.png'],offset:2,inventoryVersion:changed.inventoryVersion});assert.deepEqual(missing.items.map(x=>x.id),['a.png']);assert.equal(missing.items[0].summary.name,'Changed');
});

test('bootstrap repairs an observed file-identity change without watcher hints or a full query',async t=>{
 const f=await fixture(t);await f.write('a.png','Before');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});
 await catalog.bootstrap();await catalog.job;assert.equal((await catalog.bootstrap()).items[0].summary.name,'Before');
 await f.write('a.png','After'); // Existing-file edit leaves the directory stamp unchanged; watcher is deliberately silent.
 const stale=await catalog.bootstrap({priorityIds:['a.png']});
 assert.equal(stale.complete,false);assert.equal(stale.state,'building');assert.deepEqual(stale.items,[]);assert.equal(stale.progress.total,1);assert.equal(stale.progress.done,0);
 await catalog.bootstrap({priorityIds:['a.png']});await catalog.job;
 const repaired=await catalog.bootstrap({priorityIds:['a.png']});assert.equal(repaired.complete,true);assert.equal(repaired.items[0].summary.name,'After');assert.equal(f.metrics().reads,2);
});

test('bootstrap retries cards changed during building and keeps inventory-sized progress until recovered',async t=>{
 const f=await fixture(t);await f.write('a.png','Before');await f.write('b.png','Stable');let changed=false;
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(id,...args)=>{const value=await f.readCharacter(id,...args);if(id==='a.png'&&!changed){changed=true;await f.write(id,'After');}return value;}});
 await catalog.bootstrap();await catalog.job;
 assert.notEqual(catalog.state,'ready');assert.equal(catalog.progress.total,2);assert.equal(catalog.progress.done,1);
 await catalog.bootstrap({priorityIds:['a.png']});await catalog.job;
 const repaired=await catalog.bootstrap({priorityIds:['a.png']});assert.equal(repaired.complete,true);assert.equal(repaired.progress.total,2);assert.equal(repaired.progress.done,2);assert.equal(repaired.items.find(x=>x.id==='a.png').summary.name,'After');
});

test('bootstrap notices changes after summary reading and schedules a fresh body instead of publishing ready',async t=>{
 const f=await fixture(t);await f.write('a.png','Before');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});await catalog.bootstrap();await catalog.job;
 const stats=catalog.chatStats.bind(catalog);let changed=false;catalog.chatStats=async id=>{if(!changed){changed=true;await f.write(id,'After');}return stats(id);};
 const stale=await catalog.bootstrap();assert.equal(stale.complete,false);assert.deepEqual(stale.items,[]);
 await catalog.bootstrap();await catalog.job;const repaired=await catalog.bootstrap();assert.equal(repaired.complete,true);assert.equal(repaired.items[0].summary.name,'After');
});

test('initial current-character startup resumes from stale ready rows using bootstrap alone',async t=>{
 const {JSDOM}=await import('jsdom'),client=await import('../frontend/character-background.js');
 const f=await fixture(t);await f.write('current.png','Before');await f.write('other.png','Other');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});await catalog.bootstrap();await catalog.job;
 await f.write('current.png','After');
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;
 globals.__tavernSprintPlan=Promise.resolve({providers:{characterCatalog:'tavern'},capabilities:{characterCatalog:{supported:true,background:true}}});
 const gate=await client.prepareCharacterBackground({globals});let calls=0,extensions=0;client.deferCharacterExtensions(()=>extensions++,{globals});
 const fetchImpl=async(_url,init)=>{if(++calls>15)throw new Error('Bootstrap failed to make progress');return Response.json(await catalog.bootstrap(JSON.parse(init.body)));};
 const result=await client.readBackgroundCharacterCatalog({headers:{}},{globals,fetchImpl,currentAvatar:'current.png'});
 assert.equal(result.data.find(card=>card.avatar==='current.png').name,'After');
 await gate.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async ids=>assert.deepEqual(new Set(ids),new Set(['current.png','other.png']))});
 await gate.ready;await gate.finishStartup({hide:async()=>{}});assert.equal(gate.complete,true);assert.equal(extensions,1);assert.ok(calls<15);
});

test('an inode-only remount observation invalidates ready rows without shrinking the known inventory',async t=>{
 const f=await fixture(t);for(const id of ['a.png','b.png','c.png'])await f.write(id,id);
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:f.readCharacter});await catalog.bootstrap();await catalog.job;
 const original=catalog.fileStamp.bind(catalog);catalog.fileStamp=async id=>{const revision=await original(id);if(!revision)return revision;const parts=revision.split(':');parts[0]=String(BigInt(parts[0])+5000n);return parts.join(':');};
 const stale=await catalog.bootstrap();assert.equal(stale.complete,false);assert.equal(stale.progress.total,3);assert.equal(stale.progress.done,0);assert.deepEqual(stale.items,[]);
 await catalog.bootstrap();await catalog.job;const resumed=await catalog.bootstrap();assert.equal(resumed.complete,true);assert.equal(resumed.items.length,3);assert.equal(resumed.inventory.length,3);assert.equal(f.metrics().reads,6);
});

test('a priority card changed during its read is retried before the remaining background queue',async t=>{
 const f=await fixture(t);for(const id of ['a.png','z-current.png','zz-rest.png'])await f.write(id,id);
 let changed=false,entered,release;const reached=new Promise(resolve=>{entered=resolve;}),held=new Promise(resolve=>{release=resolve;});
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(id,...args)=>{if(id==='zz-rest.png'){entered();await held;}const value=await f.readCharacter(id,...args);if(id==='z-current.png'&&!changed){changed=true;await f.write(id,'Current restored');}return value;}});
 await catalog.bootstrap({priorityIds:['z-current.png']});await reached;
 try {assert.equal(catalog.rows.get('z-current.png')?.name,'Current restored');}finally{release();await catalog.job;}
});

test('serialized full reads preserve the wire envelope and reject cards changed during worker projection', async t => {
    const f=await fixture(t);await f.write('a.png','Alpha');
    const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,readCharacter:f.readCharacter,readFull:async(id,dirs)=>({serialized:await fs.readFile(path.join(dirs.characters,id)),metadata:{name:'Alpha'}}),adapterRevision:'v1'});
    assert.equal(typeof catalog.readSerialized,'function');
    const result=await catalog.readSerialized('a.png');assert.equal(JSON.parse(result.serialized).name,'Alpha');
    const envelope=JSON.parse(await catalog.getSerialized('a.png'));assert.equal(envelope.character.name,'Alpha');assert.equal(envelope.revision,result.revision);
    catalog.readFull=async()=>{await f.write('a.png','Changed');return {serialized:Buffer.from('{"name":"Alpha"}'),metadata:{name:'Alpha'}};};
    await assert.rejects(catalog.readSerialized('a.png'),{code:'CHARACTER_CHANGED'});
    await fs.rm(path.join(f.directories.characters,'a.png'));
    await assert.rejects(catalog.readSerialized('a.png'),{code:'CHARACTER_NOT_FOUND'});
});

test('ready helper waits for a legitimate background read rather than counting event-loop turns',async t=>{
 const f=await fixture(t);await f.write('slow.png','Slow but valid');
 const catalog=makeCatalog(t,{cacheRoot:f.cacheRoot,directories:f.directories,adapterRevision:'v1',readCharacter:async(...args)=>{await new Promise(resolve=>setTimeout(resolve,200));return f.readCharacter(...args);}});
 await catalog.query(query);const state=await ready(catalog);assert.equal(state.state,'ready');assert.equal(state.progress.done,1);assert.equal(state.progress.failed,0);
});
