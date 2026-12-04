import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { activatePresetCatalog, disposePresetCatalog } from '../frontend/preset-catalog.js';
const records=JSON.parse(await fs.readFile(new URL('../server/preset-catalog-records.json',import.meta.url),'utf8'));
const helpers=JSON.parse(await fs.readFile(new URL('./fixtures/preset-execution.json',import.meta.url),'utf8'));
const code=name=>records.find(x=>x.name===name).replacement;
function helper(start){let value=helpers[start];assert.ok(value,start);for(const r of records)value=value.replaceAll(r.original,r.replacement);return value.replaceAll('export ','');}
function compile(source,expression,scope){return new Function(...Object.keys(scope),`${source}\nreturn ${expression};`)(...Object.values(scope));}
function ui(){const nodes=new Map();let current='B';function $(key){if(typeof key==='object')return key;if(!nodes.has(key)){const node={value:undefined,handler:null,val(value){if(arguments.length){this.value=value;return this;}return this.value??current;},text(value){return arguments.length?this:current;},find(){return this;},on(_event,handler){this.handler=handler;return this;},prop(){return this;},css(){return this;},sortable(){return this;},empty(){return this;},trigger(){return this;},filter(){return this;},attr(){return 'text';},is(){return false;}};nodes.set(key,node);}return nodes.get(key);}return {$,select(name){current=name;},nodes};}
async function setup(t,options={}){t.after(disposePresetCatalog);const reads=[];const body={name:'B',temperature:0.43,extensions:{bb:'full'},streaming_kobold:true,genamt:60,input_sequence:'[USER]',story_string:'story {{system}}',content:'full system prompt',post_history:'after',prefix:'<think>',suffix:'</think>',separator:'\n',json_schema:{title:'native'}};
 const client={async list(){return {items:['A','B'].map(name=>({id:name+'.json',name,revision:'r1',metadata:{namePresent:true,activation_regex:name==='B'?'model-b':null}}))};},async get(collection,id){reads.push([collection,id]);return {id,revision:'r1',body:['openai','novelai','koboldai','textgen'].includes(collection)?JSON.stringify({...body,name:id.slice(0,-5)}):{...body,name:id.slice(0,-5)}};},dispose(){}};
 const data={settings:'{}',tavernSprintLazyPresets:true},runtime=await activatePresetCatalog(data,{client,...options});return {body,client,data,runtime,reads};}
function base(ui){return {$:ui.$,power_user:{instruct:{enabled:true},context:{},sysprompt:{enabled:true},reasoning:{}},saveSettingsDebounced(){},eventSource:{emit:async()=>{}},event_types:{PRESET_CHANGED:'changed'},setGenerationParamsFromPreset(){},CSS:{supports:()=>true},resetScrollHeight:async()=>{},updateBindModelTemplatesState(){},selectMatchingContextTemplate(){},selectInstructPreset(){},migrateInstructModeSettings(){},autoFixStoryString(){}};}

