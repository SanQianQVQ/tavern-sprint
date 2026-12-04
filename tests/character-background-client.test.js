import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const api=await import('../frontend/character-background.js').catch(()=>({}));
const plan={providers:{characterCatalog:'tavern'},capabilities:{characterCatalog:{supported:true,background:true}}};
const item=id=>({id,revision:'r',summary:{avatar:id,name:'Real '+id,shallow:true,data:{creator_notes:'kept'}}});
const init={headers:{'Content-Type':'application/json'},method:'POST',body:'{}'};
test('a ready 1004-card catalog keeps the first batch small and completes before deferred extensions in 12 requests',async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});const ids=Array.from({length:1004},(_,i)=>`${i}.png`),requests=[],events=[];let renders=0;
 api.deferCharacterExtensions(()=>events.push('extension one'),{globals});
 api.deferCharacterExtensions(()=>events.push('extension two'),{globals});
 const fetchImpl=async(url,init)=>{
  const body=JSON.parse(init.body);requests.push(body);
  const page=body.finalize?[]:ids.slice(body.offset,body.offset+body.limit);
  return Response.json({state:'ready',complete:true,inventoryVersion:'v',...(body.inventoryVersion?{}:{inventory:ids}),readyCount:ids.length,items:page.map(item),nextOffset:body.offset+page.length,errors:[],...(body.finalize?{manifest:ids.map(id=>({id,revision:'r'}))}:{})});
 };
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl});
 assert.equal(result.data.length,12);assert.equal(gate.complete,false);
 await gate.attach({characters:result.data,normalize:x=>x,render:async complete=>{renders++;if(complete)events.push('complete render');},commitComplete:async received=>{assert.deepEqual(received,ids);assert.deepEqual(result.data.map(card=>card.avatar),ids);events.push('complete commit');}});
 await gate.finishStartup({hide:async()=>{}});
 assert.equal(requests.length,12);assert.deepEqual(requests.map(body=>body.limit),[12,100,100,100,100,100,100,100,100,100,100,12]);
 assert.equal(renders,11);assert.deepEqual(events,['complete commit','complete render','extension one','extension two']);
});

test('paging follows truncated nextOffset and returns to small batches while the catalog rebuilds',async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});const ids=Array.from({length:40},(_,i)=>`${i}.png`),requests=[];
 const fetchImpl=async(url,init)=>{
  const body=JSON.parse(init.body);requests.push(body);
  // The third response truncates the requested page and discovers a rebuild.
  // Smaller server page caps must also remain usable with a larger client limit.
  const count=requests.length===3?2:Math.min(body.limit,12),complete=![1,3].includes(requests.length);
  const page=body.finalize?[]:ids.slice(body.offset,body.offset+count);
  return Response.json({state:complete?'ready':'building',complete,inventoryVersion:'v',...(body.inventoryVersion?{}:{inventory:ids}),readyCount:ids.length,items:page.map(item),nextOffset:body.offset+page.length,errors:[],...(body.finalize?{manifest:ids.map(id=>({id,revision:'r'}))}:{})});
 };
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl});
 await gate.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async received=>assert.deepEqual(received,ids)});await gate.ready;
 assert.deepEqual(requests.map(body=>body.offset),[0,12,24,26,38,40]);
 assert.deepEqual(requests.map(body=>body.limit),[12,12,100,12,100,12]);
 assert.deepEqual(result.data.map(card=>card.avatar),ids);
});

