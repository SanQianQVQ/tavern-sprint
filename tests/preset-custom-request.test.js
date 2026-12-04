import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { PRESET_CATALOG_PATCH_FILES } from '../server/preset-catalog-patch.js';
import { activatePresetCatalog, disposePresetCatalog } from '../frontend/preset-catalog.js';
// Complete, unmodified SillyTavern 1.19.1 modules; compressed only to keep the fixture compact.
const originals=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/preset-full-modules.json.gz',import.meta.url))).toString('utf8'));
assert.deepEqual(Object.keys(originals).sort(),[...PRESET_CATALOG_PATCH_FILES].sort(),'every patched module requires a full-source ESM regression');
const records=JSON.parse(await fs.readFile(new URL('../server/preset-catalog-records.json',import.meta.url),'utf8'));
const methods=JSON.parse(await fs.readFile(new URL('./fixtures/preset-execution.json',import.meta.url),'utf8'));
function patch(source,file){for(const r of records.filter(r=>!file||r.file===file))source=source.replaceAll(r.original,r.replacement);return source;}
function compile(source,expression,scope){return new Function(...Object.keys(scope),source.replace(/^import .*;\n/gm,'').replaceAll('export ','')+'\nreturn '+expression+';')(...Object.values(scope));}
for(const[file,source]of Object.entries(originals))test(`complete patched ESM module parses: ${file}`,t=>{
 const checked=spawnSync(process.execPath,['--input-type=module','--check'],{input:patch(source,file),encoding:'utf8'});assert.ifError(checked.error);t.diagnostic(JSON.stringify({file,exitCode:checked.status,signal:checked.signal}));assert.equal(checked.status,0,`${file}\n${checked.stderr}`);
});
async function setup(t){
 t.after(disposePresetCatalog);const reads=[],data={settings:JSON.stringify({power_user:{instruct:{preset:'Current'}}}),tavernSprintLazyPresets:true};
 const bodies={instruct:{Current:{name:'Current',input_sequence:'[CURRENT]',output_sequence:'[/CURRENT]',stop_sequence:'[STOP]'},Other:{name:'Other',input_sequence:'[OTHER FULL]',output_sequence:'[/OTHER FULL]',stop_sequence:'[OTHER STOP]',extensions:{payload:'not metadata'}}},textgen:{Other:{temp:0.37,genamt:77}},openai:{Other:{temperature:0.68,prompts:[{content:'full named preset'}]}}};
 const client={async list(collection){return{items:(bodies[collection]?Object.keys(bodies[collection]):[]).map(name=>({id:name+'.json',name,revision:'r1',metadata:{namePresent:true}})),failed:[]};},async get(collection,id){reads.push([collection,id]);const body=structuredClone(bodies[collection][id.slice(0,-5)]);return{id,revision:'r1',body:['textgen','openai'].includes(collection)?JSON.stringify(body):body};},dispose(){}};
 const runtime=await activatePresetCatalog(data,{client});const scope={instruct_presets:data.instruct,power_user:{instruct:{}},textgenerationwebui_presets:data.textgenerationwebui_presets,textgenerationwebui_preset_names:data.textgenerationwebui_preset_names,textgen_settings:{},openai_settings:data.openai_settings,openai_setting_names:{Other:0},oai_settings:{}};
 const managerCode='class NativeManager{constructor(apiId){this.apiId=apiId;}'+['    getPresetList(api) {','    getCompletionPresetByName(name) {'].map(key=>patch(methods[key])).join('\n')+'}';const Manager=compile(managerCode,'NativeManager',scope);const managers={instruct:new Manager('instruct'),textgenerationwebui:new Manager('textgenerationwebui'),openai:new Manager('openai')};
 const formatScope={getPresetManager:api=>managers[api],name1:'User',name2:'Assistant',formatInstructModeChat:(_name,content,_user,_system,_force,_n1,_n2,_last,preset)=>preset.input_sequence+content,formatInstructModePrompt:(_name,_imp,_bias,_n1,_n2,_quiet,_last,preset)=>preset.output_sequence,getInstructStoppingSequences:({customInstruct})=>[customInstruct.stop_sequence],getTextGenServer:()=> 'http://local',textgenerationwebui_settings:{},setting_names:['temp'],createTextGenGenerationData:(settings,_model,prompt,genamt)=>({temperature:settings.temp,prompt,max_tokens:genamt}),oai_settings:{},settingsToUpdate:{temperature:['','temperature'],prompts:['','prompts']},createGenerationParameters:async settings=>({generate_data:{temperature:settings.temperature,prompts:settings.prompts}})};
 const services=compile(patch(originals['public/scripts/custom-request.js'],'public/scripts/custom-request.js'),'({TextCompletionService,ChatCompletionService})',formatScope);return{...services,reads,data,bodies,runtime,managers};
}
test('synchronous prompt formatting preserves current-name and explicit-object return types',async t=>{
 const {TextCompletionService:Text,data,reads}=await setup(t),messages=[{role:'user',content:'hello'}];const current=Text.constructPrompt(messages,'Current');assert.equal(current,'[CURRENT]hello[/CURRENT]');assert.equal(typeof current,'string');const explicit={input_sequence:'[OBJECT]',output_sequence:'[/OBJECT]'};assert.equal(Text.constructPrompt(messages,explicit),'[OBJECT]hello[/OBJECT]');assert.deepEqual(explicit,{input_sequence:'[OBJECT]',output_sequence:'[/OBJECT]'});assert.deepEqual(reads,[['instruct','Current.json']]);assert.ok(data.instruct[1].__tavernSprintPreset);assert.throws(()=>Text.constructPrompt(messages,'Other'),/getCompletionPresetByNameAsync|constructPromptAsync/);
});
test('native processRequest hydrates noncurrent instruct and model presets before formatting and sending',async t=>{
 const {TextCompletionService:Text,reads}=await setup(t);let sent;Text.sendRequest=async data=>{sent=data;return {content:'response'};};await Text.processRequest({prompt:[{role:'user',content:'question'}],api_type:'koboldcpp'},{instructName:'Other',presetName:'Other'},false);assert.equal(sent.prompt,'[OTHER FULL]question[/OTHER FULL]');assert.deepEqual(sent.stopping_strings,['[OTHER STOP]']);assert.equal(sent.temperature,0.37);assert.equal(sent.max_tokens,77);assert.deepEqual(reads,[['instruct','Current.json'],['instruct','Other.json'],['textgen','Other.json']]);
});
test('explicit async prompt entry points hydrate noncurrent names and connection-profile templates',async t=>{
 const {TextCompletionService:Text,reads}=await setup(t),messages=[{role:'user',content:'question'}];assert.equal(typeof Text.constructPromptAsync,'function');
 const context={TextCompletionService:Text,extensionSettings:{disabledExtensions:[],connectionManager:{profiles:[{id:'remote',api:'text',instruct:'Other'},{id:'chat',api:'chat'}]}},CONNECT_API_MAP:{text:{selected:'textgenerationwebui',type:'koboldcpp'},chat:{selected:'openai',source:'custom'}}};const Connection=compile(patch(originals['public/scripts/extensions/shared.js'],'public/scripts/extensions/shared.js'),'ConnectionManagerRequestService',{SillyTavern:{getContext:()=>context},t:strings=>strings[0]});
 assert.equal(typeof Connection.constructPromptAsync,'function');assert.throws(()=>Connection.constructPrompt(messages,'remote'),/getCompletionPresetByNameAsync|constructPromptAsync/);assert.equal(await Connection.constructPromptAsync(messages,'remote'),'[OTHER FULL]question[/OTHER FULL]');assert.equal(Connection.constructPrompt(messages,'remote'),'[OTHER FULL]question[/OTHER FULL]');assert.equal(await Text.constructPromptAsync(messages,'Other'),'[OTHER FULL]question[/OTHER FULL]');assert.equal(Connection.constructPrompt(messages,'chat'),messages);assert.equal(await Connection.constructPromptAsync(messages,'chat'),messages);assert.deepEqual(reads,[['instruct','Current.json'],['instruct','Other.json']]);
});

