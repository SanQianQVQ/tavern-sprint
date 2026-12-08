import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { init, exit, createService } from '../server/index.js';
import { TERMS_VERSION } from '../shared/terms.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-consent-'));
    const cleanups=[];
    t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await exit(); await fs.rm(root, {recursive:true, force:true}); });
    const put = async (name, value) => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), {recursive:true}); await fs.writeFile(file, value); };
    await put('public/index.html', '<head></head>');
    for (const name of ['a', 'b']) await fs.mkdir(path.join(root, name, 'extensions'), {recursive:true});
    const user = name => ({directories:{root:path.join(root,name), extensions:path.join(root,name,'extensions')}});
    return {root, put, user, cleanup:action=>cleanups.push(action)};
}
async function installable(f) {
    const plugin=path.join(f.root,'plugins/tavern-sprint');
    await fs.mkdir(plugin,{recursive:true});
    for (const name of ['server','shared','tools']) await fs.cp(path.resolve(name),path.join(plugin,name),{recursive:true});
    await fs.copyFile(path.resolve('package.json'),path.join(plugin,'package.json'));
    await fs.symlink(path.resolve('node_modules'),path.join(plugin,'node_modules'));
    await f.put('server.js',"try {\n    await import('./src/server-main.js');\n} catch (error) {console.error(error);}");
    await f.put('src/plugin-loader.js','            const pluginRepo = git(pluginPath);');
    await f.put('package.json','{"version":"1.19.1"}');
    await f.put('public/script.js','export {};');
    return plugin;
}
const response = () => ({code:200, headers:{}, set(k,v){this.headers[k]=v;return this;}, status(v){this.code=v;return this;}, sendStatus(v){this.code=v;return this;}, json(v){this.body=v;return this;}, redirect(code,url){this.code=code;this.location=url;return this;}});
async function routes(root, initialize = init) {
    const handlers = new Map(), middleware = [], registrations = [];
    const router = {use(fn){middleware.push(fn);}, get(p,fn){registrations.push(`GET ${p}`);handlers.set(`GET ${p}`,fn);}, post(p,fn){registrations.push(`POST ${p}`);handlers.set(`POST ${p}`,fn);}};
    const cwd = process.cwd();
    try { process.chdir(root); await initialize(router); } finally { process.chdir(cwd); }
    return {handlers, middleware, registrations};
}
test('unconfirmed deployment registers native bootstrap without startup writes', async t => {
    const f = await fixture(t), {handlers} = await routes(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'), '<head></head>');
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','public']);
    assert.equal(typeof handlers.get('GET /consent'), 'function');
    const res=response(); await handlers.get('GET /plan')({user:f.user('a')},res);
    assert.equal(res.body.consent.deploymentAccepted,false);
    assert.ok(Object.values(res.body.providers).every(value=>value==='native'));
    assert.deepEqual(res.body.core,[]);
    for (const route of ['POST /world-names','POST /quick-replies']) {
        const native=response();await handlers.get(route)({user:f.user('a')},native);
        assert.equal(native.code,307);assert.equal(native.location,'/api/settings/get');
    }
    const post=response(); await handlers.get('POST /consent')({user:f.user('a'),body:{version:TERMS_VERSION,accepted:true}},post);
    assert.equal(post.code,409);
});
test('service construction rejects missing deployment consent before source mutations', async t => {
    const f=await fixture(t);
    await assert.rejects(createService(f.root), {code:'DEPLOYMENT_CONSENT_REQUIRED'});
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','public']);
});
test('prepare CLI installs dormant adapters without accepting terms or starting optimization services', async t => {
    const f=await fixture(t), plugin=await installable(f), cli=path.join(plugin,'tools/prepare-startup.js');
    await f.put('src/server-main.js',"import { serverDirectory } from './server-directory.js';\napp.use(compression());");
    const result=spawnSync(process.execPath,[cli,f.root],{input:'yes\n',encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).consentRequired,true);
    assert.equal(JSON.parse(result.stdout).prepared,true);
    assert.match(await fs.readFile(path.join(f.root,'src/server-main.js'),'utf8'),/handle: null/);
    await assert.rejects(fs.access(path.join(f.root,'.tavern-sprint-consent.json')),{code:'ENOENT'});
    await assert.rejects(fs.access(path.join(f.root,'data/_cache')),{code:'ENOENT'});
    const {handlers}=await routes(f.root),state=response();await handlers.get('GET /consent')({user:f.user('a')},state);
    assert.equal(state.body.deploymentAccepted,false);assert.equal(handlers.has('GET /compression'),false);
    const obsolete=spawnSync(process.execPath,[cli,f.root,`--accept-terms=${TERMS_VERSION}`],{encoding:'utf8'});
    assert.notEqual(obsolete.status,0);
});

test('prepare CLI keeps an already prepared deployment receipt byte for byte', async t => {
    const f=await fixture(t), plugin=await installable(f);
    const receipt=`{ "version":"${TERMS_VERSION}", "accepted":true, "acceptedAt":"2026-12-07T00:00:00Z", "prepared":true }\n`;
    await f.put('.tavern-sprint-consent.json',receipt);
    const result=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const {prepared,consentRequired}=JSON.parse(result.stdout);
    assert.equal(prepared,true);
    assert.equal(consentRequired,false);
    assert.equal(await fs.readFile(path.join(f.root,'.tavern-sprint-consent.json'),'utf8'),receipt);
});

test('account consent is versioned, isolated, and never replaces provider drafts before acceptance', async t => {
    const {acceptDeployment, createConsentService, ACCOUNT_CONSENT_FILE} = await import('../server/consent.js');
    const f=await fixture(t);
    await f.put('package.json', '{"version":"1.19.1"}');
    await f.put('public/script.js', 'export {};');
    await acceptDeployment(f.root, TERMS_VERSION);
    const consent=createConsentService(f.root), a=f.user('a'), b=f.user('b');
    assert.equal((await consent.status(a)).accepted,false);
    await assert.rejects(consent.accept(a,{version:'old',accepted:true}), {code:'TERMS_VERSION_MISMATCH'});
    await assert.rejects(consent.accept(a,{version:TERMS_VERSION,accepted:false}), {code:'EXPLICIT_CONSENT_REQUIRED'});
    await f.put('public/index.html','<head></head><script type="module" src="script.js"></script>');
    const draft='{"providers":{"corePreload":"tavern"}}';
    await f.put('a/tavern-sprint.json',draft);
    const service=await createService(f.root); t.after(()=>service.dispose());
    assert.ok(Object.values((await service.getConfig(a)).providers).every(value=>value==='native'));
    await assert.rejects(service.saveConfig(a,{providers:{corePreload:'tavern'}}),{code:'CONSENT_REQUIRED'});
    assert.equal(await fs.readFile(path.join(a.directories.root,'tavern-sprint.json'),'utf8'),draft);
    const accepted=await consent.accept(a,{version:TERMS_VERSION,accepted:true});
    assert.equal(accepted.accepted,true);
    assert.equal((await service.getConfig(a)).providers.corePreload,'tavern');
    assert.equal((await consent.status(b)).accepted,false);
    assert.notEqual((await consent.status(b)).scope,accepted.scope);
    await f.put(`a/${ACCOUNT_CONSENT_FILE}`,JSON.stringify({version:'old',accepted:true,acceptedAt:new Date().toISOString()}));
    assert.equal((await consent.status(a)).accepted,false);
    await f.put(`a/${ACCOUNT_CONSENT_FILE}`,'corrupt');
    assert.equal((await consent.status(a)).accepted,false);
    await fs.rm(path.join(a.directories.root,ACCOUNT_CONSENT_FILE));
    await fs.mkdir(path.join(a.directories.root,ACCOUNT_CONSENT_FILE));
    await assert.rejects(consent.accept(a,{version:TERMS_VERSION,accepted:true}));
    assert.equal((await consent.status(a)).accepted,false);
});

test('consent routes enforce identity and gate every optimization/write family without blocking bootstrap', async t => {
    const {acceptDeployment} = await import('../server/consent.js');
    const f=await fixture(t); await f.put('package.json','{"version":"1.19.1"}'); await f.put('public/script.js','export {};');
    await acceptDeployment(f.root,TERMS_VERSION);
    const {handlers,middleware}=await routes(f.root), a=f.user('a');
    const anonymous=response(); middleware[0]({},anonymous,()=>assert.fail()); assert.equal(anonymous.code,401);
    const initial=response(); middleware[0]({user:a},initial,()=>{}); assert.equal(initial.headers['Cache-Control'],'private, no-store');
    for (const pathname of ['/config','/startup/characters','/cdn/config','/compression','/updates/stage','/static-assets/read']) {
        const rejected=response(); await middleware[2]({user:a,path:pathname},rejected,()=>assert.fail(pathname)); assert.equal(rejected.code,403);
    }
    const plan=response();await handlers.get('GET /static-assets/plan')({user:a},plan);
    assert.equal(plan.body.enabled,false);assert.equal(plan.body.version,1);assert.equal(plan.body.namespace,plan.body.consent.scope);
    const saved=response();await handlers.get('POST /consent')({user:a,body:{version:TERMS_VERSION,accepted:true}},saved);assert.equal(saved.body.accepted,true);
    let next=false;await middleware[2]({user:a},response(),()=>{next=true;});assert.equal(next,true);
    const other=response();await middleware[2]({user:f.user('b')},other,()=>assert.fail());assert.equal(other.code,403);
    const active=response();await handlers.get('GET /static-assets/plan')({user:a},active);assert.equal(active.body.consent.accepted,true);
});

test('only a native administrator can confirm deployment in the browser, with separate account consent', async t => {
    const f=await fixture(t), plugin=path.join(f.root,'plugins/tavern-sprint');
    await fs.mkdir(plugin,{recursive:true});
    for (const name of ['server','shared','tools']) await fs.cp(path.resolve(name),path.join(plugin,name),{recursive:true});
    await fs.copyFile(path.resolve('package.json'),path.join(plugin,'package.json'));
    await fs.symlink(path.resolve('node_modules'),path.join(plugin,'node_modules'));
    const copied=await import(new URL(`file://${plugin}/server/index.js`));
    f.cleanup(()=>copied.exit());
    const {handlers,registrations}=await routes(f.root,copied.init), user=f.user('a');
    const handler=handlers.get('POST /consent/deployment');assert.equal(typeof handler,'function');
    const rejected=response();await handler({user,body:{version:TERMS_VERSION,accepted:true,isAdmin:true}},rejected);
    assert.equal(rejected.code,403);assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','plugins','public']);
    const admin={...user,profile:{admin:true}};
    const old=response();await handler({user:admin,body:{version:'old',accepted:true}},old);assert.equal(old.code,409);
    const declined=response();await handler({user:admin,body:{version:TERMS_VERSION,accepted:false}},declined);assert.equal(declined.code,400);
    await f.put('server.js',"try {\n    await import('./src/server-main.js');\n} catch (error) {console.error(error);}");
    await f.put('src/plugin-loader.js','            const pluginRepo = git(pluginPath);');
    await f.put('package.json','{"version":"1.19.1"}');
    await f.put('public/script.js','export {};');
    await f.put('src/server-main.js',"import { serverDirectory } from './server-directory.js';\napp.use(compression());");
    const accepted=response(),concurrent=response();
    await Promise.all([accepted,concurrent].map(res=>handler({user:admin,body:{version:TERMS_VERSION,accepted:true}},res)));
    assert.equal(concurrent.body.activation.state,'active');
    const {acquireUpdateLock}=await import('../server/update-lock.js');
    assert.throws(()=>acquireUpdateLock(f.root),{code:'UPDATE_LOCK_BUSY'});
    assert.equal(accepted.code,200);assert.equal(accepted.body.deploymentAccepted,true);
    assert.equal(accepted.body.isAdmin,true);assert.equal(accepted.body.accepted,false);
    assert.deepEqual(accepted.body.activation,{state:'active',requiresRestart:false});
    assert.equal(handlers.has('GET /compression'),true);
    const waiting=response();await handlers.get('GET /plan')({user:admin},waiting);
    assert.ok(Object.values(waiting.body.providers).every(value=>value==='native'));
    const personal=response();await handlers.get('POST /consent')({user:admin,body:{version:TERMS_VERSION,accepted:true}},personal);
    assert.equal(personal.body.accepted,true);assert.equal(personal.body.activation.requiresRestart,false);
    const plan=response();await handlers.get('GET /plan')({user:admin},plan);
    assert.equal(plan.body.consent.activation.state,'active');
    assert.equal(plan.body.capabilities.heavyTaskBudget.supported,true);
    const count=registrations.length,again=response();await handler({user:admin,body:{version:TERMS_VERSION,accepted:true}},again);
    assert.equal(again.body.activation.state,'active');assert.equal(registrations.length,count);
    assert.equal(new Set(registrations).size,registrations.length);
    const other=response();await handlers.get('GET /plan')({user:f.user('b')},other);
    assert.equal(other.body.consent.accepted,false);assert.ok(Object.values(other.body.providers).every(value=>value==='native'));
    const compression=response();await handlers.get('GET /compression')({user:admin},compression);
    assert.equal(compression.body.supported,false);assert.equal(compression.body.requiresRestart,true);
    await copied.exit();
    const restarted=await routes(f.root,copied.init), current=response();
    await restarted.handlers.get('GET /consent')({user:admin},current);
    assert.equal(current.body.accepted,true);assert.equal(current.body.activation.state,'active');
    assert.equal(restarted.handlers.has('GET /compression'),true);
});

test('preinstalled loaded hooks remain dormant until consent and then activate without a second server start', async t => {
    const f=await fixture(t),plugin=await installable(f);
    await fs.symlink(path.resolve('node_modules'),path.join(f.root,'node_modules'));
    await f.put('src/server-main.js',"import { serverDirectory } from './server-directory.js';\napp.use(compression());");
    const prepared=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(prepared.status,0,prepared.stderr);
    const previous=globalThis.__tavernSprintCompression;
    f.cleanup(()=>{if(previous===undefined)delete globalThis.__tavernSprintCompression;else globalThis.__tavernSprintCompression=previous;});
    const source=await fs.readFile(path.join(f.root,'src/server-main.js'),'utf8');
    let nativeCalls=0,requestHandler;
    new Function('serverDirectory','app','compression',source.replace(/^import .*;$/m,''))(f.root,{use:fn=>{requestHandler=fn;}},()=>()=>{nativeCalls++;});
    requestHandler({}, {}, ()=>{});assert.equal(nativeCalls,1);assert.equal(globalThis.__tavernSprintCompression.handle,null);
    const {acquireUpdateLock}=await import('../server/update-lock.js');
    const bootstrapLease=acquireUpdateLock(f.root);bootstrapLease.record('runtime.json');f.cleanup(()=>bootstrapLease.release());
    const copied=await import(new URL(`file://${plugin}/server/index.js`));f.cleanup(()=>copied.exit());
    const {handlers}=await routes(f.root,copied.init),admin={...f.user('a'),profile:{admin:true}};
    assert.equal(globalThis.__tavernSprintCompression.handle,null);
    const declined=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:false}},declined);
    assert.equal(declined.code,400);assert.equal(globalThis.__tavernSprintCompression.handle,null);
    const deployed=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},deployed);
    assert.equal(deployed.body.activation.state,'active');assert.equal(deployed.body.activation.requiresRestart,false);
    const confirmed=response();await handlers.get('POST /consent')({user:admin,body:{version:TERMS_VERSION,accepted:true}},confirmed);
    const compression=response();await handlers.get('GET /compression')({user:admin},compression);
    assert.equal(compression.body.supported,true);assert.equal(compression.body.requiresRestart,false);
    const saved=response();await handlers.get('POST /compression')({user:admin,body:{mode:'gzip',gzipLevel:6,brotliQuality:4}},saved);
    assert.equal(saved.body.active.mode,'gzip');
    assert.equal(typeof globalThis.__tavernSprintCompression.handle,'function');
    await copied.exit();assert.throws(()=>acquireUpdateLock(f.root),{code:'UPDATE_LOCK_BUSY'});
});

