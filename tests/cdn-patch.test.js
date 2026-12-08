import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {gunzipSync} from 'node:zlib';
import {staticAssetCapability} from '../server/static-routing.js';
import {installUploadCompressionPatch,removeUploadCompressionPatch,uploadCompressionStatus} from '../server/upload-compression-patch.js';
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

const mainPath='src/server-main.js';
const nativeJson="app.use(bodyParser.json({ limit: '500mb' }));";
const nativeForm="app.use(bodyParser.urlencoded({ extended: true, limit: '500mb' }));";
const raisedJson=nativeJson.replace('500mb','1024mb');
const raisedForm=nativeForm.replace('500mb','1024mb');
const raisedMain=fixture[mainPath].replace(nativeJson,raisedJson).replace(nativeForm,raisedForm);

test('paired 1024mb host parsers support both adapters in either order and restore the original limits',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-parser-limit-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const [file,source] of Object.entries(fixture)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}
    const file=path.join(root,mainPath);
    const globals={};
    const installUpload=async()=>assert.equal((await installUploadCompressionPatch(root,{globals})).requiresRestart,true);
    const installCdn=async()=>assert.equal((await patch.installCdnPatch(root)).supported,true);
    await fs.writeFile(file,raisedMain);

    for(const cdnFirst of [false,true]){
        const install=cdnFirst?[installCdn,installUpload]:[installUpload,installCdn];
        for(const adapter of install)await adapter();
        const installed=await fs.readFile(file,'utf8');
        assert.match(installed,/json: bodyParser\.json\(\{ limit: '1024mb' \}\)/);
        assert.ok(installed.includes(raisedForm));
        assert.equal((await uploadCompressionStatus(root,{globals})).requiresRestart,true);
        assert.equal((await patch.cdnPatchStatus(root)).supported,true);
        assert.equal((await staticAssetCapability(root)).supported,true);
        for(const adapter of install)await adapter();
        assert.equal(await fs.readFile(file,'utf8'),installed);
        if(cdnFirst){
            await patch.removeCdnPatch(root);
            assert.equal((await uploadCompressionStatus(root,{globals})).requiresRestart,true);
            await removeUploadCompressionPatch(root);
        }else{
            await removeUploadCompressionPatch(root);
            assert.equal((await patch.cdnPatchStatus(root)).supported,true);
            await patch.removeCdnPatch(root);
        }
        assert.equal(await fs.readFile(file,'utf8'),raisedMain);
    }
});

test('new 1024mb CDN branch requires the exact canonical parser pair without restricting the old branch',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-parser-variants-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=path.join(root,mainPath);await fs.mkdir(path.dirname(file));
    const globals={};
    for(const [name,source] of [
        ['mixed',raisedMain.replace(raisedJson,nativeJson)],
        ['unknown',raisedMain.replaceAll('1024mb','900mb')],
        ['reordered',raisedMain.replace(raisedJson+'\n'+raisedForm,raisedForm+'\n'+raisedJson)],
        ['conditional parser registration',raisedMain.replace(raisedForm,'if (cliArgs.enableCorsProxy) {\n'+raisedForm+'\n}')],
        ['changed CSRF guard',raisedMain.replace('if (!cliArgs.disableCsrf) {','if (!cliArgs.disableCsrf && cliArgs.whitelistMode) {')],
        ['duplicated',raisedMain.replace(raisedForm,raisedForm+'\n'+raisedForm)],
        ['alternate duplicate',raisedMain.replace(raisedForm,raisedForm+'\n; '+nativeForm.replace('500mb','900mb'))],
        ['commented duplicate',raisedMain.replace(raisedJson,raisedJson+'\n/*\n'+raisedJson+'\n*/')],
        ['commented',raisedMain.replace(raisedJson+'\n'+raisedForm,'/*\n'+raisedJson+'\n'+raisedForm+'\n*/')],
    ]){
        await fs.writeFile(file,source);
        assert.equal((await installUploadCompressionPatch(root,{globals})).requiresRestart,false,name);
        assert.equal((await patch.installCdnPatch(root)).supported,false,name);
        assert.equal(await fs.readFile(file,'utf8'),source,name);
    }

    const publicMount="app.use(userCssMiddleware);\napp.use(express.static(path.join(serverDirectory, 'public'), {}));";
    const conditionalStatic=raisedMain.replace(publicMount,'if (cliArgs.enableCorsProxy) {\n'+publicMount+'\n}');
    assert.notEqual(conditionalStatic,raisedMain);
    await fs.writeFile(file,conditionalStatic);
    assert.equal((await patch.installCdnPatch(root)).supported,false);
    assert.equal(await fs.readFile(file,'utf8'),conditionalStatic);

    const withOldForm=raisedMain.replace(raisedForm,nativeForm);
    await fs.writeFile(file,withOldForm);
    assert.equal((await installUploadCompressionPatch(root,{globals})).requiresRestart,false);
    assert.equal((await patch.installCdnPatch(root)).supported,true);
    await patch.removeCdnPatch(root);
    assert.equal(await fs.readFile(file,'utf8'),withOldForm);
});
