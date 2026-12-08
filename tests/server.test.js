import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const api = await import('../server/index.js').catch(() => ({}));
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-sprint-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const put = async (name, value) => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), {recursive:true}); await fs.writeFile(file, value); };
    await put('public/index.html', '<html><head></head><body><script type="module" src="script.js"></script></body></html>');
    await put('public/script.js', 'import "./scripts/dep.js?v=2"; // import "./secret.js"\nconst r = /import "bad"/; import("./dynamic.js");');
    await put('public/scripts/dep.js', 'export const n = 1;');
    await put('public/scripts/extensions.js', 'const url = `/scripts/extensions/${name}/${manifest.js}`; const isDisabled = extension_settings.disabledExtensions.includes(name);');
    await put('package.json', '{"version":"1.19.1"}');
    await put('users/a/settings.json', '{"extension_settings":{"disabledExtensions":["third-party/off"]}}');
    await fs.mkdir(path.join(root, 'users/a/extensions'), {recursive:true});
    await consentFixture(root, [path.join(root,'users/a')]);
    return {root, put, user: {directories:{root:path.join(root,'users/a'),extensions:path.join(root,'users/a/extensions')}}};
}
test('worker route serves valid classic code behind the same private user boundary', async t => {
    const f = await fixture(t), handlers = new Map();
    let middleware;
    const router = { use(fn) { middleware ??= fn; }, get(url, fn) { handlers.set(url, fn); }, post() {} };
    const cwd = process.cwd();
    try { process.chdir(f.root); await api.init(router); } finally { process.chdir(cwd); }
    t.after(() => api.exit());
    const response = () => ({
        headers: {}, set(key, value) { this.headers[key] = value; return this; },
        type(value) { this.contentType = value; return this; },
        send(value) { this.body = value; return this; },
        sendFile(file) { this.file = file; return this; },
        sendStatus(code) { this.code = code; return this; },
        status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; },
    });
    const anonymous = response();
    middleware({}, anonymous, () => assert.fail('anonymous worker request passed authentication'));
    assert.equal(anonymous.code, 401);
    const authenticated = response();
    let allowed = false;
    middleware({ user: f.user }, authenticated, () => { allowed = true; });
    assert.equal(allowed, true);
    await handlers.get('/asset-worker.js')({ user: f.user }, authenticated);
    assert.equal(authenticated.headers['Cache-Control'], 'private, no-store');
    assert.equal(authenticated.headers['Service-Worker-Allowed'], '/');
    assert.equal(authenticated.contentType, 'application/javascript');
    assert.equal(typeof authenticated.body, 'string');
    assert.doesNotThrow(() => new vm.Script(authenticated.body));
    assert.match(authenticated.body, /createAssetWorker/);
    for (const asset of ['avatar-hints.js', 'chat-render-scheduler.js', 'chat-render-status.js', 'chat-progress-preference.js', 'chat-render-status.css', 'i18n.js', ...['en','zh-CN','zh-TW','hi','es','ar','fr','bn','pt','id','ur','ru'].map(code => `locales/${code}.json`)]) {
        const resource = response();
        const handler = handlers.get(`/assets/frontend/${asset}`);
        assert.equal(typeof handler, 'function', asset);
        handler({ user:f.user }, resource);
        const content = await fs.readFile(resource.file, 'utf8');
        if (asset.endsWith('.json')) assert.equal(typeof JSON.parse(content)['保存设置'], 'string');
    }
});
test('patch is idempotent, uninstall preserves later upstream changes', async t => {
    assert.equal(typeof api.installPatch, 'function');
    const {root} = await fixture(t);
    assert.equal((await api.installPatch(root)).supported, true);
    await api.installPatch(root);
    let html = await fs.readFile(path.join(root,'public/index.html'),'utf8');
    assert.equal(html.split('/assets/frontend/early.js').length, 2);
    const { JSDOM } = await import('jsdom');
    const document = new JSDOM(html).window.document;
    const entry = document.querySelector('script[src$="/assets/frontend/early.js"]');
    assert.equal(entry.hasAttribute('async'),true);
    assert.equal(entry.type,'module');
    await fs.writeFile(path.join(root,'public/index.html'), html.replace('</body>', '<p>upgrade</p></body>'));
    await api.removePatch(root);
    html = await fs.readFile(path.join(root,'public/index.html'),'utf8');
    assert.ok(html.includes('<p>upgrade</p>')); assert.ok(!html.includes('/assets/frontend/early.js'));
});

test('the previous early entry upgrades exactly and both generations uninstall cleanly', async t => {
    const f = await fixture(t);
    const original = await fs.readFile(path.join(f.root,'public/index.html'),'utf8');
    const previous = '\n<!-- TavernSprint bootstrap begin -->\n<script async src="/api/plugins/tavern-sprint/bootstrap.js"></script>\n<!-- TavernSprint bootstrap end -->\n';
    const installed = original.replace('<head>','<head>'+previous);
    await f.put('public/index.html',installed);
    assert.equal((await api.installPatch(f.root)).supported,true);
    const upgraded = await fs.readFile(path.join(f.root,'public/index.html'),'utf8');
    assert.ok(upgraded.includes('/assets/frontend/early.js'));
    assert.ok(!upgraded.includes('/bootstrap.js'));
    await api.removePatch(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'),original);
    await f.put('public/index.html',installed);
    await api.removePatch(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'public/index.html'),'utf8'),original);
    await f.put('public/index.html',installed.replace('<script async','<script data-user="modified" async'));
    assert.equal((await api.installPatch(f.root)).supported,false);
    await assert.rejects(api.removePatch(f.root),/modified/);
});

