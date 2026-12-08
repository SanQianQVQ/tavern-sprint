import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {createService,init,exit,removePatch} from '../server/index.js';
import {SETTINGS_ORIGINAL,QR_STREAM_PATCHED} from '../server/startup-patch.js';
import {QR_FILE,QR_PATCHED,QR_PREVIOUS} from '../server/quick-replies.js';
import {SETTINGS_CONTRACT} from '../server/settings-source.js';
import {parseFrames,readStartup} from '../frontend/startup.js';
import {readCharacterCatalog} from '../frontend/character-catalog.js';
import {loadQuickReplyCatalog} from '../frontend/quick-reply-catalog.js';
const presets=JSON.parse(await fs.readFile(new URL('./fixtures/preset-native.json',import.meta.url)));
const qr=JSON.parse(await fs.readFile(new URL('./fixtures/quick-reply-native.json',import.meta.url)));
const qrEndpoint = `import sanitize from 'sanitize-filename';
router.post('/save', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    writeFileAtomicSync(filename, JSON.stringify(request.body, null, 4), 'utf8');

    return response.sendStatus(200);
});
router.post('/delete', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    if (fs.existsSync(filename)) {
        fs.unlinkSync(filename);
    }

    return response.sendStatus(200);
});`;
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'ts-lazy-service-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const put=async(file,value)=>{await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),value);};
 for(const[file,source]of Object.entries(presets))await put(file,source);
 for(const[file,source]of Object.entries(qr))await put('public/scripts/extensions/quick-reply/'+file,source);
 await put('public/index.html','<html><head></head><script type="module" src="script.js"></script></html>');
 await put('package.json','{"type":"module","version":"1.19.1"}');
 await fs.appendFile(path.join(root,'public/script.js'),`\n${SETTINGS_ORIGINAL}\n    const data = await response.json();\n    if (data.result != 'file not find' && data.settings) { return data; }\n}`);
 await put('src/endpoints/settings.js',`const ENABLE_EXTENSIONS=true,ENABLE_EXTENSIONS_AUTO_UPDATE=false,ENABLE_ACCOUNTS=true;const ENABLE_REQUEST_COMPRESSION=true,REQUEST_COMPRESSION_MIN=12,REQUEST_COMPRESSION_MAX=42,REQUEST_COMPRESSION_TIMEOUT=17;export const router={post(){}};\n${SETTINGS_CONTRACT.join('\n')}`);
 const directories={root:path.join(root,'users/a')};
 for(const key of ['extensions','worlds','themes','movingUI','novelAI_Settings','openAI_Settings','textGen_Settings','koboldAI_Settings','instruct','context','sysprompt','reasoning','quickreplies']){directories[key]=path.join(directories.root,key);await fs.mkdir(directories[key],{recursive:true});}
 await put('src/endpoints/quick-replies.js',qrEndpoint);
 await put('node_modules/sanitize-filename/index.js',`module.exports = value => value.replaceAll('/', '');`);
 await put('users/a/quickreplies/A.json',JSON.stringify({version:2,name:'A/B',qrList:[{id:1,label:'Test',message:'/echo synthetic'}]}));
 await put('users/a/settings.json',JSON.stringify({saved:123}));
 await put('users/a/openAI_Settings/Example.json',JSON.stringify({name:'Example',prompt:'real body'}));
 await consentFixture(root, [directories.root]);
 return {root,put,user:{directories}};
}
const response=()=>Object.assign(new PassThrough(),{headers:{},set(k,v){this.headers[k]=v;return this;},type(v){this.headers['content-type']=v;return this;},status(v){this.code=v;return this;},json(v){this.body=v;return this;},sendStatus(v){this.code=v;return this;},sendFile(v){this.file=v;return this;}});
async function routerFixture(t){const f=await fixture(t),handlers=new Map();let middleware;
 const router={use(fn){middleware??=fn;},get(url,fn){handlers.set('GET '+url,fn);},post(url,fn){handlers.set('POST '+url,fn);}};
 const cwd=process.cwd();try{process.chdir(f.root);await init(router);}finally{process.chdir(cwd);}t.after(()=>exit());return {...f,handlers,middleware};}
