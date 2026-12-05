import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { buildGraph, ModuleAnalysis } from '../server/graph.js';
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'sprint-graph-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    await fs.mkdir(path.join(root,'public'));
    return {root,user:{directories:{extensions:path.join(root,'extensions')}}};
}
test('eligible large entry URLs are retained',async t=>{
    const f=await fixture(t);
    for(const size of [3,5]) await fs.writeFile(path.join(f.root,`public/large${size}.js`),'/*'+'a'.repeat(size*1024*1024)+'*/');
    const graph=await buildGraph({...f,entries:['/large3.js','/large5.js'],allowed:new Set(),analysis:new ModuleAnalysis()});
    assert.deepEqual(graph,['/large3.js','/large5.js']);
});
test('required core imports inside extensions are preloaded without activating optional entries',async t=>{
    const f=await fixture(t),folder=path.join(f.root,'public/scripts/extensions/regex');
    await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(f.root,'public/script.js'),"import './scripts/extensions/regex/engine.js'; import './scripts/extensions/shared.js';");
    await fs.writeFile(path.join(folder,'engine.js'),'export {};');
    await fs.writeFile(path.join(folder,'index.js'),'export {};');
    await fs.writeFile(path.join(f.root,'public/scripts/extensions/shared.js'),'export {};');
    const graph=await buildGraph({...f,entries:['/script.js'],allowed:new Set(),analysis:new ModuleAnalysis()});
    assert.deepEqual(graph,['/script.js','/scripts/extensions/regex/engine.js','/scripts/extensions/shared.js']);
    const optional=await buildGraph({...f,entries:['/scripts/extensions/regex/index.js'],allowed:new Set(),analysis:new ModuleAnalysis(),extensionOnly:true});
    assert.deepEqual(optional,[]);
});
test('many eligible entries and their small static chains do not crowd each other out',async t=>{
    const f=await fixture(t),entries=[];
    for(let i=0;i<74;i++) {
        entries.push(`/entry${i}.js`);
        await fs.writeFile(path.join(f.root,`public/entry${i}.js`),`import './dep${i}.js';`);
        await fs.writeFile(path.join(f.root,`public/dep${i}.js`),'export {};');
    }
    const graph=await buildGraph({...f,entries,allowed:new Set(),analysis:new ModuleAnalysis()});
    assert.deepEqual(graph.slice(0,74),entries);
    assert.equal(graph.length,148);
});
test('extension dependency budget is not spent traversing the already loaded core graph',async t=>{
    const f=await fixture(t);
    const folder=path.join(f.root,'public/scripts/extensions/test');
    await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(folder,'index.js'),"import '../../../core.js'; import './dep.js';");
    await fs.writeFile(path.join(f.root,'public/core.js'),'/*'+'a'.repeat(200)+'*/');
    await fs.writeFile(path.join(folder,'dep.js'),'export {};');
    const graph=await buildGraph({...f,entries:['/scripts/extensions/test/index.js'],allowed:new Set(['test']),analysis:new ModuleAnalysis(),byteBudget:210,extensionOnly:true});
    assert.deepEqual(graph,['/scripts/extensions/test/index.js','/scripts/extensions/test/dep.js']);
});
test('default graph retains required dependencies whose total source exceeds two MiB',async t=>{
    const f=await fixture(t);
    await fs.writeFile(path.join(f.root,'public/entry.js'),"import './a.js'; import './b.js';");
    for(const name of ['a','b']) await fs.writeFile(path.join(f.root,`public/${name}.js`),'/*'+'x'.repeat(1500*1024)+'*/');
    const graph=await buildGraph({...f,entries:['/entry.js'],allowed:new Set(),analysis:new ModuleAnalysis()});
    assert.deepEqual(graph,['/entry.js','/a.js','/b.js']);
});
test('eight MiB module contents do not hide static imports and warm graph reuses parsing',async t=>{
    const f=await fixture(t);
    await fs.writeFile(path.join(f.root,'public/entry.js'),'/*'+'x'.repeat(8*1024*1024)+'*/\nimport "./dep.js";');
    await fs.writeFile(path.join(f.root,'public/dep.js'),'export {};');
    const analysis=new ModuleAnalysis();
    const input={...f,entries:['/entry.js'],allowed:new Set(),analysis};
    assert.deepEqual(await buildGraph(input),['/entry.js','/dep.js']);
    assert.equal(analysis.parses,2);
    assert.deepEqual(await buildGraph(input),['/entry.js','/dep.js']);
    assert.equal(analysis.parses,2);
});
test('CSS graph follows local quoted imports without including disabled extensions',async t=>{
 const {extensionEntries,buildStyleGraph}=await import('../server/graph.js');const f=await fixture(t),folder=path.join(f.user.directories.extensions,'demo');await fs.mkdir(folder,{recursive:true});
 await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify({js:'index.js',css:'style.css'}));await fs.writeFile(path.join(folder,'index.js'),'export {};');await fs.writeFile(path.join(folder,'style.css'),'@import "./nested.css"; @import url("https://remote.test/x.css");');await fs.writeFile(path.join(folder,'nested.css'),'body{color:red}');
 const entries=await extensionEntries(f.root,f.user,{},'1');assert.equal(entries.styles.length,1);assert.deepEqual(await buildStyleGraph({...f,entries:entries.styles,allowed:entries.allowed,analysis:new ModuleAnalysis()}),['/scripts/extensions/third-party/demo/style.css','/scripts/extensions/third-party/demo/nested.css']);
 assert.equal((await extensionEntries(f.root,f.user,{extension_settings:{disabledExtensions:['third-party/demo']}},'1')).styles.length,0);
});
test('extension graph resolves public middleware winners before same-name user-local source',async t=>{
 const {extensionEntries}=await import('../server/graph.js');const f=await fixture(t);
 const global=path.join(f.root,'public/scripts/extensions/third-party/demo'),local=path.join(f.user.directories.extensions,'demo');
 for(const folder of [global,local])await fs.mkdir(folder,{recursive:true});
 await fs.writeFile(path.join(global,'manifest.json'),JSON.stringify({js:'index.js',css:'global.css'}));await fs.writeFile(path.join(local,'manifest.json'),JSON.stringify({js:'local.js',css:'local.css'}));
 await fs.writeFile(path.join(global,'index.js'),'import "./global-dep.js";');await fs.writeFile(path.join(global,'global-dep.js'),'export {};');await fs.writeFile(path.join(local,'index.js'),'import "./local-dep.js";');await fs.writeFile(path.join(local,'local-dep.js'),'export {};');
 const entry=await extensionEntries(f.root,f.user,{},'1');assert.deepEqual(entry.styles,['/scripts/extensions/third-party/demo/global.css']);
 assert.deepEqual(await buildGraph({...f,entries:entry.entries,allowed:entry.allowed,analysis:new ModuleAnalysis(),extensionOnly:true}),['/scripts/extensions/third-party/demo/index.js','/scripts/extensions/third-party/demo/global-dep.js']);
});