test('two-stage character startup exposes real priority cards before completion and activates deferred extensions only after the complete commit',async t=>{
 assert.equal(typeof api.prepareCharacterBackground,'function');
 const dom=new JSDOM('<div id="right-nav-panel"></div>',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});let activated=0;
 assert.equal(api.deferCharacterExtensions(()=>{activated++;},{globals}),true);
 let release;const completed=new Promise(resolve=>{release=resolve;});let reads=0;
 const fetchImpl=async(url,init)=>{reads++;if(JSON.parse(init.body).finalize)return Response.json({state:'ready',complete:true,inventoryVersion:'v',items:[],manifest:[{id:'a.png',revision:'r'},{id:'z.png',revision:'r'}],readyCount:2,nextOffset:2,errors:[]});if(reads===1)return Response.json({state:'building',complete:false,inventoryVersion:'v',readyCount:2,inventory:['a.png','z.png'],items:[item('z.png')],nextOffset:1,progress:{done:1,total:2,failed:0},errors:[]});await completed;return Response.json({state:'ready',complete:true,inventoryVersion:'v',readyCount:2,inventory:['a.png','z.png'],items:[item('a.png')],nextOffset:2,progress:{done:2,total:2,failed:0},errors:[]});};
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl,currentAvatar:'z.png',readComplete:async()=>({data:[item('a.png').summary,item('z.png').summary]})});
 assert.deepEqual(result.data.map(x=>x.avatar),['z.png']);assert.equal(gate.complete,false);assert.equal(activated,0);
 const characters=result.data;const full={...characters[0],shallow:false,description:'native full body'};characters[0]=full;
 await result.background.attach({characters,normalize:x=>x,render:async()=>{},commitComplete:async ids=>{assert.deepEqual(ids,['a.png','z.png']);}});
 release();await gate.ready;assert.equal(characters[0],full);assert.deepEqual(characters.map(x=>x.avatar),['z.png','a.png']);assert.equal(activated,0);
 await gate.finishStartup({hide:async()=>{}});assert.equal(activated,1);assert.equal(gate.complete,true);
});
test('background mode is not created for ordinary complete catalog plans',async()=>{
 assert.equal(await api.prepareCharacterBackground({globals:{__tavernSprintPlan:Promise.resolve({...plan,capabilities:{characterCatalog:{supported:true}}})}}),null);
});

test('page exit rejects pending member readiness and does not republish UI from late responses',async t=>{
 const dom=new JSDOM('<div id="right-nav-panel"></div>',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});let release,reads=0;
 const fetchImpl=async()=>{if(++reads===1)return Response.json({state:'building',complete:false,inventoryVersion:'v',readyCount:2,inventory:['a.png','z.png'],items:[item('a.png')],nextOffset:1,progress:{done:1,total:2},errors:[]});return new Promise(resolve=>{release=resolve;});};
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl,readComplete:async()=>assert.fail('No completion after exit')});
 await result.background.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async()=>assert.fail('No late commit')});
 const member=gate.ensure(['z.png']);member.catch(()=>{});
 globals.dispatchEvent(new globals.Event('pagehide'));
 await assert.rejects(member,{name:'AbortError'});await assert.rejects(gate.ready,{name:'AbortError'});
 release(Response.json({state:'ready',complete:true,inventoryVersion:'v',readyCount:2,inventory:['a.png','z.png'],items:[item('z.png')],nextOffset:2,progress:{done:2,total:2},errors:[]}));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(globals.document.querySelector('#tavern-sprint-character-background'),null);assert.deepEqual(result.data.map(x=>x.avatar),['a.png']);
});

