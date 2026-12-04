import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {createRequire} from 'node:module';
import {promisify} from 'node:util';
import {gunzip,brotliDecompress} from 'node:zlib';
import {FRAME_CONTENT_TYPE,objectFrames,writeFrames} from '../server/startup.js';
import {parseFrames} from '../frontend/startup.js';
const nativeRoot=process.env.SILLYTAVERN_ROOT;
const nativeRequire=nativeRoot?createRequire(path.join(nativeRoot,'package.json')):null;
const skip=nativeRoot?false:'Set SILLYTAVERN_ROOT to exercise the installed native compression middleware';
async function serve(t,handler){
 const app=nativeRequire('express')();app.use(nativeRequire('compression')());app.get('/',handler);
 const server=http.createServer(app);await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));return server.address().port;
}
for(const codec of ['gzip','br'])test(`native middleware actually compresses and round-trips private NDJSON using ${codec}`,{skip},async t=>{
 const expected={presets:Array.from({length:100},(_,i)=>JSON.stringify({name:`preset${i}`,text:'完整原文'.repeat(1000)}))};
 const port=await serve(t,(_req,res)=>{res.type(FRAME_CONTENT_TYPE);res.set('Cache-Control','private, no-store');writeFrames(res,objectFrames(expected,'settings')).catch(error=>res.destroy(error));});
 const response=await new Promise((resolve,reject)=>http.get({hostname:'127.0.0.1',port,headers:{'Accept-Encoding':codec}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({headers:res.headers,bytes:Buffer.concat(chunks)}));res.on('error',reject);}).on('error',reject));
 assert.equal(response.headers['content-encoding'],codec);assert.match(response.headers.vary,/Accept-Encoding/);
 const decoded=await promisify(codec==='gzip'?gunzip:brotliDecompress)(response.bytes);assert.ok(response.bytes.length<decoded.length);
 assert.deepEqual(await parseFrames(new Response(decoded,{headers:{'content-type':response.headers['content-type']}}),'settings'),expected);
});
test('compressed HTTP disconnect propagates backpressure and stops the frame producer',{skip,timeout:10000},async t=>{
 let produced=0,closed;const stopped=new Promise(resolve=>{closed=resolve;});
 const total=100000;
 async function* frames(){yield {type:'start',protocol:1,kind:'settings',shape:'object'};yield {type:'array',key:'presets',length:null};while(produced<total)yield {type:'item',key:'presets',index:produced++,value:'x'.repeat(65536)};}
 const port=await serve(t,(_req,res)=>{res.type(FRAME_CONTENT_TYPE);writeFrames(res,frames()).then(()=>closed(null),error=>closed(error));});
 await new Promise((resolve,reject)=>{const request=http.get({hostname:'127.0.0.1',port,headers:{'Accept-Encoding':'gzip'}},res=>{res.once('data',()=>{res.destroy();request.destroy();resolve();});res.on('error',()=>{});});request.on('error',reject);});
 assert.equal((await stopped)?.name,'AbortError');assert.ok(produced<total,`producer exhausted ${produced}`);
});
