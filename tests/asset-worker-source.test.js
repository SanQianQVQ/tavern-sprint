import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
const workerSource = await import('../server/asset-worker-source.js').catch(()=>({}));

test('the actual worker has one implementation and compiles to a classic script without ESM syntax',async()=>{
 assert.equal(typeof workerSource.createAssetWorkerSource,'function');
 const file=new URL('../frontend/asset-worker.js',import.meta.url);
 const source=await fs.readFile(file,'utf8');
 const read=workerSource.createAssetWorkerSource(file),body=await read();
 assert.equal(body,"'use strict';\n"+source.replace('export function rangeResponse(', 'function rangeResponse(').replace('export function createAssetWorker(', 'function createAssetWorker('));
 assert.doesNotThrow(()=>new vm.Script(body));
 assert.equal(vm.runInNewContext(body+'\n(function () { return this; })();'),undefined);
 const sandbox={Response,Request,Headers,URL,URLSearchParams,Uint8Array};
 vm.runInNewContext(body+'\nglobalThis.testApi={rangeResponse,createAssetWorker};',sandbox);
 assert.equal(typeof sandbox.testApi.createAssetWorker,'function');
 assert.equal(await (await sandbox.testApi.rangeResponse(new Response('abcdef'),'bytes=1-3')).text(),'bcd');
 assert.equal(await read(),body);
});
test('classic source refreshes after an update and rejects unexpected imports or exports',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-worker-source-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const file=path.join(root,'worker.js');
 const source='export function rangeResponse() {}\nexport function createAssetWorker() {}\n';
 assert.equal(typeof workerSource.createAssetWorkerSource,'function');const read=workerSource.createAssetWorkerSource(file);
 await fs.writeFile(file,source);assert.match(await read(),/function rangeResponse/);
 await fs.writeFile(file,source+'// changed\n');assert.match(await read(),/changed/);
 for(const extra of ['import "./module.js";','export const unexpected=1;','import.meta.url;','import("./lazy.js");']){
  await fs.writeFile(file,source+extra);await assert.rejects(read(),/独立脚本/);
 }
});