test('all eight actual native selection callbacks hydrate declarations before applying real settings',async t=>{
 for(const collection of ['koboldai','novelai','textgen','openai','instruct','context','sysprompt','reasoning']){
  const {data,runtime,reads}=await setup(t),dom=ui(),scope=base(dom);let run,actual;
  if(collection==='koboldai'){
   Object.assign(scope,{koboldai_settings:data.koboldai_settings,koboldai_setting_names:{A:0,B:1},kai_settings:{extensions:{},streaming_kobold:false},defaultValues:{},sliders:[]});
   compile(helper('function loadKoboldSettingsFromPreset(preset) {')+'\n'+code('select-koboldai'),'null',scope);run=()=>dom.$('#settings_preset').handler();actual=()=>scope.kai_settings.extensions?.bb;
  }else if(collection==='novelai'){
   Object.assign(scope,{novelai_settings:data.novelai_settings,novelai_setting_names:{A:0,B:1},nai_settings:{},default_order:[],default_preamble:'',loadNovelSettingsUi(){}});
   compile(helper('export function loadNovelPreset(preset) {')+'\n'+code('select-novelai'),'null',scope);run=()=>dom.$('#settings_preset_novel').handler();actual=()=>scope.nai_settings.extensions?.bb;
  }else if(collection==='textgen'){
   Object.assign(scope,{textgenerationwebui_presets:data.textgenerationwebui_presets,textgenerationwebui_preset_names:['A','B'],textgenerationwebui_settings:{},setting_names:['extensions','json_schema'],BIAS_CACHE:new Map(),BIAS_KEY:'bias',displayLogitBias(){}});
   compile(helper('function setSettingByName(setting, value, trigger) {')+'\n'+helper('async function selectPreset(name) {')+'\n'+code('select-textgen'),'null',scope);run=()=>dom.$('#settings_preset_textgenerationwebui').handler.call(dom.$('#settings_preset_textgenerationwebui'));actual=()=>scope.textgenerationwebui_settings.extensions?.bb;
  }else if(collection==='openai'){
   Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{preset_settings_openai:'A'},migrateChatCompletionSettings(){},settingsToUpdate:{temperature:['#temp','temperature',false,false],extensions:['','extensions',false,false]},saveOpenAIPreset(){}});
   run=compile('let presetApplicationPromise=Promise.resolve();\n'+code('select-openai'),'onSettingsPresetChange',scope);actual=()=>scope.oai_settings.extensions?.bb;
  }else if(collection==='instruct'){
   Object.assign(scope,{instruct_presets:data.instruct,controls:[{property:'input_sequence',id:'input_sequence'}]});compile(code('select-instruct'),'null',scope);run=()=>dom.$('#instruct_presets').handler.call(dom.$('#instruct_presets'));actual=()=>scope.power_user.instruct.input_sequence;
  }else if(collection==='context'){
   Object.assign(scope,{context_presets:data.context,contextControls:[{property:'story_string',id:'story_string'}]});compile(code('select-context'),'null',scope);run=()=>dom.$('#context_presets').handler.call(dom.$('#context_presets'));actual=()=>scope.power_user.context.story_string;
  }else if(collection==='sysprompt'){
   Object.assign(scope,{system_prompts:data.sysprompt,$select:dom.$('#sysprompt_select'),$enabled:dom.$('#enabled'),$content:dom.$('#content'),$postHistory:dom.$('#post')});compile(code('select-sysprompt'),'null',scope);run=()=>scope.$select.handler.call(scope.$select);actual=()=>scope.power_user.sysprompt.content;
  }else{
   Object.assign(scope,{reasoning_templates:data.reasoning,UI:{$select:dom.$('#reasoning'),$prefix:dom.$('#prefix'),$suffix:dom.$('#suffix'),$separator:dom.$('#separator')}});compile(code('select-reasoning'),'null',scope);run=()=>scope.UI.$select.handler.call(scope.UI.$select);actual=()=>scope.power_user.reasoning.prefix;
  }
  const job=run();assert.equal(actual(),undefined,collection+' must not apply before body arrives');await job;await runtime.barrier();assert.equal(actual(),({instruct:'[USER]',context:'story {{system}}',sysprompt:'full system prompt',reasoning:'<think>'})[collection]??'full',collection);assert.deepEqual(reads,[[collection,'B.json']]);
 }
});

