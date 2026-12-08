import { TERMS_VERSION } from '../shared/terms.js';
const acceptedResponse = (value, options, scope='test-user') => Response.json({...value,consent:{activation:{state:'active'},version:TERMS_VERSION,accepted:true,deploymentAccepted:true,scope}},options);
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as early from '../frontend/early.js';
const { preloadModules } = early;
test('preloads unique same-origin URLs without executing and bounds concurrent work', async () => {
 const {document,Event} = new JSDOM('',{url:'http://localhost/'}).window;
 document.defaultView.DOMTokenList.prototype.supports = () => true;
 const promise = preloadModules(['/a.js','/b.js','/a.js','https://other.test/no.js','/c.js'],document,2);
 assert.equal(document.querySelectorAll('link').length,2);
 document.querySelector('link').dispatchEvent(new Event('load'));
 await Promise.resolve(); await Promise.resolve();
 assert.equal(document.querySelectorAll('link').length,3);
 for(const node of document.querySelectorAll('link')) node.dispatchEvent(new Event('load'));
 assert.equal((await promise).requested,3);
 assert.equal(document.querySelectorAll('script').length,0);
});
test('supports the mjs URLs present in a module graph', async () => {
 const {document,Event} = new JSDOM('',{url:'http://localhost/'}).window;
 document.defaultView.DOMTokenList.prototype.supports = () => true;
 const promise = preloadModules(['/module.mjs?v=1'],document);
 assert.equal(document.querySelectorAll('link').length,1);
 document.querySelector('link').dispatchEvent(new Event('load'));
 assert.equal((await promise).requested,1);
});

test('core configuration and preloads do not wait for the extension plan', async () => {
 const {document,Event} = new JSDOM('',{url:'http://localhost/'}).window;
 document.defaultView.DOMTokenList.prototype.supports = () => true;
 let finishExtensions;
 const calls=[];
 assert.equal(typeof early.startPreloading,'function');
 const running=early.startPreloading(document,async (url, options)=>{
  calls.push([url,new Headers(options.headers).get('X-TavernSprint-Config-Scope')]);
  if(url.endsWith('/core'))return acceptedResponse({core:['/core.js'],extensions:[],providers:{extensionPreload:'tavern'},capabilities:{extensionPreload:{supported:true}}});
  return new Promise(resolve=>{finishExtensions=resolve;});
 });
 const plan=await running.plan;
 assert.deepEqual(plan.core,['/core.js']);
 assert.equal(document.querySelector('link').getAttribute('href'),'/core.js');
 finishExtensions(acceptedResponse({extensions:['/core.js','/extension.js']}));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(document.querySelectorAll('link').length,1);
 document.querySelector('link').dispatchEvent(new Event('load'));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(document.querySelectorAll('link').length,2);
 document.querySelector('link[href="/extension.js"]').dispatchEvent(new Event('load'));
 assert.deepEqual(await running.preload,{requested:2,failed:0,core:{requested:1,failed:0},extensions:{requested:1,failed:0}});
 assert.deepEqual(calls,[['/api/plugins/tavern-sprint/plan/core',null],['/api/plugins/tavern-sprint/plan/extensions','test-user']]);
});

test('the extension plan never preloads another account’s resources', async t => {
 const dom=new JSDOM('',{url:'http://localhost/'}), {document,Event,MutationObserver}=dom.window;
 dom.window.DOMTokenList.prototype.supports=()=>true;
 const observer=new MutationObserver(()=>document.querySelectorAll('link').forEach(link=>link.dispatchEvent(new Event('load'))));
 observer.observe(document.head,{childList:true});
 t.after(()=>{observer.disconnect();dom.window.close();});
 const calls=[];
 const running=early.startPreloading(document,async (url, options)=>{
  calls.push(new Headers(options.headers).get('X-TavernSprint-Config-Scope'));
  return url.endsWith('/core')
   ? acceptedResponse({core:[],providers:{extensionPreload:'tavern'},capabilities:{extensionPreload:{supported:true}}})
   : acceptedResponse({extensions:['/other-account.js']},undefined,'other-user');
 },{globals:{}});
 await running.plan;
 await assert.rejects(running.preload,{status:409});
 assert.deepEqual(calls,[null,'test-user']);
 assert.equal(document.querySelector('link[href="/other-account.js"]'),null);
});

