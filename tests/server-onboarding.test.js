import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { CHARACTERS_ORIGINAL, SETTINGS_ORIGINAL } from '../server/startup-patch.js';
import { SETTINGS_CONTRACT } from '../server/settings-source.js';
import { init, exit } from '../server/index.js';
import { consentFixture } from './helpers-consent.js';

const staticSources = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/static-routing-native.json.gz', import.meta.url))));
const configFile = 'users/a/tavern-sprint.json';

async function fixture(t, {deployed = true, active = true, characters = null, prepare} = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-onboarding-'));
    t.after(async () => { await exit(); await fs.rm(root, {recursive:true, force:true}); });
    async function put(name, value) {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), {recursive:true});
        await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const user = name => ({directories:{root:path.join(root,'users',name),extensions:path.join(root,'users',name,'extensions')}});
    const a = user('a'), b = user('b'), c = user('c');
    for (const account of [a, b, c]) await fs.mkdir(account.directories.extensions, {recursive:true});
    await put('package.json', {version:'1.19.1',type:'module'});
    await put('public/index.html', '<head></head><script type="module" src="script.js"></script>');
    await put('public/script.js', characters ? `${CHARACTERS_ORIGINAL}
    if (response.ok) {
        const getData = await response.json();
        for (let i = 0; i < getData.length; i++) { getData[i].seen = true; }
        return getData;
    }
}` : 'export {};');
    if (characters) {
        const source = 'src/endpoints/characters.js';
        await put(source,`
const useShallowCharacters = false;
const processCharacter = async (item, directories, { shallow }) => {
    return {name:item,shallow};
};
export function readCharacters(request) {
    const pngFiles = [];
    const processingPromises = pngFiles.map(file => processCharacter(file, request.user.directories, { shallow: useShallowCharacters }));
    return async () => {
        const data = (await Promise.all(processingPromises)).filter(c => c.name);
        return data;
    };
}
`);
        if (characters === 'restart') await import(pathToFileURL(path.join(root,source)).href);
    }
    await put('public/scripts/extensions.js', 'const url = `/scripts/extensions/${name}/${manifest.js}`; extension_settings.disabledExtensions.includes(name);');
    for (const [name, source] of Object.entries(staticSources)) await put(name, source);
    await put('src/endpoints/extensions.js', 'export function extensionsEnabledFeatureGuard(_, res, next) { next(); }');
    if (deployed) await consentFixture(root, [a.directories.root,b.directories.root]);
    if (deployed && !active) {
        const receipt = '.tavern-sprint-consent.json';
        await put(receipt, {...JSON.parse(await read(receipt)),prepared:false});
    }

    const handlers = [];
    const register = (method, url, handle) => handlers.push({method, url, handle});
    const router = {use:handle=>register(null,null,handle),get:(url,handle)=>register('GET',url,handle),post:(url,handle)=>register('POST',url,handle)};
    async function activate() {
        handlers.length = 0;
        const cwd = process.cwd();
        try { process.chdir(root); await init(router); } finally { process.chdir(cwd); }
    }
    async function request(method, route, account = a, body) {
        const {pathname,searchParams} = new URL(route, 'http://localhost');
        const req = {user:account,body,query:Object.fromEntries(searchParams)};
        const res = {code:404,headers:{},once(){},set(key,value){this.headers[key]=value;return this;},
            status(code){this.code=code;return this;},sendStatus(code){this.code=code;return this;},
            json(value){this.body=value;return this;},sendFile(file){this.file=file;return this;}};
        async function dispatch(i) {
            const match = handlers[i];
            if (!match) return;
            if (!match.method) {
                let next;
                await match.handle(req,res,()=>{next=dispatch(i+1);});
                await next;
            } else if (match.method === method && match.url === pathname) {
                res.code=200;
                await match.handle(req,res);
            } else await dispatch(i+1);
        }
        await dispatch(0);
        return res;
    }
    function read(name) { return fs.readFile(path.join(root,name),'utf8'); }
    await prepare?.(put);
    await activate();
    return {root,a,b,c,put,read,activate,request};
}

test('authenticated plugin asset URLs expose every onboarding module before service activation', async t => {
    const f = await fixture(t,{deployed:false});
    for (const name of ['onboarding.js','onboarding-choices.js','onboarding-ui.js']) {
        const route = `/assets/frontend/${name}`;
        assert.equal((await f.request('GET',route,null)).code,401);
        const result = await f.request('GET',route);
        assert.equal(result.code,200);
        assert.equal(path.basename(result.file),name);
        assert.match(await fs.readFile(result.file,'utf8'),/export /);
    }
});

