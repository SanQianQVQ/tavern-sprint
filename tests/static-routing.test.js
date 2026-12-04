import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { staticAssetCapability } from '../server/static-assets.js';

// Actual SillyTavern native middleware sources, distributed under its AGPL-3.0 license.
const fixture=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
test('native static routing is recognized and changed response ownership disables only this capability',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-static-routing-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 async function restore(){for(const [file,source]of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}}
 await restore();const native=await staticAssetCapability(root);assert.equal(native.supported,true);assert.equal(native.files.length,6);
 for(const [file,from,to]of [
  ['webpack.config.js',"filename: 'lib.js'","filename: 'new-lib.js'"],
  ['src/server-main.js','app.use(userCssMiddleware);','app.use(newGeneratedAssets);\napp.use(userCssMiddleware);'],
  ['src/server-main.js',"// Host frontend assets","app.get('/scripts/generated.js', serveGenerated);\n// Host frontend assets"],
  ['src/middleware/userCss.js',"req.path === '/css/user.css'","req.path === '/css/generated.css'"],
 ]){await restore();assert.ok(fixture[file].includes(from));await fs.writeFile(path.join(root,file),fixture[file].replace(from,to));const result=await staticAssetCapability(root);assert.equal(result.supported,false);assert.match(result.reason,/响应映射尚未适配/);}
});
