import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const api=await import('../server/character-behavior-patch.js').catch(()=>({}));
const sources=JSON.parse(await fs.readFile(new URL('./fixtures/character-native.json',import.meta.url),'utf8'));
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'character-behavior-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 for(const [file,source] of Object.entries(sources)){await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),source);}
 return root;
}
function compile(source,name,scope){
 const code=source.replaceAll('export ', '').replaceAll('import(', 'importModule(');
 return new Function(...Object.keys(scope),`${code}\nreturn ${name};`)(...Object.values(scope));
}
function hydrationScope(characters,{enabled=true,fail=false}={}){
 let reads=0;return {reads:()=>reads,values:{characters,this_chid:undefined,globalThis:enabled?{__tavernSprintCharacterSearch:{}}:{},
  importModule:async()=>({unshallowCharacter:async index=>{reads++;if(fail)throw Error('body read failed');characters[index]={...characters[index],shallow:false,description:'Original {{char}} description',data:{personality:'patient archivist',extensions:{talkativeness:0.83}}};}}),
  findChar:({name})=>characters.find(c=>c.name===name),toastr:{warning(){},success(){}},t:(parts,...values)=>parts.reduce((value,part,index)=>value+part+(values[index]??''),''),
  slashCommandReturnHelper:{doReturn:async(_mode,value)=>value},
 }};
}

test('native char-get hydrates an unopened target before returning personality, talkativeness and full data',async t=>{
 assert.equal(typeof api.installCharacterBehaviorPatches,'function');const root=await fixture(t);assert.equal((await api.installCharacterBehaviorPatches(root)).supported,true);
 const source=await fs.readFile(path.join(root,'public/scripts/slash-commands.js'),'utf8');
 for(const field of ['personality','talkativeness',undefined]){
  const characters=[{avatar:'A.png',name:'Alice',shallow:true,data:{name:'Alice'}}],scope=hydrationScope(characters);
  const run=compile(source,'getCharacterDataCallback',scope.values);const result=await run({char:'Alice',field});
  assert.equal(scope.reads(),1);assert.equal(field?result:result.personality,field==='talkativeness'?0.83:'patient archivist');
 }
});

test('native persona conversion hydrates before description.includes and writes the complete chosen persona',async t=>{
 assert.equal(typeof api.installCharacterBehaviorPatches,'function');const root=await fixture(t);await api.installCharacterBehaviorPatches(root);
 const source=await fs.readFile(path.join(root,'public/scripts/personas.js'),'utf8');
 const characters=[{avatar:'A.png',name:'Alice',shallow:true}],scope=hydrationScope(characters),events=[],uploads=[];
 Object.assign(scope.values,{power_user:{personas:{},persona_descriptions:{}},Popup:{show:{confirm:async()=>true}},getThumbnailUrl:(_kind,id)=>id,uploadUserAvatar:async(...args)=>uploads.push(args),persona_description_positions:{IN_PROMPT:0},DEFAULT_DEPTH:2,DEFAULT_ROLE:0,user_avatar:'other.png',saveSettingsDebounced(){},eventSource:{emit:async(...args)=>events.push(args)},event_types:{PERSONA_CREATED:'created'},getUserAvatars:async()=>{},setPersonaDescription(){}});
 const run=compile(source,'convertCharacterToPersona',scope.values);assert.equal(await run(0),true);assert.equal(scope.reads(),1);
 assert.equal(scope.values.power_user.persona_descriptions['Alice (Persona).png'].description,'Original {{user}} description');
 assert.deepEqual(uploads,[['A.png','Alice (Persona).png']]);assert.equal(events[0][1].description,'Original {{user}} description');
});

test('native/disabled paths do not hydrate; failed hydration never continues to read or write a partial card',async t=>{
 assert.equal(typeof api.installCharacterBehaviorPatches,'function');const root=await fixture(t);await api.installCharacterBehaviorPatches(root);
 const source=await fs.readFile(path.join(root,'public/scripts/slash-commands.js'),'utf8');
 const native=hydrationScope([{avatar:'A.png',name:'Alice',data:{personality:'native'}}],{enabled:false});
 assert.equal(await compile(source,'getCharacterDataCallback',native.values)({char:'Alice',field:'personality'}),'native');assert.equal(native.reads(),0);
 const failed=hydrationScope([{avatar:'A.png',name:'Alice',shallow:true}],{fail:true});
 await assert.rejects(compile(source,'getCharacterDataCallback',failed.values)({char:'Alice',field:'talkativeness'}),/body read failed/);
});