test('disabled extension preload makes no extension plan request', async () => {
 const {document} = new JSDOM('',{url:'http://localhost/'}).window;
 document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const calls=[];
 assert.equal(typeof early.startPreloading,'function');
 const running=early.startPreloading(document,async url=>{
  calls.push(url);return acceptedResponse({core:[],extensions:[],providers:{extensionPreload:'native'},capabilities:{extensionPreload:{supported:true}}});
 });
 assert.deepEqual(await running.preload,{requested:0,failed:0,core:{requested:0,failed:0},extensions:{requested:0,failed:0}});
 assert.deepEqual(calls,['/api/plugins/tavern-sprint/plan/core']);
});

test('private cache installs before plan consumers, without delaying core downloads',async()=>{
 const {document,Event}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 let release,installed=false;const imports=[];
 const running=early.startPreloading(document,async()=>acceptedResponse({core:['/core.js'],providers:{worldCache:'tavern'},capabilities:{worldCache:{supported:true}}}),{globals:{indexedDB:{}},importModule:async url=>{imports.push(url);await new Promise(resolve=>release=resolve);return {installPrivateDataCache(){installed=true;}};}});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(document.querySelector('link').href,'http://localhost/core.js');assert.equal(installed,false);
 release();await running.plan;assert.equal(installed,true);assert.deepEqual(imports,['./private-data.js']);
 document.querySelector('link').dispatchEvent(new Event('load'));await running.preload;
});
test('special prefetch discovers eligible extensions without preloading their JavaScript',async()=>{
 const {document}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 let prepared;const globals={};
 const running=early.startPreloading(document,async url=>acceptedResponse(url.endsWith('/core')?{core:[],providers:{silencePreload:'tavern'},capabilities:{}}:{extensions:['/scripts/extensions/third-party/Extension-Silence/index.js'],styles:[]}),{globals,importModule:async()=>({installAssetCache:()=>({prepare:async value=>prepared=value})})});
 await running.preload;await globals.__tavernSprintAssetWarmup;assert.equal(document.querySelectorAll('link').length,0);assert.equal(prepared.modules.length,1);
});
test('CSS preload downloads without applying the stylesheet',async()=>{
 const {document,Event}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const pending=early.preloadStyles(['/style.css','/not.js','https://other.test/style.css'],document);
 const link=document.querySelector('link');assert.equal(link.rel,'preload');assert.equal(link.as,'style');assert.equal(document.querySelector('link[rel=stylesheet]'),null);link.dispatchEvent(new Event('load'));assert.equal((await pending).requested,1);
});
test('the character resource cache independently connects the early worker', async () => {
 const { document } = new JSDOM('', { url: 'https://st.test/' }).window, globals = {};
 let installed = false;
 const running = early.startPreloading(document, async () => acceptedResponse({
  core: [], providers: { characterResourceCache: 'tavern', extensionPreload: 'native' }, capabilities: {},
 }), { globals, importModule: async () => ({ installAssetCache() { installed = true; return { prepare() {} }; } }) });
 await running.preload;
 assert.equal(installed, true);
});
test('Silence-only warmup waits for native core module loading when modulepreload is off',async()=>{
 const {document,Event}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 let readyState='loading',prepared=false;Object.defineProperty(document,'readyState',{get:()=>readyState});
 const globals={};const running=early.startPreloading(document,async url=>acceptedResponse(url.endsWith('/core')?{core:[],providers:{corePreload:'native',silencePreload:'tavern'},capabilities:{}}:{extensions:['/scripts/extensions/third-party/Extension-Silence/index.js'],styles:[]}),{globals,importModule:async()=>({installAssetCache:()=>({prepare:async()=>{prepared=true;}})})});
 await running.preload;await new Promise(resolve=>setImmediate(resolve));assert.equal(prepared,false);
 readyState='interactive';document.dispatchEvent(new Event('DOMContentLoaded'));await globals.__tavernSprintAssetWarmup;assert.equal(prepared,true);
});