test('web deployment persistence failure leaves sources native and preparation failure remains retryable', async t => {
    const f=await fixture(t),{handlers}=await routes(f.root),admin={...f.user('a'),profile:{admin:true}};
    await fs.mkdir(path.join(f.root,'.tavern-sprint-consent.json'));
    const failed=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},failed);
    assert.equal(failed.code,500);assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'),'<head></head>');
    await fs.rm(path.join(f.root,'.tavern-sprint-consent.json'),{recursive:true});
    const prepared=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},prepared);
    assert.equal(prepared.body.deploymentAccepted,true);assert.equal(prepared.body.activation.state,'failed');
    const status=response();await handlers.get('GET /consent')({user:admin},status);
    assert.equal(status.body.activation.state,'failed');
    await exit();
    const restarted=await routes(f.root), afterRestart=response();
    await restarted.handlers.get('GET /consent')({user:admin},afterRestart);
    assert.equal(afterRestart.body.activation.state,'failed');
    assert.equal(restarted.handlers.has('GET /compression'),false);
});

for (const entry of ['init', 'prepare']) test(`${entry} leaves legacy macros on native behavior before deployment consent`, async t => {
    const f=await fixture(t), legacy=JSON.parse(await fs.readFile(new URL('./fixtures/macro-text-legacy.json',import.meta.url),'utf8'));
    for (const patch of legacy) await f.put(patch.file,patch.replacement+'\n// unrelated host change\n');
    const plugin=entry==='prepare' ? await installable(f) : null;
    let handlers;
    if (entry==='init') ({handlers}=await routes(f.root));
    else {
        const result=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{input:'no\n',encoding:'utf8'});
        assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).consentRequired,true);
    }
    for (const patch of legacy) {
        const source=await fs.readFile(path.join(f.root,patch.file),'utf8');
        if(entry==='init')assert.equal(source,patch.original+'\n// unrelated host change\n');
        else {assert.match(source,/__tavernSprintConsentAccepted/);assert.ok(source.endsWith('// unrelated host change\n'));}
    }
    const engine=await fs.readFile(path.join(f.root,legacy[1].file),'utf8');
    let trim;new Function(engine).call({addPostProcessor(value){trim=value;}});
    assert.throws(()=>trim('\n'.repeat(8*1024*1024)),RangeError);
    if (handlers) {
        const denied=response();await handlers.get('POST /consent/deployment')({user:{...f.user('a'),profile:{admin:true}},body:{version:TERMS_VERSION,accepted:false}},denied);
        assert.equal(denied.code,400);
        assert.throws(()=>trim('\n'.repeat(8*1024*1024)),RangeError);
    }
    assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'),'<head></head>');
    await assert.rejects(fs.stat(path.join(f.root,'.tavern-sprint-consent.json')),{code:'ENOENT'});
});