test('native chat request awaits a noncurrent complete preset before payload conversion',async t=>{
 const {ChatCompletionService:Chat,reads}=await setup(t);let sent;Chat.sendRequest=async data=>{sent=data;return {content:'response'};};await Chat.processRequest({messages:[{role:'user',content:'question'}],chat_completion_source:'custom'},{presetName:'Other'},false);assert.equal(sent.temperature,0.68);assert.deepEqual(sent.prompts,[{content:'full named preset'}]);assert.deepEqual(reads,[['instruct','Current.json'],['openai','Other.json']]);
});

function disposeAfter(promise, runtime) {
 promise.then(() => runtime.dispose());
 return promise;
}
test('async formatter rejects disposal between a real manager lookup and its continuation', async t => {
 const {TextCompletionService:Text,runtime,managers}=await setup(t);
 const lookup=managers.instruct.getCompletionPresetByNameAsync.bind(managers.instruct);
 managers.instruct.getCompletionPresetByNameAsync=name=>disposeAfter(lookup(name),runtime);
 await assert.rejects(Text.constructPromptAsync([{role:'user',content:'secret'}],'Other'),{name:'AbortError'});
});
test('connection formatter checks its captured runtime after the nested formatter resolves', async t => {
 const {TextCompletionService:Text,runtime}=await setup(t);
 const context={TextCompletionService:Text,extensionSettings:{disabledExtensions:[],connectionManager:{profiles:[{id:'remote',api:'text',instruct:'Other'}]}},CONNECT_API_MAP:{text:{selected:'textgenerationwebui',type:'koboldcpp'}}};
 const Connection=compile(patch(originals['public/scripts/extensions/shared.js'],'public/scripts/extensions/shared.js'),'ConnectionManagerRequestService',{SillyTavern:{getContext:()=>context},t:strings=>strings[0]});
 const format=Text.constructPromptAsync.bind(Text);
 Text.constructPromptAsync=(...args)=>{const result=format(...args);result.then(()=>{runtime.dispose();globalThis.__tavernSprintPresetCatalog={assertActive(){},dispose(){}};});return result;};
 await assert.rejects(Connection.constructPromptAsync([{role:'user',content:'secret'}],'remote'),{name:'AbortError'});
});
for(const api of ['instruct','textgenerationwebui','openai'])test(`native request rejects disposal just after ${api} lookup before sending`,async t=>{
 const {TextCompletionService:Text,ChatCompletionService:Chat,runtime,managers}=await setup(t);
 const lookup=managers[api].getCompletionPresetByNameAsync.bind(managers[api]);
 managers[api].getCompletionPresetByNameAsync=name=>disposeAfter(lookup(name),runtime);
 const Service=api==='openai'?Chat:Text;let sent=false;Service.sendRequest=async()=>{sent=true;return{content:'secret'};};
 const data=api==='openai'?{messages:[],chat_completion_source:'custom'}:{prompt:[{role:'user',content:'secret'}],api_type:'koboldcpp'};
 const options=api==='instruct'?{instructName:'Other'}:{presetName:'Other'};
 await assert.rejects(Service.processRequest(data,options,false),{name:'AbortError'});assert.equal(sent,false);
});
test('chat request rejects disposal after asynchronous payload conversion before sending',async t=>{
 const {ChatCompletionService:Chat,runtime}=await setup(t);const convert=Chat.presetToGeneratePayload.bind(Chat);let sent=false;
 Chat.presetToGeneratePayload=(...args)=>disposeAfter(convert(...args),runtime);Chat.sendRequest=async()=>{sent=true;return{content:'secret'};};
 await assert.rejects(Chat.processRequest({messages:[],chat_completion_source:'custom'},{presetName:'Other'},false),{name:'AbortError'});assert.equal(sent,false);
});

for(const type of ['TextCompletionService','ChatCompletionService'])test(`${type} rejects disposal while awaiting a response`,async t=>{
 const state=await setup(t),Service=state[type];
 Service.sendRequest=()=>disposeAfter(Promise.resolve({content:'secret'}),state.runtime);
 await assert.rejects(Service.processRequest(type==='TextCompletionService'?{prompt:'hello',api_type:'koboldcpp'}:{messages:[],chat_completion_source:'custom'},{},false),{name:'AbortError'});
});
test('async formatters and requests reject an already closed runtime at entry',async t=>{
 const {TextCompletionService:Text,ChatCompletionService:Chat,runtime}=await setup(t);runtime.dispose();
 await assert.rejects(Text.constructPromptAsync([],{input_sequence:'secret'}),{name:'AbortError'});
 await assert.rejects(Text.processRequest({prompt:'hello'},{},false),{name:'AbortError'});
 await assert.rejects(Chat.processRequest({messages:[]},{},false),{name:'AbortError'});
});