test('optional private cache download failure preserves the startup plan and disables only private caches',async()=>{
 const {document}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const running=early.startPreloading(document,async()=>acceptedResponse({core:[],providers:{worldCache:'tavern',presetCache:'tavern',extensionPreload:'native'},capabilities:{worldCache:{supported:true},presetCache:{supported:true},extensionPreload:{supported:true}}}),{globals:{indexedDB:{},console:{warn(){}}},importModule:async()=>{throw new TypeError('Module download failed');}});
 const plan=await running.plan;assert.equal(plan.providers.worldCache,'native');assert.equal(plan.providers.presetCache,'native');assert.equal(plan.capabilities.worldCache.supported,false);assert.equal(plan.capabilities.extensionPreload.supported,true);await running.preload;
});

for(const mode of ['enabled','native','unsupported'])test(`active API flag is published before plan consumers and remains native while unresolved: ${mode}`,async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());
 const {document}=dom.window;dom.window.DOMTokenList.prototype.supports=()=>true;
 const globals={__tavernSprintActiveApiStatus:true};let respond;
 const running=early.startPreloading(document,()=>new Promise(resolve=>{respond=resolve;}),{globals});
 assert.equal(globals.__tavernSprintActiveApiStatus,false);
 const consume=running.plan.then(plan=>{
  assert.equal(globals.__tavernSprintActiveApiStatus,mode==='enabled');
  return plan;
 });
 respond(acceptedResponse({core:[],providers:{activeApiStatus:mode==='native'?'native':'tavern'},capabilities:{activeApiStatus:{supported:mode!=='unsupported'}}}));
 await consume;await running.preload;
});
test('active API flag waits for final plan publication without delaying configuration controls',async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());dom.window.DOMTokenList.prototype.supports=()=>true;
 const globals={indexedDB:{}};let release,consumed=false;
 const running=early.startPreloading(dom.window.document,async()=>acceptedResponse({core:[],providers:{activeApiStatus:'tavern',worldCache:'tavern'},capabilities:{activeApiStatus:{supported:true},worldCache:{supported:true}}}),{globals,importModule:()=>new Promise(resolve=>{release=()=>resolve({installPrivateDataCache(){}});})});
 const consumer=running.plan.then(()=>{consumed=true;assert.equal(globals.__tavernSprintActiveApiStatus,true);});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(consumed,false);assert.equal(globals.__tavernSprintActiveApiStatus,false);
 release();await consumer;await running.preload;
});

for(const mode of ['enabled','native','unsupported'])test(`chat depth flag is independent and published before plan consumers: ${mode}`,async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());dom.window.DOMTokenList.prototype.supports=()=>true;
 const globals={__tavernSprintChatDepth:true};let respond;
 const running=early.startPreloading(dom.window.document,()=>new Promise(resolve=>{respond=resolve;}),{globals});
 assert.equal(globals.__tavernSprintChatDepth,false);
 const consumer=running.plan.then(()=>{
  assert.equal(globals.__tavernSprintChatDepth,mode==='enabled');
  assert.equal(globals.__tavernSprintActiveApiStatus,false);
 });
 respond(acceptedResponse({core:[],providers:{chatDepth:mode==='native'?'native':'tavern',activeApiStatus:'native'},capabilities:{chatDepth:{supported:mode!=='unsupported'},activeApiStatus:{supported:true}}}));
 await consumer;await running.preload;
});

