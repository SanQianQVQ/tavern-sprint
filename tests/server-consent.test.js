import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { init, exit, createService } from '../server/index.js';
import { TERMS_VERSION } from '../shared/terms.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-consent-'));
    t.after(async () => { await exit(); await fs.rm(root, {recursive:true, force:true}); });
    const put = async (name, value) => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), {recursive:true}); await fs.writeFile(file, value); };
    await put('public/index.html', '<head></head>');
    for (const name of ['a', 'b']) await fs.mkdir(path.join(root, name, 'extensions'), {recursive:true});
    const user = name => ({directories:{root:path.join(root,name), extensions:path.join(root,name,'extensions')}});
    return {root, put, user};
}
const response = () => ({code:200, headers:{}, set(k,v){this.headers[k]=v;return this;}, status(v){this.code=v;return this;}, sendStatus(v){this.code=v;return this;}, json(v){this.body=v;return this;}});
async function routes(root, initialize = init) {
    const handlers = new Map(), middleware = [];
    const router = {use(fn){middleware.push(fn);}, get(p,fn){handlers.set(`GET ${p}`,fn);}, post(p,fn){handlers.set(`POST ${p}`,fn);}};
    const cwd = process.cwd();
    try { process.chdir(root); await initialize(router); } finally { process.chdir(cwd); }
    return {handlers, middleware};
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
    const post=response(); await handlers.get('POST /consent')({user:f.user('a'),body:{version:TERMS_VERSION,accepted:true}},post);
    assert.equal(post.code,409);
});
test('service construction rejects missing deployment consent before source mutations', async t => {
    const f=await fixture(t);
    await assert.rejects(createService(f.root), {code:'DEPLOYMENT_CONSENT_REQUIRED'});
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','public']);
});
test('prepare CLI defers to the administrator web page without source writes or terminal confirmation', async t => {
    const f=await fixture(t), cli=path.resolve('tools/prepare-startup.js');
    const result=spawnSync(process.execPath,[cli,f.root],{input:'yes\n',encoding:'utf8'});
    assert.equal(result.status,0);
    assert.equal(JSON.parse(result.stdout).consentRequired,true);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','public']);
    const obsolete=spawnSync(process.execPath,[cli,f.root,`--accept-terms=${TERMS_VERSION}`],{encoding:'utf8'});
    assert.notEqual(obsolete.status,0);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','public']);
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
        const rejected=response(); await middleware[1]({user:a,path:pathname},rejected,()=>assert.fail(pathname)); assert.equal(rejected.code,403);
    }
    const plan=response();await handlers.get('GET /static-assets/plan')({user:a},plan);
    assert.equal(plan.body.enabled,false);assert.equal(plan.body.version,1);assert.equal(plan.body.namespace,plan.body.consent.scope);
    const saved=response();await handlers.get('POST /consent')({user:a,body:{version:TERMS_VERSION,accepted:true}},saved);assert.equal(saved.body.accepted,true);
    let next=false;await middleware[1]({user:a},response(),()=>{next=true;});assert.equal(next,true);
    const other=response();await middleware[1]({user:f.user('b')},other,()=>assert.fail());assert.equal(other.code,403);
    const active=response();await handlers.get('GET /static-assets/plan')({user:a},active);assert.equal(active.body.consent.accepted,true);
});

