import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import compression from 'compression';
const headers=await import('../server/cdn-headers.js').catch(()=>({}));
test('CDN physical-public hook sets only authorized safe responses and coexists with compression',async t=>{
    assert.equal(typeof headers.createCdnHeaderHandler,'function');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-headers-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'public'));
    const file=path.join(root,'public/script.js');await fs.writeFile(file,'hello '.repeat(1000));const outside=path.join(root,'private.js');await fs.writeFile(outside,'private');await fs.symlink(outside,path.join(root,'public/leak.js'));
    const config={enabled:true,provider:'cloudflare',publicOrigin:'https://tavern.example',publicPaths:['/script.js','/leak.js'],edgeTtl:3600};
    const hook=headers.createCdnHeaderHandler(root,()=>config);const compress=compression();
    const server=http.createServer((req,res)=>compress(req,res,()=>{
        res.setHeader('Content-Type','text/javascript');
        if(req.headers['x-test-private'])res.setHeader('Cache-Control','private, no-store');
        if(req.headers['x-test-cookie'])res.setHeader('Set-Cookie','session=private');
        if(req.headers['x-test-vary'])res.setHeader('Vary','Cookie');
        if(req.headers.range)res.statusCode=206;
        hook(req,res,req.url==='/private.js'?outside:req.url==='/leak.js'?path.join(root,'public/leak.js'):file);
        if(req.headers['x-test-late-cookie'])res.setHeader('Set-Cookie','late=session');
        if(req.headers['x-test-late-vary'])res.setHeader('Vary','Cookie');
        res.end('hello '.repeat(1000));
    }));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
    async function get(url='/script.js',extra={}){return new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:server.address().port,path:url,headers:{host:'tavern.example','accept-encoding':'gzip',...extra}},res=>{res.resume();res.on('end',()=>resolve(res));}).on('error',reject));}
    const good=await get();assert.equal(good.headers['cdn-cache-control'],'public, max-age=3600');assert.equal(good.headers['cache-control'],'public, max-age=0, s-maxage=3600, must-revalidate');assert.equal(good.headers['content-encoding'],'gzip');assert.match(good.headers.vary,/Accept-Encoding/i);assert.equal(good.headers['x-tavernsprint-cdn'],'cloudflare');
    for(const extra of [{'x-test-late-cookie':'1'},{'x-test-late-vary':'1'}]){const result=await get('/script.js',extra);assert.equal(result.headers['cdn-cache-control'],'no-store');assert.equal(result.headers['cache-control'],'private, no-store');assert.equal(result.headers['x-tavernsprint-cdn'],undefined);}
    for(const [url,extra]of [['/script.js',{authorization:'Basic private'}],['/script.js',{'x-test-private':'1'}],['/script.js',{'x-test-cookie':'1'}],['/script.js',{'x-test-vary':'1'}],['/script.js',{range:'bytes=0-10'}],['/script.js',{host:'other.example','x-forwarded-host':'tavern.example'}],['/script.js?secret=x',{}],['/private.js',{}],['/leak.js',{}]])assert.equal((await get(url,extra)).headers['cdn-cache-control'],undefined,`${url} ${JSON.stringify(extra)}`);
});