test('legacy Quick Reply adapters awaiting streaming upgrade are not confirmed incompatible',async t=>{
 const f=await fixture(t),service=await createService(f.root);t.after(()=>service.dispose());
 const saved=await service.saveConfig(f.user,{providers:{settingsStreaming:'tavern'}});
 assert.equal(saved.providers.settingsStreaming,'tavern');
 const current=await fs.readFile(path.join(f.root,QR_FILE),'utf8');
 assert.ok(current.includes(QR_STREAM_PATCHED));
 for(const legacy of [QR_PATCHED,QR_PREVIOUS]) {
  await f.put(QR_FILE,current.replace(QR_STREAM_PATCHED,()=>legacy));
  const config=await service.getConfig(f.user);
  assert.equal(config.capabilities.settingsStreaming.confirmedIncompatible,undefined);
  assert.equal(config.providers.settingsStreaming,'native');
  assert.equal(config.configuredProviders.settingsStreaming,'tavern');
 }
});
test('config and plan scope header rejects a stale account before writing its fallback',async t=>{
 const {handlers,user,put,root}=await routerFixture(t);
 const file=path.join(root,'users/a/tavern-sprint.json');
 const saved='{"providers":{"extensionPreload":"tavern"}}';
 await fs.writeFile(file,saved);
 await put('public/scripts/extensions.js','export async function startExtensions() {}');
 for (const endpoint of ['GET /config','GET /plan','GET /plan/core','GET /plan/extensions']) {
  const res=response();
  await handlers.get(endpoint)({user,headers:{'x-tavernsprint-config-scope':'stale-account-scope'}},res);
  assert.equal(res.code,409);
  assert.equal(res.body.code,'CONFIG_SCOPE_CHANGED');
  assert.equal(await fs.readFile(file,'utf8'),saved);
 }
 const legacy=response();
 await handlers.get('GET /config')({user},legacy);
 assert.equal(legacy.body.providers.extensionPreload,'native');
 assert.equal(JSON.parse(await fs.readFile(file,'utf8')).providers.extensionPreload,'native');
});
test('optimization routes keep provider choices read-only until a configuration request records the fallback',async t=>{
 const {handlers,user,put,root}=await routerFixture(t);
 const file=path.join(root,'users/a/tavern-sprint.json');
 const saved='{"providers":{"extensionPreload":"tavern"}}';
 await fs.writeFile(file,saved);
 await put('public/scripts/extensions.js','export async function startExtensions() {}');
 let writes=0;
 const rename=fs.rename;
 t.mock.method(fs,'rename',async(from,to)=>{if(to===file)writes++;return rename(from,to);});
 const assets=response();
 await handlers.get('GET /static-assets/plan')({user},assets);
 assert.equal(assets.body.enabled,false);
 for (let i=0;i<2;i++) {
  const res=response();
  await handlers.get('GET /static-assets/read')({user,headers:{},query:{url:'/script.js'}},res);
  assert.equal(res.code,404);
 }
 const privateData=response();
 await handlers.get('POST /private-data/world')({user,body:{}},privateData);
 assert.equal(privateData.body.code,'PRIVATE_CACHE_DISABLED');
 assert.equal(await fs.readFile(file,'utf8'),saved);
 assert.equal(writes,0);

 const req={user,headers:{'x-tavernsprint-config-scope':assets.body.consent.scope}};
 for(let i=0;i<2;i++) {
  const res=response();
  await handlers.get('GET /config')(req,res);
  assert.equal(res.body.capabilities.extensionPreload.confirmedIncompatible,true);
  assert.equal(res.body.providers.extensionPreload,'native');
  assert.equal(res.body.providerFallbacks.extensionPreload,res.body.capabilities.extensionPreload.reason);
 }
 assert.equal(JSON.parse(await fs.readFile(file,'utf8')).providers.extensionPreload,'native');
 assert.equal(writes,1);
});
test('standalone startup and catalog reads use scoped, read-only configuration',async t=>{
 const {handlers,user,put,root}=await routerFixture(t);
 const file=path.join(root,'users/a/tavern-sprint.json');
 const saved='{"providers":{"extensionPreload":"tavern"}}';
 await fs.writeFile(file,saved);
 await put('public/scripts/extensions.js','export async function startExtensions() {}');
 const consent=response();
 await handlers.get('GET /consent')({user},consent);
 const configs=[];
 async function fetchImpl(url,options) {
  if(url==='/api/settings/get')return Response.json({settings:'native'});
  assert.equal(url,'/api/plugins/tavern-sprint/config');
  const headers=Object.fromEntries(new Headers(options.headers));
  const res=response();
  await handlers.get('GET /config')({user,headers},res);
  configs.push({headers,config:res.body});
  return Response.json(res.body,{status:res.code??200});
 }
 for(const scope of [undefined,consent.body.scope]) {
  const options={globals:scope?{__tavernSprintConsent:{scope}}:{},planPromise:null,fetchImpl};
  assert.deepEqual((await readStartup('settings',{},options)).data,{settings:'native'});
  assert.equal(await readCharacterCatalog({},options),null);
  assert.equal(await loadQuickReplyCatalog({},options),false);
 }
 assert.equal(await fs.readFile(file,'utf8'),saved);
 assert.equal(configs.length,6);
 for(const [index,{headers,config}] of configs.entries()) {
  assert.equal(headers['x-tavernsprint-runtime-config'],'1');
  assert.equal(headers['x-tavernsprint-config-scope'],index<3?undefined:consent.body.scope);
  assert.equal(config.capabilities.extensionPreload.confirmedIncompatible,true);
  assert.equal(config.providers.extensionPreload,'native');
  assert.equal(config.configuredProviders.extensionPreload,'tavern');
  assert.equal(config.providerFallbacks,undefined);
 }
 const stale=await fetchImpl('/api/plugins/tavern-sprint/config',{headers:{
  'X-TavernSprint-Runtime-Config':'1','X-TavernSprint-Config-Scope':'stale-account-scope',
 }});
 assert.equal(stale.status,409);
 assert.equal((await stale.json()).code,'CONFIG_SCOPE_CHANGED');
 assert.equal(await fs.readFile(file,'utf8'),saved);
});
test('preset capability is independent of QR consumers and source changes force only affected mode off',async t=>{
 const f=await fixture(t);await fs.rm(path.join(f.root,'public/scripts/extensions/quick-reply'),{recursive:true});
 const service=await createService(f.root);t.after(()=>service.dispose());
 let config=await service.saveConfig(f.user,{providers:{presetLazy:'tavern',quickReplyLazy:'tavern'}});
 assert.equal(config.capabilities.presetLazy.supported,true,JSON.stringify(config.capabilities));assert.equal(config.providers.presetLazy,'tavern');assert.equal(config.providers.quickReplyLazy,'native');
 await fs.appendFile(path.join(f.root,'public/scripts/reasoning.js'),'\n/* TavernSprint preset catalog modified */');
 config=await service.getConfig(f.user);assert.equal(config.providers.presetLazy,'native');assert.equal(config.capabilities.corePreload.supported,true);
});
test('entity routes enforce private authenticated per-feature access and light settings omit all preset bodies',async t=>{
 const {handlers,middleware,user}=await routerFixture(t);
 for(const route of ['POST /startup/settings-lazy','POST /catalog/entities/openai/query','POST /catalog/entities/openai/get','GET /catalog/entities/openai/status','POST /catalog/entities/quickreplies/query'])assert.equal(typeof handlers.get(route),'function',route);
 let res=response();let next=false;middleware({},res,()=>{next=true;});assert.equal(res.code,401);assert.equal(next,false);assert.equal(res.headers['Cache-Control'],'private, no-store');
 res=response();await handlers.get('POST /catalog/entities/openai/query')({user,body:{}},res);assert.equal(res.code,503);
 res=response();await handlers.get('POST /config')({user,body:{providers:{presetLazy:'tavern'}}},res);assert.equal(res.body.providers.presetLazy,'tavern');
 let result;for(let i=0;i<100;i++){res=response();await handlers.get('POST /catalog/entities/openai/query')({user,body:{limit:50,cursor:null}},res);if(res.code===200){result=res.body;break;}assert.equal(res.code,202);await new Promise(resolve=>setImmediate(resolve));}
 assert.equal(result.total,1);assert.deepEqual(result.failed,[]);assert.equal(result.items[0].name,'Example');assert.equal(result.items[0].body,undefined);
 res=response();await handlers.get('POST /catalog/entities/openai/get')({user,body:{id:result.items[0].id,revision:result.items[0].revision}},res);assert.equal(JSON.parse(res.body.body).prompt,'real body');
 res=response();await handlers.get('POST /catalog/entities/openai/get')({user,body:{id:'../settings.json'}},res);assert.equal(res.code,400);
 res=response();await handlers.get('POST /catalog/entities/quickreplies/query')({user,body:{}},res);assert.equal(res.code,503);
 res=response();const chunks=[];res.on('data',chunk=>chunks.push(chunk));await handlers.get('POST /startup/settings-lazy')({user,body:{}},res);
 const data=await parseFrames(new Response(Buffer.concat(chunks),{headers:res.headers}),'settings');assert.equal(JSON.parse(data.settings).saved,123);assert.equal('openai_settings' in data,false);assert.equal('instruct' in data,false);assert.equal('quickReplyPresets' in data,false);
 for(const file of ['entity-catalog','preset-catalog','quick-reply-catalog','workbench'])assert.equal(typeof handlers.get(`GET /assets/frontend/${file}.js`),'function');
});
test('central uninstall removes lazy consumers before original startup anchors',async t=>{
 const f=await fixture(t);const files=Object.keys(presets);const before=await Promise.all(files.map(file=>fs.readFile(path.join(f.root,file),'utf8')));
 const service=await createService(f.root);await service.dispose();await removePatch(f.root);
 assert.deepEqual(await Promise.all(files.map(file=>fs.readFile(path.join(f.root,file),'utf8'))),before);
});

