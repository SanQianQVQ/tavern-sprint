import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../frontend/preset-catalog.js').catch(() => ({}));
const collections = ['novelai','openai','textgen','koboldai','instruct','context','sysprompt','reasoning'];
function source() {
 const reads=[];
 return { reads, async list(collection) {return {items: ['A','B','C'].map(name=>({id:name+'.json',name,revision:'r1',metadata:{namePresent:true,...(collection==='instruct'?{activation_regex:name}: {})}}))};}, async get(collection,id) {reads.push([collection,id]);const value={name:id.slice(0,-5),temperature:0.4,content:'body',prefix:'<r>',extensions:{bb:'saved'}};return {id,revision:'r1',body:collections.indexOf(collection)<4?JSON.stringify(value):value};},dispose(){} };
}
test('lazy startup creates explicit declarations, loads only selected named bodies and preserves unsaved settings',async t=>{
 assert.equal(typeof api.activatePresetCatalog,'function');t.after(()=>api.disposePresetCatalog());
 const client=source(), settings={oai_settings:{preset_settings_openai:'B',temperature:0.91,extensions:{bb:'unsaved'}}};
 const data={settings:JSON.stringify(settings),tavernSprintLazyPresets:true};await api.activatePresetCatalog(data,{client});
 assert.equal(data.settings,JSON.stringify(settings)); assert.deepEqual(client.reads,[['openai','B.json']]);
 assert.deepEqual(data.openai_setting_names,['A','B','C']);assert.equal(data.openai_settings[1].temperature,0.4);
 assert.equal(data.openai_settings[0].__tavernSprintPreset.id,'A.json');assert.equal(data.instruct[0].activation_regex,'A');
 assert.equal('content' in data.sysprompt[0],false);
});
test('selection waits for real application, latest selection wins, failed loads block barriers without partial apply',async t=>{
 assert.equal(typeof api.activatePresetCatalog,'function');t.after(()=>api.disposePresetCatalog());
 const client=source(),data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client});
 let resolveA;const get=client.get;client.get=async(c,id)=>id==='A.json'?await new Promise(r=>{resolveA=()=>get(c,id).then(r);}):get(c,id);
 const applied=[];const a=runtime.select('openai',data.openai_settings[0],data.openai_settings,()=>applied.push('A'));
 await Promise.resolve();const b=runtime.select('openai',data.openai_settings[1],data.openai_settings,async()=>{await Promise.resolve();applied.push('B');});await b;resolveA();await a;await runtime.barrier();assert.deepEqual(applied,['B']);
 client.get=async()=>{throw Error('offline');};const c=runtime.select('openai',data.openai_settings[2],data.openai_settings,()=>applied.push('C'));await assert.rejects(c,/offline/);await assert.rejects(runtime.barrier(),/offline/);assert.deepEqual(applied,['B']);
});
test('eviction never loses mutations or current named bodies; untouched residents return to declarations',async t=>{
 assert.equal(typeof api.activatePresetCatalog,'function');t.after(()=>api.disposePresetCatalog());const client=source(),data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client,maxBytes:1});
 const list=data.openai_settings;await runtime.select('openai',list[0],list,()=>{});list[0].extensions.bb='edited';await runtime.select('openai',list[1],list,()=>{});await runtime.select('openai',list[2],list,()=>{});
 assert.equal(list[0].extensions.bb,'edited');assert.equal(list[1].__tavernSprintPreset.id,'B.json');assert.equal(list[2].name,'C');
});
test('new and persisted presets join bounded residency and saving releases dirty exemption',async t=>{
 assert.equal(typeof api.activatePresetCatalog,'function');t.after(()=>api.disposePresetCatalog());const data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client:source(),maxBytes:1});const list=data.openai_settings;
 assert.equal(typeof runtime.track,'function');const added={name:'D',extensions:{bb:'new'}};list.push(added);runtime.track(added,list,'openai','D');await runtime.select('openai',added,list,()=>{});added.extensions.bb='saved edit';runtime.saved(added);await runtime.select('openai',list[0],list,()=>{});await runtime.wait('openai');assert.equal(list[3].__tavernSprintPreset.id,'D.json');
});
test('disposal rejects barriers and late bodies cannot enter arrays or running settings',async()=>{
 const client=source(),data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client});let release;client.get=()=>new Promise(r=>release=r);let applied=false;const pending=runtime.select('openai',data.openai_settings[0],data.openai_settings,()=>{applied=true;});await Promise.resolve();runtime.dispose();runtime.dispose();release({id:'A.json',revision:'r1',body:'{"name":"A"}'});await assert.rejects(pending,{name:'AbortError'});assert.equal(applied,false);assert.equal(data.openai_settings[0].__tavernSprintPreset.id,'A.json');await assert.rejects(runtime.barrier(),{name:'AbortError'});api.disposePresetCatalog();
});
test('transient async reads and newly saved unselected bodies also obey the residency bound',async t=>{
 t.after(api.disposePresetCatalog);const data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client:source(),maxBytes:1});assert.equal(typeof runtime.read,'function');const body=await runtime.read(data.reasoning[1],data.reasoning);assert.equal(body.prefix,'<r>');assert.equal(data.reasoning[1].__tavernSprintPreset.id,'B.json');
 const created={name:'new',prefix:'<new>'};runtime.track(created,data.reasoning,'reasoning','new');data.reasoning.push(created);await Promise.resolve();assert.equal(data.reasoning.at(-1).__tavernSprintPreset.id,'new.json');
});
test('successful BB snapshot saves only clean matching fields after its native cache Object.assign',async t=>{
 t.after(api.disposePresetCatalog);const data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client:source(),maxBytes:1});const array=data.openai_settings;await runtime.select('openai',array[0],array,()=>{});const first=array[0];first.unsaved='keep';assert.equal(typeof runtime.recordSaved,'function');runtime.recordSaved({apiId:'openai',name:'A',preset:{temperature:0.7}});Object.assign(first,{temperature:0.7});await runtime.select('openai',array[1],array,()=>{});assert.equal(array[0].unsaved,'keep');delete first.unsaved;await runtime.select('openai',array[2],array,()=>{});assert.equal(array[0],first,'confirmed dirty bodies stay retained until an explicit successful save');runtime.recordSaved({apiId:'openai',name:'A',preset:{temperature:0.7}});await runtime.read(array[1],array);assert.equal(array[0].__tavernSprintPreset.id,'A.json');
});
test('account disposal cancels initialization itself before a late catalog page can publish arrays',async()=>{
 const client=source(),data={settings:'{}',tavernSprintLazyPresets:true};let release;client.list=()=>new Promise(r=>release=r);const starting=api.activatePresetCatalog(data,{client});assert.ok(globalThis.__tavernSprintPresetCatalog,'initialization must be cancellable');globalThis.__tavernSprintPresetCatalog.dispose();release({items:[]});await assert.rejects(starting,{name:'AbortError'});assert.equal(data.novelai_settings,undefined);api.disposePresetCatalog();
});
test('a newer selection aborts only the obsolete body request and cannot install its late payload',async t=>{
 t.after(api.disposePresetCatalog);const client=source(),data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client});let firstSignal,release;const get=client.get;client.get=(c,id,options={})=>id==='A.json'?new Promise(r=>{firstSignal=options.signal;release=()=>get(c,id).then(r);}):get(c,id);
 const first=runtime.select('openai',data.openai_settings[0],data.openai_settings,()=>assert.fail('obsolete selection applied'));await Promise.resolve();await runtime.select('openai',data.openai_settings[1],data.openai_settings,()=>{});assert.equal(firstSignal?.aborted,true);release();await first;assert.equal(data.openai_settings[0].__tavernSprintPreset.id,'A.json');
});
test('disposing between a resident read and its async continuation does not return old-account bodies',async()=>{
 const data={settings:'{}',tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client:source()});await runtime.select('openai',data.openai_settings[0],data.openai_settings,()=>{});const manager={getPresetList:()=>({presets:data.openai_settings,preset_names:{A:0,B:1,C:2}})};const reading=runtime.byName(manager,'A');runtime.dispose();await assert.rejects(reading,{name:'AbortError'});api.disposePresetCatalog();
});
test('post-load effective native defaults are pinned without applying or rereading existing selections',async t=>{
 t.after(api.disposePresetCatalog);const client=source(),data={settings:JSON.stringify({oai_settings:{preset_settings_openai:'A'}}),tavernSprintLazyPresets:true};const runtime=await api.activatePresetCatalog(data,{client});const nativeOpenai={preset_settings_openai:'A',temperature:0.91},nativeTextgen={preset:'B',temperature:0.82};assert.equal(typeof runtime.pinCurrent,'function');
 const managers={openai:{getPresetList:()=>({presets:data.openai_settings,preset_names:{A:0,B:1,C:2},settings:nativeOpenai})},textgenerationwebui:{getPresetList:()=>({presets:data.textgenerationwebui_presets,preset_names:['A','B','C'],settings:nativeTextgen})}};await runtime.pinCurrent(api=>managers[api]);assert.deepEqual(client.reads,[['openai','A.json'],['textgen','B.json']]);assert.equal(nativeOpenai.temperature,0.91);assert.equal(nativeTextgen.temperature,0.82);assert.equal(data.textgenerationwebui_presets[1].name,'B');
});
for (const save of ['saved', 'recordSaved']) test(`confirmed dirty 8 MiB bodies are checked once on hot reads and reclaimed after ${save}`,async t=>{
 t.after(api.disposePresetCatalog);const client=source(),baseGet=client.get,payload='x'.repeat(8*1024*1024);client.get=async(collection,id)=>id==='A.json'?{id,revision:'r1',body:JSON.stringify({name:'A',prompt:payload,extensions:{bb:'saved'}})}:baseGet(collection,id);
 const data={settings:'{}',tavernSprintLazyPresets:true},runtime=await api.activatePresetCatalog(data,{client,maxBytes:1}),array=data.openai_settings;await runtime.select('openai',array[0],array,()=>{});const large=array[0];large.extensions.bb='unsaved';
 const stringify=JSON.stringify;let checks=0;JSON.stringify=function(value,...args){if(value===large)checks++;return stringify(value,...args);};t.after(()=>{JSON.stringify=stringify;});
 await runtime.select('openai',array[1],array,()=>{});assert.equal(checks,1);for(let i=0;i<10;i++)await runtime.read(array[2],array);assert.equal(checks,1,'known dirty body must not be serialized again by unrelated reads');assert.equal(array[0].extensions.bb,'unsaved');assert.equal(structuredClone(large).prompt,payload);
 if(save==='saved')runtime.saved(large);else runtime.recordSaved({apiId:'openai',name:'A',preset:structuredClone(large)});
 await runtime.read(array[2],array);assert.equal(array[0].__tavernSprintPreset.id,'A.json');
});