for(const mode of ['enabled','native','unsupported'])test(`Markdown span flag is published independently before plan consumers: ${mode}`,async t=>{
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());dom.window.DOMTokenList.prototype.supports=()=>true;
 const globals={__tavernSprintMarkdownSpanScan:true};let respond;
 const running=early.startPreloading(dom.window.document,()=>new Promise(resolve=>{respond=resolve;}),{globals});
 assert.equal(globals.__tavernSprintMarkdownSpanScan,false);
 const consumer=running.plan.then(()=>{
  assert.equal(globals.__tavernSprintMarkdownSpanScan,mode==='enabled');
  assert.equal(globals.__tavernSprintChatDepth,false);
 });
 respond(acceptedResponse({core:[],providers:{markdownSpanScan:mode==='native'?'native':'tavern',chatDepth:'native'},capabilities:{markdownSpanScan:{supported:mode!=='unsupported'},chatDepth:{supported:true}}}));
 await consumer;await running.preload;
});

for (const mode of ['enabled', 'native', 'unsupported']) test(`chat batching flag is published before plan consumers: ${mode}`, async t => {
 const dom = new JSDOM('', { url: 'http://localhost/' });
 t.after(() => dom.window.close());
 dom.window.DOMTokenList.prototype.supports = () => true;
 const globals = dom.window; globals.__tavernSprintChatRenderBatch = true;
 let respond;
 const running = early.startPreloading(dom.window.document, () => new Promise(resolve => { respond = resolve; }), { globals });
 assert.equal(globals.__tavernSprintChatRenderBatch, false);
 const consumer = running.plan.then(() => {
  assert.equal(globals.__tavernSprintChatRenderBatch, mode === 'enabled');
  assert.equal(globals.__tavernSprintMarkdownSpanScan, false);
 });
 respond(acceptedResponse({ core: [], providers: { chatRenderBatch: mode === 'native' ? 'native' : 'tavern' }, capabilities: { chatRenderBatch: { supported: mode !== 'unsupported' } } }));
 await consumer;
 await running.preload;
});

for (const mode of ['enabled', 'native', 'unsupported']) test(`helper event cleanup flag is independently published: ${mode}`, async t => {
 const dom = new JSDOM('', { url: 'http://localhost/' });
 t.after(() => dom.window.close());
 dom.window.DOMTokenList.prototype.supports = () => true;
 const globals = { __tavernSprintHelperEvents: true };
 let respond;
 const running = early.startPreloading(dom.window.document, () => new Promise(resolve => { respond = resolve; }), { globals });
 assert.equal(globals.__tavernSprintHelperEvents, false);
 respond(acceptedResponse({ core: [], providers: { helperEvents: mode === 'native' ? 'native' : 'tavern' }, capabilities: { helperEvents: { supported: mode !== 'unsupported' } } }));
 await running.plan;
 assert.equal(globals.__tavernSprintHelperEvents, mode === 'enabled');
 assert.equal(globals.__tavernSprintChatRenderBatch, false);
 await running.preload;
});

test('optional chat batching modules load only when enabled and failure leaves other optimizations available', async t => {
 for (const mode of ['native', 'enabled', 'failed']) {
  const dom = new JSDOM('', { url: 'http://localhost/' });
  t.after(() => dom.window.close());
  dom.window.DOMTokenList.prototype.supports = () => true;
  const globals = dom.window, imports = []; globals.console.warn = () => {};
  const running = early.startPreloading(dom.window.document, async () => acceptedResponse({ core: [], providers: { chatRenderBatch: mode === 'native' ? 'native' : 'tavern', markdownSpanScan: 'tavern' }, capabilities: { chatRenderBatch: { supported: true }, markdownSpanScan: { supported: true } } }), {
   globals,
   async importModule(url) {
    imports.push(url);
    if (mode === 'failed' && url === './chat-render-scheduler.js') throw new Error('module unavailable');
    return import(new URL(url, new URL('../frontend/early.js', import.meta.url)));
   },
  });
  const plan = await running.plan;
  await running.preload;
  assert.equal(imports.includes('./chat-render-scheduler.js'), mode !== 'native');
  assert.equal(imports.includes('./chat-render-status.js'), mode !== 'native');
  assert.equal(globals.__tavernSprintChatRenderBatch, mode === 'enabled');
  assert.equal(globals.__tavernSprintMarkdownSpanScan, true);
  if (mode === 'failed') {
   assert.equal(plan.providers.chatRenderBatch, 'native');
   assert.equal(plan.capabilities.chatRenderBatch.supported, false);
  }
 }
});