test('unconfirmed startup preserves modified legacy macro sources and reports the retirement problem', async t => {
    const f=await fixture(t), legacy=JSON.parse(await fs.readFile(new URL('./fixtures/macro-text-legacy.json',import.meta.url),'utf8'));
    for (const patch of legacy) await f.put(patch.file,patch.replacement);
    const changed=legacy[1].replacement.replace('const parts = [];','const parts = ["host edit"];');
    await f.put(legacy[1].file,changed);
    const {handlers}=await routes(f.root),res=response();await handlers.get('GET /consent')({user:f.user('a')},res);
    assert.match(res.body.activation.reason,/modified/i);
    assert.equal(await fs.readFile(path.join(f.root,legacy[1].file),'utf8'),changed);
    assert.equal(await fs.readFile(path.join(f.root,legacy[0].file),'utf8'),legacy[0].replacement);
});

for (const prepared of [undefined,'true',1,null]) test(`deployment receipt with prepared=${String(prepared)} never activates runtime`, async t => {
    const f=await fixture(t);
    await f.put('.tavern-sprint-consent.json',JSON.stringify({version:TERMS_VERSION,accepted:true,acceptedAt:new Date().toISOString(),prepared}));
    const {handlers}=await routes(f.root), res=response();
    await handlers.get('GET /consent')({user:f.user('a')},res);
    assert.equal(res.body.activation.state,'failed');assert.equal(handlers.has('GET /compression'),false);
    assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'),'<head></head>');
});