test('OpenAI native pre-apply subscribers cannot let an older selection overwrite a newer one',async t=>{
 const {data,runtime}=await setup(t),dom=ui(),scope=base(dom);let release;const waiting=new Promise(r=>release=r);scope.eventSource.emit=async(type,event)=>{if(type==='before'&&event.presetName==='A')await waiting;};scope.event_types={OAI_PRESET_CHANGED_BEFORE:'before',OAI_PRESET_CHANGED_AFTER:'after',PRESET_CHANGED:'changed'};
 Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{preset_settings_openai:''},migrateChatCompletionSettings(){},settingsToUpdate:{name:['#name','appliedName',false,false]},saveOpenAIPreset(){}});
 const entry=compile('let presetApplicationPromise=Promise.resolve();\n'+code('select-openai'),'onSettingsPresetChange',scope);dom.select('A');const first=entry();await new Promise(r=>setImmediate(r));dom.select('B');await entry();release();await first;await runtime.barrier();assert.equal(scope.oai_settings.appliedName,'B');assert.equal(scope.oai_settings.preset_settings_openai,'B');
});
test('system prompt selection does not commit after disposal during asynchronous editor sizing',async t=>{
 const {data,runtime}=await setup(t),dom=ui(),scope=base(dom);let release;scope.CSS.supports=()=>false;scope.resetScrollHeight=()=>new Promise(r=>release=r);
 Object.assign(scope,{system_prompts:data.sysprompt,$select:dom.$('#sysprompt_select'),$enabled:dom.$('#enabled'),$content:dom.$('#content'),$postHistory:dom.$('#post')});compile(code('select-sysprompt'),'null',scope);const job=scope.$select.handler.call(scope.$select);await new Promise(r=>setImmediate(r));runtime.dispose();scope.resetScrollHeight=async()=>{};release();await new Promise(r=>setImmediate(r));if(release)release();await job;assert.equal(scope.power_user.sysprompt.name,undefined);assert.equal(scope.power_user.sysprompt.content,undefined);
});
function managerSource(){return 'class NativePresetManager { constructor(apiId){this.apiId=apiId;} getSelectedPresetName(){return "A";} '+['    getPresetList(api) {','    getCompletionPresetByName(name) {','    readPresetExtensionField({ name, path }) {','    async writePresetExtensionField({ name, path, value }) {'].map(helper).join('\n')+'\n}';}
test('actual BaiBai Tools synchronous current-preset fallback and native regex fields preserve unsaved runtime values',async t=>{
 t.after(disposePresetCatalog);const dom=ui(),body={temperature:0.4,extensions:{bb:'disk'}};const data={settings:JSON.stringify({oai_settings:{preset_settings_openai:'A',temperature:0.91,extensions:{bb:'unsaved'}}}),tavernSprintLazyPresets:true};const client={async list(){return{items:['A','B'].map(name=>({id:name+'.json',name,revision:'r',metadata:{namePresent:true}}))};},async get(c,id){return{id,revision:'r',body:JSON.stringify(body)};},dispose(){}};
 const runtime=await activatePresetCatalog(data,{client});const scope={$:dom.$,oai_settings:JSON.parse(data.settings).oai_settings,openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},ensurePlainObject:x=>x,lodash:{get:(object,key,fallback)=>object[key]??fallback}};
 const manager=compile(managerSource(),'new NativePresetManager("openai")',scope);scope.getPresetManager=()=>manager;
 const read=compile(helper('function getObjectPath(source, path) {')+'\n'+helper('function readCurrentPresetExtensionField(path) {'),'readCurrentPresetExtensionField',scope);
 assert.equal(read('bb'),'unsaved');assert.equal(manager.readPresetExtensionField({path:'bb'}),'unsaved');assert.equal(scope.oai_settings.temperature,0.91);delete scope.oai_settings.extensions.bb;assert.equal(read('bb'),'disk');assert.throws(()=>manager.getCompletionPresetByName('B'),/unloaded/);
 assert.equal((await manager.getCompletionPresetByNameAsync('B')).temperature,0.4);await runtime.barrier();assert.equal(scope.oai_settings.temperature,0.91);
});

test('native PresetManager.selectPreset resolves after the complete OpenAI event chain',async t=>{
 const {data}=await setup(t),dom=ui(),scope=base(dom);let release;const wait=new Promise(r=>release=r);scope.event_types={OAI_PRESET_CHANGED_BEFORE:'before'};scope.eventSource.emit=async(type)=>{if(type==='before')await wait;};
 Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{preset_settings_openai:'A'},settingsToUpdate:{temperature:['#temperature','temperature',false,false]},migrateChatCompletionSettings(){},saveOpenAIPreset(){}});
 const native=compile('let presetApplicationPromise=Promise.resolve();'+code('select-openai')+'\nclass Manager{'+helper('    async selectPreset(value) {')+'}; function getPresetApplicationPromise(){return presetApplicationPromise;}','({change:onSettingsPresetChange,manager:new Manager()})',scope);const select=dom.$('#manager');select.trigger=()=>{native.change();return select;};native.manager.select=select;native.manager.apiId='openai';let finished=false;const job=native.manager.selectPreset('1').then(()=>finished=true);await new Promise(r=>setImmediate(r));assert.equal(finished,false);assert.equal(scope.oai_settings.temperature,undefined);release();await job;assert.equal(scope.oai_settings.temperature,0.43);
});
test('native noncurrent extension writes retain full preset fields and failed edits remain recoverable',async t=>{
 const {data}=await setup(t,{maxBytes:1}),dom=ui(),scope=base(dom);Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{extensions:{bb:'current'}},ensurePlainObject:x=>x,lodash:{get:(o,k,f)=>o[k]??f,set:(o,k,v)=>o[k]=v},saveSettings:async()=>{}});
 const manager=compile(managerSource(),'new NativePresetManager("openai")',scope);let saved;manager.savePreset=async(name,preset)=>{saved=structuredClone(preset);throw Error('save failed');};await assert.rejects(manager.writePresetExtensionField({name:'B',path:'bb',value:'edit'}),/save failed/);assert.equal(saved.temperature,0.43);assert.equal(saved.extensions.bb,'edit');assert.equal(scope.oai_settings.extensions.bb,'current');assert.equal(manager.getCompletionPresetByName('B').extensions.bb,'edit');
});
test('auto-select keeps its synchronous boolean and uses only instruct activation metadata',async t=>{
 const {data,runtime,reads}=await setup(t),dom=ui(),scope=base(dom);scope.power_user.model_templates_mappings={};Object.assign(scope,{instruct_presets:data.instruct,context_presets:data.context,controls:[{property:'input_sequence',id:'input_sequence'}],regexFromString:value=>new RegExp(value),toastr:{info(){}}});delete scope.selectInstructPreset;
 const run=compile(code('select-instruct')+'\n'+helper('export function selectInstructPreset(preset, { quiet = false, isAuto = false } = {}) {')+'\n'+helper('export function autoSelectInstructPreset(modelId) {'),'autoSelectInstructPreset',scope);
 const select=dom.$('#instruct_presets');select.trigger=()=>{select.handler.call(select);return select;};assert.equal(run('model-b'),true);assert.equal(scope.power_user.instruct.input_sequence,undefined);await runtime.barrier();assert.equal(scope.power_user.instruct.input_sequence,'[USER]');assert.deepEqual(reads,[['instruct','B.json']]);
});

