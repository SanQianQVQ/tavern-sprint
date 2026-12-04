import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {installStartupPatches,removeStartupPatches,loadStartupAdapters,startupCapabilities,SETTINGS_ORIGINAL,CHARACTERS_ORIGINAL} from '../server/startup-patch.js';
import {SETTINGS_CONTRACT} from '../server/settings-source.js';
import {QR_ORIGINAL} from '../server/quick-replies.js';
async function fixture(t){
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'startup-adapter-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const put=async(name,value)=>{const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,value);};
    await put('package.json','{"type":"module"}');
    await put('public/script.js',`${SETTINGS_ORIGINAL}\n    const data = await response.json();\n    if (data.result != 'file not find' && data.settings) { return data; }\n}\n${CHARACTERS_ORIGINAL}\n    if(response.ok){\n        const getData = await response.json();\n        for (let i = 0; i < getData.length; i++) { getData[i].seen=true; }\n        return getData;\n    }\n}`);
    await put('public/scripts/extensions/quick-reply/index.js',`${QR_ORIGINAL}\n return setList;\n}\n};`);
    await put('src/endpoints/settings.js', `
const ENABLE_EXTENSIONS=true, ENABLE_EXTENSIONS_AUTO_UPDATE=false, ENABLE_ACCOUNTS=true;
const ENABLE_REQUEST_COMPRESSION=true, REQUEST_COMPRESSION_MIN=12, REQUEST_COMPRESSION_MAX=42, REQUEST_COMPRESSION_TIMEOUT=17;
export const router={stack:[],post(path,handle){this.stack.push({route:{path,methods:{post:true},stack:[{handle}]}});}};
${SETTINGS_CONTRACT.join('\n')}`);
    await put('src/endpoints/characters.js',`const useShallowCharacters=false;\nconst processCharacter = async (item, directories, { shallow }) => {\n    try {return {name:item,shallow};\n    } catch (err) {\n        console.error(\`Could not process character: \${item}\`);\n        return {};\n    }\n};\nconst router={post(){}};\nrouter.post('/all',async(request,response)=>{const pngFiles=[];\nconst processingPromises = pngFiles.map(file => processCharacter(file, request.user.directories, { shallow: useShallowCharacters }));\nconst data = (await Promise.all(processingPromises)).filter(c => c.name);\nresponse.send(data);});`);
    return {root,put};
}
test('startup source patches upgrade idempotently and uninstall preserves unrelated edits',async t=>{
    const f=await fixture(t);const before=await fs.readFile(path.join(f.root,'public/script.js'),'utf8');
    const outcomes=await installStartupPatches(f.root);const first=await fs.readFile(path.join(f.root,'public/script.js'),'utf8');
    await installStartupPatches(f.root);assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),first);
    const adapters=await loadStartupAdapters(f.root);const caps=await startupCapabilities(f.root,adapters,outcomes);
    assert.equal(caps.settingsStreaming.supported,true);assert.equal(caps.characterStreaming.supported,true);
    await fs.appendFile(path.join(f.root,'public/script.js'),'\n// unrelated upgrade\n');await removeStartupPatches(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),before+'\n// unrelated upgrade\n');
});
test('cached native character module requires restart even when its export marker was installed',async t=>{
    const f=await fixture(t);await import(pathToFileURL(path.join(f.root,'src/endpoints/characters.js')).href);
    const outcomes=await installStartupPatches(f.root);const adapters=await loadStartupAdapters(f.root);
    const caps=await startupCapabilities(f.root,adapters,outcomes);
    assert.equal(caps.characterStreaming.supported,false);assert.equal(caps.characterStreaming.requiresRestart,true);
    assert.equal(caps.settingsStreaming.supported,true);
});
test('an incompatible character consumer does not disable independent settings frames',async t=>{
    const f=await fixture(t);const file=path.join(f.root,'public/script.js');await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace('export async function getCharacters()','export async function changedCharacters()'));
    const outcomes=await installStartupPatches(f.root);const caps=await startupCapabilities(f.root,await loadStartupAdapters(f.root),outcomes);
    assert.equal(caps.settingsStreaming.supported,true);assert.equal(caps.characterStreaming.supported,false);
});
test('patched direct settings consumer uses parsed data and falls back only when the helper is absent',async t=>{
    const f=await fixture(t);await installStartupPatches(f.root);
    const source=(await fs.readFile(path.join(f.root,'public/script.js'),'utf8')).replaceAll('export async function','async function').replaceAll("import('/api/plugins/tavern-sprint/assets/frontend/startup.js')",'loadModule()');
    const run=new Function('loadModule','fetch','getRequestHeaders',`${source}\nreturn getSettings();`);
    const framed={settings:'{}',presets:['original JSON string']};
    assert.deepEqual(await run(async()=>({readStartup:async()=>({response:new Response('consumed'),data:framed})}),()=>{throw new Error('Unexpected duplicate read');},()=>({})),framed);
    const calls=[];const missing=new TypeError('Module missing');
    assert.deepEqual(await run(async()=>{throw missing;},async url=>{calls.push(url);return url.endsWith('startup.js')?new Response('',{status:404}):Response.json({settings:'native'});},()=>({})),{settings:'native'});
    assert.deepEqual(calls,['/api/plugins/tavern-sprint/assets/frontend/startup.js','/api/settings/get']);
    await assert.rejects(run(async()=>{throw missing;},async()=>new Response('',{status:403}),()=>({})),error=>error===missing);
});
test('catalog compound consumer survives startup reinstallation and centralized removal is exact',async t=>{
    const {installCharacterCatalogPatch}=await import('../server/character-catalog-patch.js');
    const f=await fixture(t),file=path.join(f.root,'public/script.js'),original=await fs.readFile(file,'utf8');
    await installStartupPatches(f.root);assert.equal((await installCharacterCatalogPatch(f.root)).supported,true);
    const compound=await fs.readFile(file,'utf8');const outcomes=await installStartupPatches(f.root);
    assert.equal(await fs.readFile(file,'utf8'),compound);
    assert.equal((await startupCapabilities(f.root,await loadStartupAdapters(f.root),outcomes)).characterStreaming.supported,true);
    await removeStartupPatches(f.root);assert.equal(await fs.readFile(file,'utf8'),original);
});
test('fresh catalog adapter clears both native mtime caches and is removed exactly',async t=>{
    const f=await fixture(t),file=path.join(f.root,'src/endpoints/characters.js');
    const caches=`\nimport path from 'node:path';\nexport const cleared=[];\nfunction getCacheKey(inputFile) { return inputFile+'-fixed-mtime'; }\nconst memoryCache = {delete:key=>cleared.push(['memory',key])};\nconst useDiskCache = true;\nclass DiskCache { async instance(){return {removeItem:async key=>cleared.push(['disk',key])};} }\nconst diskCache=new DiskCache();\n// Original readCharacterData calls diskCache.instance()\n`;
    const original=(await fs.readFile(file,'utf8'))+caches;await fs.writeFile(file,original);
    await installStartupPatches(f.root);const native=await import(pathToFileURL(file).href);
    assert.equal(typeof native.tavernSprintReadCharacterFresh,'function');
    await native.tavernSprintReadCharacterFresh('a.png',{characters:'/cards'},{shallow:true});
    assert.deepEqual(native.cleared,[['memory','/cards/a.png-fixed-mtime'],['disk','/cards/a.png-fixed-mtime']]);
    await installStartupPatches(f.root);await removeStartupPatches(f.root);assert.equal(await fs.readFile(file,'utf8'),original);
});
test('modified catalog fragment disables its capability without taking independent settings status down',async t=>{
    const {installCharacterCatalogPatch,characterCatalogPatchStatus}=await import('../server/character-catalog-patch.js');
    const f=await fixture(t),file=path.join(f.root,'public/script.js');const outcomes=await installStartupPatches(f.root);await installCharacterCatalogPatch(f.root);
    await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace('await tavernSprintCatalogModule.readCharacterCatalog(tavernSprintRequest)','await changedCatalog(tavernSprintRequest)'));
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,false);
    const caps=await startupCapabilities(f.root,await loadStartupAdapters(f.root),outcomes);assert.equal(caps.settingsStreaming.supported,true);assert.equal(caps.characterStreaming.supported,false);
});
test('settings flags require actual loaded exports and only this capability waits for restart',async t=>{
    const f=await fixture(t),file=path.join(f.root,'src/endpoints/settings.js');
    await import(pathToFileURL(file).href);
    const outcomes=await installStartupPatches(f.root),adapters=await loadStartupAdapters(f.root);
    const caps=await startupCapabilities(f.root,adapters,outcomes);
    assert.equal(caps.settingsStreaming.supported,false);assert.equal(caps.settingsStreaming.requiresRestart,true);
    assert.equal(caps.characterStreaming.supported,true);
});
test('native settings configuration exports exact runtime constants and uninstall restores source',async t=>{
    const f=await fixture(t),file=path.join(f.root,'src/endpoints/settings.js'),original=await fs.readFile(file,'utf8');
    await installStartupPatches(f.root);const adapters=await loadStartupAdapters(f.root);
    assert.deepEqual(adapters.settingsFlags,{enable_extensions:true,enable_extensions_auto_update:false,enable_accounts:true,request_compression:{enabled:true,minPayloadSize:12,maxPayloadSize:42,timeout:17}});
    await removeStartupPatches(f.root);assert.equal(await fs.readFile(file,'utf8'),original);
});
test('private fresh reads propagate transient errors while original character calls keep native catch behavior',async t=>{
 const f=await fixture(t),file=path.join(f.root,'src/endpoints/characters.js');
 let source=await fs.readFile(file,'utf8');source=source.replace('try {return {name:item,shallow};','try {if(directories.fail)throw directories.fail;return {name:item,shallow};');
 source+=`\nimport path from 'node:path';\nfunction getCacheKey(inputFile){return inputFile;}\nconst memoryCache = {delete(){}};\nconst useDiskCache = false;\nclass DiskCache{};\nconst diskCache={instance(){}};\n// diskCache.instance()\n`;
 await fs.writeFile(file,source);await installStartupPatches(f.root);const module=await import(pathToFileURL(file).href);
 assert.equal(module.tavernSprintCharacterFreshVersion,2);const error=Object.assign(new Error('temporary'),{code:'EIO'}),dirs={characters:'/cards',fail:error};
 t.mock.method(console,'error',()=>{});
 assert.deepEqual(await module.tavernSprintProcessCharacter('a.png',dirs,{shallow:true}),{});
 await assert.rejects(module.tavernSprintReadCharacterFresh('a.png',dirs,{shallow:true}),value=>value===error);
 delete dirs.fail;assert.equal((await module.tavernSprintReadCharacterFresh('a.png',dirs,{shallow:true})).name,'a.png');
 await removeStartupPatches(f.root);assert.equal(await fs.readFile(file,'utf8'),source);
});
