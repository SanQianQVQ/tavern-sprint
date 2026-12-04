import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
const api = await import('../server/startup-parallel-patch.js').catch(() => ({}));
const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/startup-parallel-native.json.gz',import.meta.url))));
const scripts = ['public/scripts/templates.js','public/scripts/system-messages.js','public/scripts/extensions.js'];
async function fixture(t) {
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'startup-parallel-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 for(const [file,source] of Object.entries(native)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source,{mode:0o640});}return root;
}

test('real 1.19.1 source installs idempotently, detects partial support and restores unrelated edits and modes',async t=>{
 assert.equal(typeof api.installStartupParallelPatch,'function');const root=await fixture(t);
 assert.equal((await api.startupParallelPatchStatus(root)).supported,false);
 assert.equal((await api.installStartupParallelPatch(root)).supported,true);
 const first=await Promise.all(scripts.map(file=>fs.readFile(path.join(root,file),'utf8')));
 assert.equal((await api.startupParallelPatchStatus(root)).supported,true);assert.equal((await api.installStartupParallelPatch(root)).supported,true);
 assert.deepEqual(await Promise.all(scripts.map(file=>fs.readFile(path.join(root,file),'utf8'))),first);
 await fs.writeFile(path.join(root,scripts[1]),native[scripts[1]]);assert.equal((await api.startupParallelPatchStatus(root)).supported,false);
 assert.equal((await api.installStartupParallelPatch(root)).supported,true);
 for(const file of scripts)await fs.appendFile(path.join(root,file),'\n// unrelated edit\n');
 await api.removeStartupParallelPatch(root);
 for(const file of scripts){assert.equal(await fs.readFile(path.join(root,file),'utf8'),native[file]+'\n// unrelated edit\n');assert.equal((await fs.stat(path.join(root,file))).mode&0o777,0o640);}
 await api.removeStartupParallelPatch(root);
});
test('source drift rejects the isolated capability before editing any consumer and modified patches refuse destructive removal',async t=>{
 assert.equal(typeof api.installStartupParallelPatch,'function');
 for(const file of scripts){const root=await fixture(t);await fs.writeFile(path.join(root,file),native[file].replace('renderTemplateAsync','renderChangedTemplateAsync'));assert.equal((await api.installStartupParallelPatch(root)).supported,false);for(const other of scripts.filter(value=>value!==file))assert.equal(await fs.readFile(path.join(root,other),'utf8'),native[other]);}
 const root=await fixture(t);await api.installStartupParallelPatch(root);
 const file=path.join(root,scripts[1]);await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace('tavernSprintSources?.dispose();','tavernSprintSources?.changedDispose();'));
 const before=await Promise.all(scripts.map(file=>fs.readFile(path.join(root,file),'utf8')));assert.equal((await api.startupParallelPatchStatus(root)).supported,false);await assert.rejects(api.removeStartupParallelPatch(root),/modified/i);assert.deepEqual(await Promise.all(scripts.map(file=>fs.readFile(path.join(root,file),'utf8'))),before);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const helpers = await import('../frontend/startup-parallel.js');
const helperUrl = new URL('../frontend/startup-parallel.js',import.meta.url).href;
async function executeNative(root, kind, enabled, { fail, cached = false, helperLocation = helperUrl } = {}) {
 const trace=[],requests=[],waiting=[];let active=0,peak=0,rounds=0;
 const originalFetch=globalThis.fetch, originalPlan=globalThis.__tavernSprintPlan;
 globalThis.__tavernSprintPlan=Promise.resolve({providers:{startupParallel:enabled?'tavern':'native'},capabilities:{startupParallel:{supported:true}}});
 const load=url=>new Promise((resolve,reject)=>{requests.push(url);active++;peak=Math.max(peak,active);waiting.push(()=>{active--;if(url===fail)reject(Error('unavailable'));else resolve(native[`public${url}`]);});});
 globalThis.fetch=async url=>new Response(await load(url));
 class Request {
  open(method,url){this.url=url;}
  send(){load(this.url).then(text=>{this.status=200;this.responseText=text;this.onload();},()=>{this.status=404;this.statusText='Not Found';this.onerror();});}
 }
 const identify=text=>Object.keys(native).find(key=>key.endsWith('.html')&&native[key]===text)?.split('/').at(-1);
 const Handlebars={compile(text){const id=identify(text);trace.push(['compile',id]);return data=>{trace.push(['render',id,structuredClone(data)]);return text.replaceAll('{{displayVersion}}',String(data.displayVersion));};}};
 const DOMPurify={sanitize(text){trace.push(['sanitize']);return text;}},applyLocale=text=>{trace.push(['locale']);return text;};
 const errors=[];const toastr={error(...args){errors.push(args);}};
 const templateSource=(await fs.readFile(path.join(root,scripts[0]),'utf8')).replace(/^import .*;$/gm,'').replaceAll('export ','').replace('/api/plugins/tavern-sprint/assets/frontend/startup-parallel.js',helperLocation);
 const templates=new Function('DOMPurify','Handlebars','applyLocale','XMLHttpRequest','toastr','console',templateSource+'\nreturn {renderTemplateAsync,prepare:typeof prepareStartupTemplates=== "function" ? prepareStartupTemplates : undefined};')(DOMPurify,Handlebars,applyLocale,Request,toastr,{debug(){},error(){},warn(){}});
 let result;
 const run=async()=>{
  if(kind==='system'){
   const full=await fs.readFile(path.join(root,scripts[1]),'utf8');const from=full.indexOf('export async function initSystemMessages() {'),to=full.indexOf('\n\n\n/**',from);
   const fn=full.slice(from,to).replace('export ','');const system_messages={},SAFETY_CHAT=[];
   const init=new Function('renderTemplateAsync','prepareStartupTemplates','lodash','systemUserName','system_avatar','displayVersion','system_messages','SAFETY_CHAT','getMessageTimeStamp','t',fn+'\nreturn initSystemMessages;')(templates.renderTemplateAsync,templates.prepare,{merge:(a,b)=>({...a,...b,extra:{...a.extra,...b.extra}})},'System','avatar','1.19.1',system_messages,SAFETY_CHAT,()=>123,strings=>strings[0]);
   await init();if(cached)await init();result={system_messages,SAFETY_CHAT};
  } else {
   const full=await fs.readFile(path.join(root,scripts[2]),'utf8');const from=full.indexOf('async function addExtensionsButtonAndMenu() {'),to=full.indexOf('\nfunction notifyUpdatesInputHandler()',from);const fn=full.slice(from,to);
   const $=selector=>({append(html){trace.push(['append',typeof selector==='string'?selector:'body',html]);},get(){return selector;},on(event){trace.push(['on',typeof selector==='string'?selector:'element',event]);}});
   const init=new Function('renderTemplateAsync','prepareStartupTemplates','$','document','Popper','animation_duration',fn+'\nreturn addExtensionsButtonAndMenu;')(templates.renderTemplateAsync,templates.prepare,$,{body:{}},{createPopper(){trace.push(['popper']);return {update(){}};}},100);
   await init();result={};
  }
 };
 let done=false,error;const pending=run().then(()=>{done=true;},err=>{done=true;error=err;});
 try {
  while(!done){await flush();if(done)break;if(waiting.length){rounds++;for(const finish of waiting.splice(0))finish();}else await flush();if(rounds>30)throw Error('native consumer stalled');}
  await pending;if(error)throw error;
  return {trace,requests,result,errors,rounds,peak};
 } finally {helpers.disposeStartupTemplates();globalThis.fetch=originalFetch;globalThis.__tavernSprintPlan=originalPlan;}
}

test('real native system and wand consumers preserve compile, localization, state and DOM order while source waits overlap',async t=>{
 const root=await fixture(t);
 const baselineSystem=await executeNative(root,'system',false),baselineWand=await executeNative(root,'wand',false);
 assert.equal((await api.installStartupParallelPatch(root)).supported,true);
 for(const [kind,baseline,rounds] of [['system',baselineSystem,3],['wand',baselineWand,1]]){
  const parallel=await executeNative(root,kind,true);
  assert.deepEqual(parallel.trace,baseline.trace);assert.deepEqual(parallel.result,baseline.result);assert.deepEqual(parallel.requests,baseline.requests);assert.equal(parallel.peak,2);assert.equal(parallel.rounds,rounds);assert.equal(baseline.rounds,rounds*2);
  const disabled=await executeNative(root,kind,false);assert.deepEqual(disabled.trace,baseline.trace);assert.deepEqual(disabled.requests,baseline.requests);assert.equal(disabled.peak,1);assert.equal(disabled.rounds,baseline.rounds);
 }
 const cached=await executeNative(root,'system',true,{cached:true});assert.equal(cached.requests.length,6,'native compiled cache must not trigger repeated source prefetch');assert.equal(cached.trace.filter(entry=>entry[0]==='compile').length,6);
});
test('native per-template error handling continues later system messages without retrying a failed prefetch',async t=>{
 const root=await fixture(t);const fail='/scripts/templates/hotkeys.html';
 const baseline=await executeNative(root,'system',false,{fail});await api.installStartupParallelPatch(root);const parallel=await executeNative(root,'system',true,{fail});
 assert.deepEqual(parallel.result,baseline.result);assert.deepEqual(parallel.trace,baseline.trace);assert.deepEqual(parallel.errors,baseline.errors);assert.equal(parallel.requests.filter(url=>url===fail).length,1);assert.equal(parallel.requests.length,6);
});


test('an unavailable optional helper keeps native system messages and wand initialization working',async t=>{
 const root=await fixture(t);
 const baselines={system:await executeNative(root,'system',false),wand:await executeNative(root,'wand',false)};
 await api.installStartupParallelPatch(root);
 for(const kind of ['system','wand']){
  const fallback=await executeNative(root,kind,true,{helperLocation:new URL('file://'+root+'/missing-helper.mjs').href});
  assert.deepEqual(fallback.result,baselines[kind].result);assert.deepEqual(fallback.trace,baselines[kind].trace);
  assert.deepEqual(fallback.requests,baselines[kind].requests);assert.equal(fallback.rounds,baselines[kind].rounds);assert.equal(fallback.peak,1);
 }
});