test('all behavior patches are required by capability and uninstall restores only their exact fragments',async t=>{
 assert.equal(typeof api.installCharacterBehaviorPatches,'function');const root=await fixture(t);assert.equal((await api.characterBehaviorPatchStatus(root)).supported,false);
 assert.equal((await api.installCharacterBehaviorPatches(root)).supported,true);assert.equal((await api.characterBehaviorPatchStatus(root)).supported,true);
 const first=await Promise.all(Object.keys(sources).map(file=>fs.readFile(path.join(root,file),'utf8')));await api.installCharacterBehaviorPatches(root);
 assert.deepEqual(await Promise.all(Object.keys(sources).map(file=>fs.readFile(path.join(root,file),'utf8'))),first);
 const target=path.join(root,'public/scripts/personas.js');await fs.appendFile(target,'\n// unrelated\n');await api.removeCharacterBehaviorPatches(root);
 for(const [file,source] of Object.entries(sources))assert.equal(await fs.readFile(path.join(root,file),'utf8'),source+(file.endsWith('personas.js')?'\n// unrelated\n':''));
 await fs.writeFile(target,sources['public/scripts/personas.js'].replace('convertCharacterToPersona','changedPersona'));
 assert.equal((await api.installCharacterBehaviorPatches(root)).supported,false);
});

test('native main and group display boundaries wait for search and do not render superseded results',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);
 const {createCharacterSearch}=await import('../frontend/character-search.js');
 const characters=[{avatar:'A.png',name:'A',shallow:true}],filter={query:'needle',fuzzySearchCaches:{characters:{resultMap:new Map()}},getFilterData(){return this.query;}};
 let release;const ready=new Promise(resolve=>{release=resolve;});
 const bridge=createCharacterSearch({getTagsList:()=>[],fetchImpl:async()=>ready});
 const captures=[],scope={characters,entitiesFilter:filter,groupCandidatesFilter:filter,groupMembersFilter:filter,globalThis:{__tavernSprintCharacterSearch:bridge},power_user:{fuzzy_search:true},getRequestHeaders:()=>({}),
 $:()=>({scrollTop:()=>0,pagination:options=>captures.push(options.dataSource),each(fn){fn.call({});}}),verifyCharactersSearchSortRule(){},printTagFilters(){},tag_filter_type:{},applyTagsOnCharacterSelect(){},applyTagsOnGroupSelect(){},accountStorage:{getItem:()=>null},per_page_default:10,saveCharactersPage:1,PAGINATION_TEMPLATE:'',renderPaginationDropdown(){},favsToHotswap(){},updatePersonaConnectionsAvatarList(){},
 getEntitiesList:()=>bridge.results(filter.query,characters,filter.fuzzySearchCaches),getGroupCharacters:()=>bridge.results(filter.query,characters,filter.fuzzySearchCaches)};
 const main=compile(await fs.readFile(path.join(root,'public/script.js'),'utf8'),'printCharacters',scope);
 const groupSource=(await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8')).split('function isGroupMember(')[0];
 const candidates=compile(groupSource,'printGroupCandidates',scope),members=compile(groupSource,'printGroupMembers',scope);
 const pending=Promise.all([main(),candidates(),members()]);await new Promise(resolve=>setImmediate(resolve));assert.equal(captures.length,0);
 release(Response.json({generation:'g',query:'needle',items:[{id:'A.png',score:0.1}]}));await pending;
 assert.equal(captures.length,3);assert.ok(captures.every(list=>list[0].item===characters[0]));
 const skip={...scope,globalThis:{__tavernSprintCharacterSearch:{prepare:async()=>false}}};
 await compile(await fs.readFile(path.join(root,'public/script.js'),'utf8'),'printCharacters',skip)();assert.equal(captures.length,3);
});

test('a native hydration that leaves the card shallow cannot return defaults or create a broken persona',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);
 const scope=hydrationScope([{avatar:'A.png',name:'Alice',shallow:true}]);
 scope.values.importModule=async()=>({unshallowCharacter:async()=>{}});
 const slash=compile(await fs.readFile(path.join(root,'public/scripts/slash-commands.js'),'utf8'),'getCharacterDataCallback',scope.values);
 await assert.rejects(slash({char:'Alice',field:'talkativeness'}),/正文加载失败/);
 const persona=compile(await fs.readFile(path.join(root,'public/scripts/personas.js'),'utf8'),'convertCharacterToPersona',scope.values);
 await assert.rejects(persona(0),/正文加载失败/);
});

