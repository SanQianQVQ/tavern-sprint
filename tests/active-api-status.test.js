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
        const extra=file.endsWith('/horde.js')?"import {\n    amount_gen,\n} from '../script.js';\n":file.endsWith('/nai-settings.js')?"import {\n    abortStatusCheck,\n} from '../script.js';\n":'';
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
        $:selector=>({empty(){},val:()=>env.inputs?.[selector]??'',prop(){},on(event, fn){env.handlers[selector]=fn;}}),POLLLINATIONS_ENDPOINT:{AUTHENTICATED:'auth'},POLLINATIONS_ENDPOINT:{AUTHENTICATED:'auth',ANONYMOUS:'anon'},
        SECRET_KEYS:new Proxy({}, {get:(_,key)=>key}),secret_state:new Proxy({}, {get:()=>true}),writeSecret:async()=>{},startStatusLoading:()=>calls.push('loading'),saveSettingsDebounced:()=>calls.push('save'),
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