const flush = () => new Promise(resolve => setImmediate(resolve));
test('startup prepares only two collections ahead and publishes selected bodies in native collection order', async t => {
 t.after(api.disposePresetCatalog);
 const gates = new Map(), started = [], published = [], client = source();
 client.list = collection => { started.push(collection); return new Promise(resolve => gates.set(collection, () => resolve({items:[{id:'A.json',name:'A',revision:'r1',metadata:{namePresent:true}}]}))); };
 const target={settings:JSON.stringify({nai_settings:{preset_settings_novel:'A'},oai_settings:{preset_settings_openai:'A'}}),tavernSprintLazyPresets:true};
 const data=new Proxy(target,{set(object,key,value){if(key!=='settings')published.push(key);object[key]=value;return true;}});
 const starting=api.activatePresetCatalog(data,{client});await flush();
 assert.deepEqual(started,['novelai','openai']);gates.get('openai')();await flush();
 assert.deepEqual(started,['novelai','openai'],'a completed future collection must not open an unbounded queue');assert.deepEqual(published,[]);
 gates.get('novelai')();await flush();assert.equal(target.novelai_settings[0].name,'A');assert.equal(target.openai_settings[0].name,'A');
 for (const collection of collections.slice(2)) {while(!gates.has(collection))await flush();gates.get(collection)();await flush();}
 await starting;
 assert.deepEqual(published,['novelai_settings','novelai_setting_names','openai_settings','openai_setting_names','textgenerationwebui_presets','textgenerationwebui_preset_names','koboldai_settings','koboldai_setting_names','instruct','context','sysprompt','reasoning']);
});
test('a future collection failure cancels startup promptly and late preparation cannot publish', async t => {
 t.after(api.disposePresetCatalog);let release,disposed=0;
 const client={list:collection=>collection==='novelai'?new Promise(resolve=>{release=resolve;}):Promise.reject(new Error('second collection failed')),get:()=>assert.fail('no body expected'),dispose(){disposed++;}};
 const data={settings:'{}',tavernSprintLazyPresets:true};const starting=api.activatePresetCatalog(data,{client});
 await assert.rejects(starting,/second collection failed/);assert.equal(disposed,1);release({items:[]});await flush();assert.equal(data.novelai_settings,undefined);assert.equal(data.openai_settings,undefined);
});

