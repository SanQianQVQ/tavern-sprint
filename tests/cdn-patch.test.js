import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {gunzipSync} from 'node:zlib';
import {staticAssetCapability} from '../server/static-routing.js';
const patch=await import('../server/cdn-patch.js').catch(()=>({}));
const fixture=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
test('CDN static-owner patch is exact reversible and preserves routing capability',async t=>{
    assert.equal(typeof patch.installCdnPatch,'function');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-patch-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const [file,source] of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}
    const file=path.join(root,'src/server-main.js'),before=await fs.readFile(file,'utf8');
    assert.equal((await patch.installCdnPatch(root)).supported,true);const installed=await fs.readFile(file,'utf8');assert.match(installed,/setHeaders/);
    assert.equal((await patch.installCdnPatch(root)).supported,true);assert.equal(await fs.readFile(file,'utf8'),installed);assert.equal((await staticAssetCapability(root)).supported,true);
    await fs.writeFile(file,installed.replace('tavernSprintCdn.handle?.','tavernSprintCdn.changed?.'));assert.equal((await staticAssetCapability(root)).supported,false);assert.equal((await patch.installCdnPatch(root)).supported,false);
    await fs.writeFile(file,installed);await patch.removeCdnPatch(root);assert.equal(await fs.readFile(file,'utf8'),before);
});
test('CDN parser errors are privately sanitized before auth and legacy patch upgrades exactly',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-parser-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const [file,source] of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}
    await patch.installCdnPatch(root);
    const file=path.join(root,'src/server-main.js'),installed=await fs.readFile(file,'utf8');
    const block=installed.slice(installed.indexOf('// TavernSprint CDN public files begin'),installed.indexOf('// TavernSprint CDN public files end'));
    const middleware=[],globals={};new Function('app','express','path','serverDirectory','globalThis',block)({use:fn=>middleware.push(fn)},{static:()=>()=>{}},path,root,globals);
    const sanitizer=middleware.find(fn=>fn.length===4);assert.equal(typeof sanitizer,'function');assert.equal(globals.__tavernSprintCdn.version,2);
    const response=()=>({headers:{},statusCode:200,set(k,v){this.headers[k]=v;return this;},status(v){this.statusCode=v;return this;},json(v){this.body=v;return this;}});
    const secretError=Object.assign(new SyntaxError('secret-token'),{body:'secret-token'});
    for(const url of ['/api/plugins/tavern-sprint/cdn/credentials','/api/plugins/tavern-sprint/cdn/config?test=1','/API/PLUGINS/TAVERN-SPRINT/CDN/CREDENTIALS/']){
        const res=response();sanitizer(secretError,{originalUrl:url},res,()=>assert.fail('must not forward CDN parser error'));
        assert.equal(res.statusCode,400);assert.equal(res.headers['Cache-Control'],'private, no-store');assert.equal(res.headers['CDN-Cache-Control'],'no-store');assert.ok(!JSON.stringify(res).includes('secret-token'));
    }
    for(const url of ['/api/characters/edit','/api/plugins/tavern-sprint/cdn/credentials-other']){let forwarded;sanitizer(secretError,{originalUrl:url},response(),error=>{forwarded=error;});assert.equal(forwarded,secretError);}
    const legacy=`// TavernSprint CDN public files begin
const tavernSprintCdn = { version: 1, root: serverDirectory, handle: null };
globalThis.__tavernSprintCdn = tavernSprintCdn;
app.use(express.static(path.join(serverDirectory, 'public'), {
    setHeaders(res, file, stat) { tavernSprintCdn.handle?.(res.req, res, file, stat); },
}));
// TavernSprint CDN public files end`;
    await fs.writeFile(file,fixture['src/server-main.js'].replace("app.use(express.static(path.join(serverDirectory, 'public'), {}));",legacy));
    assert.equal((await staticAssetCapability(root)).supported,true);assert.equal((await patch.cdnPatchStatus(root)).supported,false);
    assert.equal((await patch.installCdnPatch(root)).supported,true);assert.equal(await fs.readFile(file,'utf8'),installed);
    await patch.removeCdnPatch(root);assert.equal(await fs.readFile(file,'utf8'),fixture['src/server-main.js']);
});