test('unconfirmed startup and preparation leave consent-aware macro adapters unchanged', async t => {
    const f=await fixture(t), legacy=JSON.parse(await fs.readFile(new URL('./fixtures/macro-text-legacy.json',import.meta.url),'utf8'));
    for (const patch of legacy) await f.put(patch.file,patch.original);
    const plugin=await installable(f);
    const {installMacroTextPatch}=await import('../server/macro-text-patch.js');
    await installMacroTextPatch(f.root);
    const files=[...legacy.map(patch=>patch.file),'.tavern-sprint-macro-text-patch.json'];
    const before=await Promise.all(files.map(file=>fs.readFile(path.join(f.root,file),'utf8')));
    await routes(f.root);
    const result=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(result.status,0);
    for(const [index,file] of files.entries())assert.equal(await fs.readFile(path.join(f.root,file),'utf8'),before[index]);
});

test('published runner lease remains valid across managed upgrade into the prepared startup path', async t => {
    const f=await fixture(t),plugin=await installable(f);
    const cli=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(cli.status,0,cli.stderr);
    const {acceptDeployment}=await import('../server/consent.js');await acceptDeployment(f.root,TERMS_VERSION);
    await fs.copyFile(new URL('./fixtures/update-lock-0.1.16.js',import.meta.url),path.join(plugin,'server/published-lock.js'));
    const published=await import(new URL(`file://${plugin}/server/published-lock.js`));
    const lease=published.acquireUpdateLock(f.root);lease.record('runtime.json');f.cleanup(()=>lease.release());
    const {hasRuntimeUpdateLease,acquireUpdateLock}=await import('../server/update-lock.js');
    assert.equal(hasRuntimeUpdateLease(f.root),false);
    const copied=await import(new URL(`file://${plugin}/server/index.js`));f.cleanup(()=>copied.exit());
    const {handlers}=await routes(f.root,copied.init),state=response();
    await handlers.get('GET /consent')({user:f.user('a')},state);
    assert.equal(state.body.activation.state,'active');
    assert.throws(()=>acquireUpdateLock(f.root),{code:'UPDATE_LOCK_BUSY'});
    await copied.exit();assert.throws(()=>acquireUpdateLock(f.root),{code:'UPDATE_LOCK_BUSY'});
});

