import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import compression from 'compression';
import * as zlib from 'node:zlib';
const {gunzipSync,brotliDecompressSync}=zlib;
const module = await import('../server/compression.js').catch(() => ({}));
const patch = await import('../server/compression-patch.js').catch(() => ({}));
const admin = {profile:{admin:true}};
async function rootFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-compression-'));
    await fs.mkdir(path.join(root,'src')); await fs.writeFile(path.join(root,'src/server-main.js'), "import compression from 'compression';\nimport { serverDirectory } from './server-directory.js';\napp.use(compression());\n");
    t.after(() => fs.rm(root,{recursive:true,force:true})); return root;
}
function get(port, pathname, encoding='br, gzip', extra={}, onChunk=()=>{}) {
    return new Promise((resolve,reject) => {
        http.get({hostname:'127.0.0.1',port,path:pathname,headers:{'accept-encoding':encoding,...extra}}, res => {
            const parts=[];res.on('data', part=>{parts.push(part);onChunk(part);});res.on('end',()=>resolve({headers:res.headers,status:res.statusCode,body:Buffer.concat(parts)}));res.on('error',reject);
        }).on('error',reject);
    });
}
test('global compression patch is exact, idempotent, reversible and detects changed source',async t=>{
    assert.equal(typeof patch.installCompressionPatch,'function');
    const root=await rootFixture(t),file=path.join(root,'src/server-main.js'),original=await fs.readFile(file,'utf8');
    assert.equal((await patch.installCompressionPatch(root)).supported,true);
    const installed=await fs.readFile(file,'utf8');
    let used;const globals={};new Function('app','compression','serverDirectory','globalThis',installed.replace(/^import .*;$/gm,''))({use:handler=>{used=handler;}},compression,root,globals);assert.equal(typeof used,'function');assert.equal(globals.__tavernSprintCompression.root,root);assert.match(installed,/__tavernSprintCompression/);
    assert.equal((await patch.installCompressionPatch(root)).supported,true);assert.equal(await fs.readFile(file,'utf8'),installed);
    await patch.removeCompressionPatch(root);assert.equal(await fs.readFile(file,'utf8'),original);
    await fs.writeFile(file,original.replace("import { serverDirectory } from './server-directory.js';",''));assert.equal((await patch.installCompressionPatch(root)).supported,false);
    await fs.writeFile(file,original.replace('compression()','compression({ level: 4 })'));
    assert.equal((await patch.installCompressionPatch(root)).supported,false);
});
test('global policy is admin-only, persisted before activation, rejects bad levels and resets on dispose',async t=>{
    assert.equal(typeof module.createCompressionService,'function');
    const root=await rootFixture(t);await patch.installCompressionPatch(root);
    const slot={version:1,root,handle:null};const globals={__tavernSprintCompression:slot};
    const service=await module.createCompressionService(root,{dataRoot:root,globals,compression});t.after(()=>service.dispose());
    assert.equal(service.status(admin).policy.mode,'native');
    await assert.rejects(service.save({profile:{admin:false}},{mode:'off',gzipLevel:6,brotliQuality:4}),error=>error.status===403);
    await assert.rejects(service.save(admin,{mode:'auto',gzipLevel:10,brotliQuality:4}),error=>error.status===400);
    const saved=await service.save(admin,{mode:'off',gzipLevel:6,brotliQuality:4});assert.equal(saved.active.mode,'off');
    await service.dispose();assert.equal(slot.handle,null);
    const restored=await module.createCompressionService(root,{dataRoot:root,globals,compression});t.after(()=>restored.dispose());assert.equal(restored.status(admin).active.mode,'off');
});
test('compression status distinguishes a fresh native default from a saved native policy',async t=>{
    const root=await rootFixture(t);await patch.installCompressionPatch(root);
    const globals={__tavernSprintCompression:{version:1,root,handle:null}};
    const options={dataRoot:root,globals,compression};
    const service=await module.createCompressionService(root,options);t.after(()=>service.dispose());
    assert.equal(service.status(admin).configured,false);
    assert.equal(service.status(admin).zstdSupported,typeof zlib.zstdCompress==='function');
    const saved=await service.save(admin,{mode:'native',gzipLevel:6,brotliQuality:4});
    assert.equal(saved.configured,true);
    assert.equal(saved.policy.mode,'native');
    await service.dispose();
    // A policy from before optional Zstandard retains its mode and levels.
    await fs.writeFile(path.join(root,'tavern-sprint-compression.json'),JSON.stringify({mode:'gzip',gzipLevel:2,brotliQuality:3}));
    const restored=await module.createCompressionService(root,options);t.after(()=>restored.dispose());
    assert.equal(restored.status(admin).configured,true);
    assert.deepEqual(restored.policy(),{mode:'gzip',gzipLevel:2,brotliQuality:3,zstdLevel:6});
});
test('recommended compression is admin-only and cannot override a concurrent explicit policy',async t=>{
    const root=await rootFixture(t);await patch.installCompressionPatch(root);
    const globals={__tavernSprintCompression:{version:1,root,handle:null}};
    const options={dataRoot:root,globals,compression};
    const service=await module.createCompressionService(root,options);t.after(()=>service.dispose());
    assert.equal(typeof service.enableRecommended,'function');
    await assert.rejects(service.enableRecommended({profile:{admin:false}}),e=>e.status===403);
    const enabled=await service.enableRecommended(admin);
    assert.equal(enabled.configured,true);
    assert.deepEqual(enabled.active,{mode:'auto',gzipLevel:6,brotliQuality:4,zstdLevel:6});
    await service.dispose();
    const file=path.join(root,'tavern-sprint-compression.json');
    await fs.unlink(file);
    const fresh=await module.createCompressionService(root,options);t.after(()=>fresh.dispose());
    const explicit={mode:'off',gzipLevel:2,brotliQuality:3,zstdLevel:6};
    const [,unchanged]=await Promise.all([fresh.save(admin,explicit),fresh.enableRecommended(admin)]);
    assert.deepEqual(unchanged.active,explicit);
    assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),explicit);
});
test('HTTP auto/gzip/off negotiation preserves bytes, skips ranges and SSE without double compression',async t=>{
    assert.equal(typeof module.createCompressionService,'function');
    const root=await rootFixture(t);await patch.installCompressionPatch(root);
    const slot={version:1,root,handle:null};const globals={__tavernSprintCompression:slot};
    const service=await module.createCompressionService(root,{dataRoot:root,globals,compression});t.after(()=>service.dispose());
    const body=Buffer.from('世界书正文与扩展 JavaScript 内容 '.repeat(10000));
    let sseEnded=false;
    const native=compression();const server=http.createServer((req,res)=>(slot.handle||native)(req,res,()=>{
        res.setHeader('Content-Type',req.url==='/sse'?'text/event-stream ; charset=utf-8':'application/json');
        if(req.url==='/range'){res.statusCode=206;res.setHeader('Content-Range',`bytes 0-99/${body.length}`);return res.end(body.subarray(0,100));}
        if(req.url==='/sse'){res.write('data: first\n\n');setTimeout(()=>{sseEnded=true;res.end('data: last\n\n');},100);return;}
        if(req.url==='/encoded'){res.setHeader('Content-Encoding','br');return res.end(Buffer.from('already encoded'));}
        res.end(body);
    }));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));const port=server.address().port;
    for(const mode of ['auto','gzip','off']){
        await service.save(admin,{mode,gzipLevel:6,brotliQuality:4});
        const result=await get(port,'/');assert.equal(result.headers['content-encoding'],mode==='auto'?'br':mode==='gzip'?'gzip':undefined);
        const decoded=mode==='auto'?brotliDecompressSync(result.body):mode==='gzip'?gunzipSync(result.body):result.body;assert.deepEqual(decoded,body);
    }
    await service.save(admin,{mode:'gzip',gzipLevel:1,brotliQuality:4});
    const spaced=await get(port,'/','gzip ; q=0.5, identity;q=0');assert.equal(spaced.headers['content-encoding'],'gzip');
    const denied=await get(port,'/','gzip;q=0, br');assert.equal(denied.headers['content-encoding'],undefined);assert.deepEqual(denied.body,body);
    await service.save(admin,{mode:'auto',gzipLevel:6,brotliQuality:4});
    const range=await get(port,'/range','br, gzip',{range:'bytes=0-99'});assert.equal(range.headers['content-encoding'],undefined);assert.deepEqual(range.body,body.subarray(0,100));
    let firstBeforeEnd;const sse=await get(port,'/sse','br, gzip',{},()=>{firstBeforeEnd??=!sseEnded;});assert.equal(firstBeforeEnd,true);assert.equal(sse.headers['content-encoding'],undefined);assert.equal(sse.body.toString(),'data: first\n\ndata: last\n\n');
    const encoded=await get(port,'/encoded');assert.equal(encoded.body.toString(),'already encoded');assert.equal(encoded.headers['content-encoding'],'br');
});
test('optional Zstandard policy preserves dynamic Brotli and does not encode private JSON as Zstandard',async t=>{
    const root=await rootFixture(t);await patch.installCompressionPatch(root);
    const slot={version:1,root,handle:null},globals={__tavernSprintCompression:slot};
    const options={dataRoot:root,globals,compression};
    const service=await module.createCompressionService(root,options);t.after(()=>service.dispose());
    const experimental={mode:'auto-zstd',gzipLevel:6,brotliQuality:4,zstdLevel:9};
    const file=path.join(root,'tavern-sprint-compression.json');
    await assert.rejects(service.save(admin,{...experimental,zstdLevel:10}),e=>e.status===400);
    if(typeof zlib.zstdCompress==='function'){
        const saved=await service.save(admin,experimental);
        assert.deepEqual(saved.active,experimental);
        assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),experimental);
    }else{
        await assert.rejects(service.save(admin,experimental),e=>e.status===409);
        // Moving an existing policy to an older Node keeps Brotli/gzip available.
        await service.dispose();
        await fs.writeFile(file,JSON.stringify(experimental));
        const restored=await module.createCompressionService(root,options);t.after(()=>restored.dispose());
        const status=restored.status(admin);
        assert.equal(status.zstdSupported,false);
        assert.equal(status.policy.mode,'auto-zstd');
        assert.equal(status.active.mode,'auto');
    }
    const body=Buffer.from(JSON.stringify({settings:'synthetic text '.repeat(1000)}));
    const server=http.createServer((req,res)=>slot.handle(req,res,()=>{
        res.setHeader('Content-Type','application/json');res.end(body);
    }));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));const port=server.address().port;
    const fallback=await get(port,'/','zstd, br, gzip');
    assert.equal(fallback.headers['content-encoding'],'br');
    assert.deepEqual(brotliDecompressSync(fallback.body),body);
    const zstdOnly=await get(port,'/','zstd');
    assert.equal(zstdOnly.headers['content-encoding'],undefined);
    assert.deepEqual(zstdOnly.body,body);
});
