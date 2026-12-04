import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const api=await import('../server/preset-catalog-patch.js').catch(()=>({}));
test('preset installer exports precise reversible consumer installation',async()=>{assert.equal(typeof api.installPresetCatalogPatches,'function');assert.equal(typeof api.removePresetCatalogPatches,'function');});
const sources=JSON.parse(await fs.readFile(new URL('./fixtures/preset-native.json',import.meta.url),'utf8'));
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'preset-catalog-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));for(const[file,source]of Object.entries(sources)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}return root;}
test('install and uninstall preserve all native fragments and unrelated external edits',async t=>{
 const root=await fixture(t);assert.deepEqual(await api.installPresetCatalogPatches(root),{supported:true,reason:''});assert.equal((await api.presetCatalogPatchStatus(root)).supported,true);assert.equal((await api.installPresetCatalogPatches(root)).supported,true);
 const file='public/script.js';await fs.appendFile(path.join(root,file),'\n// unrelated extension\n');await api.removePresetCatalogPatches(root);for(const[f,source]of Object.entries(sources))assert.equal(await fs.readFile(path.join(root,f),'utf8'),source+(f===file?'\n// unrelated extension\n':''));
});
test('unknown native consumer or modified patch fails closed before any source file is changed',async t=>{
 const root=await fixture(t);const file='public/scripts/reasoning.js';await fs.writeFile(path.join(root,file),'unknown native version');assert.equal((await api.installPresetCatalogPatches(root)).supported,false);assert.equal(await fs.readFile(path.join(root,'public/scripts/openai.js'),'utf8'),sources['public/scripts/openai.js']);
 await fs.writeFile(path.join(root,file),sources[file]);assert.equal((await api.installPresetCatalogPatches(root)).supported,true);const altered=(await fs.readFile(path.join(root,file),'utf8')).replace('Use getReasoningTemplateByNameAsync','Changed getReasoningTemplateByNameAsync');await fs.writeFile(path.join(root,file),altered);assert.equal((await api.presetCatalogPatchStatus(root)).supported,false);await assert.rejects(api.removePresetCatalogPatches(root),/Modified/);assert.equal((await fs.readFile(path.join(root,'public/scripts/openai.js'),'utf8')).includes('TavernSprint preset catalog'),true);
});
test('an installed legacy await in the synchronous formatter upgrades and uninstalls precisely',async t=>{
 const {gunzipSync}=await import('node:zlib');const {spawnSync}=await import('node:child_process');const full=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/preset-full-modules.json.gz',import.meta.url))));const root=await fixture(t),file='public/scripts/custom-request.js',original=full[file];
 const old='instructPreset = instructPresetManager?.getCompletionPresetByName(instructPreset);';const legacy='/* TavernSprint preset catalog custom-20 begin */\ninstructPreset = await instructPresetManager?.getCompletionPresetByNameAsync(instructPreset);\n/* TavernSprint preset catalog custom-20 end */';await fs.writeFile(path.join(root,file),original.replace(old,legacy));assert.equal((await api.presetCatalogPatchStatus(root)).supported,false);
 assert.deepEqual(await api.installPresetCatalogPatches(root),{supported:true,reason:''});const patched=await fs.readFile(path.join(root,file),'utf8');assert.equal(patched.includes('custom-20'),false);const parsed=spawnSync(process.execPath,['--input-type=module','--check'],{input:patched,encoding:'utf8'});assert.ifError(parsed.error);assert.equal(parsed.status,0,parsed.stderr);await api.removePresetCatalogPatches(root);assert.equal(await fs.readFile(path.join(root,file),'utf8'),original);
});
test('previous asynchronous consumers upgrade to lifetime checks and remove to exact original modules',async t=>{
 const {gunzipSync}=await import('node:zlib');const full=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/preset-full-modules.json.gz',import.meta.url))));const previous=JSON.parse(await fs.readFile(new URL('./fixtures/preset-lifecycle-legacy.json',import.meta.url),'utf8'));const root=await fixture(t);
 for(const[file,source]of Object.entries(full)){let installed=source;for(const record of previous.filter(x=>x.file===file))installed=installed.replaceAll(record.original,record.replacement);await fs.writeFile(path.join(root,file),installed);}
 assert.equal((await api.presetCatalogPatchStatus(root)).supported,false);assert.deepEqual(await api.installPresetCatalogPatches(root),{supported:true,reason:''});assert.equal((await api.presetCatalogPatchStatus(root)).supported,true);await api.removePresetCatalogPatches(root);
 for(const[file,source]of Object.entries(full))assert.equal(await fs.readFile(path.join(root,file),'utf8'),source,file);
});