test('failed startup releases a prepared future body while its disposed runtime remains globally reachable', async () => {
 const { execFile }=await import('node:child_process');const { promisify }=await import('node:util');
 const script=`
  import assert from 'node:assert/strict';
  import { activatePresetCatalog } from ${JSON.stringify(new URL('../frontend/preset-catalog.js',import.meta.url).href)};
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const payload=JSON.stringify({name:'A',content:'x'.repeat(1024*1024)});
  const parse=JSON.parse;let bodyRef,rejectFirst;
  JSON.parse=function(value,...args){const result=parse(value,...args);if(value===payload)bodyRef=new WeakRef(result);return result;};
  const client={
   list:collection=>collection==='novelai'?new Promise((resolve,reject)=>{rejectFirst=reject;}):Promise.resolve({items:[{id:'A.json',name:'A',revision:'r1',metadata:{namePresent:true}}]}),
   get:async()=>({id:'A.json',revision:'r1',body:payload}),dispose(){},
  };
  const data={settings:JSON.stringify({oai_settings:{preset_settings_openai:'A'}}),tavernSprintLazyPresets:true};
  const starting=activatePresetCatalog(data,{client});await flush();JSON.parse=parse;
  assert.ok(bodyRef,'future body was hydrated');assert.equal(data.openai_settings,undefined);
  rejectFirst(Error('first collection failed'));await assert.rejects(starting,/first collection failed/);
  assert.ok(globalThis.__tavernSprintPresetCatalog,'disposed runtime intentionally stays reachable');
  for(let i=0;i<8;i++){await flush();global.gc();}
  assert.equal(bodyRef.deref() === undefined,true,'prepared body must not remain retained by the disposed runtime');
 `;
 await promisify(execFile)(process.execPath,['--expose-gc','--input-type=module','-e',script]);
});

