import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../frontend/startup-parallel.js').catch(() => ({}));
const enabled = { providers: { startupParallel: 'tavern' }, capabilities: { startupParallel: { supported: true } } };
const flush = () => new Promise(resolve => setImmediate(resolve));

test('disabled, unsupported or missing early plan does not request any template or configuration', async () => {
 assert.equal(typeof api.prepareStartupTemplates,'function');
 for(const planPromise of [undefined,{...enabled,providers:{startupParallel:'native'}},{...enabled,capabilities:{startupParallel:{supported:false}}}]) {
  const group=await api.prepareStartupTemplates(['help','hotkeys'],{planPromise,fetchImpl:()=>assert.fail('disabled prefetch requested data')});assert.equal(group,null);
 }
});
test('source prefetch has only two unconsumed slots and never compiles or localizes downloaded text', async t => {
 assert.equal(typeof api.prepareStartupTemplates,'function');t.after(()=>api.disposeStartupTemplates());
 const requests=[],gates=new Map();
 const group=await api.prepareStartupTemplates(['help','hotkeys','formatting','welcome'],{planPromise:enabled,fetchImpl:(url,options)=>{requests.push(url);return new Promise(resolve=>gates.set(url,{resolve,signal:options.signal}));}});
 await flush();assert.deepEqual(requests,['/scripts/templates/help.html','/scripts/templates/hotkeys.html']);
 gates.get(requests[1]).resolve(new Response('hotkeys source'));await flush();assert.equal(requests.length,2);
 const first=api.takeStartupTemplateSource(requests[0]);gates.get(requests[0]).resolve(new Response('help source'));assert.equal(await first,'help source');await flush();assert.equal(requests.length,3);
 assert.equal(await api.takeStartupTemplateSource(requests[1]),'hotkeys source');await flush();assert.equal(requests.length,4);
 group.dispose();assert.equal(gates.get(requests[2]).signal.aborted,true);assert.equal(api.takeStartupTemplateSource(requests[2]),undefined);
 gates.get(requests[2]).resolve(new Response('late'));gates.get(requests[3]).resolve(new Response('late'));await flush();
 assert.equal(globalThis.__tavernSprintStartupParallel.started,4);assert.equal(globalThis.__tavernSprintStartupParallel.completed,2);
});
test('a failed future download reaches its original consumer once while later templates remain available', async t => {
 assert.equal(typeof api.prepareStartupTemplates,'function');t.after(()=>api.disposeStartupTemplates());
 const requests=[];const group=await api.prepareStartupTemplates(['help','hotkeys','welcome'],{planPromise:enabled,fetchImpl:async url=>{requests.push(url);if(url.endsWith('hotkeys.html'))throw Error('template unavailable');return new Response(url);}});
 await flush();assert.equal(await api.takeStartupTemplateSource('/scripts/templates/help.html'),'/scripts/templates/help.html');
 await assert.rejects(api.takeStartupTemplateSource('/scripts/templates/hotkeys.html'),/template unavailable/);
 assert.equal(await api.takeStartupTemplateSource('/scripts/templates/welcome.html'),'/scripts/templates/welcome.html');assert.equal(requests.length,3);group.dispose();
});
test('dispose cancels active downloads and rejects a late source before consumers can compile it', async () => {
 assert.equal(typeof api.prepareStartupTemplates,'function');let release,signal;
 await api.prepareStartupTemplates(['help'],{planPromise:enabled,fetchImpl:(url,options)=>{signal=options.signal;return new Promise(resolve=>release=resolve);}});
 const source=api.takeStartupTemplateSource('/scripts/templates/help.html');api.disposeStartupTemplates();assert.equal(signal.aborted,true);
 release(new Response('old account source'));await assert.rejects(source,{name:'AbortError'});assert.equal(api.takeStartupTemplateSource('/scripts/templates/help.html'),undefined);
});

test('shared disposal cancels source groups created through two independent ESM entry URLs', async t => {
 const extension=await import('../frontend/startup-parallel.js?entry=extension');
 const assets=await import('../frontend/startup-parallel.js?entry=assets');
 t.after(()=>{extension.disposeStartupTemplates();assets.disposeStartupTemplates();});
 const requests=[];
 const fetchImpl=(url,{signal})=>new Promise(resolve=>requests.push({signal,resolve}));
 await extension.prepareStartupTemplates(['wandButton'],{planPromise:enabled,fetchImpl});
 await assets.prepareStartupTemplates(['help'],{planPromise:enabled,fetchImpl});
 const sources=[extension.takeStartupTemplateSource('/scripts/templates/wandButton.html'),assets.takeStartupTemplateSource('/scripts/templates/help.html')];
 const hook=globalThis[Symbol.for('tavern-sprint.startup-templates')];
 assert.equal(typeof hook?.dispose,'function');hook.dispose();
 for(const request of requests){assert.equal(request.signal.aborted,true);request.resolve(new Response('late source'));}
 for(const source of sources)await assert.rejects(source,{name:'AbortError'});
 assert.equal(extension.takeStartupTemplateSource('/scripts/templates/wandButton.html'),undefined);
 assert.equal(assets.takeStartupTemplateSource('/scripts/templates/help.html'),undefined);
});