test('failed runtime attachment releases owned resources and can retry after the conflict is removed', async t => {
    const f=await fixture(t),plugin=await installable(f);
    const copied=await import(new URL(`file://${plugin}/server/index.js`));f.cleanup(()=>copied.exit());
    const {handlers}=await routes(f.root,copied.init),admin={...f.user('a'),profile:{admin:true}};
    const hook=Symbol.for('tavern-sprint.chat-line-index'),foreign=()=>{},previous=globalThis[hook];
    f.cleanup(()=>{if(previous===undefined)delete globalThis[hook];else globalThis[hook]=previous;});
    globalThis[hook]=foreign;
    const rejected=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},rejected);
    assert.equal(rejected.body.activation.state,'failed');assert.equal(globalThis[hook],foreign);
    assert.equal(handlers.has('GET /compression'),false);
    const {acquireUpdateLock}=await import('../server/update-lock.js');
    const available=acquireUpdateLock(f.root);available.release();
    delete globalThis[hook];
    const retried=response();await handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},retried);
    assert.equal(retried.body.activation.state,'active');assert.equal(handlers.has('GET /compression'),true);
});

for (const recovery of ['restart', 'offline-prepare']) test(`consent blocked by a published runner lease recovers via ${recovery} without another acknowledgment`, async t => {
    const f=await fixture(t),plugin=await installable(f);
    const cli=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(cli.status,0,cli.stderr);
    await fs.copyFile(new URL('./fixtures/update-lock-0.1.16.js',import.meta.url),path.join(plugin,'server/published-lock.js'));
    const published=await import(new URL(`file://${plugin}/server/published-lock.js`));
    const oldLease=published.acquireUpdateLock(f.root);oldLease.record('runtime.json');f.cleanup(()=>oldLease.release());
    const copied=await import(new URL(`file://${plugin}/server/index.js`));f.cleanup(()=>copied.exit());
    const admin={...f.user('a'),profile:{admin:true}},first=await routes(f.root,copied.init);
    const rejected=response();await first.handlers.get('POST /consent/deployment')({user:admin,body:{version:TERMS_VERSION,accepted:true}},rejected);
    assert.equal(rejected.body.activation.state,'failed');assert.match(rejected.body.activation.reason,/UPDATE_LOCK_BUSY/);
    const personal=response();await first.handlers.get('POST /consent')({user:admin,body:{version:TERMS_VERSION,accepted:true}},personal);
    assert.equal(personal.body.accepted,true);
    const receipt=await fs.readFile(path.join(f.root,'.tavern-sprint-consent.json'),'utf8');
    const account=await fs.readFile(path.join(f.root,'a/tavern-sprint-consent.json'),'utf8');
    assert.equal(first.handlers.has('GET /compression'),false);
    await copied.exit();oldLease.release();
    if (recovery === 'offline-prepare') {
        const prepared=spawnSync(process.execPath,[path.join(plugin,'tools/prepare-startup.js'),'.'],{cwd:f.root,encoding:'utf8'});
        assert.equal(prepared.status,0,prepared.stderr);assert.equal(JSON.parse(prepared.stdout).prepared,true);
    }
    const {acquireUpdateLock}=await import('../server/update-lock.js');
    const newLease=acquireUpdateLock(f.root);newLease.record('runtime.json');f.cleanup(()=>newLease.release());
    const restarted=await routes(f.root,copied.init),state=response();await restarted.handlers.get('GET /consent')({user:admin},state);
    assert.equal(state.body.activation.state,'active');assert.equal(state.body.accepted,true);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root,'.tavern-sprint-consent.json'))).acceptedAt,JSON.parse(receipt).acceptedAt);
    assert.equal(await fs.readFile(path.join(f.root,'a/tavern-sprint-consent.json'),'utf8'),account);
    assert.throws(()=>acquireUpdateLock(f.root),{code:'UPDATE_LOCK_BUSY'});
});

