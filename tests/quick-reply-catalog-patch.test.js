import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
const sources=JSON.parse(await fs.readFile(new URL('./fixtures/quick-reply-native.json',import.meta.url)));
const api=await import('../server/quick-reply-catalog-patch.js').catch(()=>({}));
const base='public/scripts/extensions/quick-reply/';
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'ts-qr-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));for(const [file,source] of Object.entries(sources)){await fs.mkdir(path.dirname(path.join(root,base,file)),{recursive:true});await fs.writeFile(path.join(root,base,file),source);}return root;}
test('QR exact consumers install together, parse, are idempotent and uninstall preserves adjacent edits',async t=>{
    assert.equal(typeof api.installQuickReplyCatalogPatch,'function');const root=await fixture(t);
    assert.equal((await api.installQuickReplyCatalogPatch(root)).supported,true);
    assert.equal((await api.quickReplyCatalogPatchStatus(root)).supported,true);
    for(const file of Object.keys(sources).filter(f=>f!=='index.js')){
        const source=await fs.readFile(path.join(root,base,file),'utf8');
        new vm.Script(source.replace(/^import .*;\n/gm,'').replaceAll('export class','class'));
    }
    const before=await fs.readFile(path.join(root,base,'src/QuickReply.js'),'utf8');
    await api.installQuickReplyCatalogPatch(root);assert.equal(await fs.readFile(path.join(root,base,'src/QuickReply.js'),'utf8'),before);
    await fs.appendFile(path.join(root,base,'src/QuickReply.js'),'\n// other extension\n');await api.removeQuickReplyCatalogPatch(root);
    for(const [file,source] of Object.entries(sources))assert.equal(await fs.readFile(path.join(root,base,file),'utf8'),source+(file==='src/QuickReply.js'?'\n// other extension\n':''));
});
test('one incompatible consumer disables QR adapter without partially installing other files',async t=>{
    assert.equal(typeof api.installQuickReplyCatalogPatch,'function');const root=await fixture(t);
    await fs.writeFile(path.join(root,base,'src/QuickReply.js'),sources['src/QuickReply.js'].replace('root.title = this.title || this.message;','root.title = externalPreview(this);'));
    const result=await api.installQuickReplyCatalogPatch(root);assert.equal(result.supported,false);assert.match(result.reason,/QuickReply/);
    assert.equal(await fs.readFile(path.join(root,base,'index.js'),'utf8'),sources['index.js']);
});

test('lazy init consumer coexists with legacy QR and repeated startup preparation, then centralized removal restores all sources',async t=>{
    const {installQuickReplyPatch,removePatch}=await import('../server/patch.js');
    const {installStartupPatches,loadStartupAdapters,startupCapabilities,SETTINGS_ORIGINAL,CHARACTERS_ORIGINAL}=await import('../server/startup-patch.js');
    const {SETTINGS_CONTRACT}=await import('../server/settings-source.js');
    for(const lazyFirst of [false,true]) {
        const root=await fixture(t),put=async(file,text)=>{await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),text);};
        await put('package.json','{"type":"module"}');await put('public/index.html','<html><head></head></html>');
        await put('public/script.js',`${SETTINGS_ORIGINAL}\n    const data = await response.json();\n    if (data.result != 'file not find' && data.settings) { return data; }\n}\n${CHARACTERS_ORIGINAL}\n    if(response.ok){\n        const getData = await response.json();\n        for (let i = 0; i < getData.length; i++) { getData[i].seen=true; }\n    }\n}`);
        await put('src/endpoints/settings.js',`const ENABLE_EXTENSIONS=true,ENABLE_EXTENSIONS_AUTO_UPDATE=false,ENABLE_ACCOUNTS=true;const ENABLE_REQUEST_COMPRESSION=true,REQUEST_COMPRESSION_MIN=12,REQUEST_COMPRESSION_MAX=42,REQUEST_COMPRESSION_TIMEOUT=17;export const router={post(){}};\n${SETTINGS_CONTRACT.join('\n')}`);
        await put('src/endpoints/characters.js',`const useShallowCharacters=false;\nconst processCharacter = async (item, directories, { shallow }) => {\n    try {return {name:item,shallow};\n    } catch (err) {\n        console.error(\`Could not process character: \${item}\`);\n        return {};\n    }\n};\nconst router={post(){}};\nrouter.post('/all',async(request,response)=>{const pngFiles=[];\nconst processingPromises = pngFiles.map(file => processCharacter(file, request.user.directories, { shallow: useShallowCharacters }));\nconst data = (await Promise.all(processingPromises)).filter(c => c.name);\nresponse.send(data);});`);
        const files=['public/script.js','src/endpoints/settings.js','src/endpoints/characters.js',...Object.keys(sources).map(file=>base+file)];
        const before=await Promise.all(files.map(file=>fs.readFile(path.join(root,file),'utf8')));
        if(lazyFirst)assert.equal((await api.installQuickReplyCatalogPatch(root)).supported,true);
        assert.equal((await installQuickReplyPatch(root)).supported,true);
        const oldRecord=await fs.readFile(path.join(root,'.tavern-sprint-quick-reply-patch.json'),'utf8');
        if(!lazyFirst)assert.equal((await api.installQuickReplyCatalogPatch(root)).supported,true);
        assert.equal(await fs.readFile(path.join(root,'.tavern-sprint-quick-reply-patch.json'),'utf8'),oldRecord);
        await installStartupPatches(root);const first=await fs.readFile(path.join(root,base,'index.js'),'utf8');
        const outcomes=await installStartupPatches(root);await api.installQuickReplyCatalogPatch(root);
        assert.equal(await fs.readFile(path.join(root,base,'index.js'),'utf8'),first);
        assert.equal((await api.quickReplyCatalogPatchStatus(root)).supported,true);
        assert.equal((await startupCapabilities(root,await loadStartupAdapters(root),outcomes)).settingsStreaming.supported,true);
        await api.removeQuickReplyCatalogPatch(root);await removePatch(root);
        assert.deepEqual(await Promise.all(files.map(file=>fs.readFile(path.join(root,file),'utf8'))),before);
    }
});
