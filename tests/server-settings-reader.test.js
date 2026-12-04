import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough,Readable} from 'node:stream';
import {parseFrames,readStartup} from '../frontend/startup.js';
import {writeFrames} from '../server/startup.js';
const api=await import('../server/settings-reader.js').catch(()=>({}));
const flags={enable_extensions:true,enable_extensions_auto_update:false,enable_accounts:true,request_compression:{enabled:true,minPayloadSize:12,maxPayloadSize:42,timeout:17}};
const directories=['novelAI_Settings','openAI_Settings','textGen_Settings','koboldAI_Settings','worlds','themes','movingUI','quickreplies','instruct','context','sysprompt','reasoning'];
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'settings-reader-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dirs={root};for(const key of directories){dirs[key]=path.join(root,key);await fs.mkdir(dirs[key]);}
 await fs.writeFile(path.join(root,'settings.json'),' {"username":"完整用户"} ');
 for(const key of directories){await fs.writeFile(path.join(dirs[key],'B.json'),' {"name":"B","body":"full"} ');await fs.writeFile(path.join(dirs[key],'a.json'),'null');await fs.writeFile(path.join(dirs[key],'bad.json'),'bad JSON');await fs.writeFile(path.join(dirs[key],'ignored.JSON'),'{}');}
 const reads=[];const io={...fs,readFile:async(file,...args)=>{reads.push(file);return fs.readFile(file,...args);}};
 return {dirs,reads,io};
}
async function decode(frames){const stream=new PassThrough({highWaterMark:32});const writing=writeFrames(stream,frames);const result=await parseFrames(new Response(Readable.toWeb(stream),{headers:{'content-type':'application/x-ndjson'}}),'settings');await writing;return result;}
test('settings reader yields native string presets and parsed objects, omits QR reads and keeps all other fields',async t=>{
 assert.equal(typeof api.settingsFrames,'function');const f=await fixture(t);const result=await decode(api.settingsFrames({directories:f.dirs},flags,{io:f.io}));
 assert.equal(Object.keys(result).length,20);assert.equal(result.settings,' {"username":"完整用户"} ');assert.deepEqual(result.request_compression,flags.request_compression);
 assert.deepEqual(result.novelai_setting_names,['a','B']);assert.deepEqual(result.novelai_settings,['null',' {"name":"B","body":"full"} ']);
 assert.deepEqual(result.themes,[{name:'B',body:'full'},null]);assert.deepEqual(result.world_names,['a','B','bad','ignored']);
 assert.equal(Object.hasOwn(result,'quickReplyPresets'),false);assert.ok(!f.reads.some(file=>file.startsWith(f.dirs.quickreplies+path.sep)));
});
test('consuming first preset never reads later preset bodies; cancellation closes its generator',async t=>{
 assert.equal(typeof api.settingsFrames,'function');const f=await fixture(t);const generator=api.settingsFrames({directories:f.dirs},flags,{io:f.io});
 let item;while((item=await generator.next()).value?.type!=='item')assert.equal(item.done,false);
 assert.equal(f.reads.filter(file=>file.endsWith('.json')).length,2);assert.ok(!f.reads.some(file=>file.endsWith('/B.json')));
 await generator.return();assert.equal((await generator.next()).done,true);assert.equal(f.reads.length,2);
});
test('backpressure disconnect before any data item prevents all body reads',async t=>{
 assert.equal(typeof api.settingsFrames,'function');const f=await fixture(t),stream=new PassThrough({highWaterMark:1});
 const writing=writeFrames(stream,api.settingsFrames({directories:f.dirs},flags,{io:f.io}));
 await new Promise(resolve=>setImmediate(resolve));stream.destroy();await assert.rejects(writing,{name:'AbortError'});assert.deepEqual(f.reads,[]);
});
test('QR native selection still reads original full settings instead of private core without QR',async()=>{
 const calls=[];const plan={providers:{settingsStreaming:'tavern',quickReplyRead:'native'},capabilities:{settingsStreaming:{supported:true},quickReplyRead:{supported:true}}};
 const result=await readStartup('quick-replies',{method:'POST'},{planPromise:Promise.resolve(plan),fetchImpl:async url=>{calls.push(url);return Response.json({quickReplyPresets:[{name:'kept'}]});}});
 assert.deepEqual(calls,['/api/settings/get']);assert.deepEqual(result.data.quickReplyPresets,[{name:'kept'}]);
});
test('settings source adapter checks the complete native read contract rather than a version label',async()=>{
 const adapter=await import('../server/settings-source.js').catch(()=>({}));
 assert.equal(typeof adapter.settingsSourceCompatible,'function');
 const source=adapter.SETTINGS_CONTRACT.join('\n');assert.equal(adapter.settingsSourceCompatible(source),true);
 assert.equal(adapter.settingsSourceCompatible(source.replace('        settings,','        settings,\n        unexpected_field: true,')),false);
 assert.equal(adapter.settingsSourceCompatible(source.replace('fileContents.push(file);','fileContents.push(JSON.parse(file));')),false);
});
test('disconnect after a preset pair stops before reading the next preset even without backpressure',async t=>{
 const {EventEmitter}=await import('node:events');const f=await fixture(t),response=new EventEmitter();response.destroyed=false;
 response.write=line=>{const frame=JSON.parse(line);if(frame.type==='item' && frame.key==='novelai_setting_names'){response.destroyed=true;response.emit('close');}return true;};response.end=()=>{};
 await assert.rejects(writeFrames(response,api.settingsFrames({directories:f.dirs},flags,{io:f.io})),{name:'AbortError'});
 assert.equal(f.reads.length,2);
});
test('lazy settings contain the active snapshot but never read named preset or QR bodies',async t=>{
 const f=await fixture(t);
 const result=await decode(api.settingsFrames({directories:f.dirs},flags,{io:f.io,omitPresetCollections:true}));
 assert.equal(result.settings,' {"username":"完整用户"} ');
 assert.deepEqual(Object.keys(result).sort(),['settings','world_names','themes','movingUIPresets',...Object.keys(flags)].sort());
 const deferred=directories.filter(key=>!['worlds','themes','movingUI'].includes(key));
 assert.ok(f.reads.every(file=>!deferred.some(key=>file.startsWith(f.dirs[key]+path.sep))));
 assert.deepEqual(result.themes,[{name:'B',body:'full'},null]);
});
test('explicit preset lazy mode hydrates its own directory before the native settings consumer',async t=>{
 const f=await fixture(t),frames=[];
 for await(const frame of api.settingsFrames({directories:f.dirs},flags,{omitPresetCollections:true}))frames.push(JSON.stringify(frame));
 const calls=[];
 const plan={providers:{presetLazy:'tavern',settingsStreaming:'native'},capabilities:{presetLazy:{supported:true}}};
 const result=await readStartup('settings',{method:'POST',headers:{'X-CSRF-Token':'test'}},{planPromise:Promise.resolve(plan),
  fetchImpl:async url=>{calls.push(url);return new Response(frames.join('\n')+'\n',{headers:{'content-type':'text/x-ndjson'}});},
  activatePresets:async(data,options)=>{assert.equal(data.tavernSprintLazyPresets,true);assert.equal(Object.hasOwn(data,'openai_settings'),false);assert.equal(options.getHeaders()['X-CSRF-Token'],'test');data.openai_settings=['only selected body'];},
 });
 assert.deepEqual(calls,['/api/plugins/tavern-sprint/startup/settings-lazy']);
 assert.equal(result.data.settings,' {"username":"完整用户"} ');assert.deepEqual(result.data.openai_settings,['only selected body']);
});
test('missing lazy route returns real native data without attaching lazy declarations',async()=>{
 const calls=[];let activated=false;
 const plan={providers:{presetLazy:'tavern'},capabilities:{presetLazy:{supported:true}}};
 const result=await readStartup('settings',{method:'POST'},{planPromise:Promise.resolve(plan),activatePresets:async()=>{activated=true;},
  fetchImpl:async url=>{calls.push(url);return calls.length===1?new Response(null,{status:404}):Response.json({settings:'{}',openai_settings:['full']});},
 });
 assert.equal(activated,false);assert.equal(result.data.tavernSprintLazyPresets,undefined);
 assert.deepEqual(calls,['/api/plugins/tavern-sprint/startup/settings-lazy','/api/settings/get']);
});
