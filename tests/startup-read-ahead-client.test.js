import test from 'node:test';
import assert from 'node:assert/strict';
const api = await import('../frontend/startup-read-ahead.js').catch(() => ({}));
const enabled = { providers:{startupReadAhead:'tavern'}, capabilities:{startupReadAhead:{supported:true}} };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('read ahead is opt-in and requests no config when an early plan is absent', async () => {
 assert.equal(typeof api.prepareStartupReadAhead,'function');
 for (const planPromise of [undefined,{...enabled,providers:{startupReadAhead:'native'}},{...enabled,capabilities:{startupReadAhead:{supported:false}}}]) {
  assert.equal(await api.prepareStartupReadAhead(()=>({}),{planPromise,fetchImpl:()=>assert.fail('disabled request'),prepareSettings:()=>assert.fail('disabled settings')}),null);
 }
});
test('independent requests overlap, keep POST headers and are consumed exactly once', async t => {
 assert.equal(typeof api.prepareStartupReadAhead,'function'); t.after(()=>api.disposeStartupReadAhead());
 const calls=[],settings=[];
 const handle=await api.prepareStartupReadAhead(options=>({'X-CSRF-Token':'token',...(options?.omitContentType?{}:{'Content-Type':'application/json'})}),{planPromise:enabled,fetchImpl:async (url,init)=>{calls.push({url,init});return new Response(url);},prepareSettings:(init,options)=>settings.push({init,options})});
 await tick();
 assert.deepEqual(calls.map(x=>x.url),['/version','/api/secrets/read','/locales/lang.json']);
 assert.equal(calls[1].init.method,'POST'); assert.equal(calls[1].init.headers['X-CSRF-Token'],'token');assert.equal(calls[1].init.headers['Content-Type'],undefined);
 assert.equal(settings.length,1);assert.equal(settings[0].init.cache,'no-cache');
 assert.equal(await (await api.takeStartupReadAhead('/version')).text(),'/version');assert.equal(api.takeStartupReadAhead('/version'),undefined);
 handle.dispose();assert.equal(api.takeStartupReadAhead('/locales/lang.json'),undefined);
});
test('future failure reaches original consumer without duplicate fetch and dispose aborts unused work',async t=>{
 assert.equal(typeof api.prepareStartupReadAhead,'function');t.after(()=>api.disposeStartupReadAhead());
 const calls=[];let release;
 await api.prepareStartupReadAhead(()=>({}),{planPromise:enabled,prepareSettings(){},fetchImpl:(url,init)=>{calls.push({url,init});if(url==='/api/secrets/read')return Promise.reject(Error('secret unavailable'));if(url==='/version')return new Promise(resolve=>release=resolve);return Promise.resolve(new Response('{}'));}});
 await tick();await assert.rejects(api.takeStartupReadAhead('/api/secrets/read'),/secret unavailable/);
 const version=api.takeStartupReadAhead('/version');api.disposeStartupReadAhead();release(new Response('late'));await assert.rejects(version,{name:'AbortError'});
 assert.equal(calls.length,3);assert.equal(calls[0].init.signal.aborted,true);
});
