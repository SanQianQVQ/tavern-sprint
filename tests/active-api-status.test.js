import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const native = JSON.parse(await fs.readFile(new URL('./fixtures/active-api-status-native.json', import.meta.url)));
const api = await import('../server/active-api-status-patch.js').catch(() => ({}));
const helper = await import('../frontend/active-api-status.js').catch(() => ({}));
const tick = () => new Promise(resolve => setImmediate(resolve));
const pending = () => { let resolve, reject; const promise = new Promise((yes,no) => { resolve=yes; reject=no; }); return {promise,resolve,reject}; };
async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'active-api-status-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const [file,functions] of Object.entries(native)) {
        await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});
        const extra=file.endsWith('/horde.js')?"import {\n    amount_gen,\n} from '../script.js';\n":file.endsWith('/nai-settings.js')?"import {\n    abortStatusCheck,\n    resultCheckStatus,\n} from '../script.js';\n":"import {\n    resultCheckStatus,\n} from '../script.js';\n";
        await fs.writeFile(path.join(root,file),extra+functions.join('\n\n'));
    }
    return root;
}
function environment() {
    const requests=[],statuses=[],models=[],calls=[];
    const sources=Object.fromEntries(['CLAUDE','OPENAI','OPENROUTER','CUSTOM','AI21','VERTEXAI','PERPLEXITY','ZAI','MINIMAX','MISTRALAI','MAKERSUITE','DEEPSEEK','XAI','MOONSHOT','AZURE_OPENAI','SILICONFLOW','WORKERS_AI','POLLINATIONS','COHERE','GROQ','ELECTRONHUB','NANOGPT','AIMLAPI','FIREWORKS','COMETAPI','CHUTES'].map(name=>[name,name.toLowerCase()]));
    const settings={chat_completion_source:'openrouter',reverse_proxy:'https://unused-proxy.invalid',proxy_password:'unused-secret',custom_url:'https://custom.invalid/v1'};
    const env={main_api:'openai',oai_settings:settings,chat_completion_sources:sources,abortStatusCheck:new AbortController(),
        __plan:{providers:{activeApiStatus:'tavern'},capabilities:{activeApiStatus:{supported:true}}},
        helper,console:{debug(){},info(){},warn(){},error(){},log(){}},t:(strings,...values)=>strings.reduce((out,text,i)=>out+text+(values[i]??''),''),
        setOnlineStatus:value=>statuses.push(value),saveModelList:value=>models.push(value),updateFeatureSupportFlags:()=>calls.push('flags'),resultCheckStatus:()=>calls.push('result'),
        isValidUrl:value=>{try{new URL(value);return true;}catch{return false;}},substituteParams:value=>value,getRequestHeaders:()=>({}),
        fetch:async(url,init)=>{requests.push({url,init,body:init.body?JSON.parse(init.body):undefined});return Response.json({data:[{id:'test-model'}]});},
        $:selector=>({empty(){},val(value){if(arguments.length){env.inputs[selector]=value;return this;}return env.inputs?.[selector]??'';},prop(){return this;},attr(){return this;},trigger(event){calls.push(['trigger',selector,event]);return this;},on(event, fn){env.handlers[selector]=fn;}}),POLLLINATIONS_ENDPOINT:{AUTHENTICATED:'auth'},POLLINATIONS_ENDPOINT:{AUTHENTICATED:'auth',ANONYMOUS:'anon'},
        SECRET_KEYS:new Proxy({}, {get:(_,key)=>key}),secret_state:new Proxy({}, {get:()=>true}),writeSecret:async()=>{},startStatusLoading:()=>calls.push('loading'),stopStatusLoading:()=>calls.push('stopLoading'),saveSettingsDebounced:()=>calls.push('save'),
        validateReverseProxy:async()=>{},globalThis:null,handlers:{}, inputs:{},
        accountStorage:{getItem:()=>null,setItem:()=>calls.push('rememberProxy')}, getStringHash:value=>value,
        DOMPurify:{sanitize:value=>value},renderTemplateAsync:async()=>'',Popup:{show:{confirm:async()=>true}},
        toastr:{error:value=>calls.push(['error',value]),info:value=>calls.push(['info',value])},
        kai_settings:{api_server:'https://kobold.invalid'},getTextGenServer:()=>env.textEndpoint,
        textEndpoint:'https://text.invalid',textgenerationwebui_settings:{type:'ooba'},textgen_types:{OOBA:'ooba',GENERIC:'generic'},
        BIAS_CACHE:new Map(),BIAS_KEY:'bias',loadNovelSubscriptionData:async()=>true,checkHordeStatus:async()=>true,
        setNovelData:value=>calls.push(['novelData',value]),getNovelTier:()=> 'novel-tier',
        autoSelectInstructPreset:()=>false,setKoboldFlags:()=>{},AbortReason:class extends Error{},
        power_user:{instruct:{enabled:false},model_templates_mappings:{}},sessionStorage:{setItem(){},removeItem(){}},TOKENIZER_SUPPORTED_KEY:'tokenizer',online_status:'connected',
        formatKoboldUrl:value=>value,validateTextGenUrl:()=>{},
    };
    env.globalThis={get __tavernSprintPlan(){return Promise.resolve(env.__plan);}};
    return {env,requests,statuses,models,calls,change(source,main='openai'){env.abortStatusCheck.abort();env.abortStatusCheck=new AbortController();env.main_api=main;settings.chat_completion_source=source;}};
}
function execute(source, env) {
    source=source.replace(/import \{[\s\S]*?\} from '[^']+';/g,'').replaceAll('export ','').replace(/await import\('[^']+active-api-status\.js'\)/g,'env.helper');
    return new Function('env',`with(env){${source};return {getStatusOpen:typeof getStatusOpen==='function'?getStatusOpen:undefined,onConnectButtonClick:typeof onConnectButtonClick==='function'?onConnectButtonClick:undefined,getStatusTextgen:typeof getStatusTextgen==='function'?getStatusTextgen:undefined,getStatusKobold:typeof getStatusKobold==='function'?getStatusKobold:undefined,getStatusNovel:typeof getStatusNovel==='function'?getStatusNovel:undefined,getStatusHorde:typeof getStatusHorde==='function'?getStatusHorde:undefined,loadNovelSubscriptionData:typeof loadNovelSubscriptionData==='function'?loadNovelSubscriptionData:undefined,checkHordeStatus:typeof checkHordeStatus==='function'?checkHordeStatus:undefined,validateReverseProxy:typeof validateReverseProxy==='function'?validateReverseProxy:undefined};}`)(env);
}
test('native delayed proxy confirmation reproduces an inactive-source status request',async()=>{
    const f=environment(),gate=pending();f.env.oai_settings.chat_completion_source='openai';f.env.validateReverseProxy=()=>gate.promise;
    const consumer=execute(native['public/scripts/openai.js'][1],f.env);
    const running=consumer.getStatusOpen();await tick();f.change('openrouter');gate.resolve();await running;
    assert.equal(f.requests.length,1);assert.equal(f.requests[0].body.chat_completion_source,'openai');assert.equal(f.requests[0].init.signal.aborted,false);
});
test('active API adapter installs reversibly and suppresses only inactive status checks',async t=>{
    assert.equal(typeof api.installActiveApiStatusPatch,'function');
    const root=await fixture(t);assert.equal((await api.installActiveApiStatusPatch(root)).supported,true);
    const f=environment();f.env.main_api='textgenerationwebui';const consumer=execute(await fs.readFile(path.join(root,'public/scripts/openai.js'),'utf8'),f.env);
    await consumer.getStatusOpen();assert.equal(f.requests.length,0);assert.equal(f.statuses.length,0);
    await api.removeActiveApiStatusPatch(root);
});