test('unavailable index storage disables index features without disabling module preloads',async t=>{
    const f=await fixture(t);
    await f.put('data/_cache','not a directory');
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const result=await service.getConfig(f.user);
    assert.equal(result.capabilities.corePreload.supported,true);
    assert.equal(result.capabilities.characterCatalog.supported,false);
    assert.match(result.capabilities.characterCatalog.reason,/缓存/);
    assert.equal(result.capabilities.chatIndex.supported,false);
    assert.match(result.capabilities.chatIndex.reason,/缓存/);
});
test('plan uses parser, preserves identity, scopes extensions and refreshes dependencies', async t => {
    assert.equal(typeof api.createService, 'function');
    const f = await fixture(t);
    await f.put('users/a/extensions/yes/manifest.json', '{"js":"index.js?v=7","requires":[]}');
    await f.put('users/a/extensions/yes/index.js', 'import "./child.js";');
    await f.put('users/a/extensions/yes/child.js', 'export const value = 1;');
    await f.put('users/a/extensions/off/manifest.json', '{"js":"index.js"}');
    await f.put('users/a/extensions/off/index.js', 'throw new Error("disabled");');
    await f.put('users/b/extensions/private/manifest.json', '{"js":"index.js"}');
    await f.put('public/scripts/extensions/third-party/yes/index.js', 'import "./global-only.js";');
    await f.put('public/scripts/extensions/third-party/yes/global-only.js', 'export {};');
    const service = await api.createService(f.root); t.after(()=>service.dispose());
    let plan = await service.plan(f.user);
    assert.ok(plan.core.includes('/scripts/dep.js?v=2'));
    assert.ok(!plan.core.some(x => x.includes('dynamic') || x.includes('secret')));
    assert.ok(plan.extensions.includes('/scripts/extensions/third-party/yes/index.js?v=7'));
    assert.ok(plan.extensions.includes('/scripts/extensions/third-party/yes/global-only.js'));
    assert.ok(!plan.extensions.includes('/scripts/extensions/third-party/yes/child.js'));
    assert.ok(!plan.extensions.some(x => /off|private/.test(x)));
    const parses = service.analysis.parses;
    await service.plan(f.user); assert.equal(service.analysis.parses, parses);
    await f.put('public/scripts/extensions/third-party/yes/global-only.js', 'import "./new.js";');
    await f.put('public/scripts/extensions/third-party/yes/new.js', 'export {};');
    plan = await service.plan(f.user);
    assert.ok(plan.extensions.includes('/scripts/extensions/third-party/yes/new.js'));
    await f.put('users/a/settings.json', '{"extension_settings":{"disabledExtensions":["third-party/yes","third-party/off"]}}');
    assert.deepEqual((await service.plan(f.user)).extensions, []);
});
test('unsafe paths and symlinks never enter plans; config enums enforced', async t => {
    assert.equal(typeof api.createService, 'function');
    const f = await fixture(t);
    await f.put('users/a/extensions/escape/manifest.json','{"js":"../../../../private.js"}');
    await f.put('outside.js','export {};');
    await fs.symlink(path.join(f.root,'outside.js'), path.join(f.root,'public/scripts/linked.js'));
    await f.put('public/script.js','import "./scripts/linked.js"; import "https://example.com/a.js";');
    const service = await api.createService(f.root);
    const plan = await service.plan(f.user);
    assert.deepEqual(plan.core, ['/script.js']); assert.deepEqual(plan.extensions, []);
    await assert.rejects(service.saveConfig(f.user, {providers:{corePreload:'anything'}}), /provider/i);
    await assert.rejects(service.saveConfig(f.user, {providers:{unknown:'native'}}), /feature/i);
});
test('config and plan reads keep the configured provider until capability returns', async t => {
    const f = await fixture(t);
    const service = await api.createService(f.root); t.after(() => service.dispose());
    const configFile = path.join(f.user.directories.root,'tavern-sprint.json');
    assert.equal((await service.getConfig(f.user)).providers.corePreload,'tavern');
    await assert.rejects(fs.access(configFile),{code:'ENOENT'});
    const saved = '{ "providers": { "corePreload":"tavern", "extensionPreload":"native", "startupParallel":"native", "quickReplyRead":"native" } }\n';
    await fs.writeFile(configFile,saved);
    await api.removePatch(f.root);
    const config = await service.getConfig(f.user);
    assert.equal(config.providers.corePreload,'native');
    assert.equal(config.configuredProviders.corePreload,'tavern');
    assert.ok(config.reasons.corePreload);
    const plan = await service.plan(f.user,'core');
    assert.equal(plan.providers.corePreload,'native');
    assert.equal(plan.configuredProviders.corePreload,'tavern');
    assert.deepEqual(plan.core,[]);
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
    assert.equal((await api.installPatch(f.root)).supported,true);
    const restored = await service.plan(f.user,'core');
    assert.equal(restored.providers.corePreload,'tavern');
    assert.equal(restored.configuredProviders,undefined);
    assert.ok(restored.core.includes('/scripts/dep.js?v=2'));
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
});
test('explicit saves persist requested providers even while ineffective and preserve upload policy', async t => {
    const f = await fixture(t);
    const service = await api.createService(f.root); t.after(() => service.dispose());
    const configFile = path.join(f.user.directories.root,'tavern-sprint.json');
    const uploadCompression={mode:'gzip',preset:'fast'};
    await fs.writeFile(configFile,JSON.stringify({providers:{},uploadCompression}));
    await api.removePatch(f.root);
    const saved = await service.saveConfig(f.user,{providers:{corePreload:'tavern'}});
    assert.equal(saved.providers.corePreload,'native');
    assert.equal(saved.configuredProviders.corePreload,'tavern');
    assert.equal(saved.uploadCompression.policy.mode,'gzip');
    const persisted = JSON.parse(await fs.readFile(configFile,'utf8'));
    assert.equal(persisted.providers.corePreload,'tavern');
    assert.deepEqual(persisted.uploadCompression,uploadCompression);
});
test('a confirmed host mismatch switches only the chosen optimization back once and fences stale saves',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    const loader='public/scripts/extensions.js';
    const loaderSource=await fs.readFile(path.join(f.root,loader),'utf8');
    const original={providers:{corePreload:'tavern',extensionPreload:'tavern',characterCatalog:'baibaoku',quickReplyRead:'native'},uploadCompression:{mode:'gzip',preset:'fast'}};
    await fs.writeFile(configFile,JSON.stringify(original));
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    assert.equal((await service.getConfig(f.user)).providers.extensionPreload,'tavern');
    await f.put(loader,'export async function startExtensions() {}');
    let writes=0;
    const rename=fs.rename;
    t.mock.method(fs,'rename',async(from,to)=>{
        if (to===configFile) writes++;
        return rename(from,to);
    });
    await assert.rejects(service.getConfig(f.user,'stale-account-scope'),{status:409,code:'CONFIG_SCOPE_CHANGED'});
    await assert.rejects(service.plan(f.user,'core','stale-account-scope'),{status:409,code:'CONFIG_SCOPE_CHANGED'});
    assert.equal(writes,0);
    const [plan,config]=await Promise.all([service.plan(f.user),service.getConfig(f.user)]);
    assert.equal(writes,1);
    assert.equal(config.capabilities.extensionPreload.confirmedIncompatible,true);
    assert.equal(plan.providers.extensionPreload,'native');
    assert.equal(plan.providerFallbacks.extensionPreload,config.capabilities.extensionPreload.reason);
    assert.deepEqual(JSON.parse(await fs.readFile(configFile,'utf8')),{...original,
        providers:{...original.providers,extensionPreload:'native'},providerFallbacks:plan.providerFallbacks});
    const next={...original.providers,heavyTaskBudget:'tavern'};
    const stale=await service.saveConfig(f.user,{providers:next,expectedScope:config.consent.scope,reenableProviders:['extensionPreload']});
    assert.equal((stale.configuredProviders??stale.providers).extensionPreload,'native');
    assert.equal((stale.configuredProviders??stale.providers).heavyTaskBudget,'tavern');
    assert.equal(stale.providers.characterCatalog,'baibaoku');
    assert.deepEqual(stale.providerFallbacks,plan.providerFallbacks);
    const saved=await fs.readFile(configFile,'utf8');
    await assert.rejects(service.saveConfig(f.user,{providers:{},expectedScope:'stale-account-scope'}),{status:409,code:'CONFIG_SCOPE_CHANGED'});
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
    const preview=await service.onboarding.preview(f.user,true);
    const staleOnboarding={scope:preview.scope,expectedProviders:{...preview.providers,extensionPreload:'tavern'},changes:{mvuPreload:'tavern'}};
    await assert.rejects(service.onboarding.apply(f.user,staleOnboarding),{code:'ONBOARDING_PROVIDERS_CHANGED'});
    const onboarded=await service.onboarding.apply(f.user,{...staleOnboarding,expectedProviders:preview.providers});
    assert.equal(onboarded.providers.extensionPreload,'native');
    assert.equal(onboarded.providers.mvuPreload,'tavern');
    const uploadPolicy={mode:'native',preset:'balanced',levels:{gzip:6,br:4,zstd:3},takeOverChat:false};
    await service.saveUpload(f.user,uploadPolicy);
    const afterUpload=JSON.parse(await fs.readFile(configFile,'utf8'));
    assert.deepEqual(afterUpload.providerFallbacks,plan.providerFallbacks);
    assert.equal(afterUpload.providers.extensionPreload,'native');
    assert.deepEqual(afterUpload.uploadCompression,uploadPolicy);
    await fs.rm(path.join(f.root,loader));
    const unverified=await service.saveConfig(f.user,{providers:next});
    assert.equal(unverified.capabilities.extensionPreload.confirmedIncompatible,undefined);
    assert.equal((unverified.configuredProviders??unverified.providers).extensionPreload,'native');
    await f.put(loader,loaderSource);
    assert.equal((await service.getConfig(f.user)).providers.extensionPreload,'native');
    const oldPage=await service.saveConfig(f.user,{providers:next});
    assert.equal((oldPage.configuredProviders??oldPage.providers).extensionPreload,'native');
    assert.deepEqual(oldPage.providerFallbacks,plan.providerFallbacks);
    const enabled=await service.saveConfig(f.user,{providers:next,reenableProviders:['extensionPreload']});
    assert.equal(enabled.providers.extensionPreload,'tavern');
    assert.equal(enabled.providerFallbacks,undefined);
});
test('a failed automatic provider write leaves healthy settings usable and never reports a saved fallback',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    const saved='{ "providers": { "extensionPreload":"tavern", "corePreload":"tavern" } }\n';
    await fs.writeFile(configFile,saved);
    await f.put('public/scripts/extensions.js','export async function startExtensions() {}');
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const rename=fs.rename, warnings=[];
    t.mock.method(console,'warn',(...args)=>warnings.push(args.join(' ')));
    t.mock.method(fs,'rename',async(from,to)=>{
        if (to===configFile) throw Object.assign(new Error(`read-only: ${configFile}`),{code:'EROFS'});
        return rename(from,to);
    });
    const state=await service.plan(f.user,'core');
    assert.equal(state.providers.extensionPreload,'native');
    assert.equal(state.configuredProviders.extensionPreload,'tavern');
    assert.equal(state.providerFallbacks,undefined);
    assert.equal(state.capabilities.extensionPreload.confirmedIncompatible,true);
    assert.ok(state.core.includes('/scripts/dep.js?v=2'));
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
    assert.ok(warnings.length);
    assert.ok(warnings.every(message=>!message.includes(configFile)));
    await assert.rejects(service.saveConfig(f.user,{providers:{extensionPreload:'tavern'}}),{code:'EROFS'});
});
for (const source of ['whitespace','linked file','linked ancestor']) {
    test(`a ${source} extension loader is not evidence for a permanent fallback`,async t=>{
        const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
        const loader=path.join(f.root,'public/scripts/extensions.js');
        const saved='{ "providers": { "extensionPreload":"tavern" } }\n';
        await fs.writeFile(configFile,saved);
        const service=await api.createService(f.root);t.after(()=>service.dispose());
        if (source==='whitespace') await fs.writeFile(loader,' \n');
        if (source==='linked file') {
            await f.put('alt-loader.js','export async function startExtensions() {}');
            await fs.rm(loader);await fs.symlink(path.join(f.root,'alt-loader.js'),loader);
        }
        if (source==='linked ancestor') {
            const directory=path.dirname(loader),alternate=path.join(f.root,'alternate-scripts');
            await fs.rename(directory,alternate);
            await f.put('alternate-scripts/extensions.js','export async function startExtensions() {}');
            await fs.symlink(alternate,directory,'dir');
        }
        const config=await service.getConfig(f.user);
        assert.equal(config.providers.extensionPreload,'native');
        assert.equal(config.capabilities.extensionPreload.confirmedIncompatible,undefined);
        assert.equal(config.configuredProviders.extensionPreload,'tavern');
        assert.equal(await fs.readFile(configFile,'utf8'),saved);
    });
}
test('an empty core script does not certify a missing native HTML entry point',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    const saved='{"providers":{"corePreload":"tavern"}}';
    await fs.writeFile(configFile,saved);
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const html=await fs.readFile(path.join(f.root,'public/index.html'),'utf8');
    await f.put('public/index.html',html.replace('src="script.js"','src="other.js"'));
    await f.put('public/script.js',' \n');
    const config=await service.getConfig(f.user);
    assert.equal(config.providers.corePreload,'native');
    assert.equal(config.capabilities.corePreload.confirmedIncompatible,undefined);
    assert.equal(config.configuredProviders.corePreload,'tavern');
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
});
test('an unconfirmed paired candidate cannot write a known provider mismatch',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    const saved='{ "providers": { "extensionPreload":"tavern" } }\n';
    await fs.writeFile(configFile,saved);
    await f.put('public/scripts/extensions.js','export async function startExtensions() {}');
    const key=Symbol.for('TavernSprint.pairedBoot'), previous=globalThis[key];
    const boot={ready:false};globalThis[key]=boot;
    t.after(()=>{ if (previous===undefined) delete globalThis[key]; else globalThis[key]=previous; });
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const candidate=await service.plan(f.user);
    assert.equal(candidate.capabilities.extensionPreload.confirmedIncompatible,true);
    assert.equal(candidate.providers.extensionPreload,'native');
    assert.equal(candidate.configuredProviders.extensionPreload,'tavern');
    await assert.rejects(service.saveConfig(f.user,{providers:{extensionPreload:'native'}}),{status:503});
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
    boot.ready=true;
    assert.ok((await service.getConfig(f.user)).providerFallbacks.extensionPreload);
});
test('a prepared character worker requiring restart leaves its opt-in unchanged',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    await f.put('package.json','{"type":"module","version":"1.19.1"}');
    const native=await fs.readFile(new URL('./fixtures/character-worker-consumer.js',import.meta.url),'utf8');
    await f.put('src/endpoints/characters.js',native);
    await import(pathToFileURL(path.join(f.root,'src/endpoints/characters.js')));
    const saved='{ "providers": { "characterWorker":"tavern" } }\n';
    await fs.writeFile(configFile,saved);
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const config=await service.getConfig(f.user);
    assert.equal(config.capabilities.characterWorker.requiresRestart,true);
    assert.equal(config.capabilities.characterWorker.confirmedIncompatible,undefined);
    assert.equal(config.providers.characterWorker,'native');
    assert.equal(config.configuredProviders.characterWorker,'tavern');
    assert.equal(await fs.readFile(configFile,'utf8'),saved);
});
test('a loaded character reader with a mismatched native consumer confirms character streaming is incompatible',async t=>{
    const f=await fixture(t), configFile=path.join(f.user.directories.root,'tavern-sprint.json');
    const {CHARACTER_EXPORT}=await import('../server/startup-patch.js');
    await f.put('package.json','{"type":"module","version":"1.19.1"}');
    await f.put('src/endpoints/characters.js',`const processCharacter=()=>null;const useShallowCharacters=true;${CHARACTER_EXPORT}`);
    await f.put('public/script.js','export async function getCharacters() { /* incompatible native consumer */ }');
    await fs.writeFile(configFile,'{"providers":{"characterStreaming":"tavern"}}');
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const result=await service.getConfig(f.user);
    assert.equal(result.capabilities.characterStreaming.confirmedIncompatible,true);
    assert.equal(result.providers.characterStreaming,'native');
    assert.equal(result.providerFallbacks.characterStreaming,result.capabilities.characterStreaming.reason);
    assert.equal(JSON.parse(await fs.readFile(configFile,'utf8')).providers.characterStreaming,'native');
});
test('malformed module escapes are ignored without failing the plan', async t => {
    const f = await fixture(t);
    await f.put('public/script.js','import "./scripts/%zz.js";');
    const service = await api.createService(f.root);
    assert.deepEqual((await service.plan(f.user)).core, ['/script.js']);
});
test('quick reply adapter is fresh, ordered, user-scoped and reversibly patches only its consumer', async t => {
    const f = await fixture(t);
    await f.put('public/scripts/extensions/quick-reply/index.js', "const loadSets = async () => {\n    const response = await fetch('/api/settings/get', {\n        method: 'POST',\n        headers: getRequestHeaders(),\n        body: JSON.stringify({}),\n    });\n\n    if (response.ok) {\n        const setList = (await response.json()).quickReplyPresets ?? [];\n    }\n};\n");
    const original = await fs.readFile(path.join(f.root,'public/scripts/extensions/quick-reply/index.js'),'utf8');
    await f.put('src/endpoints/settings.js', "function readAndParseFromDirectory(directoryPath, fileExtension = '.json') { const files = fs.readdirSync(directoryPath).filter(x => path.parse(x).ext == fileExtension).sort(); const parsedFiles = []; files.forEach(item => { try { const file = fs.readFileSync(path.join(directoryPath, item), 'utf-8'); parsedFiles.push(fileExtension == '.json' ? JSON.parse(file) : file); } catch {} }); return parsedFiles; }\nconst quickReplyPresets = readAndParseFromDirectory(request.user.directories.quickreplies);");
    f.user.directories.quickreplies = path.join(f.root,'users/a/QuickReplies');
    await f.put('users/a/QuickReplies/b.json','{"name":"B"}');
    await f.put('users/a/QuickReplies/a.json','{"name":"A"}');
    await f.put('users/a/QuickReplies/c.json','bad json');
    await f.put('users/a/QuickReplies/z.txt','{"name":"Z"}');
    const service = await api.createService(f.root);
    assert.equal(typeof service.quickReplies, 'function');
    assert.equal((await service.status()).capabilities.quickReplyRead.supported,true);
    assert.deepEqual(await service.quickReplies(f.user), {quickReplyPresets:[{name:'A'},{name:'B'}]});
    await f.put('users/a/QuickReplies/a.json','{"name":"edited"}');
    assert.equal((await service.quickReplies(f.user)).quickReplyPresets[0].name,'edited');
    const patched = await fs.readFile(path.join(f.root,'public/scripts/extensions/quick-reply/index.js'),'utf8');
    assert.ok(patched.includes('/api/plugins/tavern-sprint/quick-replies'));
    // Upgrade the exact earlier installed patch, then execute the resulting consumer.
    await f.put('public/scripts/extensions/quick-reply/index.js', original.replace("'/api/settings/get'", "'/api/plugins/tavern-sprint/quick-replies' /* TavernSprint quickReplyRead */"));
    await api.createService(f.root);
    const upgraded = await fs.readFile(path.join(f.root,'public/scripts/extensions/quick-reply/index.js'),'utf8');
    const calls = [];
    await new Function('fetch','getRequestHeaders', `${upgraded}\nreturn loadSets();`)(async url => {
        calls.push(url); return new Response(JSON.stringify({quickReplyPresets:[]}),{status:calls.length === 1 ? 404 : 200});
    }, () => ({}));
    assert.deepEqual(calls,['/api/plugins/tavern-sprint/quick-replies','/api/settings/get']);
    await api.removePatch(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'public/scripts/extensions/quick-reply/index.js'),'utf8'),original);
});
test('config rejects missing provider body instead of reporting a successful save', async t => {
    const f = await fixture(t); const service = await api.createService(f.root);
    await assert.rejects(service.saveConfig(f.user,null), /providers/);
    await assert.rejects(service.saveConfig(f.user,{}), /providers/);
});
test('version-changing auto-update extensions are omitted until the version matches', async t => {
    const f = await fixture(t);
    await f.put('users/a/extensions/updated/manifest.json','{"js":"index.js","auto_update":true}');
    await f.put('users/a/extensions/updated/index.js','export {};');
    const service = await api.createService(f.root);
    assert.deepEqual((await service.plan(f.user)).extensions, []);
    await f.put('users/a/settings.json','{"currentVersion":"1.19.1"}');
    assert.ok((await service.plan(f.user)).extensions.includes('/scripts/extensions/third-party/updated/index.js'));
    await f.put('package.json','{"version":"1.20.0"}');
    assert.equal((await service.status()).capabilities.corePreload.supported,true);
    assert.deepEqual((await service.plan(f.user)).extensions, []);
});
test('patched QR consumer falls back only on missing or unavailable plugin while preserving request semantics', async () => {
    const {QR_PATCHED} = await import('../server/quick-replies.js');
    const run = new Function('fetch','getRequestHeaders', `${QR_PATCHED}\nreturn setList;\n}\nreturn response.status;\n}; return loadSets();`);
    for (const status of [200,404,503,401,403,500]) {
        const calls = [];
        const result = await run(async (url,init) => {
            calls.push({url,init});
            return calls.length === 1 ? new Response(JSON.stringify({quickReplyPresets:[{name:'light'}]}),{status}) : new Response(JSON.stringify({quickReplyPresets:[{name:'native'}]}),{status:200});
        }, () => ({'X-CSRF-Token':'unchanged'}));
        const fallback = status === 404 || status === 503;
        assert.equal(calls.length, fallback ? 2 : 1, `status ${status}`);
        if (fallback) {
            assert.equal(calls[1].url,'/api/settings/get');
            assert.deepEqual(calls[1].init,{method:'POST',headers:{'X-CSRF-Token':'unchanged'},body:'{}'});
            assert.deepEqual(result,[{name:'native'}]);
        } else assert.deepEqual(result,status === 200 ? [{name:'light'}] : status);
    }
    await assert.rejects(run(async () => { throw new Error('network failed'); }, () => ({})),/network failed/);
});
test('unwritable QR consumer disables only that feature and reports the installation failure', async t => {
    const f = await fixture(t);
    const {QR_ORIGINAL} = await import('../server/quick-replies.js');
    await f.put('public/scripts/extensions/quick-reply/index.js', `${QR_ORIGINAL}\n}\n};`);
    await f.put('src/endpoints/settings.js', "function readAndParseFromDirectory(directoryPath, fileExtension = '.json') { const files = fs.readdirSync(directoryPath).filter(x => path.parse(x).ext == fileExtension).sort(); const parsedFiles = []; files.forEach(item => { try { const file = fs.readFileSync(path.join(directoryPath, item), 'utf-8'); parsedFiles.push(fileExtension == '.json' ? JSON.parse(file) : file); } catch {} }); return parsedFiles; }\nconst quickReplyPresets = readAndParseFromDirectory(request.user.directories.quickreplies);");
    const directory = path.join(f.root,'public/scripts/extensions/quick-reply');
    await fs.chmod(directory,0o555);
    try {
        const service = await api.createService(f.root);
        const status = await service.status();
        assert.equal(status.capabilities.quickReplyRead.supported,false);
        assert.match(status.capabilities.quickReplyRead.reason,/EACCES|EPERM/);
        assert.equal(status.capabilities.corePreload.supported,true);
        assert.equal((await service.getConfig(f.user)).providers.quickReplyRead,'native');
        const record = JSON.parse(await fs.readFile(path.join(f.root,'.tavern-sprint-quick-reply-patch.json'),'utf8'));
        assert.equal(record.status,'failed');
        assert.equal(await fs.readFile(path.join(directory,'index.js'),'utf8'),`${QR_ORIGINAL}\n}\n};`);
    } finally { await fs.chmod(directory,0o755); }
});
test('config and plan include the capabilities and version metadata needed by a single UI request', async t => {
    const f = await fixture(t); const service = await api.createService(f.root);
    const config = await service.getConfig(f.user);
    assert.equal(config.baseline,'1.19.1');
    const metadata = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(config.version,metadata.version);
    assert.equal(config.capabilities.corePreload.supported,true);
    const plan = await service.plan(f.user);
    assert.equal(plan.baseline,config.baseline);
    assert.equal(plan.version,config.version);
    assert.deepEqual(plan.capabilities,config.capabilities);
});
test('world names route is private, opt-in and redirects native POST without reading full settings',async t=>{
    const f=await fixture(t);
    await f.put('public/scripts/world-info.js', `export async function updateWorldInfoList() {\n    const result = await fetch('/api/settings/get', {\n        method: 'POST',\n        headers: getRequestHeaders(),\n        body: JSON.stringify({}),\n    });\n    if(result.ok){const data=await result.json();world_names = data.world_names?.length ? data.world_names : [];}\n}`);
    await f.put('src/endpoints/settings.js', `const worldFiles = fs.readdirSync(request.user.directories.worlds).filter(file => path.extname(file).toLowerCase() === '.json').sort((a, b) => a.localeCompare(b));const world_names = worldFiles.map(item => path.parse(item).name);`);
    f.user.directories.worlds=path.join(f.user.directories.root,'worlds');await fs.mkdir(f.user.directories.worlds);await fs.writeFile(path.join(f.user.directories.worlds,'Alpha.JSON'),'ignored body');
    const handlers=new Map();let middleware;const router={use(fn){middleware??=fn;},get(url,fn){handlers.set('GET '+url,fn);},post(url,fn){handlers.set('POST '+url,fn);}};
    const cwd=process.cwd();try{process.chdir(f.root);await api.init(router);}finally{process.chdir(cwd);}
    t.after(()=>api.exit());
    const response=()=>({headers:{},set(key,value){this.headers[key]=value;return this;},status(code){this.code=code;return this;},json(body){this.body=body;return this;},redirect(code,url){this.code=code;this.url=url;return this;},sendStatus(code){this.code=code;return this;}});
    assert.equal(typeof handlers.get('POST /world-names'),'function');
    assert.equal(typeof handlers.get('GET /health'),'function');
    const health=response();await handlers.get('GET /health')({user:f.user},health);
    const pkg=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8'));
    assert.deepEqual(health.body,{id:'tavern-sprint',version:pkg.version,ready:true});
    let res=response();middleware({user:f.user},res,()=>{});assert.equal(res.headers['Cache-Control'],'private, no-store');
    await handlers.get('POST /world-names')({user:f.user,body:{}},res);assert.equal(res.code,307);assert.equal(res.url,'/api/settings/get');
    await handlers.get('POST /config')({user:f.user,body:{providers:{worldNames:'tavern'}}},response());
    res=response();await handlers.get('POST /world-names')({user:f.user,body:{}},res);assert.deepEqual(res.body,{world_names:['Alpha']});
});
test('warm config queries do not reread source bodies but still read current per-user settings',async t=>{
 const f=await fixture(t),service=await api.createService(f.root);await service.getConfig(f.user);
 const read=fs.readFile;let sourceReads=0;
 t.mock.method(fs,'readFile',async(file,...args)=>{if(String(file).startsWith(path.join(f.root,'public'))||String(file).startsWith(path.join(f.root,'src')))sourceReads++;return read(file,...args);});
 await Promise.all([service.status(),service.getConfig(f.user),service.getConfig(f.user)]);assert.equal(sourceReads,0);
 await fs.writeFile(path.join(f.user.directories.root,'tavern-sprint.json'),JSON.stringify({providers:{corePreload:'native'}}));
 assert.equal((await service.getConfig(f.user)).providers.corePreload,'native');assert.equal(sourceReads,0);
});

