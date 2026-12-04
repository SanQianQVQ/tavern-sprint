import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import compression from 'compression';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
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