async function patched(t, name='openai.js', f=environment()) {
    const root=await fixture(t);
    assert.equal((await api.installActiveApiStatusPatch(root)).supported,true);
    const source=await fs.readFile(path.join(root,'public/scripts',name),'utf8');
    return {...f,consumer:execute(source,f.env),root,source};
}
test('OpenRouter omits inactive custom/proxy configuration; switching to custom checks its own endpoint',async t=>{
    const f=await patched(t);await f.consumer.getStatusOpen();
    assert.deepEqual(f.requests[0].body,{chat_completion_source:'openrouter'});assert.equal(f.models.length,1);
    f.change('custom');await f.consumer.getStatusOpen();
    assert.equal(f.requests[1].body.custom_url,'https://custom.invalid/v1');assert.equal('reverse_proxy' in f.requests[1].body,false);
    assert.equal(f.models.length,2);assert.equal(f.statuses.at(-1),'Valid');
});
for(const step of ['template','confirmation','fetch','json','writeSecret']) test(`switch during ${step} cannot send old checks or overwrite current state`,async t=>{
    const f=await patched(t),gate=pending();
    f.env.oai_settings.chat_completion_source='openai';
    if(step==='template') f.env.renderTemplateAsync=()=>gate.promise;
    if(step==='confirmation') f.env.Popup.show.confirm=()=>gate.promise;
    if(step==='fetch') f.env.fetch=(url,init)=>{f.requests.push({url,init});return gate.promise;};
    if(step==='json') f.env.fetch=async(url,init)=>{f.requests.push({url,init});return {ok:true,json:()=>gate.promise};};
    if(step==='writeSecret') {f.env.inputs['#api_key_openai']='test-key';f.env.writeSecret=()=>gate.promise;}
    const running=step==='writeSecret'?f.consumer.onConnectButtonClick({stopPropagation(){}}):f.consumer.getStatusOpen();
    await tick();f.change('openrouter');
    gate.resolve(step==='fetch'?Response.json({data:[{id:'late'}]}):step==='json'?{data:[{id:'late'}]}:false);
    await running;
    assert.equal(f.requests.length,['fetch','json'].includes(step)?1:0);
    assert.deepEqual(f.statuses,[]);assert.deepEqual(f.models,[]);
    assert.equal(f.calls.some(x=>Array.isArray(x)&&x[0]==='error'),false);
    assert.equal(f.calls.includes('loading'),false);
});
test('proxy confirmation is not shown after switching while its template loads',async t=>{
    const f=await patched(t),gate=pending();f.env.oai_settings.chat_completion_source='openai';
    let popups=0;f.env.renderTemplateAsync=()=>gate.promise;f.env.Popup.show.confirm=async()=>{popups++;return true;};
    const run=f.consumer.getStatusOpen();await tick();f.change('openrouter');gate.resolve('warning');await run;assert.equal(popups,0);
});
for(const change of ['same-source','round-trip']) test(`${change} supersedes old success and failure without consuming the new result`,async t=>{
    for(const failure of [false,true]) {
        const f=await patched(t),gate=pending();let reads=0;
        f.env.fetch=async()=> ++reads===1 ? gate.promise : Response.json({data:[{id:'new-model'}]});
        const old=f.consumer.getStatusOpen();await tick();
        if(change==='round-trip'){f.change('custom');f.change('openrouter');}
        await f.consumer.getStatusOpen();
        if(failure)gate.reject(new Error('late 503'));else gate.resolve(Response.json({data:[{id:'old-model'}]}));
        await old;assert.deepEqual(f.models,[[{id:'new-model'}]]);assert.deepEqual(f.statuses,['Valid']);
    }
});
test('current API failures and proxy rejection retain native errors',async t=>{
    const f=await patched(t);f.env.fetch=async()=>new Response('',{status:503,statusText:'Unavailable'});
    await f.consumer.getStatusOpen();assert.equal(f.statuses.at(-1),'no_connection');assert.equal(f.calls.at(-1),'result');
    f.change('openai');f.env.Popup.show.confirm=async()=>false;
    await assert.rejects(()=>f.consumer.getStatusOpen(),/Proxy connection denied/);
    assert.equal(f.calls.some(x=>Array.isArray(x)&&x[0]==='error'),true);
});
for(const disabled of ['native','missing-plan','unsupported'])test(`${disabled} retains native status behavior`,async t=>{
    const f=await patched(t);
    if(disabled==='native')f.env.__plan.providers.activeApiStatus='native';
    if(disabled==='unsupported')f.env.__plan.capabilities.activeApiStatus.supported=false;
    if(disabled==='missing-plan')f.env.globalThis={};
    f.env.main_api='textgenerationwebui';await f.consumer.getStatusOpen();
    assert.equal(f.requests.length,1);assert.equal(f.requests[0].body.proxy_password,'unused-secret');
});
for(const [name,fn,main,button] of [
    ['textgen-settings.js','getStatusTextgen','textgenerationwebui','#api_button_textgenerationwebui'],
    ['kai-settings.js','getStatusKobold','kobold','#api_button'],
    ['nai-settings.js','getStatusNovel','novel','#api_button_novel'],
    ['horde.js','getStatusHorde','koboldhorde',null],
])test(`${name}: inactive LLM consumer stays silent, selected consumer runs, stale results cannot set status`,async t=>{
    const f=await patched(t,name);f.env.inputs['#api_url_text']='https://kobold.invalid';
    await f.consumer[fn]();if(button)await f.env.handlers[button]({stopPropagation(){}});
    assert.equal(f.requests.length,0);assert.deepEqual(f.statuses,[]);assert.deepEqual(f.calls,[]);
    f.change('openrouter',main);
    f.env.fetch=async(url,init)=>{f.requests.push({url,init});return Response.json({data:[],model:'kobold',koboldUnitedVersion:'1.0',result:'text',ok:true});};
    await f.consumer[fn]();assert.equal(f.requests.length,1);assert.ok(f.statuses.length>0);
    f.statuses.length=0;const gate=pending();f.env.fetch=()=>gate.promise;
    const run=f.consumer[fn]();await tick();f.change('openrouter','openai');gate.resolve(Response.json({data:[],model:'late',koboldUnitedVersion:'1.0',ok:true}));
    await run;assert.deepEqual(f.statuses,[]);
});
test('Novel image subscription and shared Horde checks still work with another LLM API selected',async t=>{
    const novel=await patched(t,'nai-settings.js');await novel.consumer.loadNovelSubscriptionData();
    assert.equal(novel.requests.length,1);assert.equal(novel.calls[0][0],'novelData');
    const horde=await patched(t,'horde.js');horde.env.fetch=async()=>Response.json({ok:true});
    assert.equal(await horde.consumer.checkHordeStatus(),true);
});
test('adapter rejects changed consumer structures and removal restores all original functions',async t=>{
    const root=await fixture(t),before={};for(const file of Object.keys(native)) before[file]=await fs.readFile(path.join(root,file),'utf8');
    assert.equal((await api.installActiveApiStatusPatch(root)).supported,true);
    assert.equal((await api.activeApiStatusPatchStatus(root)).supported,true);
    await api.removeActiveApiStatusPatch(root);
    for(const file of Object.keys(native)) assert.equal(await fs.readFile(path.join(root,file),'utf8'),before[file]);
    await fs.appendFile(path.join(root,'public/scripts/openai.js'), '\n'+native['public/scripts/openai.js'][1]);
    assert.equal((await api.installActiveApiStatusPatch(root)).supported,false);
    assert.equal(await fs.readFile(path.join(root,'public/scripts/horde.js'),'utf8'),before['public/scripts/horde.js']);
});

