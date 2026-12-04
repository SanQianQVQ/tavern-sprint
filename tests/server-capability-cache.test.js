import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const api=await import('../server/capability-cache.js').catch(()=>({}));
test('capabilities share concurrent checks and reread only on file identity or metadata change',async t=>{
 assert.equal(typeof api.CapabilityCache,'function');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'cap-cache-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const file=path.join(root,'source.js');await fs.writeFile(file,'one');let reads=0;
 const cache=new api.CapabilityCache([file],async()=>{reads++;return {source:await fs.readFile(file,'utf8')};});
 assert.deepEqual(await Promise.all([cache.get(),cache.get(),cache.get()]),[{source:'one'},{source:'one'},{source:'one'}]);assert.equal(reads,1);
 await cache.get();assert.equal(reads,1);
 const stat=await fs.stat(file);await fs.writeFile(file,'two');await fs.utimes(file,stat.atime,stat.mtime);assert.equal((await cache.get()).source,'two');assert.equal(reads,2);
 await fs.writeFile(file+'.tmp','new');await fs.rename(file+'.tmp',file);assert.equal((await cache.get()).source,'new');assert.equal(reads,3);
 const result=await cache.get();result.source='tampered';assert.equal((await cache.get()).source,'new');
});
test('missing files and source changes during capability evaluation invalidate the cache',async t=>{
 assert.equal(typeof api.CapabilityCache,'function');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'cap-cache-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const file=path.join(root,'source.js');let reads=0;
 const cache=new api.CapabilityCache([file],async()=>{reads++;if(reads===1)await fs.writeFile(file,'arrived');return {reads};});
 assert.equal((await cache.get()).reads,2);await fs.rm(file);assert.equal((await cache.get()).reads,3);
});