test('onboarding requires authenticated directory context and current personal consent', async t => {
    const f = await fixture(t);
    for (const [method, route] of [['GET','/onboarding'],['POST','/onboarding/claim'],['POST','/onboarding/apply']]) {
        assert.equal((await f.request(method,route,null)).code,401);
        const denied = await f.request(method,route,f.c);
        assert.equal(denied.code,403);
        assert.equal(denied.body.code,'CONSENT_REQUIRED');
    }
    assert.deepEqual(await fs.readdir(f.c.directories.root),['extensions']);
});

for (const state of [{deployed:false,code:403,error:'DEPLOYMENT_CONSENT_REQUIRED'},{active:false,code:503,error:'DEPLOYMENT_RESTART_REQUIRED'}]) {
    test(`onboarding cannot run without ${state.deployed === false ? 'deployment consent' : 'an active service'}`, async t => {
        const f = await fixture(t,state);
        const result = await f.request('GET','/onboarding');
        assert.equal(result.code,state.code);
        assert.equal(result.body.code,state.error);
    });
}

test('claim is durable, serialized once per account, and independent of provider and settings files', async t => {
    const f = await fixture(t);
    const before = '{"providers":{"corePreload":"native","worldNames":"tavern"}}';
    await f.put(configFile,before);
    await f.put('users/a/settings.json','{}');
    const first = await f.request('GET','/onboarding');
    assert.equal(first.code,200);
    assert.equal(first.headers['Cache-Control'],'private, no-store');
    assert.equal(first.body.offered,false);
    assert.equal(first.body.settingsSaveSupported,false);
    assert.equal(first.body.providers.worldNames,'tavern');
    assert.equal(first.body.capabilities.worldNames.supported,false);
    assert.deepEqual((await fs.readdir(f.a.directories.root)).sort(), ['extensions','settings.json','tavern-sprint-consent.json','tavern-sprint.json']);
    const claim = (account,scope) => f.request('POST','/onboarding/claim',account,{scope});
    const claims = await Promise.all([claim(f.a,first.body.scope),claim(f.a,first.body.scope)]);
    assert.deepEqual(claims.map(result=>result.body.claimed).sort(),[false,true]);
    assert.equal(await f.read(configFile),before);
    assert.equal(await f.read('users/a/settings.json'),'{}');

    await f.put('users/a/settings.json','invalid JSON; claimed GET must not inspect extensions');
    assert.deepEqual((await f.request('GET','/onboarding')).body,{scope:first.body.scope,offered:true});
    await f.put('users/a/settings.json','{}');
    assert.deepEqual((await f.request('GET','/onboarding?forApply=1')).body,{...first.body,offered:true});
    await exit();
    await f.activate();
    assert.deepEqual((await claim(f.a,first.body.scope)).body,{claimed:false});
    const second = (await f.request('GET','/onboarding',f.b)).body;
    assert.equal(second.offered,false);
    assert.notEqual(second.scope,first.body.scope);
    assert.equal((await claim(f.b,first.body.scope)).code,409);
    assert.deepEqual((await claim(f.b,second.scope)).body,{claimed:true});
});

test('non-admin onboarding cannot change deployment compression or write a partial account policy', async t => {
    const f = await fixture(t);
    const before = '{"providers":{"corePreload":"native"}}';
    await f.put(configFile,before);
    const {scope,providers,compression} = (await f.request('GET','/onboarding')).body;
    assert.equal(compression.isAdmin,false);
    const result = await f.request('POST','/onboarding/apply',f.a,{
        scope,expectedProviders:providers,changes:{corePreload:'tavern'},transfers:{download:true},
    });
    assert.equal(result.code,403);
    assert.equal(await f.read(configFile),before);
});

test('an explicit native upload preference survives a normal provider save', async t => {
    const f = await fixture(t);
    const request = {mode:'native',preset:'custom',levels:{gzip:7,br:0,zstd:8},takeOverChat:false};
    const invalid = await f.request('POST','/upload-compression',f.a,{...request,levels:{...request.levels,zstd:10}});
    assert.equal(invalid.code,400);
    const saved = await f.request('POST','/upload-compression',f.a,request);
    assert.equal(saved.code,200);
    assert.deepEqual(saved.body.policy,request);
    const updated = await f.request('POST','/config',f.a,{providers:{corePreload:'native'}});
    assert.deepEqual(updated.body.uploadCompression.policy,request);
    assert.deepEqual(JSON.parse(await f.read(configFile)).uploadCompression,request);
});