test('inactive checks do not supersede an active request in the same page',async t=>{
    const f=await patched(t),gate=pending();f.env.fetch=()=>gate.promise;
    const running=f.consumer.getStatusOpen();await tick();
    const text=await patched(t,'textgen-settings.js',f);await text.consumer.getStatusTextgen();
    gate.resolve(Response.json({data:[{id:'active'}]}));await running;assert.deepEqual(f.models,[[{id:'active'}]]);
});
test('startup plan wait captures the original signal and cannot revive after a round trip',async t=>{
    const f=await patched(t),gate=pending();f.env.globalThis={__tavernSprintPlan:gate.promise};
    const running=f.consumer.getStatusOpen();f.change('custom');f.change('openrouter');gate.resolve(f.env.__plan);await running;
    assert.equal(f.requests.length,0);assert.deepEqual(f.statuses,[]);
});
test('stale proxy template and secret failures do not bubble into current connection UI',async t=>{
    for(const step of ['proxy','secret']) {
        const f=await patched(t),gate=pending();f.env.oai_settings.chat_completion_source='openai';
        if(step==='proxy')f.env.renderTemplateAsync=()=>gate.promise;
        else {f.env.inputs['#api_key_openai']='test';f.env.writeSecret=()=>gate.promise;}
        const run=step==='proxy'?f.consumer.getStatusOpen():f.consumer.onConnectButtonClick({stopPropagation(){}});
        await tick();f.change('openrouter');gate.reject(new Error('late failure'));await run;
        assert.deepEqual(f.statuses,[]);assert.equal(f.requests.length,0);
    }
});
for(const [name,fn,main] of [['textgen-settings.js','getStatusTextgen','textgenerationwebui'],['kai-settings.js','getStatusKobold','kobold'],['nai-settings.js','getStatusNovel','novel'],['horde.js','getStatusHorde','koboldhorde']])test(`${name} fences delayed JSON and preserves shared data`,async t=>{
    const f=await patched(t,name),gate=pending();f.change('openrouter',main);
    f.env.fetch=async()=>({ok:true,json:()=>gate.promise,headers:new Headers()});
    const run=f.consumer[fn]();await tick();f.change('openrouter','openai');gate.resolve({data:[],model:'late',tier:3,ok:true});await run;
    assert.deepEqual(f.statuses,[]);assert.equal(f.calls.some(x=>Array.isArray(x)&&x[0]==='novelData'),false);
});
for(const step of ['props','derive'])test(`text generation ${step} continuation cannot change a new connection's presets`,async t=>{
    const f=await patched(t,'textgen-settings.js'),gate=pending();f.change('openrouter','textgenerationwebui');
    f.env.textgen_types.KOBOLDCPP='koboldcpp';f.env.textgenerationwebui_settings.type='koboldcpp';f.env.power_user.context_derived=true;
    f.env.deriveTemplatesFromChatTemplate=()=>step==='derive'?gate.promise:Promise.resolve({context:'old'});
    f.env.selectContextPreset=()=>f.calls.push('selectedContext');f.env.selectInstructPreset=()=>f.calls.push('selectedInstruct');
    f.env.fetch=async(url,init)=>{f.requests.push({url,init});if(url.endsWith('/props'))return step==='props'?gate.promise:Response.json({chat_template:'template',chat_template_hash:'hash'});return Response.json({result:'model'});};
    const run=f.consumer.getStatusTextgen();await tick();assert.equal(f.requests.length,2);assert.ok(f.requests[1].init.signal);
    f.change('openrouter','openai');gate.resolve(step==='props'?Response.json({chat_template:'template',chat_template_hash:'hash'}):{context:'old'});await run;
    assert.equal(f.calls.includes('selectedContext'),false);assert.equal(f.calls.includes('selectedInstruct'),false);
});
test('status tokens release abort listeners after completion and supersession',()=>{
    const original=new AbortController(),state={owner:{}},read=()=>['openai'];let listeners=0;
    const add=original.signal.addEventListener.bind(original.signal),remove=original.signal.removeEventListener.bind(original.signal);
    original.signal.addEventListener=(...args)=>{listeners++;return add(...args);};original.signal.removeEventListener=(...args)=>{listeners--;return remove(...args);};
    const first=helper.beginStatusCheck({read,snapshot:read(),signal:original.signal,state,owner:state.owner});
    state.owner={};const second=helper.beginStatusCheck({read,snapshot:read(),signal:original.signal,state,owner:state.owner});
    assert.equal(first.signal.aborted,true);assert.equal(listeners,1);second.finish();assert.equal(listeners,0);
});