async function catalogFixture(t) {
 const f=await fixture(t);
 await f.put('src/endpoints/characters.js', `function getCacheKey(x) {return x;}
 async function writeCharacterData() {}
 const calculateChatSize = () => 0;
 const toShallow = value => value;
 const processCharacter = async (item,directories,{shallow}) => {
 const imgFile = path.join(directories.characters, item);
 const character = {name:'Synthetic'};
 return shallow ? toShallow(character) : character;
 };
 function getCharaCardV2() {return {};}
 async function importFromYaml() {}`);
 await f.put('src/character-card-parser.js','export const parse = () => null;');
 await f.put('src/util.js','export function deepMerge() {}\nexport function clientRelativePath() {}');
 await f.put('src/endpoints/worldinfo.js','export function readWorldInfoFile() {}');
 for(const name of ['lodash','png-chunks-extract','png-chunk-text'])await f.put(`node_modules/${name}/package.json`,'{"version":"1"}');
 f.user.directories.characters=path.join(f.user.directories.root,'characters');await fs.mkdir(f.user.directories.characters);
 return f;
}
test('new user catalogs retain the projection revision loaded by the service after source edits',async t=>{
 const f=await catalogFixture(t),service=await api.createService(f.root);t.after(()=>service.dispose());
 const first=await service.catalog(f.user);
 const sourceFile=path.join(f.root,'src/endpoints/characters.js');
 await fs.writeFile(sourceFile,(await fs.readFile(sourceFile,'utf8')).replace("name:'Synthetic'","name:'Changed projection'"));
 const secondRoot=path.join(f.root,'users/b');await fs.mkdir(secondRoot);
 const second=await service.catalog({directories:{...f.user.directories,root:secondRoot}});
 assert.equal(second.adapterRevision,first.adapterRevision);
});
test('concurrent first catalog requests share one instance and watcher, and failed initialization can retry',async t=>{
 const f=await catalogFixture(t),service=await api.createService(f.root);t.after(()=>service.dispose());
 const read=fs.readFile,realpath=fs.realpath;let revisions=0,fail=true;
 t.mock.method(fs,'readFile',async(file,...args)=>{if(String(file)===path.join(f.root,'src/endpoints/characters.js'))revisions++;return read(file,...args);});
 t.mock.method(fs,'realpath',async(file,...args)=>{if(file===f.user.directories.root && fail)throw Object.assign(Error('transient metadata read'),{code:'EIO'});return realpath(file,...args);});
 await assert.rejects(service.catalog(f.user),error=>error.code==='EIO');fail=false;
 const catalogs=await Promise.all(Array.from({length:12},()=>service.catalog(f.user)));
 assert.equal(revisions,0);assert.ok(catalogs.every(value=>value===catalogs[0]));
 await catalogs[0].status();assert.ok(catalogs[0].watcher);await service.dispose();assert.equal(catalogs[0].disposed,true);
 await assert.rejects(service.catalog(f.user),error=>error.status===503);
});
test('service exit fences a catalog initialization already waiting on metadata',async t=>{
 const f=await catalogFixture(t),service=await api.createService(f.root),realpath=fs.realpath;let release,started;
 const gate=new Promise(resolve=>{release=resolve;}),seen=new Promise(resolve=>{started=resolve;});
 t.mock.method(fs,'realpath',async(file,...args)=>{if(file===f.user.directories.root){started();await gate;}return realpath(file,...args);});
 const pending=service.catalog(f.user);pending.catch(()=>{});await seen;const exiting=service.dispose();release();
 await assert.rejects(pending,error=>error.status===503);await exiting;
});

