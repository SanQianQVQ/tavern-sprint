import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHARACTERS_PATCHED } from '../server/startup-patch.js';
import { installCharacterCatalogPatch, removeCharacterCatalogPatch, characterCatalogPatchStatus, stripCharacterCatalogConsumer } from '../server/character-catalog-patch.js';
import { readCharacterCatalog } from '../frontend/character-catalog.js';

const source = `${CHARACTERS_PATCHED}
    if (response.ok) {
        characters.splice(0, characters.length);
        const getData = tavernSprintResult ? tavernSprintResult.data : await response.json();
        for (let i = 0; i < getData.length; i++) {
            characters[i] = getData[i];
        }
    }
}
export async function unshallowCharacter(id) {
    if (!characters[id]?.shallow) return;
    const response = await fetch('/api/characters/get', {method:'POST',headers:getRequestHeaders(),body:JSON.stringify({avatar_url:characters[id].avatar})});
    characters[id] = await response.json();
}`;
async function fixture(t, text = source) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'character-catalog-patch-'));
    t.after(() => fs.rm(root, {recursive:true,force:true}));
    await fs.mkdir(path.join(root,'public'));
    const file = path.join(root,'public/script.js'); await fs.writeFile(file,text);
    return {root,file};
}
function consumer(text, loadModule, fetchImpl, characters) {
    const code=text.replaceAll('export async function','async function').replaceAll('import(', 'loadModule(');
    return new Function('loadModule','fetch','getRequestHeaders','characters',`${code};return {getCharacters,unshallowCharacter};`)(loadModule,fetchImpl,()=>({'X-CSRF-Token':'test'}),characters);
}

test('catalog patch installs idempotently and exact inverse preserves unrelated source edits',async t=>{
    const f=await fixture(t);
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,false);
    assert.equal((await installCharacterCatalogPatch(f.root)).supported,true);
    const patched=await fs.readFile(f.file,'utf8');
    assert.equal(stripCharacterCatalogConsumer(patched),source);
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,true);
    assert.equal((await installCharacterCatalogPatch(f.root)).supported,true);
    assert.equal(await fs.readFile(f.file,'utf8'),patched);
    await fs.appendFile(f.file,'\n// unrelated extension\n');
    await removeCharacterCatalogPatch(f.root);
    assert.equal(await fs.readFile(f.file,'utf8'),source+'\n// unrelated extension\n');
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,false);
});

test('unknown or modified consumers are not overwritten or falsely supported',async t=>{
    const f=await fixture(t,source.replace('export async function getCharacters()', 'export async function newCharacters()'));
    const before=await fs.readFile(f.file,'utf8');
    assert.equal((await installCharacterCatalogPatch(f.root)).supported,false);
    assert.equal(await fs.readFile(f.file,'utf8'),before);
    await fs.writeFile(f.file,source);await installCharacterCatalogPatch(f.root);
    const modified=(await fs.readFile(f.file,'utf8')).replace('readCharacterCatalog(tavernSprintRequest)','readCharacterCatalog(otherRequest)');
    await fs.writeFile(f.file,modified);
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,false);
    assert.equal((await installCharacterCatalogPatch(f.root)).supported,false);
    await assert.rejects(removeCharacterCatalogPatch(f.root),/modified/i);
    assert.equal(await fs.readFile(f.file,'utf8'),modified);
});

test('catalog consumer commits complete shallow directory then uses unchanged native hydration',async t=>{
    const f=await fixture(t);await installCharacterCatalogPatch(f.root);
    const patched=await fs.readFile(f.file,'utf8');
    const old={avatar:'old.png',name:'Old',description:'Existing full card'},characters=[old],calls=[];
    let release;
    const secondPage=new Promise(resolve=>{release=resolve;});
    const a={shallow:true,avatar:'a.png',name:'A'},b={shallow:true,avatar:'b.png',name:'B'};
    const fetchImpl=async(url,init)=>{
        calls.push({url,init});
        if(url.endsWith('/query'))return JSON.parse(init.body).cursor===null
            ?Response.json({generation:'g1',total:2,items:[{id:'a.png',revision:'r1',summary:a}],nextCursor:'next'})
            :secondPage;
        assert.equal(url,'/api/characters/get');
        return Response.json({avatar:'b.png',name:'B',description:'Full card body'});
    };
    const modules=async url=>url.endsWith('/character-catalog.js')?{readCharacterCatalog:init=>readCharacterCatalog(init,{fetchImpl,globals:{},planPromise:Promise.resolve({providers:{characterCatalog:'tavern'},capabilities:{characterCatalog:{supported:true}}})})}:{readStartup:()=>{throw Error('Must not read full startup directory');}};
    const core=consumer(patched,modules,fetchImpl,characters),pending=core.getCharacters();
    pending.catch(()=>{});
    for(let turn=0;turn<20 && calls.length<2;turn++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls.length,2);
    assert.equal(characters[0],old);assert.equal(characters.length,1);
    release(Response.json({generation:'g1',total:2,items:[{id:'b.png',revision:'r2',summary:b}],nextCursor:null}));
    await pending;assert.deepEqual(characters,[a,b]);
    await core.unshallowCharacter(1);
    assert.equal(characters[1].description,'Full card body');assert.equal(characters[1].shallow,undefined);
    assert.deepEqual(calls.map(call=>call.url.split('/').at(-1)),['query','query','get']);
});

test('catalog errors preserve old characters, while native or missing helper follows existing startup reader',async t=>{
    const f=await fixture(t);await installCharacterCatalogPatch(f.root);const patched=await fs.readFile(f.file,'utf8');
    const old={avatar:'old.png'},characters=[old];const error=Error('Catalog failed');
    let startupCalls=0;
    const startup={readStartup:async()=>{startupCalls++;return {response:Response.json([]),data:[{avatar:'native.png',description:'Full native card'}]};}};
    await assert.rejects(consumer(patched,async url=>url.endsWith('/character-catalog.js')?{readCharacterCatalog:async()=>{throw error;}}:startup,()=>{throw Error('Unexpected fetch');},characters).getCharacters(),value=>value===error);
    assert.equal(characters[0],old);assert.equal(startupCalls,0);
    await consumer(patched,async url=>url.endsWith('/character-catalog.js')?{readCharacterCatalog:async()=>null}:startup,()=>{throw Error('Unexpected fetch');},characters).getCharacters();
    assert.equal(characters[0].description,'Full native card');assert.equal(startupCalls,1);
    await consumer(patched,async url=>{if(url.endsWith('/character-catalog.js'))throw Error('Missing module');return startup;},async()=>new Response('',{status:404}),characters).getCharacters();
    assert.equal(startupCalls,2);
});

test('catalog patch refuses symlink consumers without changing their target',async t=>{
    const f=await fixture(t);const target=path.join(f.root,'target.js');
    await fs.rename(f.file,target);await fs.symlink(target,f.file);
    assert.equal((await installCharacterCatalogPatch(f.root)).supported,false);
    assert.equal((await characterCatalogPatchStatus(f.root)).supported,false);
    await assert.rejects(removeCharacterCatalogPatch(f.root),/普通文件/);
    assert.equal(await fs.readFile(target,'utf8'),source);
});
