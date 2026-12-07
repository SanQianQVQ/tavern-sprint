import assert from 'node:assert/strict';
import test from 'node:test';
import { installExtensionApi } from '../frontend/consent.js';
import { FEATURES } from '../shared/features.js';

test('discovery is independent of authorization and does not expose registry objects', async () => {
    const globals = { tavernSprint: { snapshot: () => 1 } };
    const api = installExtensionApi(globals);
    assert.equal(api, installExtensionApi(globals));
    assert.equal(globals.tavernSprint.snapshot(), 1);
    assert.equal(api.version, 1);
    const items = await api.listCapabilities();
    assert.deepEqual(items.map(x => x.id), [...Object.keys(FEATURES), 'uploadCompression','downloadCompression','cdn','macro','png']);
    items[0].providers.pop();
    assert.deepEqual((await api.getCapability(items[0].id)).providers, FEATURES[items[0].id].providers);
    assert.equal(await api.getCapability('__proto__'), null);
    assert.equal((await api.getStatus('quickReplyLazy')).state, 'unknown');
    await assert.rejects(api.readCharacter('a.png'), {code:'UNSUPPORTED'});
});

test('named reads retain their native shapes and reject results after consent changes', async () => {
    const consent = {};
    const globals = {__tavernSprintConsentAccepted:true, __tavernSprintConsent:consent, SillyTavern:{getContext:()=>({getRequestHeaders:()=>({})})},
        [Symbol.for('tavern-sprint.runtime')]:{configurationSignal:new AbortController().signal}};
    const api = installExtensionApi(globals);
    let calls = 0;
    globals.fetch = async (url, init) => {
        calls++;
        assert.equal(url, '/api/worldinfo/get'); assert.deepEqual(JSON.parse(init.body), {name:'book'});
        return Response.json({entries:{one:{}}});
    };
    assert.deepEqual(await api.readWorldBook('book'), {entries:{one:{}}});
    globals.fetch = async () => { globals.__tavernSprintConsent = {}; return Response.json({entries:{}}); };
    await assert.rejects(api.readWorldBook('book'), {name:'AbortError'});
    assert.equal(calls, 1);
});

test('catalog handlers stay attributable while saved ownership awaits reload; connected worker does not prove partner warmup', async () => {
    const {projectExtensionStatus:projectStatus} = await import('../frontend/config.js');
    const input = {providers:{quickReplyLazy:'baibaoku',littleWhiteBoxPreload:'tavern'}, bootProviders:{quickReplyLazy:'tavern',littleWhiteBoxPreload:'tavern'},
        capabilities:{quickReplyLazy:{supported:true},littleWhiteBoxPreload:{supported:true}},runtime:{}};
    const globals = {__tavernSprintQuickReplies:{snapshot(){},check(){}},__tavernSprintAssetCache:{snapshot:()=>({active:true})}};
    assert.deepEqual(projectStatus(globals,'quickReplyLazy',input), {id:'quickReplyLazy',selected:'baibaoku',supported:true,effective:'tavern',state:'reload'});
    assert.equal(projectStatus(globals,'littleWhiteBoxPreload',input).state, 'ready');
});

test('task methods preserve synchronous handles, discovery modes and fallback scheduling', async () => {
    const {createExtensionInitApi} = await import('../frontend/extension-init-tasks.js');
    const globals = {};
    const api = installExtensionApi(globals);
    assert.throws(() => api.registerPanel({}), {code:'UNSUPPORTED'});
    globals.tavernSprintInit = createExtensionInitApi({planPromise:Promise.resolve({providers:{extensionInitTasks:'native'}})});
    let mounts = 0;
    const handle = api.registerPanel({id:'extension-settings',mount(){ mounts++; }});
    const seen = [];
    const task = api.runBatch({id:'history',items:[1,2],run:item=>seen.push(item)});
    await task.done; await handle.open();
    assert.equal(mounts, 1); assert.deepEqual(seen,[1,2]);
    assert.deepEqual((await api.getCapability('extensionInitTasks')).modes,['compatible','active']);
    assert.deepEqual((await api.getCapability('cdn')).modes,['passive','compatible']);
    handle.dispose();
});

test('transfer ownership is independent of the selected codec and differs by save route', async () => {
    const {projectExtensionStatus} = await import('../frontend/config.js');
    const upload = {supported:true,clientSupported:true,configured:true,policy:{mode:'br'}};
    const state = projectExtensionStatus({},'uploadCompression',{server:{uploadCompression:upload},activeUpload:upload,
        uploadHandlers:{chat:false,settings:true}, uploadSupported:true});
    assert.equal(state.selected, 'br'); assert.equal(state.effective, null);
    assert.equal(state.state, 'active');
    assert.deepEqual(state.handlers, {chat:null,settings:'tavern'});
    const saved = {...upload,policy:{mode:'gzip'}};
    const changed = projectExtensionStatus({},'uploadCompression',{server:{uploadCompression:saved},activeUpload:upload,
        uploadHandlers:{chat:false,settings:true},uploadSupported:true});
    assert.equal(changed.selected,'gzip');
    assert.equal(changed.state,'reload');
    assert.deepEqual(changed.handlers,state.handlers);
});