test('apply saves only supported changed providers and rejects incomplete, stale or cross-account snapshots', async t => {
    const f = await fixture(t);
    const before = '{"providers":{"corePreload":"native","worldNames":"tavern","chatDepth":"tavern","settingsStreaming":"baibaoku"}}';
    await f.put(configFile,before);
    const {scope,providers} = (await f.request('GET','/onboarding')).body;
    const apply = (changes,expectedProviders=providers,account=f.a) => f.request('POST','/onboarding/apply',account,{scope,expectedProviders,changes});
    const incomplete = {...providers};
    delete incomplete.chatDepth;
    assert.equal((await apply({corePreload:'tavern'},incomplete)).code,409);
    assert.equal((await apply({corePreload:'tavern'},{...providers,unexpected:'native'})).code,409);
    assert.equal((await apply({corePreload:'tavern'},providers,f.b)).code,409);
    for (const changes of [
        null, ['tavern'], {unknown:'tavern'}, {chatDepth:'native'}, {characterWorker:'tavern'},
        {worldNames:'tavern'}, {activeApiStatus:'tavern'}, {corePreload:'baibaoku'}, {chatRendering:'native'},
        {settingsStreaming:'native'}, JSON.parse('{"__proto__":"tavern"}'),
    ]) assert.equal((await apply(changes)).code,400,JSON.stringify(changes));
    assert.equal((await apply({})).code,200);
    assert.equal(await f.read(configFile),before);
    const changes = {corePreload:'tavern',saveQueue:'tavern',settingsStreaming:'native'};
    const concurrent = await Promise.all([apply(changes),apply(changes)]);
    assert.deepEqual(concurrent.map(result=>result.code).sort(),[200,409]);
    const result = concurrent.find(result=>result.code===200);
    assert.equal(result.code,200);
    assert.deepEqual(result.body,{scope,providers:{...providers,corePreload:'tavern',saveQueue:'tavern',settingsStreaming:'native'}});
    assert.deepEqual(JSON.parse(await f.read(configFile)),{providers:result.body.providers});
    assert.equal((await apply({externalAssetCache:'tavern'})).code,409);
    assert.deepEqual(JSON.parse(await f.read(configFile)),{providers:result.body.providers});

    const next = await f.request('POST','/config',f.a,{providers:{corePreload:'native'}});
    assert.equal(next.code,200);
    assert.equal((await apply({corePreload:'tavern'},result.body.providers)).code,409);
    assert.equal(JSON.parse(await f.read(configFile)).providers.corePreload,'native');
});

test('a supported complete character reader displaces only its alternate mode', async t => {
    const f = await fixture(t,{characters:'streaming'});
    await f.put(configFile,{providers:{characterCatalog:'baibaoku'}});
    const {scope,providers,capabilities} = (await f.request('GET','/onboarding')).body;
    assert.equal(capabilities.characterStreaming.supported,true);
    const apply = changes => f.request('POST','/onboarding/apply',f.a,{scope,expectedProviders:providers,changes});
    assert.equal((await apply({characterStreaming:'tavern'})).code,400);
    const result = await apply({characterStreaming:'tavern',characterCatalog:'native'});
    assert.equal(result.code,200);
    assert.deepEqual(result.body.providers,{...providers,characterStreaming:'tavern',characterCatalog:'native'});
});

test('a loaded character reader requiring a restart is never applied', async t => {
    const f = await fixture(t,{characters:'restart'});
    const {scope,providers,capabilities} = (await f.request('GET','/onboarding')).body;
    assert.deepEqual(capabilities.characterStreaming,{supported:false,requiresRestart:true});
    const result = await f.request('POST','/onboarding/apply',f.a,{scope,expectedProviders:providers,changes:{characterStreaming:'tavern'}});
    assert.equal(result.code,400);
    await assert.rejects(f.read(configFile),{code:'ENOENT'});
});