test('editing an inactive provider does not discard the active result; editing its own endpoint does',async t=>{
    for(const source of ['openrouter','custom']) {
        const f=await patched(t),gate=pending();f.env.oai_settings.chat_completion_source=source;
        f.env.fetch=()=>gate.promise;const run=f.consumer.getStatusOpen();await tick();
        f.env.oai_settings.custom_url='https://changed.invalid';f.env.oai_settings.reverse_proxy='https://changed-proxy.invalid';
        gate.resolve(Response.json({data:[{id:'model'}]}));await run;
        assert.equal(f.models.length,source==='openrouter'?1:0);
    }
});

async function combinedFixture(t) {
    const { gunzipSync } = await import('node:zlib');
    const root=await fixture(t);
    const modules=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/preset-full-modules.json.gz',import.meta.url))));
    for(const [file,source] of Object.entries(modules)) {
        await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});
        await fs.writeFile(path.join(root,file),source);
    }
    return root;
}
for(const order of ['preset-first','status-first'])test(`formal preset and status adapters coexist in ${order} order, including reinstallation and either removal order`,async t=>{
    const preset=await import('../server/preset-catalog-patch.js');
    for(const removePresetFirst of [false,true]) {
        const root=await combinedFixture(t),before={};
        for(const file of new Set([...api.ACTIVE_API_STATUS_PATCH_FILES,...preset.PRESET_CATALOG_PATCH_FILES]))before[file]=await fs.readFile(path.join(root,file),'utf8');
        const installs=order==='preset-first'?[preset.installPresetCatalogPatches,api.installActiveApiStatusPatch]:[api.installActiveApiStatusPatch,preset.installPresetCatalogPatches];
        for(const install of installs)assert.deepEqual(await install(root),{supported:true,reason:''});
        for(const install of installs)assert.deepEqual(await install(root),{supported:true,reason:''});
        assert.equal((await preset.presetCatalogPatchStatus(root)).supported,true);
        assert.equal((await api.activeApiStatusPatchStatus(root)).supported,true);
        if(removePresetFirst){await preset.removePresetCatalogPatches(root);assert.equal((await api.activeApiStatusPatchStatus(root)).supported,true);await api.removeActiveApiStatusPatch(root);}
        else {await api.removeActiveApiStatusPatch(root);assert.equal((await preset.presetCatalogPatchStatus(root)).supported,true);await preset.removePresetCatalogPatches(root);}
        for(const [file,source] of Object.entries(before))assert.equal(await fs.readFile(path.join(root,file),'utf8'),source,file);
    }
});
for(const completion of ['success','failure','proxy-exit'])test(`editing the active endpoint releases only its abandoned spinner after ${completion}`,async t=>{
    const f=await patched(t),gate=pending();f.env.oai_settings.chat_completion_source='openai';
    let loading=false;f.env.startStatusLoading=()=>{loading=true;};f.env.stopStatusLoading=()=>{loading=false;};
    if(completion==='proxy-exit')f.env.Popup.show.confirm=()=>gate.promise;else f.env.fetch=()=>gate.promise;
    const run=f.consumer.onConnectButtonClick({stopPropagation(){}});await tick();assert.equal(loading,true);
    f.env.oai_settings.reverse_proxy='https://changed.invalid';
    if(completion==='failure')gate.reject(new Error('late failure'));else gate.resolve(completion==='proxy-exit'?false:Response.json({data:[{id:'old'}]}));
    await run;assert.equal(loading,false);assert.deepEqual(f.statuses,[]);assert.deepEqual(f.models,[]);
});
test('status capability and saved provider require the actual early entry',async t=>{
    const root=await fixture(t);await fs.writeFile(path.join(root,'package.json'),'{"version":"1.19.1"}');
    await fs.writeFile(path.join(root,'public/index.html'),'<html><body><script type="module" src="script.js"></script></body></html>');
    await fs.writeFile(path.join(root,'public/script.js'),'export {};');
    await fs.mkdir(path.join(root,'users/a/extensions'),{recursive:true});await fs.writeFile(path.join(root,'users/a/settings.json'),'{}');
    await consentFixture(root, [path.join(root,'users/a')]);
    const {createService}=await import('../server/index.js');const service=await createService(root);t.after(()=>service.dispose());
    const user={directories:{root:path.join(root,'users/a'),extensions:path.join(root,'users/a/extensions')}};
    const config=await service.saveConfig(user,{providers:{activeApiStatus:'tavern'}});
    assert.equal(config.capabilities.activeApiStatus.supported,false);assert.equal(config.capabilities.activeApiStatus.reason,'早期入口尚未安装');
    assert.equal(config.providers.activeApiStatus,'native');
});

