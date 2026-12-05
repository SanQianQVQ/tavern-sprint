import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { installHelperResourcePatch } from '../server/helper-resource-patch.js';
import { createHelperResourceService } from '../server/helper-resource.js';
const helper=process.env.TAVERN_HELPER_TEST_ROOT, native=process.env.SILLYTAVERN_TEST_ROOT;
const skip=!helper||!native;
async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-helper-capability-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const routing=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
    for(const [name,source]of Object.entries(routing)){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),source);}
    assert.equal((await installHelperResourcePatch(root)).supported,true);
    await fs.symlink(path.join(native,'node_modules'),path.join(root,'node_modules'));
    const publicRoot=path.join(root,'public/scripts/extensions/third-party');
    const user={directories:{root:path.join(root,'user'),extensions:path.join(root,'user/extensions')}};
    await fs.mkdir(publicRoot,{recursive:true});await fs.mkdir(user.directories.extensions,{recursive:true});
    const install=async (directory=publicRoot,name='helper')=>{
        const folder=path.join(directory,name);await fs.mkdir(path.join(folder,'dist'),{recursive:true});
        for(const file of ['manifest.json','dist/index.js'])await fs.copyFile(path.join(helper,file),path.join(folder,file));
        return folder;
    };
    const globals={__tavernSprintHelperResourceHook:{version:1,root},__tavernSprintHelperPrivateHook:{version:1}};
    let enabled=true;
    const service=await createHelperResourceService(root,{globals,userExtensionsEnabled:()=>enabled});t.after(()=>service.dispose());
    const reads=[],directories=[];const readFile=fs.readFile,readdir=fs.readdir;
    t.mock.method(fs,'readFile',async function(file,...args){reads.push(String(file));return readFile.call(this,file,...args);});
    t.mock.method(fs,'readdir',async function(file,...args){directories.push(String(file));return readdir.call(this,file,...args);});
    const reset=()=>{reads.length=0;directories.length=0;};
    return {root,publicRoot,user,install,globals,service,reads,directories,reset,setEnabled:value=>{enabled=value;}};
}
test('disabled helper capabilities do no discovery or source reading and remain explicitly unchecked', {skip}, async t=>{
    const f=await fixture(t);await f.install();f.reset();
    const states=await f.service.capabilities(f.user,{features:[]});
    for(const feature of ['helperEvents','helperHtml']){
        assert.equal(states[feature].supported,null);assert.equal(states[feature].checked,false);
    }
    assert.deepEqual(f.reads,[]);assert.deepEqual(f.directories,[]);
});
test('both helper capabilities share cold discovery, repeated manifest/body reads and concurrent work', {skip}, async t=>{
    const f=await fixture(t),folder=await f.install();
    for(let i=0;i<12;i++){const dir=path.join(f.publicRoot,`other-${i}`);await fs.mkdir(dir);await fs.writeFile(path.join(dir,'manifest.json'),'{"js":"index.js"}');}
    f.reset();
    const states=await Promise.all(Array.from({length:8},(_,i)=>f.service.status(f.user,{feature:i%2?'helperHtml':'helperEvents'})));
    assert.ok(states.every(state=>state.supported));
    assert.equal(f.reads.filter(file=>file.endsWith('/manifest.json')).length,13);
    assert.equal(f.reads.filter(file=>file.endsWith('/helper/dist/index.js')).length,1);
    assert.equal(f.directories.filter(dir=>dir===f.publicRoot).length,1);
    f.reset();
    const both=await f.service.capabilities(f.user);
    assert.equal(both.helperEvents.supported,true);assert.equal(both.helperHtml.supported,true);
    assert.equal(f.reads.length,0);
});
test('negative manifests and absent helpers are cached but edits, installation and deletion invalidate without watchers', {skip}, async t=>{
    const f=await fixture(t),folder=path.join(f.publicRoot,'helper');await fs.mkdir(folder);
    const manifest=path.join(folder,'manifest.json');await fs.writeFile(manifest,'null');
    assert.equal((await f.service.status(f.user)).supported,false);f.reset();
    assert.equal((await f.service.status(f.user)).supported,false);assert.equal(f.reads.length,0);
    await f.install();
    assert.equal((await f.service.status(f.user)).supported,true);
    await fs.writeFile(manifest,'{"js":"else.js"}');
    assert.equal((await f.service.status(f.user)).supported,false);f.reset();
    assert.equal((await f.service.status(f.user)).supported,false);assert.equal(f.reads.length,0);
    await f.install();assert.equal((await f.service.status(f.user)).supported,true);
    await fs.rm(folder,{recursive:true});assert.equal((await f.service.status(f.user)).supported,false);
});
test('entry replacement, disable/enable and live hook/patch changes invalidate positive capabilities', {skip}, async t=>{
    const f=await fixture(t),folder=await f.install(),file=path.join(folder,'dist/index.js');
    assert.equal((await f.service.status(f.user)).supported,true);
    assert.equal((await f.service.status(f.user,{disabledExtensions:['third-party/helper']})).supported,false);
    f.reset();await f.service.capabilities(f.user,{features:[]});assert.equal(f.reads.length,0);assert.equal(f.directories.length,0);
    await fs.writeFile(file,'export const unsupported=true;');assert.equal((await f.service.status(f.user)).supported,false);
    f.reset();assert.equal((await f.service.status(f.user)).supported,false);assert.equal(f.reads.length,0);
    await f.install();assert.equal((await f.service.status(f.user)).supported,true);
    await fs.rename(file,file+'.old');await fs.writeFile(file,'export const replacement=true;');assert.equal((await f.service.status(f.user)).supported,false);
    await fs.rename(file+'.old',file);assert.equal((await f.service.status(f.user)).supported,true);
    delete f.globals.__tavernSprintHelperPrivateHook;assert.equal((await f.service.status(f.user)).requiresRestart,true);
    f.globals.__tavernSprintHelperPrivateHook={version:1};assert.equal((await f.service.status(f.user)).supported,true);
    await fs.writeFile(path.join(f.root,'src/server-main.js'),'// incompatible host');assert.equal((await f.service.status(f.user)).supported,false);
});
test('public/user precedence, native extension guard and account scopes never reuse another user result', {skip}, async t=>{
    const f=await fixture(t);await f.install(f.user.directories.extensions);
    const other={directories:{root:path.join(f.root,'other'),extensions:path.join(f.root,'other/extensions')}};await fs.mkdir(other.directories.extensions,{recursive:true});
    const states=await Promise.all([f.service.status(f.user),f.service.status(other)]);assert.equal(states[0].supported,true);assert.equal(states[1].supported,false);
    f.setEnabled(false);assert.equal((await f.service.status(f.user)).supported,false);
    f.setEnabled(true);assert.equal((await f.service.status(f.user)).supported,true);
    const folder=await f.install();await fs.writeFile(path.join(folder,'dist/index.js'),'export const unsupported=true;');
    assert.equal((await f.service.status(f.user)).supported,false);
    await fs.rm(folder,{recursive:true});await fs.mkdir(folder);assert.equal((await f.service.status(f.user)).supported,true);
});
test('cached helpers still reject replaced entries and manifests escaping the extension root', {skip}, async t=>{
    const f=await fixture(t),folder=await f.install(),file=path.join(folder,'dist/index.js');
    assert.equal((await f.service.status(f.user)).supported,true);
    const outside=path.join(f.root,'outside.js');await fs.copyFile(file,outside);await fs.rm(file);await fs.symlink(outside,file);
    assert.equal((await f.service.status(f.user)).supported,false);
    await fs.rm(file);await f.install();assert.equal((await f.service.status(f.user)).supported,true);
    const manifest=path.join(folder,'manifest.json'),outsideManifest=path.join(f.root,'outside.json');await fs.copyFile(manifest,outsideManifest);await fs.rm(manifest);await fs.symlink(outsideManifest,manifest);
    assert.equal((await f.service.status(f.user)).supported,false);
});