test('administrator recovery remains reachable while deployment is inactive and does not activate optimizations',async t=>{
    const f=await fixture(t),{handlers}=await routes(f.root);
    const stateBefore=await fs.readdir(f.root);
    for(const key of ['GET /recovery/updates/status','POST /recovery/updates/check','POST /recovery/updates/stage']) {
        assert.equal(typeof handlers.get(key),'function',key);
        for(const profile of [{admin:false},{admin:'true'}]) {
            const denied=response();await handlers.get(key)({user:{...f.user('a'),profile},body:{admin:true}},denied);
            assert.equal(denied.code,403);
        }
    }
    assert.deepEqual(await fs.readdir(f.root),stateBefore);
    const result=response();await handlers.get('GET /recovery/updates/status')({user:{...f.user('a'),profile:{admin:true}}},result);
    assert.equal(result.code,200);assert.equal(result.body.isAdmin,true);
    const state=response();await handlers.get('GET /consent')({user:f.user('a')},state);
    assert.equal(state.body.deploymentAccepted,false);assert.equal(state.body.activation.state,'awaiting-consent');
    assert.equal(handlers.has('GET /compression'),false);
    assert.equal(handlers.has('POST /recovery/updates/policy'),false);
});

test('prepared runtime failure keeps administrator recovery routes available',async t=>{
    const f=await fixture(t),plugin=await installable(f);
    const {acceptDeployment}=await import('../server/consent.js');await acceptDeployment(f.root,TERMS_VERSION);
    const copied=await import(new URL(`file://${plugin}/server/index.js`));f.cleanup(()=>copied.exit());
    const hook=Symbol.for('tavern-sprint.chat-line-index'),previous=globalThis[hook];globalThis[hook]=()=>{};
    f.cleanup(()=>{if(previous===undefined)delete globalThis[hook];else globalThis[hook]=previous;});
    const {handlers}=await routes(f.root,copied.init);
    const state=response();await handlers.get('GET /consent')({user:f.user('a')},state);
    assert.equal(state.body.activation.state,'failed');
    const recovered=response();await handlers.get('GET /recovery/updates/status')({user:{...f.user('a'),profile:{admin:true}}},recovered);
    assert.equal(recovered.code,200);assert.equal(recovered.body.isAdmin,true);
    assert.equal(handlers.has('GET /compression'),false);
});