test('management preloading follows the renamed enabled TavernSprint package static graph',async t=>{
 const {extensionEntries}=await import('../server/graph.js');const f=await fixture(t),folder=path.join(f.user.directories.extensions,'renamed-sprint');
 await fs.mkdir(path.join(folder,'frontend'),{recursive:true});
 await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify({js:'frontend/consent-entry.js'}));
 await fs.writeFile(path.join(folder,'package.json'),JSON.stringify({name:'tavern-sprint'}));
 await fs.writeFile(path.join(folder,'frontend/consent-entry.js'),'export {};');
 await fs.writeFile(path.join(folder,'frontend/index.js'),'import "./new-panel.js"; import("./still-lazy.js");');
 await fs.writeFile(path.join(folder,'frontend/new-panel.js'),'export {};');
 await fs.writeFile(path.join(folder,'frontend/still-lazy.js'),'export {};');
 const found=await extensionEntries(f.root,f.user,{},'1');
 assert.deepEqual(found.managementEntries,['/scripts/extensions/third-party/renamed-sprint/frontend/index.js']);
 const graph=await buildGraph({...f,entries:[...found.entries,...found.managementEntries],allowed:found.allowed,analysis:new ModuleAnalysis(),extensionOnly:true});
 assert.deepEqual(graph,['/scripts/extensions/third-party/renamed-sprint/frontend/consent-entry.js','/scripts/extensions/third-party/renamed-sprint/frontend/index.js','/scripts/extensions/third-party/renamed-sprint/frontend/new-panel.js']);
 const disabled=await extensionEntries(f.root,f.user,{extension_settings:{disabledExtensions:['third-party/renamed-sprint']}},'1');assert.deepEqual(disabled.managementEntries,[]);
});
test('management graph discovery uses the winning public package and the native extension filters',async t=>{
 const {extensionEntries}=await import('../server/graph.js');const f=await fixture(t),local=path.join(f.user.directories.extensions,'sprint'),publicFolder=path.join(f.root,'public/scripts/extensions/third-party/sprint');
 for(const folder of [local,publicFolder]){await fs.mkdir(folder,{recursive:true});await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify({js:'frontend/consent-entry.js'}));}
 await fs.writeFile(path.join(local,'package.json'),JSON.stringify({name:'tavern-sprint'}));
 await fs.writeFile(path.join(publicFolder,'package.json'),JSON.stringify({name:'unrelated-extension'}));
 assert.deepEqual((await extensionEntries(f.root,f.user,{},'1')).managementEntries,[]);
 await fs.writeFile(path.join(publicFolder,'package.json'),JSON.stringify({name:'tavern-sprint'}));
 for(const patch of [{requires:['extras']},{minimum_client_version:'99'},{dependencies:['missing']},{auto_update:true},{js:'custom-loader.js'}]){
  await fs.writeFile(path.join(publicFolder,'manifest.json'),JSON.stringify({js:'frontend/consent-entry.js',...patch}));
  assert.deepEqual((await extensionEntries(f.root,f.user,{},'1')).managementEntries,[]);
 }
});