test('hot providers, pending companion detection and existing route evidence keep distinct states', async () => {
    const {projectExtensionStatus:project} = await import('../frontend/config.js');
    const state = {requestedProvider:'tavern',providers:{saveQueue:'tavern'},bootProviders:{saveQueue:'native'},capabilities:{},runtime:{active:true,
        providers:{saveQueue:'tavern'},capabilities:{saveQueue:{supported:true}}}};
    assert.deepEqual(project({},'saveQueue',state), {id:'saveQueue',selected:'tavern',supported:true,state:'active',effective:'tavern'});
    state.runtime.providers.saveQueue = 'native';
    state.requestedProvider = 'native';
    assert.deepEqual(project({},'saveQueue',state), {id:'saveQueue',selected:'tavern',supported:true,state:'reload',effective:'native'});
    state.requestedProvider = 'tavern';
    state.runtime.capabilities.saveQueue = {supported:false,pending:true};
    assert.deepEqual(project({},'saveQueue',state), {id:'saveQueue',selected:'tavern',supported:null,state:'pending',effective:null});
    assert.equal(project({},'cdn',{cdn:{enabled:true,supported:false,headersActive:false}}).state,'unavailable');
});

test('world name handler confirmation cannot assert a particular request was optimized', async () => {
    const {projectExtensionStatus:project} = await import('../frontend/config.js');
    const id = 'worldNames';
    const capabilities = {[id]:{supported:true}};
    const appliedServerProviders = {[id]:'tavern'};
    const origin = 'https://tavern.test';
    const globals = {location:{origin},navigator:{serviceWorker:{controller:{}}},
        performance:{getEntriesByName:()=>assert.fail('the configured handler cannot prove a request outcome')}};
    const state = {providers:{[id]:'native'},bootProviders:{[id]:'native'},appliedServerProviders,appliedServerCapabilities:capabilities,savedServerProviders:appliedServerProviders,capabilities,runtime:{}};
    assert.deepEqual(project(globals,id,state), {id,selected:'tavern',supported:true,effective:'tavern',state:'ready'});
});

test('a normalized server configuration uses the supported provider instead of a rejected local choice', async () => {
    const {projectExtensionStatus:project} = await import('../frontend/config.js');
    const id = 'characterWorker';
    const capabilities = {[id]:{supported:true}};
    const appliedServerProviders = {[id]:'native'};
    const appliedServerCapabilities = {[id]:{supported:false,requiresRestart:true}};
    const state = {providers:{[id]:'tavern'},bootProviders:{[id]:'tavern'},appliedServerProviders,appliedServerCapabilities,savedServerProviders:appliedServerProviders,capabilities,runtime:{}};
    assert.deepEqual(project({},id,state), {id,selected:'native',supported:false,effective:'native',state:'inactive'});
});

test('startup response owner distinguishes direct QR reads from redirects and native fallback under a worker', async () => {
    const {readStartup}=await import('../frontend/startup.js');
    const {projectExtensionStatus:project}=await import('../frontend/config.js');
    const globals={navigator:{serviceWorker:{controller:{}}}};
    const providers={quickReplyRead:'tavern',settingsStreaming:'tavern'};
    const capabilities={quickReplyRead:{supported:true},settingsStreaming:{supported:true}};
    const state={providers,bootProviders:providers,capabilities,runtime:{}};
    const read = fetchImpl => readStartup('quick-replies',{}, {globals,planPromise:Promise.resolve({providers,capabilities}),fetchImpl});
    const framed = [
        {type:'start',kind:'quick-replies',protocol:1,shape:'object'},
        {type:'end',fields:0,items:0,arrays:{}},
    ].map(x=>JSON.stringify(x)).join('\n')+'\n';
    await read(async url=>{
        assert.equal(url,'/api/plugins/tavern-sprint/startup/quick-replies');
        return new Response(framed,{headers:{'content-type':'application/x-ndjson'}});
    });
    assert.equal(project(globals,'quickReplyRead',state).state,'active');
    await read(async url=>url.endsWith('/quick-replies') ? new Response(null,{status:503}) : Response.json({}));
    assert.equal(project(globals,'quickReplyRead',state).state,'ready');
    providers.settingsStreaming='native';
    await read(async url=>{ assert.equal(url,'/api/plugins/tavern-sprint/quick-replies');return Response.json({quickReplyPresets:[]}); });
    assert.equal(project(globals,'quickReplyRead',state).state,'active');
    // A worker may follow a redirect before relaying the response to the page.
    await read(async()=>Object.defineProperty(Response.json({}), 'redirected', {value:true}));
    assert.equal(project(globals,'quickReplyRead',state).state,'ready');
});