test('preset cache cannot be enabled without supported lazy preset loading', async t => {
    const f = await fixture(t,{prepare:async put=>{
        const sources = JSON.parse(await fs.readFile(new URL('./fixtures/preset-native.json',import.meta.url),'utf8'));
        sources['public/script.js'] += `
${SETTINGS_ORIGINAL}
    const data = await response.json();
    if (data.result != 'file not find' && data.settings) { return data; }
}`;
        for (const [file,source] of Object.entries(sources)) await put(file,source);
        await put('src/endpoints/settings.js', `
const ENABLE_EXTENSIONS=true, ENABLE_EXTENSIONS_AUTO_UPDATE=false, ENABLE_ACCOUNTS=true;
const ENABLE_REQUEST_COMPRESSION=true, REQUEST_COMPRESSION_MIN=12, REQUEST_COMPRESSION_MAX=42, REQUEST_COMPRESSION_TIMEOUT=17;
export const router={stack:[],post(){}};
${SETTINGS_CONTRACT.join('\n')}
`);
    }});
    const {scope,providers,capabilities} = (await f.request('GET','/onboarding')).body;
    assert.equal(capabilities.presetCache.supported,true);
    const apply = changes => f.request('POST','/onboarding/apply',f.a,{scope,expectedProviders:providers,changes});
    assert.equal((await apply({presetCache:'tavern'})).code,400);
    await assert.rejects(f.read(configFile),{code:'ENOENT'});
    assert.equal((await apply({presetLazy:'tavern',presetCache:'tavern'})).code,200);
});

test('extension providers need an enabled, compatible entry and its actual preload resource', async t => {
    const f = await fixture(t);
    const globalDir = 'public/scripts/extensions/third-party/Extension-Silence';
    const localDir = 'users/a/extensions/LittleWhiteBox';
    await f.put(`${globalDir}/manifest.json`,{js:'index.js',auto_update:true});
    await f.put(`${globalDir}/index.js`,'export {};');
    await f.put(`${localDir}/manifest.json`,{js:'dist/host/plugin.js'});
    await f.put(`${localDir}/dist/host/plugin.js`,'export {};');
    await f.put('users/a/settings.json',{currentVersion:'1.19.1'});
    const load = async (account=f.a) => (await f.request('GET','/onboarding',account)).body;
    const before = await load();
    assert.equal(before.capabilities.assetCache.supported,true);
    assert.deepEqual(before.extensions,{silencePreload:false,littleWhiteBoxPreload:false});
    const apply = (choices, snapshot=before) => f.request('POST','/onboarding/apply',f.a,{
        scope:snapshot.scope,expectedProviders:snapshot.providers,changes:choices,
    });
    for (const feature of ['silencePreload','littleWhiteBoxPreload']) {
        assert.equal((await apply({[feature]:'tavern'})).code,400);
    }
    await assert.rejects(f.read(configFile),{code:'ENOENT'});
    await f.put(`${globalDir}/silence.m4a`,'audio');
    await f.put(`${localDir}/dist/manifest.json`,{buildId:'42',entries:{'apps/tavern':{file:'apps/tavern.js',css:[]}}});
    assert.deepEqual((await load()).extensions,{silencePreload:true,littleWhiteBoxPreload:false});
    await f.put(`${localDir}/dist/apps/tavern.js`,'export {};');
    await f.put(`${localDir}/dist/manifest.json`,{buildId:'42',entries:{'apps/tavern':{file:'apps/tavern.js',css:['assets/tavern.css']}}});
    assert.deepEqual((await load()).extensions,{silencePreload:true,littleWhiteBoxPreload:false});
    await f.put(`${localDir}/dist/assets/tavern.css`,'body {}');
    const ready = await load();
    assert.deepEqual(ready.extensions,{silencePreload:true,littleWhiteBoxPreload:true});
    assert.deepEqual((await load(f.b)).extensions,{silencePreload:false,littleWhiteBoxPreload:false});
    await f.put('users/a/settings.json',{currentVersion:'1.19.1',extension_settings:{disabledExtensions:['third-party/Extension-Silence']}});
    assert.deepEqual((await load()).extensions,{silencePreload:false,littleWhiteBoxPreload:true});
    assert.equal((await apply({silencePreload:'tavern'},ready)).code,400);
    const accepted = await apply({littleWhiteBoxPreload:'tavern'},ready);
    assert.equal(accepted.code,200);
    assert.equal(accepted.body.providers.littleWhiteBoxPreload,'tavern');
});