for (const mode of ['enabled', 'native', 'unsupported']) test(`helper HTML preprocessing flag is independently published: ${mode}`, async t => {
 const dom = new JSDOM('', { url: 'http://localhost/' });
 t.after(() => dom.window.close());
 dom.window.DOMTokenList.prototype.supports = () => true;
 const globals = { __tavernSprintHelperHtml: true };
 let respond;
 const running = early.startPreloading(dom.window.document, () => new Promise(resolve => { respond = resolve; }), { globals });
 assert.equal(globals.__tavernSprintHelperHtml, false);
 respond(acceptedResponse({ core: [], providers: { helperHtml: mode === 'native' ? 'native' : 'tavern' }, capabilities: { helperHtml: { supported: mode !== 'unsupported' } } }));
 await running.plan;
 assert.equal(globals.__tavernSprintHelperHtml, mode === 'enabled');
 assert.equal(globals.__tavernSprintChatRenderBatch, false);
 await running.preload;
});

test('missing or outdated consent makes early bootstrap native before any preload or module installation',async()=>{
 const {document}=new JSDOM('',{url:'http://localhost/'}).window;document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const globals={};let imports=0;
 const running=early.startPreloading(document,async()=>Response.json({core:['/core.js'],providers:{corePreload:'tavern',helperHtml:'tavern',worldCache:'tavern'},capabilities:{worldCache:{supported:true}}}),{globals,importModule:async()=>{imports++;}});
 const plan=await running.plan;await running.preload;
 assert.equal(plan.providers.corePreload,'native');assert.equal(globals.__tavernSprintHelperHtml,false);assert.equal(imports,0);assert.equal(document.querySelectorAll('link').length,0);
});