test('the actual native group-selection chain draws empty members before submit state and groupSelected, synchronously without a query',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);const source=await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8');
 const nodes=new Map(),events=[];let members=[];
 const filters=()=>({query:'old query',fuzzySearchCaches:{},setFilterData(_type,value){this.query=value;},getFilterData(){return this.query;},applyFilters:value=>value,clearFuzzySearchCaches(){}});
 const candidates=filters(),memberFilter=filters();
 function $(selector){
  if(typeof selector!=='string')selector='.rm_group_members_pagination';
  if(!nodes.has(selector))nodes.set(selector,{value:'',props:{}});const node=nodes.get(selector);
  const chain={val(value){if(arguments.length){node.value=value;return chain;}return node.value;},prop(key,value){if(arguments.length===2){node.props[key]=value;return chain;}return node.props[key];},
   trigger(type){if(type==='input'&&selector==='#rm_group_filter')candidates.setFilterData('search',node.value);if(type==='input'&&selector==='#rm_group_members_filter')memberFilter.setFilterData('search',node.value);return chain;},
   empty(){if(selector==='.rm_group_members')members=[];return chain;},append(value){if(selector==='.rm_group_members')members.push(value);return chain;},children(value){return value?chain:{length:members.length};},
   pagination(options){options.callback(options.dataSource);return chain;},each(fn){fn.call({});return chain;},css:()=> 'block',toggle:()=>chain,show:()=>chain,hide:()=>chain,attr:()=>chain,addClass:()=>chain,removeClass:()=>chain,text:()=>chain};return chain;
 }
 const scope={characters:[{avatar:'A.png',name:'A'}],groups:[{id:'g1',name:'With member',members:['A.png'],disabled_members:[]}],openGroupId:null,newGroupMembers:[],groupCandidatesFilter:candidates,groupMembersFilter:memberFilter,power_user:{fuzzy_search:true},globalThis:{__tavernSprintCharacterSearch:{prepare:async()=>true,cancel(){}}},getRequestHeaders:()=>({}),FILTER_TYPES:{SEARCH:'search'},$,
 group_activation_strategy:{NATURAL:0},group_generation_mode:{SWAP:0},setMenuType(){},getGroupAvatar(){},isValidImageUrl:()=>false,isExternalMediaAllowed:()=>false,selectRightMenuWithAnimation(){},applyTagsOnGroupSelect(){},DEFAULT_AUTO_MODE_DELAY:1,toggleHiddenControls(){},updateFavButtonState(){},setAutoModeWorker(){},CSS:{supports:()=>true},hideMutedSprites:false,
 accountStorage:{getItem:()=>null},PAGINATION_TEMPLATE:'',renderPaginationDropdown(){},getGroupCharacterBlock:character=>character.avatar,localizePagination(){},sortEntitiesList(){},eventSource:{emit(_name,value){events.push({id:value.detail.id,members:members.length,disabled:$('#rm_group_submit').prop('disabled')});}}};
 const select=compile(source,'select_group_chats',scope);
 assert.equal(select('g1',true),undefined);assert.equal(members.length,1);assert.equal(events[0].members,1);
 assert.equal(select(null,true),undefined);assert.equal(members.length,0);assert.equal($('#rm_group_submit').prop('disabled'),true);assert.deepEqual(events[1],{id:null,members:0,disabled:true});
});

test('actual member modification waits for searched renders, but its native no-query path stays synchronous',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);const source=await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8');
 const start=source.indexOf('async function modifyGroupMember('),method=source.slice(start,source.indexOf('\n}',start)+2);
 let release;const gate=new Promise(resolve=>{release=resolve;});const events=[];
 const scope={groups:[],newGroupMembers:[],openGroupId:null,printGroupCandidates:()=>gate,printGroupMembers:()=>gate,printTagFilters:()=>events.push('filters'),tag_filter_type:{},getGroupCharacters:()=>[{}],$:()=>({prop:()=>events.push('submit')})};
 const run=compile(method,'modifyGroupMember',scope),pending=run(null,{data:()=> 'A.png'},false);assert.deepEqual(events,[]);release();await pending;assert.deepEqual(events,['filters','filters','submit']);
 events.length=0;scope.printGroupCandidates=()=>undefined;scope.printGroupMembers=()=>undefined;
 const native=compile(method,'modifyGroupMember',scope)(null,{data:()=> 'B.png'},false);assert.deepEqual(events,['filters','filters','submit']);await native;
});

test('the previous asynchronous group patch upgrades without retaining its microtask-only rendering',async t=>{
 const root=await fixture(t),file=path.join(root,'public/scripts/group-chats.js');let source=await fs.readFile(file,'utf8');
 for(const [name,filter,label] of [['printGroupCandidates','groupCandidatesFilter','candidates'],['printGroupMembers','groupMembersFilter','members']])source=source.replace(`function ${name}() {`,`async function ${name}() {\n    // TavernSprint character behavior ${label} begin\n    if (globalThis.__tavernSprintCharacterSearch && !await globalThis.__tavernSprintCharacterSearch.prepare(${filter}, characters, power_user.fuzzy_search, getRequestHeaders())) return;\n    // TavernSprint character behavior ${label} end`);
 await fs.writeFile(file,source);assert.equal((await api.installCharacterBehaviorPatches(root)).supported,true);assert.equal((await api.characterBehaviorPatchStatus(root)).supported,true);
 await api.removeCharacterBehaviorPatches(root);assert.equal(await fs.readFile(file,'utf8'),sources['public/scripts/group-chats.js']);
});

