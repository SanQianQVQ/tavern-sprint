import { TERMS_VERSION } from '../shared/terms.js';
const acceptedResponse = (value, options) => Response.json({...value,consent:{activation:{state:'active'},version:TERMS_VERSION,accepted:true,deploymentAccepted:true,scope:'test-user'}},options);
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
 const running=early.startPreloading(document,async url=>{
  calls.push(url);
  if(url.endsWith('/core'))return acceptedResponse({core:['/core.js'],extensions:[],providers:{extensionPreload:'tavern'},capabilities:{extensionPreload:{supported:true}}});
  return new Promise(resolve=>{finishExtensions=resolve;});
 });
 const plan=await running.plan;
 assert.deepEqual(plan.core,['/core.js']);
 assert.equal(document.querySelector('link').getAttribute('href'),'/core.js');
 assert.deepEqual(calls,['/api/plugins/tavern-sprint/plan/core','/api/plugins/tavern-sprint/plan/extensions']);
 finishExtensions(acceptedResponse({extensions:['/core.js','/extension.js']}));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(document.querySelectorAll('link').length,1);
 document.querySelector('link').dispatchEvent(new Event('load'));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(document.querySelectorAll('link').length,2);
 document.querySelector('link[href="/extension.js"]').dispatchEvent(new Event('load'));
 assert.deepEqual(await running.preload,{requested:2,failed:0,core:{requested:1,failed:0},extensions:{requested:1,failed:0}});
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
 const globals = { __tavernSprintChatRenderBatch: true };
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
  const globals = { console: { warn() {} } }, imports = [];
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