test('system-prompt migration does not discard legacy settings when a necessary body read fails',async t=>{
 const {data,client}=await setup(t),scope={power_user:{instruct:{system_prompt:'legacy prompt',enabled:true,preset:'old'},sysprompt:{}},system_prompts:data.sysprompt,saveSettingsDebounced(){}};client.get=async()=>{throw Error('offline');};const migrate=compile(helper('async function migrateSystemPromptFromInstructMode() {'),'migrateSystemPromptFromInstructMode',scope);await assert.rejects(migrate(),/offline/);assert.equal(scope.power_user.instruct.system_prompt,'legacy prompt');assert.deepEqual(scope.power_user.sysprompt,{});
});
test('a save response from a disposed account cannot update native arrays after another runtime activates',async t=>{
 const {data,runtime}=await setup(t);let release;const scope={fetch:()=>new Promise(r=>release=r),getRequestHeaders:()=>({})};const manager=compile('class Manager{'+helper('    async savePreset(name, settings, { skipUpdate = false } = {}) {')+'}','new Manager()',scope);manager.apiId='openai';let updated=false;manager.updateList=()=>{updated=true;};const job=manager.savePreset('B',{temperature:0.6});await Promise.resolve();runtime.dispose();await setup(t);release({ok:true,json:async()=>({name:'B'})});await assert.rejects(job,{name:'AbortError'});assert.equal(updated,false);assert.ok(data.openai_settings[1].__tavernSprintPreset);
});
test('text-generation selection barrier includes its native PRESET_CHANGED subscribers',async t=>{
 const {data,runtime}=await setup(t),dom=ui(),scope=base(dom);let release;const subscriber=new Promise(r=>release=r);scope.eventSource.emit=()=>subscriber;Object.assign(scope,{textgenerationwebui_presets:data.textgenerationwebui_presets,textgenerationwebui_preset_names:['A','B'],textgenerationwebui_settings:{},setting_names:['extensions'],BIAS_CACHE:new Map(),BIAS_KEY:'bias',displayLogitBias(){}});
 compile(helper('function setSettingByName(setting, value, trigger) {')+'\n'+helper('async function selectPreset(name) {')+'\n'+helper("$('#settings_preset_textgenerationwebui').on('change', async function () {"),'null',scope);const node=dom.$('#settings_preset_textgenerationwebui');const job=node.handler.call(node);let finished=false;const waiting=runtime.wait('textgen').then(()=>finished=true);await new Promise(r=>setImmediate(r));assert.equal(finished,false);release();await job;await waiting;assert.equal(finished,true);
});
test('native OpenAI export fetches and exports the complete unloaded 8 MiB preset',async t=>{
 const {data,client,reads}=await setup(t),dom=ui();const payload='x'.repeat(8*1024*1024);client.get=async(c,id)=>{reads.push([c,id]);return{id,revision:'r',body:JSON.stringify({temperature:0.6,prompts:[{identifier:'large',content:payload}],extensions:{bb:'exported'}})};};let output;const scope={$:dom.$,oai_settings:{preset_settings_openai:'B'},openai_setting_names:{A:0,B:1},openai_settings:data.openai_settings,sensitiveFields:[],settingsToUpdate:{},Popup:class{async show(){}},POPUP_TYPE:{TEXT:'text'},renderTemplateAsync:async()=>'<export>',eventSource:{emit:async(_type,preset)=>{preset.exportHook=true;}},event_types:{OAI_PRESET_EXPORT_READY:'export'},download:(value,name)=>{output={value:JSON.parse(value),name};}};
 const run=compile(helper('async function onExportPresetClick() {'),'onExportPresetClick',scope);await run();assert.equal(output.name,'B.json');assert.equal(output.value.prompts[0].content,payload);assert.equal(output.value.extensions.bb,'exported');assert.equal(output.value.exportHook,true);assert.deepEqual(reads,[['openai','B.json']]);
});