test('QR capability tracks actual native save semantics and preserves unrelated preset capability',async t=>{
 const f=await fixture(t),service=await createService(f.root);t.after(()=>service.dispose());
 let config=await service.saveConfig(f.user,{providers:{presetLazy:'tavern',quickReplyLazy:'tavern'}});assert.equal(config.providers.quickReplyLazy,'tavern',JSON.stringify(config.capabilities.quickReplyLazy));
 const catalog=await service.entityCatalog(f.user,'quickreplies');let result;
 for(let i=0;i<100;i++){result=await catalog.query({limit:50});if(result.status===200)break;await new Promise(resolve=>setImmediate(resolve));}
 assert.equal(result.status,200);assert.equal(result.body.items[0].metadata.nativeSaveId,'AB.json');
 await f.put('src/endpoints/quick-replies.js',qrEndpoint.replaceAll('sanitize(', 'newSanitizer('));
 config=await service.getConfig(f.user);assert.equal(config.providers.quickReplyLazy,'native');assert.equal(config.providers.presetLazy,'tavern');assert.match(config.capabilities.quickReplyLazy.reason,/文件名/);
});
test('aborted entity read publishes no body and different account cannot read another user preset',async t=>{
 const {handlers,user,put,root}=await routerFixture(t);
 await handlers.get('POST /config')({user,body:{providers:{presetLazy:'tavern'}}},response());
 let res=response();await handlers.get('POST /catalog/entities/openai/get')({user,body:{id:'Example.json'},aborted:true},res);assert.equal(res.body?.body,undefined);
 const other={directories:{...user.directories,root:path.join(root,'users/b'),openAI_Settings:path.join(root,'users/b/openAI_Settings')}};
 await fs.mkdir(other.directories.openAI_Settings,{recursive:true});await put('users/b/settings.json','{}');
 await consentFixture(root, [other.directories.root]);
 await handlers.get('POST /config')({user:other,body:{providers:{presetLazy:'tavern'}}},response());
 res=response();await handlers.get('POST /catalog/entities/openai/get')({user:other,body:{id:'Example.json'}},res);assert.equal(res.code,404);assert.equal(res.body.body,undefined);
});