test('external character owner survives missing TavernSprint shallow capability while unknown owners remain invalid', async t => {
    const f = await fixture(t);
    const service = await api.createService(f.root);
    assert.equal((await service.status()).capabilities.characterCatalog.supported, false);
    await service.saveConfig(f.user, { providers: { characterCatalog: 'baibaoku' } });
    assert.equal((await service.getConfig(f.user)).providers.characterCatalog, 'baibaoku');
    assert.equal((await service.plan(f.user)).providers.characterCatalog, 'baibaoku');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.user.directories.root, 'tavern-sprint.json'), 'utf8')).providers.characterCatalog, 'baibaoku');
    await assert.rejects(service.saveConfig(f.user, { providers: { characterCatalog: 'unknown-reader' } }), /provider/i);
    await service.saveConfig(f.user, { providers: { characterCatalog: 'tavern' } });
    assert.equal((await service.getConfig(f.user)).providers.characterCatalog, 'native');
});

test('native PNG optimization follows the authenticated user character provider and service lifetime', async t => {
    const f = await fixture(t);
    const { CHARACTERS_PATCHED, CHARACTER_EXPORT } = await import('../server/startup-patch.js');
    await f.put('public/script.js', `${CHARACTERS_PATCHED}\n        const getData = tavernSprintResult ? tavernSprintResult.data : await response.json();\n        for (let i = 0; i < getData.length; i++) {}\n}`);
    const consumers = await fs.readFile(new URL('./fixtures/character-png-consumers.js', import.meta.url), 'utf8');
    await f.put('src/endpoints/characters.js', `const processCharacter = async () => ({}); const useShallowCharacters = true;${CHARACTER_EXPORT}\n${consumers}`);
    // This integration checks opt-in routing, not native encode/extract. Preserve
    // the actual parser contract without loading its unused third-party imports.
    const parser = await fs.readFile(new URL('./fixtures/character-png-parser.js', import.meta.url), 'utf8');
    await f.put('src/character-card-parser.js', parser.replace(/^import (?:encode|extract|PNGtext) .*;\n/gm, ''));
    f.user.directories.characters = path.join(f.user.directories.root, 'characters');
    const file = path.join(f.user.directories.characters, 'invalid.png');
    await f.put('users/a/characters/invalid.png', 'not a png');
    const service = await api.createService(f.root); t.after(() => service.dispose());
    service.pngRegistry.attach();
    assert.equal((await service.getConfig(f.user)).characterPng.supported, true);
    assert.equal(await service.pngRegistry.read(file), undefined);
    const enabled = await service.saveConfig(f.user, { providers: { characterStreaming: 'tavern' } });
    assert.equal(enabled.providers.characterStreaming, 'tavern');
    await assert.rejects(service.pngRegistry.read(file), /png file header/i);
    await service.saveConfig(f.user, { providers: { characterCatalog: 'baibaoku' } });
    assert.equal(await service.pngRegistry.read(file), undefined);
    await service.saveConfig(f.user, { providers: { characterStreaming: 'tavern' } });
    await service.dispose();
    assert.equal(globalThis[Symbol.for('tavern-sprint.character-png-reader')], undefined);
    assert.equal(await service.pngRegistry.read(file), undefined);
});