test('real group generation continues after search 503 while leaving the previous list untouched',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);const source=await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8');
 const {createCharacterSearch}=await import('../frontend/character-search.js');const errors=[],events=[];let generated=0,rendered=0;
 const bridge=createCharacterSearch({getTagsList:()=>[],fetchImpl:async()=>new Response('',{status:503}),onError:error=>errors.push(error)});
 const scope={characters:[{avatar:'A.png',name:'Alice'}],groups:[{id:'g1',members:['A.png'],disabled_members:[]}],selected_group:'g1',openGroupId:'g1',newGroupMembers:[],online_status:'connected',is_group_generating:false,menu_type:'group_edit',power_user:{fuzzy_search:true,show_group_chat_queue:true},groupMembersFilter:{fuzzySearchCaches:{},getFilterData:()=> 'needle'},globalThis:{__tavernSprintCharacterSearch:bridge},getRequestHeaders:()=>({}),unshallowGroupMembers:async()=>{},hideSwipeButtons(){},showSwipeButtons(){},setCharacterName(){},setCharacterId(){},setSendButtonState(){},activateSendButtons(){},deactivateSendButtons(){},$:()=>({val:()=>'',pagination(){rendered++;}}),chat:[],group_activation_strategy:{NATURAL:0},group_generation_id:null,groupChatQueueOrder:new Map(),event_types:{GROUP_WRAPPER_STARTED:'started',GROUP_MEMBER_DRAFTED:'drafted',GROUP_WRAPPER_FINISHED:'finished'},eventSource:{emit:async name=>events.push(name)},Generate:async()=>{generated++;return {sent:true};}};
 const run=compile(source,'generateGroupWrapper',scope);assert.deepEqual(await run(false,null,{force_chid:0}),{sent:true});assert.equal(generated,1);assert.equal(rendered,0);assert.ok(errors.length>0);assert.deepEqual(events,['started','drafted','finished']);
});

test('real member modification persists membership and computes submit from data when search rendering fails',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);const source=await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8');
 const {createCharacterSearch}=await import('../frontend/character-search.js');const errors=[],saved=[],group={id:'g1',members:[]};let disabled=true,rendered=0;
 const filter=()=>({fuzzySearchCaches:{},getFilterData:()=> 'needle',clearFuzzySearchCaches(){}}),bridge=createCharacterSearch({getTagsList:()=>[],fetchImpl:async()=>new Response('',{status:429}),onError:error=>errors.push(error)});
 const scope={characters:[{avatar:'A.png',name:'Alice'}],groups:[group],openGroupId:'g1',newGroupMembers:[],power_user:{fuzzy_search:true},groupCandidatesFilter:filter(),groupMembersFilter:filter(),globalThis:{__tavernSprintCharacterSearch:bridge},getRequestHeaders:()=>({}),unshallowGroupMembers:async()=>{},editGroup:async()=>saved.push([...group.members]),updateGroupAvatar(){},printTagFilters(){},tag_filter_type:{},$:()=>({val:()=>'',prop(_key,value){disabled=value;},pagination(){rendered++;}}),sortEntitiesList(){}};
 await compile(source,'modifyGroupMember',scope)('g1',{data:()=> 'A.png'},false);
 assert.deepEqual(saved,[['A.png']]);assert.equal(disabled,false);assert.equal(rendered,0);assert.ok(errors.length>0);
 assert.equal(await compile(source,'printGroupMembers',scope)(),false);
});

test('a successful search does not hide an exception from the original native renderer',async t=>{
 const root=await fixture(t);await api.installCharacterBehaviorPatches(root);const source=(await fs.readFile(path.join(root,'public/scripts/group-chats.js'),'utf8')).split('function isGroupMember(')[0],error=Error('native renderer failed');
 const scope={characters:[],power_user:{fuzzy_search:true},groupCandidatesFilter:{getFilterData:()=> 'query'},globalThis:{__tavernSprintCharacterSearch:{prepare:async()=>true}},getRequestHeaders:()=>({}),accountStorage:{getItem:()=>null},PAGINATION_TEMPLATE:'',renderPaginationDropdown(){},getGroupCharacters:()=>[],$:()=>({pagination(){throw error;}})};
 await assert.rejects(compile(source,'printGroupCandidates',scope)(),value=>value===error);
});