test('native reasoning migration reads only its default template and preserves configured formatting',async t=>{
 const {data,reads}=await setup(t,{maxBytes:1}),dom=ui(),scope={reasoning_templates:[],power_user:{reasoning:{prefix:'<think>',suffix:'</think>',separator:'\n'}},DEFAULT_REASONING_TEMPLATE:'A',UI:{$select:dom.$('#reasoning')},$:key=>{const node=dom.$(key);node.appendTo=()=>node;return node;},saveSettingsDebounced(){}};
 const run=compile(helper('export async function loadReasoningTemplates(data) {'),'loadReasoningTemplates',scope);await run(data);assert.deepEqual(reads,[['reasoning','A.json']]);assert.equal(scope.power_user.reasoning.name,'A');assert.equal(scope.power_user.reasoning.prefix,'<think>');assert.ok(scope.reasoning_templates[0].__tavernSprintPreset);
});
test('native chat-bound auto-selection returns its application promise to CHAT_CHANGED subscribers',async t=>{
 await setup(t);let release;const pending=new Promise(r=>release=r);const manager={findPreset:()=>1,getSelectedPreset:()=>0,selectPreset:()=>pending};const run=compile(helper('function autoSelectPreset() {'),'autoSelectPreset',{getPresetManager:()=>manager,main_api:'openai',selected_group:null,characters:[{name:'B'}],this_chid:0,console:{log(){},debug(){}}});const result=run();assert.equal(result,pending);release();await result;
});
test('native regex authorization can reload chat and execute a QR slash command without waiting on its parent selection',async t=>{
 const {data}=await setup(t),dom=ui(),scope=base(dom);let ran=false,reloaded=false;
 const qrSources=JSON.parse(await fs.readFile(new URL('./fixtures/quick-reply-native.json',import.meta.url),'utf8'));
 const autoSource=qrSources['src/AutoExecuteHandler.js'].replace(/^import .*;\n/gm,'').replaceAll('export ','');
 const runSlash=compile('return async function(){'+code('slash-barrier')+'};','undefined',{executor:{command:{callback:async()=>{ran=true;return 'done';}}},args:{},value:''}).bind({scope:{}});
 const Auto=compile(autoSource,'AutoExecuteHandler',{warn:error=>{throw error;}});const auto=new Auto({isEnabled:true,config:{setList:[{set:{qrList:[{executeOnChatChange:true,preventAutoExecute:true,execute:runSlash}]}}]}});
 const regex=compile(helper('async function checkPresetEmbeddedRegexScripts() {'),'checkPresetEmbeddedRegexScripts',{getCurrentPresetAPI:()=> 'openai',getCurrentPresetName:()=> 'B',getScriptsByType:()=>[{disabled:false}],SCRIPT_TYPES:{PRESET:'preset'},isPresetScriptsAllowed:()=>false,accountStorage:{getItem:()=>false,setItem(){}},renderExtensionTemplateAsync:async()=>'',callGenericPopup:async()=>true,POPUP_TYPE:{CONFIRM:'confirm'},allowPresetScripts(){},getCurrentChatId:()=> 'chat',reloadCurrentChat:async()=>{reloaded=true;await auto.handleChatChanged();},loadRegexScripts:async()=>{}});
 scope.event_types={OAI_PRESET_CHANGED_BEFORE:'before',OAI_PRESET_CHANGED_AFTER:'after',PRESET_CHANGED:'preset'};scope.eventSource.emit=async type=>{if(type==='preset')await regex();};Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{preset_settings_openai:'A'},settingsToUpdate:{temperature:['#temp','temperature',false,false]},migrateChatCompletionSettings(){},saveOpenAIPreset(){}});
 const select=compile('let presetApplicationPromise=Promise.resolve();'+code('select-openai'),'onSettingsPresetChange',scope);
 let timer;const status=await Promise.race([select().then(()=> 'done'),new Promise(resolve=>{timer=setTimeout(()=>resolve('deadlocked'),50);})]);clearTimeout(timer);assert.equal(status,'done');assert.equal(reloaded,true);assert.equal(ran,true);assert.equal(scope.oai_settings.temperature,0.43);
});
function disposeOnResolution(runtime, method) {
 const original=runtime[method].bind(runtime);
 runtime[method]=(...args)=>{const result=original(...args);result.then(()=>runtime.dispose(),()=>{});return result;};
}
for(const operation of ['read','write'])test(`noncurrent extension ${operation} rejects disposal after lookup without exposing or mutating fields`,async t=>{
 const {data,runtime}=await setup(t),dom=ui(),scope=base(dom);Object.assign(scope,{openai_settings:data.openai_settings,openai_setting_names:{A:0,B:1},oai_settings:{extensions:{bb:'current'}},ensurePlainObject:x=>x,lodash:{get:(o,k,f)=>o[k]??f,set:(o,k,v)=>o[k]=v},saveSettings:async()=>{}});
 const manager=compile(managerSource(),'new NativePresetManager("openai")',scope);let saved=false;manager.savePreset=async()=>{saved=true;};
 // Let the real edit owner acquire its pin before closing specifically at the getter boundary.
 const get=manager.getCompletionPresetByNameAsync.bind(manager);manager.getCompletionPresetByNameAsync=(...args)=>{const p=get(...args);p.then(()=>runtime.dispose());return p;};
 await assert.rejects(operation==='read'?manager.readPresetExtensionFieldAsync({name:'B',path:'bb'}):manager.writePresetExtensionField({name:'B',path:'bb',value:'changed'}),{name:'AbortError'});assert.equal(saved,false);assert.equal(scope.openai_settings[1].extensions.bb,'full');
});
test('system-prompt migration keeps legacy fields when disposed immediately after content lookup',async t=>{
 const {data,runtime}=await setup(t),scope={power_user:{instruct:{system_prompt:'full system prompt',enabled:true,preset:'old'},sysprompt:{}},system_prompts:data.sysprompt,saveSettingsDebounced(){}};disposeOnResolution(runtime,'findContent');const run=compile(helper('async function migrateSystemPromptFromInstructMode() {'),'migrateSystemPromptFromInstructMode',scope);
 await assert.rejects(run(),{name:'AbortError'});assert.equal(scope.power_user.instruct.system_prompt,'full system prompt');assert.deepEqual(scope.power_user.sysprompt,{});
});
test('reasoning migration rejects disposal immediately after the default body resolves',async t=>{
 const {data,runtime}=await setup(t),dom=ui(),scope={reasoning_templates:[],power_user:{reasoning:{prefix:'<think>',suffix:'</think>',separator:'\n'}},DEFAULT_REASONING_TEMPLATE:'A',UI:{$select:dom.$('#reasoning')},$:key=>{const node=dom.$(key);node.appendTo=()=>node;return node;},saveSettingsDebounced(){}};disposeOnResolution(runtime,'read');const run=compile(helper('export async function loadReasoningTemplates(data) {'),'loadReasoningTemplates',scope);
 await assert.rejects(run(data),{name:'AbortError'});assert.equal(scope.power_user.reasoning.name,undefined);
});
test('slash callback does not run when disposal follows the application barrier in the adjacent microtask',async t=>{
 const {runtime}=await setup(t);disposeOnResolution(runtime,'barrier');let ran=false;
 const run=compile('return async function(){'+code('slash-barrier')+'};','undefined',{executor:{command:{callback:async()=>{ran=true;return 'secret';}}},args:{},value:''}).bind({scope:{}});
 await assert.rejects(run(),{name:'AbortError'});assert.equal(ran,false);
});
test('slash result is not committed when disposal follows the callback promise',async t=>{
 const {runtime}=await setup(t),state={scope:{pipe:'prior'}};
 const callback=()=>{const result=Promise.resolve('old account result');result.then(()=>runtime.dispose());return result;};
 const run=compile('return async function(){'+code('slash-barrier')+'};','undefined',{executor:{command:{callback}},args:{},value:''}).bind(state);
 await assert.rejects(run(),{name:'AbortError'});assert.equal(state.scope.pipe,'prior');
});
