import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { EventEmitter } from 'node:events';
import { createDiagnostics } from '../frontend/diagnostics.js';
import { createI18n } from '../frontend/i18n.js';
import { unzipSync, strFromU8 } from '../frontend/vendor/fflate.js';
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
function setup(t,fetchImpl=async()=>Response.json({format:1,version:'0.1.21',log:{entries:[]}}),state={runtime:{active:true}}) {
    const dom=new JSDOM('<section></section>',{url:'https://example.test'});t.after(()=>dom.window.close());const w=dom.window;
    let blob,downloads=0,confirms=0;const events=new EventEmitter();
    w.Blob=Blob;w.fetch=fetchImpl;w.URL.createObjectURL=value=>{blob=value;return 'blob:test';};w.URL.revokeObjectURL=()=>{};
    w.HTMLAnchorElement.prototype.click=function(){downloads++;assert.match(this.download,/\.zip$/);};w.confirm=()=>{confirms++;return true;};
    const context={chat:[{mes:'PRIVATE CHAT'}],characters:[{name:'PRIVATE CARD'}],characterId:0,eventSource:events,eventTypes:{GENERATE_AFTER_DATA:'data',CHAT_CHANGED:'changed'}};
    const controller=new AbortController(),d=w.document;
    const diagnostics=createDiagnostics({container:d.querySelector('section'),globals:w,getContext:()=>context,signal:controller.signal,i18n:createI18n({globals:w,loadLocale:async()=>({})}),read:()=>state});
    t.after(()=>diagnostics.dispose());
    return {w,d,events,controller,diagnostics,get downloads(){return downloads;},get confirms(){return confirms;},files:async()=>Object.fromEntries(Object.entries(unzipSync(new Uint8Array(await blob.arrayBuffer()))).map(([name,value])=>[name,strFromU8(value)]))};
}
test('one click downloads default ZIP, opt-ins start unchecked and require explicit confirmation',async t=>{
    const env=setup(t);const button=env.d.querySelector('.ts-debug-export');
    assert.ok([...env.d.querySelectorAll('[data-debug]')].every(input=>!input.checked));
    button.click();assert.equal(button.disabled,true);await tick();assert.equal(env.downloads,1);assert.equal(env.confirms,0);
    let files=await env.files();assert.ok(!files['chat.json']);assert.ok(!JSON.stringify(files).includes('PRIVATE'));
    for(const input of env.d.querySelectorAll('[data-debug]')){input.checked=true;input.dispatchEvent(new env.w.Event('change',{bubbles:true}));}
    env.events.emit('data',{prompt:'PRIVATE REQUEST',api_key:'CREDENTIAL'});button.click();await tick();
    assert.equal(env.confirms,1);files=await env.files();assert.match(files['chat.json'],/PRIVATE CHAT/);assert.match(files['character.json'],/PRIVATE CARD/);assert.match(files['requests.json'],/PRIVATE REQUEST/);assert.ok(!JSON.stringify(files).includes('CREDENTIAL'));
    assert.ok([...env.d.querySelectorAll('[data-debug]')].every(input=>!input.checked));assert.equal(env.events.listenerCount('data'),0);
});
test('failed download recovers button and identity abort prevents delayed sensitive export',async t=>{
    const env=setup(t);env.w.URL.createObjectURL=()=>{throw new Error('download blocked');};
    env.d.querySelector('.ts-debug-export').click();await tick();assert.equal(env.downloads,0);assert.equal(env.d.querySelector('.ts-debug-export').disabled,false);assert.equal(env.d.querySelector('.ts-debug-feedback').dataset.tone,'error');
    let resolve;env.w.fetch=()=>new Promise(r=>{resolve=r;});env.d.querySelector('.ts-debug-export').click();await tick();env.controller.abort();resolve(Response.json({format:1}));await tick();
    assert.equal(env.downloads,0);assert.equal(env.d.querySelector('.ts-debug-export').disabled,true);
});


test('thumbnail counters coexist with ZIP export and disabled provider metadata stays available',async t=>{
    const state={runtime:{active:true,providers:{thumbnailCache:'tavern'}},features:[{id:'thumbnailCache',label:'缩略图本地缓存',provider:'tavern',savedProvider:'tavern',status:{state:'active',label:'运行中'}}]};
    const env=setup(t,undefined,state),stats={hits:2,savedBytes:830,networkRequests:3,bypasses:0,refreshes:1,refreshFailures:0,file:'PRIVATE FILE'};
    env.w.__tavernSprintAssetCache={snapshot:()=>({active:true,thumbnails:stats})};
    env.diagnostics.refresh();env.d.querySelector('.ts-debug-export').click();await tick();
    let files=await env.files(),diagnostics=JSON.parse(files['diagnostics.json']);
    assert.deepEqual(diagnostics.snapshots['缩略图本地缓存'],{hits:2,savedBytes:830,networkRequests:3,bypasses:0,refreshes:1,refreshFailures:0});
    assert.ok(!JSON.stringify(files).includes('PRIVATE FILE'));
    state.runtime.providers.thumbnailCache='native';state.features[0].provider='native';state.features[0].savedProvider='native';state.features[0].status.state='inactive';
    env.diagnostics.refresh();assert.doesNotMatch(env.d.querySelector('.ts-diagnostic-features').textContent,/缩略图/);
    env.d.querySelector('.ts-debug-export').click();await tick();files=await env.files();diagnostics=JSON.parse(files['diagnostics.json']);
    assert.equal(diagnostics.features[0].provider,'native');assert.equal(diagnostics.snapshots['缩略图本地缓存'],undefined);
});