test('startup experiments default off and incompatible host adapters remain inactive', async t => {
    const f = await fixture(t);
    const service = await api.createService(f.root);
    t.after(() => service.dispose());
    const config = await service.getConfig(f.user);
    for (const name of ['helperHtml', 'helperEvents', 'chatRenderBatch', 'markdownSpanScan', 'chatDepth', 'startupReadAhead', 'backgroundGalleryLazy', 'characterWorker', 'heavyTaskBudget', 'extensionInitTasks']) {
        assert.equal(config.providers[name], 'native', name);
        assert.equal(typeof config.capabilities[name]?.supported, 'boolean', name);
    }
    const enabled = await service.saveConfig(f.user, { providers: { helperHtml:'tavern', helperEvents:'tavern', chatRenderBatch:'tavern', markdownSpanScan:'tavern', chatDepth:'tavern', startupReadAhead:'tavern', backgroundGalleryLazy:'tavern', characterWorker:'tavern' } });
    for (const name of ['helperHtml', 'helperEvents', 'chatRenderBatch', 'markdownSpanScan', 'chatDepth', 'startupReadAhead', 'backgroundGalleryLazy', 'characterWorker']) {
        assert.equal(enabled.providers[name], 'native', name);
        assert.ok(enabled.reasons[name], name);
    }
});