test('a superseded handler never clears the next handler spinner, including its nested status handoff',async t=>{
    const f=await patched(t),old=pending(),latest=pending();let loading=false,requests=0,stops=0;
    f.env.startStatusLoading=()=>{loading=true;};f.env.stopStatusLoading=()=>{loading=false;stops++;};
    f.env.resultCheckStatus=()=>{loading=false;f.calls.push('result');};
    f.env.fetch=()=>++requests===1?old.promise:latest.promise;
    const first=f.consumer.onConnectButtonClick({stopPropagation(){}});await tick();
    const second=f.consumer.onConnectButtonClick({stopPropagation(){}});await tick();assert.equal(loading,true);assert.equal(stops,0);
    old.resolve(Response.json({data:[{id:'obsolete'}]}));await first;assert.equal(loading,true);assert.equal(stops,0);
    latest.resolve(Response.json({data:[{id:'current'}]}));await second;assert.equal(loading,false);assert.equal(stops,0);assert.deepEqual(f.models,[[{id:'current'}]]);
});
test('an inherited spinner is released when the status child becomes obsolete while waiting for the plan',async t=>{
    const f=await patched(t),gate=pending();let loading=false;
    f.env.startStatusLoading=()=>{loading=true;f.env.globalThis.__childPlan=gate.promise;};f.env.stopStatusLoading=()=>{loading=false;};
    Object.defineProperty(f.env.globalThis,'__tavernSprintPlan',{get(){return this.__childPlan??Promise.resolve(f.env.__plan);}});
    const run=f.consumer.onConnectButtonClick({stopPropagation(){}});await tick();assert.equal(loading,true);
    f.env.oai_settings.chat_completion_source='custom';gate.resolve(f.env.__plan);await run;
    assert.equal(loading,false);assert.equal(f.requests.length,0);assert.deepEqual(f.statuses,[]);
});
test('native source cancellation releases its spinner without waiting for an obsolete proxy dialog',async t=>{
    const f=await patched(t),gate=pending();f.env.oai_settings.chat_completion_source='openai';let loading=false;
    f.env.startStatusLoading=()=>{loading=true;};f.env.stopStatusLoading=()=>{loading=false;};f.env.Popup.show.confirm=()=>gate.promise;
    const run=f.consumer.onConnectButtonClick({stopPropagation(){}});await tick();assert.equal(loading,true);
    f.change('openrouter');assert.equal(loading,false);gate.resolve(false);await run;assert.deepEqual(f.statuses,[]);
});
test('textgen cannot resume after its installed preset catalog barrier belongs to an old connection',async t=>{
    const root=await combinedFixture(t);const preset=await import('../server/preset-catalog-patch.js');
    assert.equal((await preset.installPresetCatalogPatches(root)).supported,true);assert.equal((await api.installActiveApiStatusPatch(root)).supported,true);
    const source=await fs.readFile(path.join(root,'public/scripts/textgen-settings.js'),'utf8');
    const extract=signature=>{const start=source.indexOf(signature);assert.notEqual(start,-1);return source.slice(start,source.indexOf('\n}',start)+2);};
    const f=environment(),gate=pending();f.change('openrouter','textgenerationwebui');let afterBarrier=0;
    f.env.globalThis.__tavernSprintPresetCatalog={assertActive(){},barrier:()=>gate.promise};
    f.env.sessionStorage.removeItem=()=>afterBarrier++;
    const consumer=execute(extract('async function tavernSprintBeginStatus(')+'\n'+extract('async function getStatusTextgen()'),f.env);
    const run=consumer.getStatusTextgen();await tick();assert.equal(f.requests.length,1);
    f.change('openrouter','openai');const oldStatusCount=f.statuses.length;gate.resolve();await run;
    assert.equal(afterBarrier,0);assert.equal(f.statuses.length,oldStatusCount);assert.equal(f.calls.includes('result'),false);
});

