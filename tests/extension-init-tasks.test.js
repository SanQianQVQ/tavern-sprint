import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const mod=await import('../frontend/extension-init-tasks.js').catch(()=>({}));
const plan=enabled=>({providers:{extensionInitTasks:enabled?'tavern':'native'},capabilities:{extensionInitTasks:{supported:true}}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('registered panel defers only when opted in, mounts once on first open, and disposes owned DOM',async t=>{
 assert.equal(typeof mod.createExtensionInitApi,'function');const dom=new JSDOM('<button id="open">Open</button><section id="panel"></section>');t.after(()=>dom.window.close());
 const api=mod.createExtensionInitApi({planPromise:plan(true)});let mounts=0;
 const panel=api.registerPanel({id:'test-extension/settings',mount({signal}){assert.equal(signal.aborted,false);mounts++;dom.window.document.querySelector('#panel').textContent='Settings';return()=>{dom.window.document.querySelector('#panel').textContent='';};}});
 dom.window.document.querySelector('#open').addEventListener('click',()=>panel.open());await tick();assert.equal(mounts,0);assert.equal(panel.snapshot().state,'waiting');
 dom.window.document.querySelector('#open').click();await panel.open();assert.equal(mounts,1);assert.equal(dom.window.document.querySelector('#panel').textContent,'Settings');assert.throws(()=>api.registerPanel({id:'test-extension/settings',mount(){}}),/registered/);
 panel.dispose();assert.equal(dom.window.document.querySelector('#panel').textContent,'');assert.equal(panel.snapshot().state,'disposed');await assert.rejects(panel.open(),{name:'AbortError'});
});
test('missing or rejected plan and default-off run normal mounts; mount failures remain observable',async()=>{
 assert.equal(typeof mod.createExtensionInitApi,'function');
 for(const factory of [()=>undefined,()=>plan(false),()=>Promise.reject(Error('missing'))]){const api=mod.createExtensionInitApi({planPromise:factory()});let mounted=false;const panel=api.registerPanel({id:'extension/settings',mount(){mounted=true;}});await tick();assert.equal(mounted,true);await panel.open();api.dispose();}
 const errors=[];const api=mod.createExtensionInitApi({planPromise:plan(true)});const panel=api.registerPanel({id:'extension/error',mount(){throw Error('mount failed');},onError:error=>errors.push(error.message)});await assert.rejects(panel.open(),/mount failed/);assert.deepEqual(errors,['mount failed']);assert.equal(panel.snapshot().state,'failed');
});
test('history tasks yield in bounded batches, replace previous chat work and never process stale nodes',async()=>{
 assert.equal(typeof mod.createExtensionInitApi,'function');let release;const painted=[];
 const api=mod.createExtensionInitApi({planPromise:plan(true),yieldTask:()=>new Promise(resolve=>release=resolve)});
 const old=api.runBatch({id:'extension/chat-history',items:Array.from({length:40},(_,i)=>i),run:item=>painted.push(item)});
 await tick();assert.equal(painted.length,16);assert.equal(old.snapshot().state,'running');
 const next=api.runBatch({id:'extension/chat-history',items:['new-chat'],run:item=>painted.push(item)});release();await assert.rejects(old.done,{name:'AbortError'});await next.done;assert.equal(painted.at(-1),'new-chat');assert.equal(painted.length,17);
 const abort=new AbortController();abort.abort();const cancelled=api.runBatch({id:'extension/cancelled',items:[1],run:()=>assert.fail('cancelled work ran'),signal:abort.signal});await assert.rejects(cancelled.done,{name:'AbortError'});
});
test('native batching mode preserves order without yielding; errors are reported and done rejects',async()=>{
 assert.equal(typeof mod.createExtensionInitApi,'function');const results=[],errors=[];
 const api=mod.createExtensionInitApi({planPromise:plan(false),yieldTask:()=>assert.fail('disabled scheduler yielded')});const task=api.runBatch({id:'native/history',items:[1,2,3],run:item=>results.push(item)});await task.done;assert.deepEqual(results,[1,2,3]);
 const failing=api.runBatch({id:'native/failure',items:[1],run(){throw Error('draw failed');},onError:error=>errors.push(error.message)});await assert.rejects(failing.done,/draw failed/);assert.deepEqual(errors,['draw failed']);assert.equal(failing.snapshot().state,'failed');
});

test('fixture extension keeps new-message listeners eager and uses first-open panel plus cancellable history',async t=>{
 const fs=await import('node:fs/promises');const source=await fs.readFile(new URL('./fixtures/cooperative-extension/index.js',import.meta.url),'utf8');
 const dom=new JSDOM('<div id="extensions_settings2"></div><div id="chat">'+Array.from({length:40},()=>'<div class="mes"><div class="mes_text">history</div></div>').join('')+'</div>');t.after(()=>dom.window.close());
 let release;const globals=dom.window,listeners=new Map();globals.tavernSprintInit=mod.createExtensionInitApi({planPromise:plan(true),globals,yieldTask:()=>new Promise(resolve=>release=resolve)});
 const eventTypes={CHAT_CHANGED:'chat',CHARACTER_MESSAGE_RENDERED:'message'};
 const SillyTavern={getContext:()=>({eventTypes,eventSource:{on:(name,fn)=>listeners.set(name,fn),removeListener:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}}})};
 new Function('globalThis','document','SillyTavern',source)(globals,globals.document,SillyTavern);
 await tick();assert.equal(globals.__tavernSprintInitFixture.snapshot().mounts,0);assert.equal(globals.document.querySelectorAll('[data-cooperative-enhanced]').length,16);assert.equal(listeners.size,2);
 globals.document.querySelector('#ts-cooperative-fixture button').click();await globals.__tavernSprintInitFixture.panel.open();assert.equal(globals.__tavernSprintInitFixture.snapshot().mounts,1);
 const old=globals.document.querySelector('#chat .mes_text');globals.document.querySelector('#chat').innerHTML='<div class="mes"><div class="mes_text">new chat</div></div>';listeners.get('chat')();release();await globals.__tavernSprintInitFixture.settled();assert.equal(globals.document.querySelector('#chat .mes_text').dataset.cooperativeEnhanced,'true');assert.equal(old.isConnected,false);
 globals.__tavernSprintInitFixture.dispose();assert.equal(listeners.size,0);assert.equal(globals.document.querySelector('#ts-cooperative-fixture'),null);
});

test('a throwing panel cleanup and error observer cannot block other cleanup or batch cancellation',async()=>{
 const warnings=[],cleaned=[];let release;
 const api=mod.createExtensionInitApi({planPromise:plan(true),globals:{console:{warn:(...args)=>warnings.push(args)},setTimeout},yieldTask:()=>new Promise(resolve=>release=resolve)});
 const broken=api.registerPanel({id:'broken/settings',mount:()=>()=>{cleaned.push('broken');throw Error('cleanup failed');},onError:()=>{throw Error('observer failed');}});
 const good=api.registerPanel({id:'good/settings',mount:()=>()=>cleaned.push('good')});await Promise.all([broken.open(),good.open()]);
 const batch=api.runBatch({id:'history',items:Array.from({length:20},(_,i)=>i),run(){}});await tick();
 assert.doesNotThrow(()=>api.dispose());release();await assert.rejects(batch.done,{name:'AbortError'});
 assert.deepEqual(cleaned,['broken','good']);assert.deepEqual(api.snapshot().panels,[]);assert.deepEqual(api.snapshot().tasks,[]);assert.equal(warnings.length,1);assert.equal(warnings[0].at(-1).message,'observer failed');
 api.dispose();assert.deepEqual(cleaned,['broken','good']);
});

test('account change still aborts configuration and clears private readers when a registered cleanup fails',async t=>{
 const {installRuntime}=await import('../frontend/runtime.js');const dom=new JSDOM('<div id="chat"></div>',{url:'http://localhost/'});t.after(()=>dom.window.close());
 const globals=dom.window,cleared=[];Object.assign(globals,{Request,Response,Headers,structuredClone,fetch:async()=>new Response(null,{status:204})});
 globals.tavernSprintInit=mod.createExtensionInitApi({planPromise:plan(true),globals});
 const panel=globals.tavernSprintInit.registerPanel({id:'broken/settings',mount:()=>()=>{throw Error('cleanup failed');},onError:()=>{}});await panel.open();
 for(const name of ['__tavernSprintPresetCatalog','__tavernSprintQuickReplies','__tavernSprintQuickReplyLifecycle','__tavernSprintCharacterSearch'])globals[name]={dispose:()=>cleared.push(name)};
 const runtime=installRuntime({globals,configurationWrites:true});t.after(()=>runtime.dispose());
 assert.equal((await globals.fetch('/api/users/logout',{method:'POST'})).status,204);
 assert.equal(runtime.configurationSignal.aborted,true);assert.equal(cleared.length,4);assert.deepEqual(globals.tavernSprintInit.snapshot().panels,[]);
});
test('consent withdrawal switches scheduling to native without removing another extension panel',async()=>{
 const api=mod.createExtensionInitApi({planPromise:plan(true)});let mounted=0,cleaned=0;
 const panel=api.registerPanel({id:'other/settings',mount(){mounted++;return()=>cleaned++;}});await tick();assert.equal(mounted,0);
 api.disable();await panel.open();assert.equal(mounted,1);assert.equal(cleaned,0);assert.equal(api.snapshot().enabled,false);assert.equal(api.snapshot().disposed,false);
 const later=api.registerPanel({id:'later/settings',mount(){mounted++;}});await tick();assert.equal(mounted,2);await later.open();
});