for (const state of ['missing','superseded','accepted','partial','damaged','unsafe-native']) {
    test(`paired candidate confirms only a healthy startup (${state} deployment receipt)`,async t=>{
        const f=await fixture(t), plugin=await installable(f);
        const entry=await fs.realpath(path.join(plugin,'server/index.js'));
        const copied=await import(pathToFileURL(entry));
        f.cleanup(()=>copied.exit());
        const {acceptDeployment, DEPLOYMENT_CONSENT_FILE}=await import('../server/consent.js');
        const boot=Symbol.for('TavernSprint.pairedBoot'), png=Symbol.for('tavern-sprint.character-png-reader');
        const previousBoot=globalThis[boot], previousPng=globalThis[png], acknowledged=[];
        f.cleanup(()=>{
            if (previousBoot===undefined) delete globalThis[boot]; else globalThis[boot]=previousBoot;
            if (previousPng===undefined) delete globalThis[png]; else globalThis[png]=previousPng;
        });
        globalThis[boot]={activate:url=>acknowledged.push(url)};
        if (state==='superseded') await f.put(DEPLOYMENT_CONSENT_FILE,JSON.stringify({version:'2025-01-01',accepted:true,acceptedAt:'2025-01-01T00:00:00Z',prepared:true}));
        if (state==='accepted' || state==='partial') await acceptDeployment(f.root,TERMS_VERSION);
        if (state==='partial') globalThis[png]=()=>{}; // The prior chat attachment succeeds before this collision.
        if (state==='damaged') {
            await f.put(DEPLOYMENT_CONSENT_FILE,'{');
            await assert.rejects(routes(f.root,copied.init));
            assert.deepEqual(acknowledged,[]);
            return;
        }
        if (state==='unsafe-native') {
            await f.put('public/scripts/macros/engine/MacroEngine.js','// TavernSprint macro text modified by host');
            await assert.rejects(routes(f.root,copied.init),/Macro text patch was modified/);
            assert.deepEqual(acknowledged,[]);
            return;
        }
        const {handlers}=await routes(f.root,copied.init), res=response(), user=f.user('a');
        await handlers.get('GET /consent')({user},res);
        assert.equal(res.body.accepted,false);
        assert.equal(res.body.activation.state,state==='accepted'?'active':state==='partial'?'failed':'awaiting-consent');
        assert.equal(handlers.has('GET /compression'),state==='accepted');
        assert.deepEqual(acknowledged,state==='partial'?[]:[pathToFileURL(entry).href]);
    });
}
