import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { installHelperResourcePatch,helperResourcePatchStatus,removeHelperResourcePatch,normalizeHelperResourcePatch } from '../server/helper-resource-patch.js';
import { installCdnPatch,removeCdnPatch } from '../server/cdn-patch.js';
import { staticAssetCapability } from '../server/static-routing.js';
const fixture=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
test('native helper hooks are reversible and preserve static/CDN response order in both installation orders',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-helper-patch-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    async function restore(){for(const [file,source]of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}}
    for(const helperFirst of [true,false]){
        await restore();
        for(const install of helperFirst?[installHelperResourcePatch,installCdnPatch]:[installCdnPatch,installHelperResourcePatch])assert.equal((await install(root)).supported,true);
        assert.equal((await helperResourcePatchStatus(root)).supported,true);assert.equal((await staticAssetCapability(root)).supported,true);
        const users=await fs.readFile(path.join(root,'src/users.js'),'utf8');
        assert.ok(users.includes("router.use('/scripts/extensions/third-party/*', extensionsEnabledFeatureGuard, createExtensionsRouteHandler"));
        assert.equal(normalizeHelperResourcePatch(users),fixture['src/users.js']);
        await removeHelperResourcePatch(root);await removeCdnPatch(root);
        assert.equal(await fs.readFile(path.join(root,'src/server-main.js'),'utf8'),fixture['src/server-main.js']);
        assert.equal(await fs.readFile(path.join(root,'src/users.js'),'utf8'),fixture['src/users.js']);
    }
});
test('incompatible private routing rejects the whole installation before public writes',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-helper-patch-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const [file,source]of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),file==='src/users.js'?source.replace('if (existsLocal)', 'if (differentLocal)'):source);}
    assert.equal((await installHelperResourcePatch(root)).supported,false);
    assert.equal(await fs.readFile(path.join(root,'src/server-main.js'),'utf8'),fixture['src/server-main.js']);
});