test('delta updates sanitize existing shallow cards, preserve native replacement and terminate future ensure after failure',async t=>{
 const dom=new JSDOM('<div id="right-nav-panel"></div>',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});let release;const held=new Promise(resolve=>release=resolve);let reads=0,renders=0,normalizations=0;
 const base={state:'building',complete:false,inventoryVersion:'v',inventory:['a.png','b.png','z.png'],readyCount:2,progress:{done:2,total:3},errors:[]};
 const fetchImpl=async()=>{
  if(++reads===1)return Response.json({...base,items:[item('a.png'),item('b.png')],nextOffset:2});
  if(reads===2){await held;return Response.json({...base,inventory:undefined,items:[{...item('a.png'),revision:'r2',summary:{...item('a.png').summary,name:'<img onerror=evil()>Safe'}},{...item('b.png'),revision:'r2'}],nextOffset:2});}
  if(reads===3)return Response.json({...base,inventory:undefined,items:[],nextOffset:2});
  return Response.json({error:'failed'},{status:503});
 };
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl});
 const characters=result.data;const full={...characters[1],shallow:false,description:'native body'};characters[1]=full;
 const normalize=x=>{normalizations++;return {...x,name:x.name.replace(/<[^>]+>/g,'')};};
 await gate.attach({characters,normalize,render:async()=>renders++,commitComplete:async()=>assert.fail('No final commit')});
 const waiting=gate.ensure(['z.png']);waiting.catch(()=>{});release();
 await assert.rejects(gate.ready,/503/);await assert.rejects(waiting,/503/);await assert.rejects(gate.ensure(['z.png']),/503/);
 assert.equal(characters[0].name,'Safe');assert.equal(characters[1],full);assert.equal(normalizations,1);assert.equal(renders,1);
});

test('empty polls do not scan native cards or rebuild the pending list and final confirmation reuses cards',async t=>{
 const dom=new JSDOM('<div id="right-nav-panel"></div>',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});let polls=0,comparisons=0,renders=0,listChanges=0;const ids=Array.from({length:24},(_,i)=>`${i}.png`);
 const envelope={state:'building',complete:false,inventoryVersion:'v',readyCount:24,inventory:ids,nextOffset:24,errors:[]};
 const fetchImpl=async(url,init)=>{const request=JSON.parse(init.body);if(request.finalize)return Response.json({...envelope,state:'ready',complete:true,inventory:undefined,items:[],manifest:ids.map(id=>({id,revision:'r'}))});if(++polls===1)return Response.json({...envelope,items:ids.map(item)});return Response.json({...envelope,state:'ready',complete:true,inventory:undefined,items:[]});};
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl});
 const characters=result.data.map(value=>new Proxy(value,{get(target,key){if(key==='avatar')comparisons++;return target[key];}}));
 await gate.attach({characters,normalize:x=>x,render:async()=>renders++,commitComplete:async received=>assert.deepEqual(received,ids)});
 const before=comparisons;gate.pendingList.replaceChildren=()=>listChanges++;
 await gate.ready;assert.ok(comparisons-before<=48,'Only final identity confirmation may read avatars');assert.equal(renders,1);assert.equal(listChanges,1,'Only completion clears the pending list');assert.equal(polls,2);
});

test('final manifest repairs changed or missing summaries without downloading confirmed cards again',async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});const bodies=[];let finalizes=0;
 const envelope={state:'ready',complete:true,inventoryVersion:'v',readyCount:2,inventory:['a.png','b.png'],nextOffset:2,errors:[]};
 const fetchImpl=async(url,init)=>{const body=JSON.parse(init.body);bodies.push(body);if(body.finalize){finalizes++;return Response.json({...envelope,inventory:undefined,items:[],manifest:[{id:'a.png',revision:'r2'},{id:'b.png',revision:'r'}]});}return Response.json({...envelope,items:bodies.length===1?[item('a.png'),item('b.png')]:[{...item('a.png'),revision:'r2',summary:{...item('a.png').summary,name:'New name'}}]});};
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl});const originalB=result.data[1];
 await gate.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async ids=>assert.deepEqual(ids,['a.png','b.png'])});await gate.ready;
 assert.equal(result.data[0].name,'New name');assert.equal(result.data[1],originalB);assert.equal(finalizes,2);assert.deepEqual(bodies[2].priorityIds,['a.png']);assert.equal(bodies.length,4);
});

