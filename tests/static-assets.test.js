import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
const {gunzipSync}=zlib;
const assets = await import('../server/static-assets.js').catch(() => ({}));
async function fixture(t) {
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-assets-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const user={directories:{root:path.join(root,'user'),extensions:path.join(root,'user/extensions')}};
 async function put(file,content){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,content);}
 await put(path.join(root,'public/script.js'),'import "./scripts/a.js";');
 await put(path.join(root,'public/scripts/a.js'),'export const a=1;');
 await put(path.join(user.directories.extensions,'demo/manifest.json'),'{"js":"index.js","css":"style.css"}');
 await put(path.join(user.directories.extensions,'demo/index.js'),'export const x=1;');
 await put(path.join(user.directories.extensions,'demo/style.css'),'body{color:red}');
 return {root,user,put};
}
test('private asset plan has stable user partition, revisions, and no settings body read',async t=>{
 const f=await fixture(t);assert.equal(typeof assets.createStaticAssetService,'function');
 const service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 const plan=await service.plan(f.user,{assetCache:'tavern'});
 assert.ok(plan.assets.some(a=>a.url==='/script.js'));
 const item=plan.assets.find(a=>a.url.endsWith('/demo/style.css'));assert.equal(item.kind,'style');
 assert.equal((await service.plan(f.user,{assetCache:'tavern'})).namespace,plan.namespace);
 const result=await service.read(f.user,{assetCache:'tavern'},{url:item.url,revision:item.revision,namespace:plan.namespace});
 assert.equal(result.body.toString(),'body{color:red}');
 await f.put(path.join(f.user.directories.extensions,'demo/style.css'),'body{color:blue}');
 await assert.rejects(service.read(f.user,{assetCache:'tavern'},{url:item.url,revision:item.revision,namespace:plan.namespace}),e=>e.status===409);
});
test('disabled, cross-user, traversal, and symlink assets cannot be read',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 const plan=await service.plan(f.user,{assetCache:'tavern'}),item=plan.assets[0];
 await assert.rejects(service.read(f.user,{}, {...item,namespace:plan.namespace}),e=>e.status===404);
 await assert.rejects(service.read(f.user,{assetCache:'tavern'},{...item,namespace:'wrong'}),e=>e.status===403);
 await assert.rejects(service.read(f.user,{assetCache:'tavern'},{url:'/scripts/../../package.json',revision:'x',namespace:plan.namespace}),e=>e.status===400);
 await fs.symlink('/etc/hosts',path.join(f.root,'public/scripts/out.js'));
 assert.ok(!(await service.plan(f.user,{assetCache:'tavern'})).assets.some(a=>a.url.endsWith('/out.js')));
});
test('Silence selection is independent and compresses without changing media bytes',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 const media=Buffer.from('silent-aac-frame-'.repeat(100000));
 await f.put(path.join(f.user.directories.extensions,'Extension-Silence/silence.m4a'),media);
 const plan=await service.plan(f.user,{silencePreload:'tavern'});assert.equal(plan.assets.length,1);
 const item=plan.assets[0];assert.equal(item.kind,'media');
 const result=await service.read(f.user,{silencePreload:'tavern'},{...item,namespace:plan.namespace},{acceptEncoding:'gzip, br'});
 assert.equal(result.encoding,'gzip');assert.ok(result.body.length<media.length/10);assert.deepEqual(gunzipSync(result.body),media);
 const identity=await service.read(f.user,{silencePreload:'tavern'},{...item,namespace:plan.namespace},{acceptEncoding:'gzip;q=0, identity'});
 assert.equal(identity.encoding,undefined);assert.deepEqual(identity.body,media);
});
test('concurrent first plans share one identity and compression respects global off and level',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 const media=Buffer.from('silent-frame-'.repeat(100000));await f.put(path.join(f.user.directories.extensions,'Extension-Silence/silence.m4a'),media);
 const plans=await Promise.all(Array.from({length:12},()=>service.plan(f.user,{silencePreload:'tavern'})));assert.equal(new Set(plans.map(p=>p.namespace)).size,1);
 const input={...plans[0].assets[0],namespace:plans[0].namespace};
 const off=await service.read(f.user,{silencePreload:'tavern'},input,{acceptEncoding:'gzip',compressionMode:'off'});assert.equal(off.encoding,undefined);assert.deepEqual(off.body,media);
 const fast=await service.read(f.user,{silencePreload:'tavern'},input,{acceptEncoding:'gzip',gzipLevel:1});const dense=await service.read(f.user,{silencePreload:'tavern'},input,{acceptEncoding:'gzip',gzipLevel:9});assert.deepEqual(gunzipSync(fast.body),media);assert.deepEqual(gunzipSync(dense.body),media);assert.ok(dense.body.length<fast.body.length);
});
test('optional Zstandard is negotiated only for revisioned public text resources',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 const body=Buffer.from(Array.from({length:1000},(_,i)=>`export const value${i} = "Tavern resource ${i % 217} test";\n`).join(''));
 await f.put(path.join(f.root,'public/scripts/a.js'),body);
 await f.put(path.join(f.root,'public/scripts/a.json'),JSON.stringify({data:body.toString()}));
 await f.put(path.join(f.user.directories.extensions,'demo/index.js'),body);
 const providers={assetCache:'tavern'},plan=await service.plan(f.user,providers);
 const byUrl=url=>({...plan.assets.find(asset=>asset.url===url),namespace:plan.namespace});
 const script=byUrl('/scripts/a.js');
 const read=(input,acceptEncoding,options={})=>service.read(f.user,providers,input,{acceptEncoding,compressionMode:'auto-zstd',...options});
 const packed=await read(script,'ZSTD, br, gzip');
 if(typeof zlib.zstdDecompressSync==='function'){
    assert.equal(packed.encoding,'zstd');
    assert.ok(packed.body.length<body.length);
    assert.deepEqual(zlib.zstdDecompressSync(packed.body),body);
    const fast=await read(script,'zstd',{zstdLevel:1});
    assert.equal(fast.encoding,'zstd');
    assert.deepEqual(zlib.zstdDecompressSync(fast.body),body);
    assert.notDeepEqual(fast.body,packed.body);
    assert.deepEqual((await read(script,'zstd')).body,packed.body);
 }else{
    assert.equal(packed.encoding,undefined);
    assert.deepEqual(packed.body,body);
 }
 for(const offer of ['','br, gzip','*','zstd; q = 0, *','zstd;q=0.2, br;q=0.9','zstd;q=0.2, identity;q=1']){
    const fallback=await read(script,offer);
    assert.equal(fallback.encoding,undefined,offer);
    assert.deepEqual(fallback.body,body,offer);
 }
 for(const options of [{compressionMode:'native'},{compressionMode:'auto'},{compressionMode:'gzip'},{compressionMode:'off'},{range:'bytes=0-20'}]){
    const fallback=await read(script,'zstd',options);
    assert.equal(fallback.encoding,undefined);
    assert.deepEqual(fallback.body,body);
 }
 for(const url of ['/scripts/a.json','/scripts/extensions/third-party/demo/index.js']){
    assert.equal((await read(byUrl(url),'zstd')).encoding,undefined);
 }
 await f.put(path.join(f.root,'public/scripts/a.js'),Buffer.concat([body,Buffer.from('// updated\n')]));
 await assert.rejects(read(script,'zstd'),e=>e.status===409);
});
test('middleware-generated routes are never served from their public source or fallback file',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 await f.put(path.join(f.root,'public/lib.js'),'import lodash from "lodash";');await f.put(path.join(f.root,'public/css/user.css'),'/* public fallback, not active user CSS */');
 const plan=await service.plan(f.user,{assetCache:'tavern'});assert.ok(!plan.assets.some(item=>['/lib.js','/css/user.css'].includes(item.url)));
 for(const url of ['/lib.js','/css/user.css'])await assert.rejects(service.read(f.user,{assetCache:'tavern'},{url,namespace:plan.namespace,revision:'source'}),error=>error.status===404);
});
test('static resource collisions follow public middleware before user-local fallback',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 await f.put(path.join(f.root,'public/scripts/extensions/third-party/demo/index.js'),'export const version="global wire";');
 const plan=await service.plan(f.user,{assetCache:'tavern'}),item=plan.assets.find(item=>item.url.endsWith('/demo/index.js'));
 assert.equal((await service.read(f.user,{assetCache:'tavern'},{...item,namespace:plan.namespace})).body.toString(),'export const version="global wire";');
});
test('native extension gate hides user-local files but does not change public middleware precedence',async t=>{
 const f=await fixture(t);await f.put(path.join(f.root,'public/scripts/extensions/third-party/public/index.js'),'export const visible=true;');
 let enabled=true;const service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:async()=>enabled});t.after(()=>service.dispose());
 const before=await service.plan(f.user,{assetCache:'tavern'}),local=before.assets.find(item=>item.url.endsWith('/demo/index.js'));assert.ok(local);enabled=false;
 const disabled=await service.plan(f.user,{assetCache:'tavern'});assert.ok(!disabled.assets.some(item=>item.url.endsWith('/demo/index.js')));
 await assert.rejects(service.read(f.user,{assetCache:'tavern'},{...local,namespace:before.namespace}),error=>error.status===404);
 const publicItem=disabled.assets.find(item=>item.url.endsWith('/public/index.js'));assert.ok(publicItem);assert.equal((await service.read(f.user,{assetCache:'tavern'},{...publicItem,namespace:disabled.namespace})).body.toString(),'export const visible=true;');
 const unset=assets.createStaticAssetService(f.root);t.after(()=>unset.dispose());assert.ok(!(await unset.plan(f.user,{assetCache:'tavern'})).assets.some(item=>item.url.endsWith('/demo/index.js')));
});
test('Silence cold-full-read marker requires its independent provider, not generic asset caching',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root,{userExtensionsEnabled:()=>true});t.after(()=>service.dispose());
 assert.equal((await service.plan(f.user,{assetCache:'tavern',silencePreload:'native'})).silencePreload,false);
 assert.equal((await service.plan(f.user,{silencePreload:'tavern'})).silencePreload,true);
 assert.equal((await service.plan(f.user,{})).silencePreload,false);
});