const turn = () => new Promise(resolve => setImmediate(resolve));
function handoffDocument(t) {
 const dom = new JSDOM('', { url:'https://st.test/' }); t.after(() => dom.window.close());
 dom.window.DOMTokenList.prototype.supports = () => true;
 const appended = [], append = dom.window.document.head.append.bind(dom.window.document.head);
 dom.window.document.head.append = link => { appended.push(link.getAttribute('href')); append(link); queueMicrotask(() => link.dispatchEvent(new dom.window.Event('load'))); };
 return { document:dom.window.document, appended };
}
test('core and extension preloads wait for cache handoff without holding native plan consumers', async t => {
 const { document, appended } = handoffDocument(t); let connect;
 const ready = new Promise(resolve => { connect = resolve; });
 const globals = {};
 const running = early.startPreloading(document, async url => acceptedResponse(url.endsWith('/core')
  ? { core:['/core.js'], providers:{assetCache:'tavern',extensionPreload:'tavern'}, capabilities:{extensionPreload:{supported:true}} }
  : { extensions:['/extension.js'], styles:['/extension.css'] }),
 { globals, importModule:async () => ({ installAssetCache:() => ({ ready, prepare() {} }) }) });
 try {
  await running.plan; await turn(); assert.deepEqual(appended, []);
 } finally { connect(true); }
 assert.equal((await running.preload).requested, 3);
 assert.deepEqual(appended, ['/core.js','/extension.js','/extension.css']);
});
test('failed optional cache import or handshake preserves native preloading', async t => {
 for (const failure of ['import','ready']) {
  const { document, appended } = handoffDocument(t);
  const running = early.startPreloading(document, async () => acceptedResponse({core:['/core.js'],providers:{assetCache:'tavern'},capabilities:{}}),
   { globals:{console:{warn(){}}}, importModule:async () => { if(failure==='import')throw Error('offline'); return {installAssetCache:() => ({ready:Promise.resolve(false),prepare(){}})}; } });
  assert.equal((await running.preload).requested,1); assert.deepEqual(appended,['/core.js']);
 }
});
test('cache startup deadline releases native preloads even if its module never arrives', async t => {
 const { document, appended } = handoffDocument(t); const timers = new Map(); let imported, installed=false;
 const globals = { console:{warn(){}}, setTimeout(fn,ms){timers.set(ms,fn);return fn;}, clearTimeout(fn){for(const [ms,value] of timers)if(value===fn)timers.delete(ms);} };
 const running = early.startPreloading(document, async () => acceptedResponse({core:['/core.js'],providers:{assetCache:'tavern'},capabilities:{}}),
  { globals, importModule:() => new Promise(resolve => { imported = resolve; }) });
 await running.plan; await turn();
 try { assert.deepEqual(appended,[]); assert.equal(timers.size,1); [...timers.values()][0](); }
 finally { imported({installAssetCache(){installed=true;return {ready:Promise.resolve(true),prepare(){}};}}); }
 assert.equal((await running.preload).requested,1); assert.equal(installed,false);
});
test('disabled asset caches do not import or wait before preloading', async t => {
 const { document, appended } = handoffDocument(t); let imports=0;
 const running = early.startPreloading(document, async () => acceptedResponse({core:['/core.js'],providers:{assetCache:'native'},capabilities:{}}),
  {globals:{},importModule:async()=>{imports++;await new Promise(()=>{});}});
 assert.equal((await running.preload).requested,1); assert.equal(imports,0); assert.deepEqual(appended,['/core.js']);
});

test('consent revoked during cache handoff does not start queued module or style preloads', async t => {
 const { document, appended } = handoffDocument(t); let connect;
 const ready = new Promise(resolve => { connect = resolve; }), globals = {};
 const running = early.startPreloading(document, async url => acceptedResponse(url.endsWith('/core')
  ? {core:['/core.js'],providers:{assetCache:'tavern',extensionPreload:'tavern'},capabilities:{extensionPreload:{supported:true}}}
  : {extensions:['/extension.js'],styles:['/extension.css']}),
 {globals,importModule:async()=>({installAssetCache:()=>({ready,prepare(){}})})});
 await running.plan;globals.__tavernSprintConsentAccepted=false;connect(false);
 assert.equal((await running.preload).requested,0);assert.deepEqual(appended,[]);
});

test('consent revoked while loading the cache module cannot register a late worker', async t => {
 const { document, appended } = handoffDocument(t), globals = {}; let imported, installed=false;
 const running = early.startPreloading(document, async () => acceptedResponse({core:['/core.js'],providers:{assetCache:'tavern'},capabilities:{}}),
  {globals,importModule:()=>new Promise(resolve=>{imported=resolve;})});
 await running.plan; globals.__tavernSprintConsentAccepted=false;
 imported({installAssetCache(){installed=true;return {ready:Promise.resolve(true),prepare(){}};}});
 await running.preload; assert.equal(installed,false);assert.deepEqual(appended,[]);
});