test('a valid public manifest shadows the private manifest without reading its inaccessible contents', {skip}, async t=>{
    const f=await fixture(t);await f.install();const folder=await f.install(f.user.directories.extensions);
    const privateManifest=await fs.realpath(path.join(folder,'manifest.json')),readFile=fs.readFile;
    t.mock.method(fs,'readFile',async function(file,...args){
        if(String(file)===privateManifest)throw Object.assign(new Error('denied'),{code:'EACCES'});
        return readFile.call(this,file,...args);
    });
    assert.equal((await f.service.status(f.user)).supported,true);
});
test('cached source metadata does not swallow permission failures and recovers when access returns', {skip}, async t=>{
    const f=await fixture(t),folder=await f.install(),file=path.join(folder,'dist/index.js');
    assert.equal((await f.service.status(f.user)).supported,true);
    await fs.chmod(file,0);
    await assert.rejects(f.service.status(f.user),error=>error.code==='EACCES');
    await fs.chmod(file,0o644);assert.equal((await f.service.status(f.user)).supported,true);
});

test('unreadable host metadata retains the patch adapter unavailable result instead of failing user configuration', {skip}, async t=>{
    const f=await fixture(t);await f.install();assert.equal((await f.service.status(f.user)).supported,true);
    await fs.rename(path.join(f.root,'src'),path.join(f.root,'src.old'));await fs.writeFile(path.join(f.root,'src'),'not a directory');
    const state=await f.service.status(f.user);assert.equal(state.supported,false);assert.match(state.reason,/ENOTDIR/);
});
