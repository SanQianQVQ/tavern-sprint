import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
import {prepareCharacterBackground} from '../frontend/character-background.js';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {CHARACTERS_ORIGINAL,CHARACTERS_PATCHED} from '../server/startup-patch.js';
import {installCharacterCatalogPatch,characterCatalogPatchStatus} from '../server/character-catalog-patch.js';
import {installCharacterBackgroundPatch,removeCharacterBackgroundPatch,characterBackgroundPatchStatus,CHARACTER_BACKGROUND_FILES} from '../server/character-background-patch.js';

test('complete native modules support reversible two-stage patches, deferred extensions and safe group validation', {skip:!process.env.SILLYTAVERN_ROOT}, async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'background-native-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const originals=new Map();
 for(const file of CHARACTER_BACKGROUND_FILES){let source=await fs.readFile(path.join(process.env.SILLYTAVERN_ROOT,file),'utf8');if(file==='public/script.js')source=source.replace(CHARACTERS_ORIGINAL,CHARACTERS_PATCHED).replace('        const getData = await response.json();\n        for (let i = 0; i < getData.length; i++) {','        const getData = tavernSprintResult ? tavernSprintResult.data : await response.json();\n        for (let i = 0; i < getData.length; i++) {');const target=path.join(root,file);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,source);}
 assert.equal((await installCharacterCatalogPatch(root)).supported,true);
 for(const file of CHARACTER_BACKGROUND_FILES)originals.set(file,await fs.readFile(path.join(root,file),'utf8'));
 const installed=await installCharacterBackgroundPatch(root);assert.equal(installed.supported,true,installed.reason);
 assert.equal((await characterBackgroundPatchStatus(root)).supported,true);assert.equal((await characterCatalogPatchStatus(root)).supported,true);
 assert.equal((await installCharacterBackgroundPatch(root)).supported,true);
 await fs.writeFile(path.join(root,'package.json'),'{"type":"module"}');
 for(const file of CHARACTER_BACKGROUND_FILES)execFileSync(process.execPath,['--check',path.join(root,file)]);
 const groupSource=await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8');
 const body=groupSource.slice(groupSource.indexOf('async function validateGroup(group) {'),groupSource.indexOf('/**\n * Loads the chat messages for a specific group.'));
 const characters=[{avatar:'a.png',name:'A'}],group={id:'g',members:['a.png','z.png'],chats:['one']};let saved=0;
 const globals={__tavernSprintCharacterBackground:{complete:false,ensure:async ids=>{assert.deepEqual(ids,group.members);characters.push({avatar:'z.png',name:'Z'});}}};
 const validate=new Function('globalThis','characters','editGroup','onlyUnique','t','toastr',`${body};return validateGroup;`)(globals,characters,()=>{saved++;},(x,i,a)=>a.indexOf(x)===i,x=>x.join(''),{warning:()=>assert.fail('No missing-member warning')});
 await validate(group);assert.deepEqual(group.members,['a.png','z.png']);assert.equal(saved,0);
 const extSource=await fs.readFile(path.join(root,'public/scripts/extensions.js'),'utf8');
 const extBody=extSource.slice(extSource.indexOf('export async function loadExtensionSettings('),extSource.indexOf('export function doDailyExtensionUpdatesCheck(')).replace('export async','async');
 const events=[],settings={};let activated=0;
 const gate={complete:false,controller:new AbortController(),deferred:[]};
 const load=new Function('globalThis','extension_settings','$','eventSource','event_types','discoverExtensions','getManifests','activateExtensions',`let extensionNames,extensionTypes,manifests;${extBody};return loadExtensionSettings;`)({__tavernSprintCharacterBackground:gate},settings,()=>({val(){return this;},prop(){return this;}}),{emit:async event=>events.push(event)},{EXTENSIONS_FIRST_LOAD:'first',EXTENSION_SETTINGS_LOADED:'loaded'},async()=>[],async()=>({}),async()=>{activated++;});
 await load({extension_settings:{custom:'retained'}},false,false);assert.equal(settings.custom,'retained');assert.equal(activated,0);assert.deepEqual(events,[]);
 gate.complete=true;await gate.deferred[0]();assert.equal(activated,1);assert.deepEqual(events,['first','loaded']);
 // Exercise the actual patched native selection while clearChat is suspended.
 const coreSource=await fs.readFile(path.join(root,'public/script.js'),'utf8');
 const selectBody=coreSource.slice(coreSource.indexOf('// TavernSprint background characters transaction-select begin'),coreSource.indexOf('function getBackBlock()')).replace('export async','async');
 const attachStart=coreSource.indexOf('// TavernSprint background characters attach begin');
 const attachBody=coreSource.slice(attachStart,coreSource.indexOf('        if (previousAvatar) {',attachStart));
 const dom=new JSDOM('',{url:'http://localhost/'});t.after(()=>dom.window.close());dom.window.__tavernSprintPlan=Promise.resolve({providers:{characterCatalog:'tavern'},capabilities:{characterCatalog:{supported:true,background:true}}});
 const background=await prepareCharacterBackground({globals:dom.window});let nativeHooks,releaseClear;
 background.attach=async hooks=>{nativeHooks=hooks;};
 const clearPending=new Promise(resolve=>{releaseClear=resolve;});
 const nativeCharacters=[{avatar:'a.png',name:'A',shallow:true},{avatar:'b.png',name:'B',shallow:true},{avatar:'c.png',name:'C',shallow:true}];
 const context=vm.createContext({globalThis:dom.window,characters:nativeCharacters,tavernSprintCatalog:{background},DOMPurify:{sanitize:x=>x},humanizedDateTime:()=>'',is_send_press:false,is_group_generating:false,isChatSaving:false,this_chid:undefined,selected_group:null,setCharacterName:()=>{},resetSelectedGroup:()=>{},clearChat:()=>clearPending,cancelTtsPlay:()=>{},getChat:async()=>{},delay:()=>new Promise(resolve=>setTimeout(resolve,1)),getGroups:async()=>{},printCharacters:async()=>{}});
 vm.runInContext(`function setCharacterId(id){this_chid=id;} ${selectBody}`,context);
 await vm.runInContext(`(async()=>{${attachBody}})()`,context);
 const selecting=vm.runInContext('selectCharacterById(1)',context);assert.equal(background.transactions,1);
 let committed=false;const committing=nativeHooks.commitComplete(['b.png','c.png']).then(()=>{committed=true;});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(committed,false);assert.equal(nativeCharacters.length,3);
 releaseClear();await selecting;await committing;
 assert.equal(nativeCharacters[context.this_chid].avatar,'b.png');assert.deepEqual(nativeCharacters.map(x=>x.avatar),['b.png','c.png']);assert.equal(background.transactions,0);
 // Command processing may wait for the complete directory. It must not own
 // the long generation transaction that final directory commit waits for.
 const generationStart=coreSource.includes('// TavernSprint background characters transaction-generate begin') ? coreSource.indexOf('// TavernSprint background characters transaction-generate begin') : coreSource.indexOf('export async function Generate(');
 const generationSource=coreSource.slice(generationStart,coreSource.indexOf('//MARK: Generate() ends')).replace('export async','async');
 const duplicateSource=coreSource.slice(coreSource.indexOf('export async function duplicateCharacter('),coreSource.indexOf('function setInContextMessages(')).replace('export async','async');
 const renameSource=coreSource.slice(coreSource.indexOf('export async function renameCharacter('),coreSource.indexOf('async function renamePastChats(')).replace('export async','async');
 const slashSource=await fs.readFile(path.join(process.env.SILLYTAVERN_ROOT,'public/scripts/slash-commands.js'),'utf8');
 const createSource=slashSource.slice(slashSource.indexOf('async function createCharacterCallback('),slashSource.indexOf('async function updateCharacterCallback('));
 const openGroupSource=groupSource.slice(groupSource.indexOf('// TavernSprint background characters transaction-open-group begin'),groupSource.indexOf('// TavernSprint background characters transaction-peek begin')).replace('export async','async');
 const refreshHeader=coreSource.slice(coreSource.indexOf('// TavernSprint background characters refresh begin'),coreSource.indexOf('// TavernSprint background characters refresh end')).replace('export async','async')+'}';
 for(const command of ['duplicate','create','rename','legacy-group','generate']) {
  const commandDom=new JSDOM('',{url:'http://localhost/'});t.after(()=>commandDom.window.close());commandDom.window.__tavernSprintPlan=dom.window.__tavernSprintPlan;
  const phase=await prepareCharacterBackground({globals:commandDom.window});phase.attached=true;let phaseHooks,releaseGeneration,unshallowProtected=false;
  phase.attach=async hooks=>{phaseHooks=hooks;};const generationPending=new Promise(resolve=>{releaseGeneration=resolve;});
  const sandbox=vm.createContext({globalThis:commandDom.window,console:{log(){},debug(){}},AbortController,characters:[{avatar:'a.png',name:'A'}],this_chid:0,tavernSprintCatalog:{background:phase},DOMPurify:{sanitize:x=>x},humanizedDateTime:()=>'',is_send_press:false,is_group_generating:false,isChatSaving:false,unshallowCharacter:async()=>{unshallowProtected=phase.transactions>0;},setGenerationProgress:()=>{},generation_started:null,abortController:null,power_user:{instruct:{enabled:false}},main_api:'openai',eventSource:{emit:async event=>{if(event==='after'&&command==='generate')await generationPending;}},event_types:{GENERATION_STARTED:'started',GENERATION_AFTER_COMMANDS:'after',CHARACTER_DUPLICATED:'duplicate'},$:()=>({val:()=>command}),fetch:async()=>({ok:true,json:async()=>({path:'copy.png',avatar:'a.png'}),text:async()=>'created.png'}),getRequestHeaders:()=>({}),toastr:{success(){}},t:x=>x.join(''),delay:()=>new Promise(resolve=>setTimeout(resolve,1)),getGroups:async()=>{},printCharacters:async()=>{},unblockGeneration(){},isHordeGenerationNotAllowed:()=>true,isTrueBoolean:x=>x===true,isFalseBoolean:x=>x===false,getCharaFilename:()=>'',renameTagKey(){},world_info:{},extension_settings:{note:{}},active_character:null,renameGroupMember:async()=>{},selectCharacterById:async()=>{},groups:[{id:'legacy'}],selected_group:command==='legacy-group'?'legacy':null,select_group_chats(){},location:{reload:()=>assert.fail('Native rename must finish')}});
  vm.runInContext(`function setCharacterId(id){this_chid=id;} async function selectCharacterById(id){this_chid=id;} ${duplicateSource}\n${createSource}\n${renameSource}\n${openGroupSource}\n${refreshHeader}\n${generationSource}`,sandbox);
  sandbox.processCommands=async()=>{if(command==='generate')return false;if(command==='duplicate')await vm.runInContext('duplicateCharacter({silent:true})',sandbox);else if(command==='create')await vm.runInContext('createCharacterCallback({name:"Created",select:false})',sandbox);else if(command==='rename')await vm.runInContext('renameCharacter("Renamed",{silent:true,renameChats:false})',sandbox);else await vm.runInContext('openGroupById("legacy")',sandbox);return true;};
  await vm.runInContext(`(async()=>{${attachBody}})()`,sandbox);
  let generated=false,finished=false;
  const generating=vm.runInContext('Generate("normal")',sandbox).then(()=>{generated=true;});generating.catch(()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(unshallowProtected,true,'Unshallow retains an identity transaction');
  assert.equal(phase.transactions,command==='generate'?1:0,`${command} command must not block readiness`);
  const committing=phaseHooks.commitComplete(['a.png']).then(()=>{finished=true;});
  await new Promise(resolve=>setImmediate(resolve));
  if(command==='generate'){assert.equal(finished,false);releaseGeneration();await generating;}
  await committing;phase.complete=true;phase.resolveReady();await generating;
  assert.equal(generated,true);assert.equal(phase.transactions,0);
 }
 await removeCharacterBackgroundPatch(root);
 for(const file of CHARACTER_BACKGROUND_FILES)assert.equal(await fs.readFile(path.join(root,file),'utf8'),originals.get(file));
});
