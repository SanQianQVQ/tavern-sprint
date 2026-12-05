import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { installHelperResourcePatch } from '../server/helper-resource-patch.js';
import { createHelperResourceService } from '../server/helper-resource.js';
import { createStaticAssetService } from '../server/static-assets.js';
const helper=process.env.TAVERN_HELPER_TEST_ROOT, native=process.env.SILLYTAVERN_TEST_ROOT;
async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-helper-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const routing=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
    for(const [name,source]of Object.entries(routing)){await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),source);}
    assert.equal((await installHelperResourcePatch(root)).supported,true);
    const user={directories:{root:path.join(root,'user'),extensions:path.join(root,'user/extensions')}};
    const file=path.join(root,'public/scripts/extensions/third-party/helper/dist/index.js');
    await fs.mkdir(path.dirname(file),{recursive:true});await fs.mkdir(user.directories.extensions,{recursive:true});
    await fs.copyFile(path.join(helper,'dist/index.js'),file);await fs.copyFile(path.join(helper,'manifest.json'),path.resolve(file,'../../manifest.json'));
    if(native)await fs.symlink(path.join(native,'node_modules'),path.join(root,'node_modules'));
    const globals={__tavernSprintHelperResourceHook:{version:1,root},__tavernSprintHelperPrivateHook:{version:1}};
    const service=await createHelperResourceService(root,{globals,userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
    return {root,user,file,globals,service};
}
test('real helper uses one effective body/revision for native, metadata and asset cache; disk stays original', {skip:!helper||!native}, async t=>{
    const f=await fixture(t), original=await fs.readFile(f.file);
    const value=await f.service.read(f.file);assert.equal(value.adapted,true);assert.notDeepEqual(value.body,original);assert.equal(value.bytes,value.body.length);
    const meta=await f.service.metadata(f.file,await fs.stat(f.file,{bigint:true}));assert.equal(meta.revision,value.revision);assert.equal(meta.bytes,value.bytes);
    const cache=createStaticAssetService(f.root,{helperResources:f.service,userExtensionsEnabled:()=>true});t.after(()=>cache.dispose());
    const plan=await cache.plan(f.user,{assetCache:'tavern'}),item=plan.assets.find(x=>x.url.endsWith('/helper/dist/index.js'));
    assert.equal(item.revision,value.revision);assert.equal(item.bytes,value.bytes);
    const cached=await cache.read(f.user,{assetCache:'tavern'},{...item,namespace:plan.namespace});assert.deepEqual(cached.body,value.body);
    assert.deepEqual(await fs.readFile(f.file),original);
    delete f.globals.__tavernSprintHelperPrivateHook;
    assert.equal(await f.service.read(f.file),null);
    await assert.rejects(cache.read(f.user,{assetCache:'tavern'},{...item,namespace:plan.namespace}),error=>error.status===409);
    f.globals.__tavernSprintHelperPrivateHook={version:1};
    await fs.writeFile(f.file,'export const unsupported=true;');
    const changed=await f.service.read(f.file);assert.equal(changed.adapted,false);assert.equal(changed.body.toString(),'export const unsupported=true;');assert.notEqual(changed.revision,value.revision);
    await assert.rejects(cache.read(f.user,{assetCache:'tavern'},{...item,namespace:plan.namespace}),error=>error.status===409);
});
test('status is scoped to selected user extensions and distinguishes loaded native hooks', {skip:!helper||!native}, async t=>{
    const f=await fixture(t);let state=await f.service.status(f.user);assert.equal(state.supported,true,state.reason);
    assert.equal((await f.service.status(f.user,{disabledExtensions:['third-party/helper']})).supported,false);
    delete f.globals.__tavernSprintHelperPrivateHook;
    state=await f.service.status(f.user);assert.equal(state.supported,false);assert.equal(state.requiresRestart,true);
});
test('real native sender handles effective HEAD, ranges, validators, gzip and public fallback', {skip:!helper||!native}, async t=>{
    const f=await fixture(t),require=createRequire(path.join(native,'package.json')),express=require('express'),compression=require('compression');
    const app=express();app.use(compression());app.use((req,res,next)=>f.service.public(req,res,next));app.use(express.static(path.join(f.root,'public')));app.use((req,res)=>res.sendStatus(404));app.use((error,req,res,next)=>res.status(error.statusCode||500).end());
    const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
    const url=`http://127.0.0.1:${server.address().port}/scripts/extensions/third-party/helper/dist/index.js`;
    const effective=await f.service.read(f.file), response=await fetch(url);assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),effective.body);assert.equal(response.headers.get('content-encoding'),'gzip');
    const etag=response.headers.get('etag');assert.ok(etag.includes('helper-events'));
    const head=await fetch(url,{method:'HEAD',headers:{'accept-encoding':'identity'}});assert.equal(Number(head.headers.get('content-length')),effective.bytes);assert.equal(await head.text(),'');
    const range=await fetch(url,{headers:{range:'bytes=7-21','accept-encoding':'identity'}});assert.equal(range.status,206);assert.equal(range.headers.get('content-range'),`bytes 7-21/${effective.bytes}`);assert.deepEqual(Buffer.from(await range.arrayBuffer()),effective.body.subarray(7,22));
    assert.equal((await fetch(url,{headers:{'if-none-match':etag,'cache-control':'max-age=0'}})).status,304);
    assert.equal((await fetch(url,{headers:{range:`bytes=${effective.bytes+1}-`}})).status,416);
    assert.equal((await fetch(url+'missing')).status,404);
    assert.equal((await fetch(url,{headers:{'if-match':'"wrong"'}})).status,412);
    const future=new Date(Date.now()+60000).toUTCString(), past=new Date(0).toUTCString();
    assert.equal((await fetch(url,{headers:{'if-unmodified-since':past}})).status,412);
    const unchanged=await fetch(url,{headers:{'if-unmodified-since':future}});assert.equal(unchanged.status,200);await unchanged.arrayBuffer();
    assert.equal((await fetch(url,{headers:{'if-modified-since':future,'cache-control':'max-age=0'}})).status,304);
    const fresh=await fetch(url,{headers:{range:'bytes=7-21','if-range':'"wrong"','accept-encoding':'identity'}});assert.equal(fresh.status,200);assert.equal((await fresh.arrayBuffer()).byteLength,effective.bytes);
    await fs.appendFile(f.file,'\n// independently updated installed source\n');
    const updated=await fetch(url,{headers:{'if-none-match':etag,'cache-control':'max-age=0'}});
    assert.equal(updated.status,200);assert.notEqual(updated.headers.get('etag'),etag);await updated.arrayBuffer();
});
test('private native handler keeps the extension guard, public precedence and user isolation', {skip:!helper||!native}, async t=>{
    const f=await fixture(t),require=createRequire(path.join(native,'package.json')),express=require('express'),syncFs=require('node:fs');
    const localFolder=path.join(f.user.directories.extensions,'private-helper');await fs.mkdir(path.join(localFolder,'dist'),{recursive:true});
    for(const name of ['manifest.json','dist/index.js'])await fs.copyFile(path.join(helper,name),path.join(localFolder,name));
    const userB={directories:{root:path.join(f.root,'user-b'),extensions:path.join(f.root,'user-b/extensions')}};await fs.mkdir(userB.directories.extensions,{recursive:true});
    const patched=await fs.readFile(path.join(f.root,'src/users.js'),'utf8');
    const start=patched.indexOf('function createExtensionsRouteHandler(directoryFn) {'),end=patched.indexOf('\n/**',start);
    const isPathUnderParent=(parent,file)=>{const relative=path.relative(parent,file);return relative!== '..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};
    const createHandler=Function('fs','path','isPathUnderParent','PUBLIC_DIRECTORIES','globalThis',patched.slice(start,end)+';return createExtensionsRouteHandler;')(syncFs,path,isPathUnderParent,{globalExtensions:path.join(f.root,'public/scripts/extensions/third-party')},f.globals);
    const extensionSource=await fs.readFile(path.join(native,'src/endpoints/extensions.js'),'utf8');
    const guardSource=extensionSource.slice(extensionSource.indexOf('export const extensionsEnabledFeatureGuard = '),extensionSource.indexOf('\n\nrouter.use(extensionsEnabledFeatureGuard)')).replace('export const','const');
    let enabled=true;
    const guard=Function('getConfigValue',guardSource+';return extensionsEnabledFeatureGuard;')(()=>enabled);
    const app=express();app.use((req,res,next)=>f.service.public(req,res,next));app.use(express.static(path.join(f.root,'public')));
    app.use((req,res,next)=>{req.user=req.headers['x-test-user']==='b'?userB:f.user;next();});
    app.use('/scripts/extensions/third-party/*',guard,createHandler(req=>req.user.directories.extensions));app.use((req,res)=>res.sendStatus(404));
    app.use((error,req,res,next)=>res.status(error.statusCode||500).end());
    const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
    const base=`http://127.0.0.1:${server.address().port}/scripts/extensions/third-party/`;
    const result=await fetch(base+'private-helper/dist/index.js');assert.equal(result.status,200);
    assert.equal(result.headers.get('cache-control'),'private, no-cache');assert.equal((await result.text()).includes('__tavernSprintHelperEventRegistry'),true);
    assert.equal((await fetch(base+'private-helper/dist/index.js',{headers:{'x-test-user':'b'}})).status,404);
    enabled=false;assert.equal((await fetch(base+'private-helper/dist/index.js')).status,404);
    assert.equal((await fetch(base+'helper/dist/index.js')).status,200);
    enabled=true;
    const denied=await fetch(base+'private-helper%2F..%2F..%2F..%2Fsecret.js');assert.equal(denied.status,403);
    f.service.dispose();
    const restored=await fetch(base+'helper/dist/index.js');assert.equal((await restored.text()).includes('__tavernSprintHelperEventRegistry'),false);
});
test('manifest identity checks skip non-object JSON without blocking other resources or status', {skip:!helper||!native}, async t=>{
    const f=await fixture(t), folder=path.join(f.root,'public/scripts/extensions/third-party/unrelated');
    await fs.mkdir(path.join(folder,'dist'),{recursive:true});
    const file=path.join(folder,'dist/index.js');await fs.writeFile(file,'export const unrelated=true;');
    for(const value of [null,[],true,7,'not a manifest']){
        await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify(value));
        assert.equal(await f.service.read(file),null);
        const status=await f.service.status(f.user);assert.equal(status.supported,true,status.reason);
        assert.equal(status.entries.length,1);
    }
});
test('a public deletion-remnant folder does not hide a valid user helper manifest', {skip:!helper||!native}, async t=>{
    const f=await fixture(t), publicFolder=path.resolve(f.file,'../..'), localFolder=path.join(f.user.directories.extensions,'helper');
    await fs.rename(publicFolder,localFolder);
    assert.equal((await f.service.status(f.user)).supported,true);
    await fs.mkdir(publicFolder);
    const status=await f.service.status(f.user);assert.equal(status.supported,true,status.reason);
    assert.equal((await f.service.read(path.join(localFolder,'dist/index.js'))).adapted,true);
});
test('HTML and event compatibility remain independent in the shared effective producer', {skip:!helper||!native}, async t=>{
    const f=await fixture(t), original=await fs.readFile(f.file,'utf8');
    const initial=await f.service.read(f.file);
    assert.equal(initial.features.helperEvents.supported,true);assert.equal(initial.features.helperHtml.supported,true);
    assert.ok(initial.revision.includes('helper-html-2'));
    assert.ok(initial.body.toString().includes('__tavernSprintHelperHtml'));
    for(const [source,events,html] of [
        [original.replace('_eventOn:','_unknownEventOn:'),false,true],
        [original.replace('if(!t&&!n&&!r)return e;','if(!t&&!n)return e;'),true,false],
    ]){
        assert.notEqual(source,original);await fs.writeFile(f.file,source);
        const value=await f.service.read(f.file);assert.equal(value.adapted,true);
        assert.equal(value.features.helperEvents.supported,events);assert.equal(value.features.helperHtml.supported,html);
        assert.equal((await f.service.status(f.user)).supported,events);
        assert.equal((await f.service.status(f.user,{feature:'helperHtml'})).supported,html);
        assert.notEqual(value.revision,initial.revision);
    }
});