test('external-only cache settings do not enumerate local static assets', async t => {
 const f = await fixture(t);
 const service = assets.createStaticAssetService(f.root, { userExtensionsEnabled() { throw Error('local extensions must not be looked up'); } });
 t.after(() => service.dispose());
 const character = await service.plan(f.user, { characterResourceCache: 'tavern' });
 assert.equal(character.enabled, true);
 assert.equal(character.characterResources, true);
 assert.equal(character.external, false);
 assert.deepEqual(character.assets, []);
 const external = await service.plan(f.user, { externalAssetCache: 'tavern' });
 assert.equal(external.external, true);
 assert.equal(external.characterResources, false);
 assert.deepEqual(external.assets, []);
});

test('MVU-only cache plan enables the worker without enumerating unrelated assets',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root);t.after(()=>service.dispose());
 const plan=await service.plan(f.user,{mvuPreload:'tavern'});
 assert.equal(plan.enabled,true);assert.equal(plan.mvu,true);assert.deepEqual(plan.assets,[]);assert.equal(plan.characterResources,false);
});

test('thumbnail-only caching enables an account plan without scanning or preloading static assets',async t=>{
 const f=await fixture(t),service=assets.createStaticAssetService(f.root);t.after(()=>service.dispose());
 const plan=await service.plan(f.user,{thumbnailCache:'tavern'});
 assert.equal(plan.enabled,true);assert.equal(plan.thumbnails,true);assert.deepEqual(plan.assets,[]);
 assert.equal((await service.plan(f.user,{})).thumbnails,false);
});