test('only a native administrator can confirm deployment in the browser, with separate account consent', async t => {
    const f=await fixture(t), plugin=path.join(f.root,'plugins/tavern-sprint');
    await fs.mkdir(plugin,{recursive:true});
    for (const name of ['server','shared','tools']) await fs.cp(path.resolve(name),path.join(plugin,name),{recursive:true});
    await fs.copyFile(path.resolve('package.json'),path.join(plugin,'package.json'));
    await fs.symlink(path.resolve('node_modules'),path.join(plugin,'node_modules'));
    const copied=await import(new URL(`file://${plugin}/server/index.js`));
    t.after(()=>copied.exit());
    const {handlers}=await routes(f.root,copied.init), user=f.user('a');
    const handler=handlers.get('POST /consent/deployment');assert.equal(typeof handler,'function');
    const rejected=response();await handler({user,body:{version:TERMS_VERSION,accepted:true,isAdmin:true}},rejected);
    assert.equal(rejected.code,403);assert.deepEqual((await fs.readdir(f.root)).sort(), ['a','b','plugins','public']);
    const admin={...user,profile:{admin:true}};
    const old=response();await handler({user:admin,body:{version:'old',accepted:true}},old);assert.equal(old.code,409);
    const declined=response();await handler({user:admin,body:{version:TERMS_VERSION,accepted:false}},declined);assert.equal(declined.code,400);
    await f.put('server.js',"try {\n    await import('./src/server-main.js');\n} catch (error) {console.error(error);}");
    await f.put('src/plugin-loader.js','            const pluginRepo = git(pluginPath);');
    const accepted=response();await handler({user:admin,body:{version:TERMS_VERSION,accepted:true}},accepted);
    assert.equal(accepted.code,200);assert.equal(accepted.body.deploymentAccepted,true);
    assert.equal(accepted.body.isAdmin,true);assert.equal(accepted.body.accepted,false);
    assert.deepEqual(accepted.body.activation,{state:'restart-required',requiresRestart:true});
    assert.equal(handlers.has('GET /compression'),false);
    const personal=response();await handlers.get('POST /consent')({user:admin,body:{version:TERMS_VERSION,accepted:true}},personal);
    assert.equal(personal.body.accepted,true);assert.equal(personal.body.activation.requiresRestart,true);
    const plan=response();await handlers.get('GET /plan')({user:admin},plan);
    assert.ok(Object.values(plan.body.providers).every(value=>value==='native'));
    assert.equal(plan.body.consent.activation.state,'restart-required');
    assert.equal(plan.body.reasons.corePreload,'DEPLOYMENT_RESTART_REQUIRED');
    await f.put('package.json','{"version":"1.19.1"}');
    await f.put('public/script.js','export {};');
    await copied.exit();
    const restarted=await routes(f.root,copied.init), current=response();
    await restarted.handlers.get('GET /consent')({user:admin},current);
    assert.equal(current.body.accepted,true);assert.equal(current.body.activation.state,'active');
    assert.equal(restarted.handlers.has('GET /compression'),true);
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

for (const entry of ['init', 'prepare']) test(`${entry} retires only exact legacy macro adapters before deployment consent`, async t => {
    const f=await fixture(t), legacy=JSON.parse(await fs.readFile(new URL('./fixtures/macro-text-legacy.json',import.meta.url),'utf8'));
    for (const patch of legacy) await f.put(patch.file,patch.replacement+'\n// unrelated host change\n');
    let handlers;
    if (entry==='init') ({handlers}=await routes(f.root));
    else {
        const result=spawnSync(process.execPath,[path.resolve('tools/prepare-startup.js'),f.root],{input:'no\n',encoding:'utf8'});
        assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).consentRequired,true);
    }
    for (const patch of legacy) assert.equal(await fs.readFile(path.join(f.root,patch.file),'utf8'),patch.original+'\n// unrelated host change\n');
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
    const {installMacroTextPatch}=await import('../server/macro-text-patch.js');
    await installMacroTextPatch(f.root);
    const files=[...legacy.map(patch=>patch.file),'.tavern-sprint-macro-text-patch.json'];
    const before=await Promise.all(files.map(file=>fs.readFile(path.join(f.root,file),'utf8')));
    await routes(f.root);
    const result=spawnSync(process.execPath,[path.resolve('tools/prepare-startup.js'),f.root],{encoding:'utf8'});
    assert.equal(result.status,0);
    for(const [index,file] of files.entries())assert.equal(await fs.readFile(path.join(f.root,file),'utf8'),before[index]);
});