test('named extension reads leave declarations in place and return an independent body for resident edits', async t => {
    t.after(api.disposePresetCatalog);
    const client=source(), data={settings:'{}',tavernSprintLazyPresets:true};
    const runtime=await api.activatePresetCatalog(data,{client});
    const manager={getPresetList:()=>({presets:data.openai_settings,preset_names:data.openai_setting_names})};
    const declaration=data.openai_settings[0];
    assert.equal((await runtime.readNamedSnapshot(manager,'A')).name, 'A');
    assert.equal(data.openai_settings[0],declaration);
    assert.equal(await runtime.readNamedSnapshot(manager,'missing'),undefined);
    assert.deepEqual(client.reads,[['openai','A.json']]);
    await runtime.read(declaration,data.openai_settings);
    data.openai_settings[0].temperature=0.8;
    const body=await runtime.readNamedSnapshot(manager,'A');
    assert.equal(body.temperature,0.8);
    body.temperature=1;
    assert.equal(data.openai_settings[0].temperature,0.8);
});

test('named snapshots and native hydration both reject non-object preset files', async t => {
    t.after(api.disposePresetCatalog);
    const client=source(), data={settings:'{}',tavernSprintLazyPresets:true};
    const runtime=await api.activatePresetCatalog(data,{client});
    const manager={getPresetList:()=>({presets:data.openai_settings,preset_names:data.openai_setting_names})};
    for (const body of ['null','[]']) {
        client.get = async () => ({body});
        await assert.rejects(runtime.byName(manager,'A'), /预设正文不是有效对象/);
        await assert.rejects(runtime.readNamedSnapshot(manager,'A'), /预设正文不是有效对象/);
    }
});