for (const [operation, wanted] of [['selected character',['b.png']], ['current character',['b.png']], ['group members',['a.png','b.png']]]) {
 test(`a deleted pending ${operation} rejects that operation while the remaining directory finishes`,async t=>{
  const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
  const gate=await api.prepareCharacterBackground({globals});let release,requests=0,extensions=0;const held=new Promise(resolve=>release=resolve);
  api.deferCharacterExtensions(()=>extensions++,{globals});
  const fetchImpl=async(url,init)=>{
   const body=JSON.parse(init.body);if(++requests>4)throw new Error('Unexpected repeated request');
   if(requests===1)return Response.json({state:'building',complete:false,inventoryVersion:'v1',inventory:['a.png','b.png'],readyCount:1,items:[item('a.png')],nextOffset:1,errors:[]});
   await held;
   if(body.finalize){assert.deepEqual(body.priorityIds,[]);return Response.json({state:'ready',complete:true,inventoryVersion:'v2',readyCount:1,items:[],manifest:[{id:'a.png',revision:'r'}],nextOffset:1,errors:[]});}
   return Response.json({state:'ready',complete:true,inventoryVersion:'v2',inventory:['a.png'],readyCount:1,items:[],nextOffset:1,errors:[]});
  };
  const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl,currentAvatar:operation==='current character'?'a.png':undefined});
  await gate.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async ids=>assert.deepEqual(ids,['a.png'])});
  const waiting=gate.ensure(wanted);waiting.catch(()=>{});release();
  await assert.rejects(waiting,/角色已移除/);await gate.ready;await gate.finishStartup({hide:async()=>{}});
  assert.equal(requests,3);assert.equal(extensions,1);assert.equal(gate.complete,true);assert.equal(gate.error,undefined);
  await assert.rejects(gate.ensure(['b.png']),/角色已移除/);
 });
}

test('an initial current avatar removed before its summary is ready does not keep a stale priority or block startup',async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());const globals=dom.window;globals.__tavernSprintPlan=Promise.resolve(plan);
 const gate=await api.prepareCharacterBackground({globals});let requests=0;
 const fetchImpl=async(url,init)=>{
  const body=JSON.parse(init.body);if(++requests>4)throw new Error('Unexpected repeated request');
  if(requests===1)return Response.json({state:'building',complete:false,inventoryVersion:'v1',inventory:['a.png','b.png'],readyCount:1,items:[item('a.png')],nextOffset:1,errors:[]});
  if(body.finalize){assert.deepEqual(body.priorityIds,[]);return Response.json({state:'ready',complete:true,inventoryVersion:'v2',readyCount:1,items:[],manifest:[{id:'a.png',revision:'r'}],nextOffset:1,errors:[]});}
  return Response.json({state:'ready',complete:true,inventoryVersion:'v2',inventory:['a.png'],readyCount:1,items:[],nextOffset:1,errors:[]});
 };
 const result=await api.readBackgroundCharacterCatalog(init,{globals,fetchImpl,currentAvatar:'b.png'});
 assert.deepEqual(result.data.map(x=>x.avatar),['a.png']);
 await gate.attach({characters:result.data,normalize:x=>x,render:async()=>{},commitComplete:async ids=>assert.deepEqual(ids,['a.png'])});await gate.ready;
 assert.equal(requests,3);assert.equal(gate.complete,true);assert.match(gate.notice,/角色已移除/);
});

test('background HTTP failures localize both prefix and status while preserving the status number', async t=>{
 const {createI18n}=await import('../frontend/i18n.js');
 const fs=await import('node:fs/promises');
 const dom=new JSDOM('',{url:'https://example.test/'});t.after(()=>dom.window.close());const globals=dom.window;
 const localization=createI18n({globals,loadLocale:async code=>JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url),'utf8'))});
 globals[Symbol.for('tavernSprint.i18n')]=localization; await localization.setLanguage('en');
 globals.__tavernSprintPlan=Promise.resolve(plan);await api.prepareCharacterBackground({globals});
 await assert.rejects(api.readBackgroundCharacterCatalog(init,{globals,fetchImpl:async()=>new Response('',{status:500})}),error=>{
  assert.match(error.message,/500/);assert.doesNotMatch(error.message,/[\u3400-\u9fff]/u);return true;
 });
});