async function realHandoff(t, { controller = true, stall } = {}) {
 const { MessageChannel } = await import('node:worker_threads');
 const { installAssetCache } = await import('../frontend/asset-cache.js');
 const { document, appended } = handoffDocument(t), timers=new Map(), service=new EventTarget(), calls=[];
 const worker={scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js',postMessage(message,ports){calls.push(message.type);if(stall!=='status')ports?.[0].postMessage({ok:true,enabled:true});}};
 service.controller=controller?worker:null;service.getRegistrations=async()=>[];
 service.register=async()=>stall==='register'?new Promise(()=>{}):{active:worker};
 const globals={location:{href:'https://st.test/'},isSecureContext:true,navigator:{serviceWorker:service},caches:{},MessageChannel,
  CustomEvent:class{},dispatchEvent(){},addEventListener(){},removeEventListener(){},
  setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);}};
 const running=early.startPreloading(document,async()=>acceptedResponse({core:['/core.js'],providers:{assetCache:'tavern'},capabilities:{assetCache:{supported:true}}}),
  {globals,importModule:async()=>({installAssetCache})});
 t.after(()=>globals.__tavernSprintAssetCache?.dispose());
 await running.plan;await turn();await turn();
 return {running,globals,appended,calls,service,worker,timers};
}
test('real early/client handoff admits both existing controllers and newly claimed pages',async t=>{
 for(const controller of [true,false]){
  const f=await realHandoff(t,{controller});
  if(!controller){assert.deepEqual(f.appended,[]);assert.equal(f.calls.includes('tavern-sprint-assets-status'),false);f.service.controller=f.worker;f.service.dispatchEvent(new Event('controllerchange'));}
  assert.equal((await f.running.preload).requested,1);
  assert.equal(f.calls.filter(type=>type==='tavern-sprint-assets-status').length,1);assert.deepEqual(f.appended,['/core.js']);
  f.globals.__tavernSprintAssetCache.dispose();assert.equal(f.timers.size,0);
 }
});
test('real startup deadline cancels stalled registration or status and resumes native preloads',async t=>{
 for(const stall of ['register','status']){
  const f=await realHandoff(t,{stall});assert.deepEqual(f.appended,[]);
  const deadline=[...f.timers].find(([,ms])=>ms===15000)?.[0];assert.equal(typeof deadline,'function');deadline();
  assert.equal((await f.running.preload).requested,1);assert.equal(await f.globals.__tavernSprintAssetCache.ready,false);
  assert.deepEqual(f.appended,['/core.js']);assert.equal(f.timers.size,0);
 }
});

test('early native fallback retains configured provider choices separately for settings saves',async t=>{
 const {document}=new JSDOM('',{url:'http://localhost/'}).window;t.after(()=>document.defaultView.close());
 document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const running=early.startPreloading(document,async()=>acceptedResponse({core:[],providers:{thumbnailCache:'tavern',characterResourceCache:'tavern'},capabilities:{thumbnailCache:{supported:true},characterResourceCache:{supported:true}}}),{globals:{}});
 const plan=await running.plan;await running.preload;
 assert.equal(plan.providers.thumbnailCache,'native');
 assert.equal(plan.configuredProviders?.thumbnailCache,'tavern');
 assert.equal(plan.configuredProviders?.characterResourceCache,'tavern');
});

test('early startup retains the server-configured choices after server and browser fallbacks',async t=>{
 const {document}=new JSDOM('',{url:'http://localhost/'}).window;t.after(()=>document.defaultView.close());
 document.defaultView.DOMTokenList.prototype.supports=()=>true;
 const requests=[];
 const running=early.startPreloading(document,async url=>{
  requests.push(url);
  return acceptedResponse({core:[],providers:{characterWorker:'native',thumbnailCache:'tavern'},
   configuredProviders:{characterWorker:'tavern',thumbnailCache:'tavern'},
   capabilities:{characterWorker:{supported:false},thumbnailCache:{supported:true}}});
 },{globals:{}});
 const plan=await running.plan;await running.preload;
 assert.deepEqual(plan.providers,{characterWorker:'native',thumbnailCache:'native'});
 assert.deepEqual(plan.configuredProviders,{characterWorker:'tavern',thumbnailCache:'tavern'});
 assert.deepEqual(requests,['/api/plugins/tavern-sprint/plan/core']);
});
