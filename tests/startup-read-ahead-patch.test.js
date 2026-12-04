import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
const api = await import('../server/startup-read-ahead-patch.js').catch(()=>({}));
const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/startup-pipeline-native.json.gz',import.meta.url))));
async function fixture(t) {const root=await fs.mkdtemp(path.join(os.tmpdir(),'read-ahead-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));for(const [file,source]of Object.entries(native)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source,{mode:0o640});}return root;}
test('read-ahead patch uses original consumption points and round-trips actual 1.19.1 source',async t=>{
 assert.equal(typeof api.installStartupReadAheadPatch,'function');const root=await fixture(t);
 assert.equal((await api.installStartupReadAheadPatch(root)).supported,true);assert.equal((await api.startupReadAheadPatchStatus(root)).supported,true);
 const first=await fs.readFile(path.join(root,'public/script.js'),'utf8');assert.equal((await api.installStartupReadAheadPatch(root)).supported,true);assert.equal(await fs.readFile(path.join(root,'public/script.js'),'utf8'),first);
 assert.ok(first.indexOf('token = tokenData.token')<first.indexOf('prepareStartupReadAhead(getRequestHeaders)'));
 assert.ok(first.includes('await getClientVersion();\n    await initSecrets();\n    await readSecretState();\n    await initLocales();'));
 for(const file of api.STARTUP_READ_AHEAD_PATCH_FILES)await fs.appendFile(path.join(root,file),'\n// independent edit\n');
 await api.removeStartupReadAheadPatch(root);
 for(const file of api.STARTUP_READ_AHEAD_PATCH_FILES){assert.equal(await fs.readFile(path.join(root,file),'utf8'),native[file]+'\n// independent edit\n');assert.equal((await fs.stat(path.join(root,file))).mode&0o777,0o640);}
});
test('drift or a modified installed patch fails before changing any other consumer',async t=>{
 assert.equal(typeof api.installStartupReadAheadPatch,'function');const root=await fixture(t);const secret=path.join(root,'public/scripts/secrets.js');await fs.writeFile(secret,native['public/scripts/secrets.js'].replace("fetch('/api/secrets/read'","fetch('/new-secret'"));assert.equal((await api.installStartupReadAheadPatch(root)).supported,false);assert.equal(await fs.readFile(path.join(root,'public/script.js'),'utf8'),native['public/script.js']);
 await fs.writeFile(secret,native['public/scripts/secrets.js']);await api.installStartupReadAheadPatch(root);await fs.writeFile(secret,(await fs.readFile(secret,'utf8')).replace("?.take('/api/secrets/read')","?.changed('/api/secrets/read')"));
 const before=await fs.readFile(path.join(root,'public/script.js'),'utf8');await assert.rejects(api.removeStartupReadAheadPatch(root),/modified/);assert.equal(await fs.readFile(path.join(root,'public/script.js'),'utf8'),before);
});

test('read-ahead composes with existing settings, catalog and background adapters and removes in reverse order',async t=>{
 const root=await fixture(t);const startup=await import('../server/startup-patch.js');const catalog=await import('../server/character-catalog-patch.js');const background=await import('../server/character-background-patch.js');
 const initial=await startup.installStartupPatches(root);assert.equal(initial.settingsConsumer.supported,true);assert.equal(initial.characterConsumer.supported,true);
 assert.equal((await catalog.installCharacterCatalogPatch(root)).supported,true);{const outcome=await background.installCharacterBackgroundPatch(root);assert.equal(outcome.supported,true,outcome.reason);}
 const before=await fs.readFile(path.join(root,'public/script.js'),'utf8');assert.equal((await api.installStartupReadAheadPatch(root)).supported,true);
 assert.equal((await startup.installStartupPatches(root)).settingsConsumer.supported,true);assert.equal((await catalog.installCharacterCatalogPatch(root)).supported,true);{const outcome=await background.installCharacterBackgroundPatch(root);assert.equal(outcome.supported,true,outcome.reason);}assert.equal((await api.startupReadAheadPatchStatus(root)).supported,true);
 await api.removeStartupReadAheadPatch(root);assert.equal(await fs.readFile(path.join(root,'public/script.js'),'utf8'),before);
 await background.removeCharacterBackgroundPatch(root);await startup.removeStartupPatches(root);assert.equal(await fs.readFile(path.join(root,'public/script.js'),'utf8'),native['public/script.js']);
});