for(const mode of ['enabled-inactive','enabled-active','disabled','missing-plan','unsupported','pending'])test(`textgen type settings preserve controls and saving without disturbing the active API: ${mode}`,async t=>{
    const f=await patched(t,'textgen-settings.js');
    Object.assign(f.env,{VLLM:'vllm',APHRODITE:'aphrodite',INFERMATICAI:'infermaticai',SERVER_INPUTS:{},showSamplerControls:type=>f.calls.push(['samplers',type])});
    f.env.inputs['#textgen_type']='vllm';f.env.textgenerationwebui_settings.top_k=0;
    if(mode==='enabled-active')f.env.main_api='textgenerationwebui';
    if(mode==='disabled')f.env.__plan.providers.activeApiStatus='native';
    if(mode==='missing-plan')f.env.globalThis={};
    if(mode==='unsupported')f.env.__plan.capabilities.activeApiStatus.supported=false;
    if(mode==='pending')f.env.globalThis={__tavernSprintPlan:new Promise(()=>{})};
    else if(mode!=='missing-plan')f.env.globalThis.__tavernSprintActiveApiStatus=mode==='enabled-inactive'||mode==='enabled-active';
    f.env.BIAS_CACHE.set(f.env.BIAS_KEY,'old-bias');
    const selectedSignal=f.env.abortStatusCheck.signal;
    const nativeDollar=f.env.$;
    f.env.$=selector=>{
        const element=nativeDollar(selector),trigger=element.trigger;
        element.trigger=function(event){
            if(selector==='#main_api'&&event==='change')f.env.abortStatusCheck.abort();
            return trigger.call(this,event);
        };
        return element;
    };
    const running=f.env.handlers['#textgen_type'].call('#textgen_type');
    assert.equal(running,undefined,'configuration updates and saving remain fully synchronous');
    assert.equal(f.env.textgenerationwebui_settings.type,'vllm');assert.equal(f.env.textgenerationwebui_settings.top_k,-1);
    assert.ok(f.calls.some(call=>Array.isArray(call)&&call[0]==='samplers'&&call[1]==='vllm'));
    assert.ok(f.calls.includes('save'));assert.equal(f.env.BIAS_CACHE.has(f.env.BIAS_KEY),false);
    const connectionEvents=f.calls.filter(call=>Array.isArray(call)&&call[0]==='trigger'&&['#main_api','#api_button_textgenerationwebui'].includes(call[1]));
    if(mode==='enabled-inactive') {
        assert.deepEqual(f.statuses,[]);assert.deepEqual(connectionEvents,[]);assert.equal(selectedSignal.aborted,false);
    } else {
        assert.deepEqual(f.statuses,['no_connection']);assert.equal(selectedSignal.aborted,true);
        assert.deepEqual(connectionEvents,[['trigger','#main_api','change'],['trigger','#api_button_textgenerationwebui','click']]);
    }
});