test('helper detection is opt-in across config reads, saves and plans, with independent selections and disabled extensions', {
    skip:!process.env.TAVERN_HELPER_TEST_ROOT||!process.env.SILLYTAVERN_TEST_ROOT,
}, async t => {
    const f=await fixture(t);
    const { gunzipSync }=await import('node:zlib');
    const routing=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz',import.meta.url))));
    for(const [name,source]of Object.entries(routing))await f.put(name,source);
    await fs.symlink(path.join(process.env.SILLYTAVERN_TEST_ROOT,'node_modules'),path.join(f.root,'node_modules'));
    for(const name of ['manifest.json','dist/index.js'])await f.put(`public/scripts/extensions/third-party/helper/${name}`,await fs.readFile(path.join(process.env.TAVERN_HELPER_TEST_ROOT,name)));
    globalThis.__tavernSprintHelperResourceHook={version:1,root:f.root};
    globalThis.__tavernSprintHelperPrivateHook={version:1};
    t.after(()=>{delete globalThis.__tavernSprintHelperResourceHook;delete globalThis.__tavernSprintHelperPrivateHook;});
    const service=await api.createService(f.root);t.after(()=>service.dispose());
    const scans=[],reads=[],readdir=fs.readdir,readFile=fs.readFile;
    t.mock.method(fs,'readdir',async function(file,...args){scans.push(String(file));return readdir.call(this,file,...args);});
    t.mock.method(fs,'readFile',async function(file,...args){reads.push(String(file));return readFile.call(this,file,...args);});
    for(const result of [await service.getConfig(f.user),await service.saveConfig(f.user,{providers:{corePreload:'native',extensionPreload:'native'}}),await service.plan(f.user)]){
        assert.equal(result.providers.helperEvents,'native');assert.equal(result.capabilities.helperEvents.supported,null);assert.equal(result.capabilities.helperEvents.checked,false);
    }
    assert.equal(scans.length,0);
    assert.equal(reads.filter(file=>file.endsWith('/manifest.json')||file.endsWith('/helper/dist/index.js')||file.endsWith('/settings.json')).length,0);
    const enabled=await service.saveConfig(f.user,{providers:{helperEvents:'tavern',helperHtml:'tavern'}});
    assert.equal(enabled.providers.helperEvents,'tavern');assert.equal(enabled.providers.helperHtml,'tavern');
    assert.equal(scans.filter(file=>file.endsWith('/third-party')).length,1);
    reads.length=0;scans.length=0;
    await service.getConfig(f.user);
    assert.equal(reads.filter(file=>file.endsWith('/manifest.json')||file.endsWith('/helper/dist/index.js')).length,0);
    await service.saveConfig(f.user,{providers:{helperHtml:'tavern'}});
    const independent=await service.getConfig(f.user);
    assert.equal(independent.capabilities.helperEvents.checked,false);assert.equal(independent.capabilities.helperHtml.supported,true);
    await service.saveConfig(f.user,{providers:{}});scans.length=0;
    await service.getConfig(f.user);assert.equal(scans.length,0);
    assert.equal((await service.saveConfig(f.user,{providers:{helperEvents:'tavern'}})).providers.helperEvents,'tavern');
    await f.put('users/a/settings.json','{"extension_settings":{"disabledExtensions":["third-party/helper"]}}');
    const disabled=await service.getConfig(f.user);assert.equal(disabled.providers.helperEvents,'native');assert.equal(disabled.capabilities.helperEvents.supported,false);
    assert.ok(disabled.reasons.helperEvents);
    await f.put('users/a/settings.json','{}');
    assert.equal((await service.saveConfig(f.user,{providers:{helperEvents:'tavern'}})).providers.helperEvents,'tavern');
});
