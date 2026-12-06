import test from 'node:test';
import assert from 'node:assert/strict';
import { projectDiagnostics, errorMetadata } from '../shared/debug-data.js';
import { installDebugLog } from '../frontend/debug-log.js';
import { createDebugLogs } from '../server/debug-logs.js';
import { buildDebugBundle } from '../frontend/debug-export.js';
import { unzipSync, strFromU8 } from '../frontend/vendor/fflate.js';

const secret = 'SECRET-角色卡-token@example.com';
test('export is allowlisted, bounded and omits arbitrary names, URLs, errors and payloads', () => {
    const input = {runtime:{active:true, scope:secret, providers:{worldCache:'tavern'}, capabilities:{worldCache:{supported:false,reason:secret}}, metrics:{readsCoalesced:4,[secret]:9},mvu:{phase:'complete', resources:[{url:secret,status:'completed',bytes:4,error:secret}], observation:{loads:[{url:secret,source:'network',transferBytes:40,duration:2,prewarmed:false}]}}}, snapshots:{'私人正文缓存':{persistentHits:3,storageError:secret},[secret]:{secret}}, startup:{completed:5, urls:[secret]}, settings:{secret},features:[{label:secret,status:{label:secret}}]};
    const value = projectDiagnostics(input);
    assert.equal(value.runtime.metrics.readsCoalesced,4);
    assert.equal(value.runtime.providers.worldCache,'tavern');
    assert.equal(value.runtime.capabilities.worldCache.supported,false);
    assert.equal(value.runtime.mvu.observation.loads[0].source,'network');
    assert.equal(value.snapshots['私人正文缓存'].persistentHits,3);
    assert.ok(!JSON.stringify(value).includes(secret));
    assert.equal(projectDiagnostics({runtime:{mvu:{resources:Array(1000).fill({bytes:4})}}}).runtime.mvu.resources.length,32);
});
test('error metadata keeps known codes and plugin frames, never free-form messages or origins',()=>{
    const error = Object.assign(new TypeError(secret),{code:'ENOENT',stack:`TypeError: ${secret}\n at run (https://secret.example/scripts/extensions/third-party/tavern-sprint/frontend/runtime.js?key=${secret}:12:4)\n at x (/root/${secret}/other.js:1:2)`});
    const value=errorMetadata(error);
    assert.equal(value.name,'TypeError');assert.equal(value.code,'ENOENT');
    assert.deepEqual(value.frames,[{file:'runtime.js',line:12,column:4}]);
    assert.ok(!JSON.stringify(value).includes(secret));
});
test('browser logs capture only plugin errors, remain bounded and detach',()=>{
    const globals=new EventTarget();globals.setTimeout=setTimeout;globals.clearTimeout=clearTimeout;
    const log=installDebugLog(globals);
    for(let i=0;i<205;i++) log.record('configuration-read',new Error(secret));
    assert.equal(log.snapshot().entries.length,200);assert.equal(log.snapshot().dropped,5);
    const outside=new Event('unhandledrejection');outside.reason=new Error(secret);globals.dispatchEvent(outside);
    assert.equal(log.snapshot().dropped,5);
    const event=new Event('error');event.filename='https://host/scripts/extensions/third-party/tavern-sprint/frontend/runtime.js';event.error=new TypeError(secret);globals.dispatchEvent(event);
    assert.equal(log.snapshot().entries.at(-1).operation,'uncaught-error');
    log.dispose();globals.dispatchEvent(event);assert.equal(log.snapshot().dropped,6);
});
test('server logs isolate accounts, bound history and expire idle users',()=>{
    let now=1000;const logs=createDebugLogs({now:()=>now});
    logs.record('user-a',{method:'POST',route:'/config',status:500});logs.record('user-b',{method:'GET',route:'/status',status:503});
    assert.equal(logs.snapshot('user-a').entries.length,1);assert.equal(logs.snapshot('user-a').entries[0].route,'/config');
    assert.ok(!JSON.stringify(logs.snapshot('user-a')).includes('user-b'));
    for(let i=0;i<210;i++)logs.record('user-a',{method:'POST',route:'/config',status:500});
    assert.equal(logs.snapshot('user-a').entries.length,200);
    now+=31*60*1000;assert.equal(logs.snapshot('user-a').entries.length,0);
});
test('ZIP round-trips UTF-8 JSON and documents partial server exports without leaking free text',async()=>{
    const result=await buildDebugBundle({diagnostics:{runtime:{active:true}},environment:{frontendVersion:'0.1.21',serverVersion:'0.1.20',userAgent:secret},log:{entries:[],dropped:0},fetchImpl:async()=>new Response('',{status:404})});
    const files=unzipSync(result.bytes);assert.ok(files['README.txt']);assert.ok(files['diagnostics.json']);assert.ok(files['browser-log.json']);assert.ok(files['server.json']);
    const manifest=JSON.parse(strFromU8(files['manifest.json']));assert.equal(manifest.server.status,'unavailable');assert.equal(manifest.server.httpStatus,404);
    assert.ok(!Object.values(files).map(strFromU8).join('').includes(secret));
    assert.match(result.filename,/^tavern-sprint-debug-.*\.zip$/);
});

test('server-only and third-party provider states survive the privacy projection',()=>{
    const value=projectDiagnostics({runtime:{providers:{saveQueue:'baibaoku',lazyAvatars:'baibaixiang'}},features:[{id:'activeApiStatus',provider:'tavern',savedProvider:'native',status:{state:'active',label:secret},externalProviders:[]},{id:'saveQueue',provider:'baibaoku',status:{state:'external'},externalProviders:['baibaoku']},{id:secret,status:{state:'active'}}]});
    assert.equal(value.runtime.providers.saveQueue,'baibaoku');assert.equal(value.runtime.providers.lazyAvatars,'baibaixiang');
    assert.equal(value.features[0].state,'active');assert.equal(value.features[0].provider,'tavern');assert.equal(value.features[0].savedProvider,'native');assert.equal(value.features.length,2);assert.ok(!JSON.stringify(value).includes(secret));
});
