import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
const sources = JSON.parse(await fs.readFile(new URL('./fixtures/quick-reply-native.json', import.meta.url)));
const { patchQuickReplyCatalogConsumer } = await import('../server/quick-reply-catalog-patch.js');
const mod = await import('../frontend/quick-reply-catalog.js').catch(() => ({}));

function native() {
    const dom = new JSDOM('<body><textarea id="send_textarea"></textarea></body>');
    const calls = [], saved = [];
    const commands=new Map();
    class Argument { constructor(...args){this.args=args;}static fromProps(props){return props;} }
    class Closure {}
    class Parser {static addCommandObject(command){commands.set(command.name,command);}parse(message){calls.push(message);return {executorList:[{command:{name:'let'},namedArgumentList:[],unnamedArgumentList:[{value:'fn'},{value:new Closure()}]}]};}}
    const context = vm.createContext({ ...Object.fromEntries(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(k=>[k,dom.window[k]])), window:dom.window,
        console, Event, AbstractEventTarget:EventTarget, SlashCommand:{fromProps:x=>x}, SlashCommandParser:Parser, SlashCommandClosure:Closure, SlashCommandArgument:Argument, SlashCommandNamedArgument:Argument, SlashCommandEnumValue:Argument, ARGUMENT_TYPE:{}, enumTypes:{},enumIcons:{},isTrueBoolean:x=>String(x)==='true', onlyUnique:(x,i,a)=>a.indexOf(x)===i, getSortableDelay:()=>0, structuredClone, AbortController, TextEncoder, setTimeout, clearTimeout,
        log(){},warn(){},toastr:{error(){}},getRequestHeaders:()=>({}),
        debounceAsync:fn=>fn, substituteParams:x=>x,
        SlashCommandScope:class {setMacro(){}},
        executeSlashCommandsWithOptions:async message=>{calls.push(message);return {pipe:message};},
        executeSlashCommandsOnChatInput:async message=>{calls.push(message);return {pipe:message};},
        fetch:async(url,options)=>{saved.push(JSON.parse(options.body));return {ok:true};},
        $:element=>({val:()=>'',trigger(){},sortable(){},on(event,handler){element.addEventListener(event,handler);}}),
        MenuHeader:class {constructor(name){this.name=name;}}, MenuItem:class {constructor(...args){this.message=args[4];this.execute=args[5];this.children=args[6];}},
    });
    for(const [file,name] of [['../../slash-commands/SlashCommandAbortController.js','SlashCommandAbortController'],['src/QuickReplyContextLink.js','QuickReplyContextLink'],['src/QuickReply.js','QuickReply'],['src/QuickReplySet.js','QuickReplySet'],['api/QuickReplyApi.js','QuickReplyApi'],['src/AutoExecuteHandler.js','AutoExecuteHandler'],['src/ui/ctx/ContextMenu.js','ContextMenu'],['src/ui/SettingsUi.js','SettingsUi'],['src/SlashCommandHandler.js','SlashCommandHandler']]) {
        vm.runInContext(patchQuickReplyCatalogConsumer(sources[file],`public/scripts/extensions/quick-reply/${file}`).replace(/^import .*;\n/gm,'').replaceAll('export class','class')+`\nglobalThis.${name}=${name};`,context);
    }
    return {context,calls,saved,commands,...Object.fromEntries(['SlashCommandAbortController','QuickReply','QuickReplySet','QuickReplyApi','AutoExecuteHandler','ContextMenu','SettingsUi','SlashCommandHandler'].map(k=>[k,context[k]]))};
}
function body(name,message,extra={}) {return {version:2,name,disableSend:true,qrList:[{id:1,label:name,message,contextList:[],...extra}]};}
function descriptor(value) {return {id:`${value.name}.json`,name:value.name,revision:'r1',metadata:{version:1,sourceVersion:2,nativeSaveId:`${value.name}.json`,disableSend:true,color:value.color??'transparent',qrList:value.qrList.map(({message,...qr})=>qr)}};}
async function setup(values,options={}) {
    assert.equal(typeof mod.activateQuickReplyCatalog,'function');
    const env=native(),reads=[];
    const save=env.context.fetch;env.context.fetch=async(url,options)=>{const result=await save(url,options);if(url.endsWith('/save')){const value=JSON.parse(options.body),index=values.findIndex(x=>x.name===value.name);if(index>=0)values[index]=value;else values.push(value);}return result;};
    const client={list:async()=>({generation:'g1',items:values.map(descriptor),failed:[]}),get:async(_,id)=>{reads.push(id);return {id,revision:'r1',body:structuredClone(values.find(x=>`${x.name}.json`===id))};}};
    const runtime=await mod.activateQuickReplyCatalog({client,...env,globals:env.context,maxBodyBytes:12,maxLoadedSets:1,...options});
    return {...env,runtime,reads,client};
}

test('metadata startup retains every automatic command and identity without reading any message body',async()=>{
    const h=await setup([body('A','/echo A',{executeOnStartup:true}),body('B','/echo B',{executeOnStartup:true})]);
    assert.deepEqual(h.reads,[]);assert.equal(h.QuickReplySet.list.length,2);
    const [a,b]=h.QuickReplySet.list;
    assert.throws(()=>a.qrList[0].message,/not loaded/);assert.throws(()=>JSON.stringify(a),/not loaded/);
    const settings={isEnabled:true,config:{setList:[{set:a},{set:b}]}};
    const handler=new h.AutoExecuteHandler(settings);
    await handler.handleStartup();
    assert.deepEqual(h.reads,['A.json','B.json']);assert.equal(a.qrList[0].label,'A');
    assert.ok(h.runtime.snapshot().bodyBytes<=12);h.runtime.dispose();
});

test('native execute loads the full message, and LRU releases only inactive bodies',async()=>{
    const h=await setup([body('A','/echo alpha'),body('B','/echo beta')]);
    const [a,b]=h.QuickReplySet.list, qr=a.qrList[0];
    await qr.execute();await b.qrList[0].execute();
    assert.equal(a.qrList[0],qr);assert.throws(()=>qr.message,/not loaded/);
    await qr.execute();assert.deepEqual(h.reads,['A.json','B.json','A.json']);h.runtime.dispose();
});

test('context graph hydrates all references once, handles cycles and keeps bodies until menu closes',async()=>{
    const h=await setup([body('A','parent',{contextList:[{set:'B',isChained:true}]}),body('B','child',{contextList:[{set:'A',isChained:true}]})]);
    let menu;
    await h.runtime.openContext(h.QuickReplySet.get('A').qrList[0],()=>{menu=new h.ContextMenu(h.QuickReplySet.get('A').qrList[0]);menu.hide=()=>{};return menu;});
    assert.deepEqual(h.reads,['A.json','B.json']);assert.ok(menu.itemList.some(x=>x.message==='parent | child'));
    assert.equal(h.runtime.snapshot().pinnedSets,2);menu.hide();assert.equal(h.runtime.snapshot().pinnedSets,0);h.runtime.dispose();
});

test('failed body load cannot execute or serialize a placeholder and retry succeeds',async()=>{
    const h=await setup([body('A','real')]);const original=h.client.get;h.client.get=async()=>{throw new Error('offline');};
    const qr=h.QuickReplySet.get('A').qrList[0];await assert.rejects(qr.execute(),/offline/);
    assert.throws(()=>JSON.stringify(qr),/not loaded/);assert.equal(h.runtime.snapshot().pinnedSets,0);
    h.client.get=original;await qr.execute();assert.deepEqual(h.reads,['A.json']);h.runtime.dispose();
});

test('native mutation first loads original sibling messages; successful save releases dirty pin',async()=>{
    const value=body('A','untouched');value.qrList.push({id:2,label:'second',message:'keep second',contextList:[]});
    const h=await setup([value]);const api=new h.QuickReplyApi({}, {rerender(){}});
    await api.updateQuickReply('A',1,{message:'changed'});
    assert.equal(h.saved.at(-1).qrList[0].message,'changed');assert.equal(h.saved.at(-1).qrList[1].message,'keep second');
    assert.equal(h.runtime.snapshot().dirtySets,0);h.runtime.dispose();
});

test('patched native button renders metadata; hover reads a real tooltip without loading unrelated sets',async()=>{
    const h=await setup([body('A','tooltip body'),body('B','other')]);const qr=h.QuickReplySet.get('A').qrList[0];
    const button=qr.render();assert.match(button.title,/按需/);assert.deepEqual(h.reads,[]);
    button.dispatchEvent(new h.context.window.Event('mouseenter'));await new Promise(r=>setTimeout(r,0));
    assert.equal(button.title,'tooltip body');assert.deepEqual(h.reads,['A.json']);h.runtime.dispose();
});

test('native slash get awaits body, preserves full JSON and mutations finish saving before continuation',async()=>{
    const h=await setup([body('A','untouched')]);const api=new h.QuickReplyApi({}, {rerender(){}}), handler=new h.SlashCommandHandler(api);
    assert.equal(JSON.parse(await handler.getQuickReply({set:'A',id:1})).message,'untouched');
    h.context.isTrueBoolean=x=>String(x)==='true';
    await handler.updateQuickReply({set:'A',id:1},'changed');
    assert.equal(h.saved.at(-1).qrList[0].message,'changed');h.runtime.dispose();
});

test('a failed save retains dirty bodies; retry persists full siblings before eviction',async()=>{
    const h=await setup([body('A','a long original body'),body('B','other')]);const api=new h.QuickReplyApi({}, {rerender(){}});
    const success=h.context.fetch;h.context.fetch=async()=>({ok:false,status:503});
    await assert.rejects(api.updateQuickReply('A',1,{message:'unsaved changed message'}),/保存失败/);
    await h.QuickReplySet.get('B').qrList[0].execute();
    assert.equal(h.QuickReplySet.get('A').qrList[0].message,'unsaved changed message');assert.equal(h.runtime.snapshot().dirtySets,1);
    h.context.fetch=success;await h.QuickReplySet.get('A').save();
    assert.equal(h.saved.at(-1).qrList[0].message,'unsaved changed message');assert.equal(h.runtime.snapshot().dirtySets,0);h.runtime.dispose();
});

function uiHarness(h) {
    const ui=new h.SettingsUi({});const d=h.context.document;
    ui.dom=d.createElement('div');ui.qrList=d.createElement('div');ui.dom.append(ui.qrList);d.body.append(ui.dom);
    ui.currentSet=d.createElement('select');for(const set of h.QuickReplySet.list){const option=d.createElement('option');option.value=set.name;ui.currentSet.append(option);set.renderSettings=()=>{const div=d.createElement('div');div.textContent=set.qrList[0].message;return div;};}
    for(const key of ['disableSend','placeBeforeInput','injectInput','onlyBorderColor','color'])ui[key]=d.createElement('input');
    return ui;
}
test('rapid editor selection commits only latest body; selected editor stays pinned and failures leave controls disabled',async()=>{
    const h=await setup([body('A','alpha editor'),body('B','beta editor')]);const ui=uiHarness(h),original=h.client.get;
    let finish;h.client.get=async(c,id,o)=>id==='A.json'?new Promise(resolve=>{finish=async()=>resolve(await original(c,id,o));}):original(c,id,o);
    ui.currentSet.value='A';const first=ui.onQrSetChange();ui.currentSet.value='B';assert.equal(await ui.onQrSetChange(),true);
    await finish();assert.equal(await first,false);assert.equal(ui.currentQrSet.name,'B');assert.equal(ui.qrList.textContent,'beta editor');
    assert.equal(h.runtime.snapshot().pinnedSets,1);ui.unrender();assert.equal(h.runtime.snapshot().pinnedSets,0);h.runtime.dispose();
});

test('legacy bodies migrate the same messages, automatic flags and chained context links as native',async()=>{
    const migrated=mod.migrateQuickReplySet({name:'old',quickActionEnabled:true,quickReplySlots:[{mes:'/echo old',label:'old',autoExecute_appStartup:true,autoExecute_beforeGeneration:true,contextMenu:[{preset:'B',chain:true}]}]});
    assert.equal(migrated.version,2);assert.equal(migrated.disableSend,true);assert.equal(migrated.qrList[0].message,'/echo old');assert.equal(migrated.qrList[0].executeBeforeGeneration,true);assert.equal(migrated.qrList[0].executeOnStartup,true);assert.deepEqual(migrated.qrList[0].contextList,[{set:'B',isChained:true}]);
});

test('new and imported native sets join the same memory budget, and saved bodies can rehydrate',async()=>{
    const h=await setup([body('A','a')]);const imported=body('Imported','imported long message');
    const set=h.QuickReplySet.from(structuredClone(imported));set.qrList=imported.qrList.map(x=>h.QuickReply.from(x));set.init();h.QuickReplySet.list.push(set);
    await set.save();assert.equal(h.runtime.snapshot().sets,2);assert.equal(h.runtime.snapshot().dirtySets,0);
    assert.ok(h.runtime.snapshot().bodyBytes<=12);assert.equal(h.saved.at(-1).qrList[0].message,'imported long message');h.runtime.dispose();
});

test('background execution pins bodies through await even when unrelated loads exceed budget',async()=>{
    const h=await setup([body('A','/echo A with huge body'),body('B','B')]);const a=h.QuickReplySet.get('A'),qr=a.qrList[0];
    let finish,started;const entered=new Promise(r=>started=r);qr.onExecute=async()=>{started();await new Promise(r=>finish=r);return qr.message;};
    // hook callbacks are refreshed during hydration; install the async native execution dependency instead.
    a.disableSend=false;h.context.executeSlashCommandsOnChatInput=async message=>{started();await new Promise(r=>finish=r);return {pipe:message};};
    h.client.get=async(_,id)=>({id,revision:'r1',body:{...body(id.replace('.json',''),id==='A.json'?'/echo A with huge body':'B'),disableSend:id!=='A.json'}});
    const executing=qr.execute();await entered;await h.QuickReplySet.get('B').qrList[0].execute();
    assert.equal(qr.message,'/echo A with huge body');finish();await executing;assert.ok(h.runtime.snapshot().bodyBytes<=12);h.runtime.dispose();
});

test('inactive and unsupported load bridge preserves the full native path without listing entities',async()=>{
    for(const plan of [{providers:{quickReplyLazy:'native'}},{providers:{quickReplyLazy:'tavern'},capabilities:{quickReplyLazy:{supported:false}}}]) {
        let reads=0;assert.equal(await mod.loadQuickReplyCatalog({}, {planPromise:Promise.resolve(plan),client:{list(){reads++;}}}),false);assert.equal(reads,0);
    }
});

test('oversized hover body remains pinned only while tooltip is in use',async()=>{
    const h=await setup([body('A','tooltip exceeds the entire body budget')]);const qr=h.QuickReplySet.get('A').qrList[0],button=qr.render();
    button.dispatchEvent(new h.context.window.Event('mouseenter'));await new Promise(r=>setTimeout(r,0));
    assert.equal(button.title,'tooltip exceeds the entire body budget');assert.equal(h.runtime.snapshot().pinnedSets,1);
    button.dispatchEvent(new h.context.window.Event('mouseleave'));assert.equal(h.runtime.snapshot().bodyBytes,0);assert.match(button.title,/按需/);h.runtime.dispose();
});

test('constructing the detached settings panel does not read a hidden first editor body',async()=>{
    const h=await setup([body('A','large editor')]);const ui=uiHarness(h);ui.dom.remove();
    assert.equal(await ui.onQrSetChange(),false);assert.deepEqual(h.reads,[]);assert.equal(ui.currentQrSet.name,'A');
    h.context.document.body.append(ui.dom);assert.equal(await ui.onQrSetChange(),true);assert.deepEqual(h.reads,['A.json']);h.runtime.dispose();
});

test('actual registered slash callbacks wait for mutation and /import loads the selected closure only',async()=>{
    const h=await setup([body('Library','/let fn {: /echo body :}'),body('Unused','unused')]);
    const api=new h.QuickReplyApi({config:{setList:[]}}, {rerender(){}}),handler=new h.SlashCommandHandler(api);handler.init();
    let imported;await h.commands.get('import').callback({from:'Library.Library',_scope:{existsVariableInScope:()=>false,letVariable:(_,value)=>imported=value}},['fn']);
    assert.ok(imported instanceof h.context.SlashCommandClosure);assert.deepEqual(h.reads,['Library.json']);assert.deepEqual(h.calls,['/let fn {: /echo body :}']);
    assert.equal(await h.commands.get('qr-create').callback({set:'Unused',label:'new'},'new message'),'');
    const result=JSON.parse(await h.commands.get('qr-get').callback({set:'Unused',label:'new'}));assert.equal(result.message,'new message');
    assert.equal(h.saved.at(-1).qrList.at(-1).message,'new message');h.runtime.dispose();
});

test('native export and deletion hydrate complete JSON; failed deletion retains set and configuration',async()=>{
    const h=await setup([body('A','export me')]);const ui=uiHarness(h);ui.currentQrSet=h.QuickReplySet.get('A');let exported;
    h.context.Blob=class {constructor(parts){exported=JSON.parse(parts[0]);}};h.context.URL={createObjectURL:()=>'/test',revokeObjectURL(){}};
    h.context.document.createElement=(original=>name=>{const node=original.call(h.context.document,name);if(name==='a')node.click=()=>{};return node;})(h.context.document.createElement);
    await ui.exportQrSet();assert.equal(exported.qrList[0].message,'export me');
    h.context.fetch=async()=>({ok:false,status:503});const set=ui.currentQrSet;
    await assert.rejects(set.delete(),/删除失败/);assert.equal(h.QuickReplySet.get('A'),set);assert.equal(set.isDeleted,false);h.runtime.dispose();
});

test('native button rerender releases hover leases when the old button is removed',async()=>{
    const h=await setup([body('A','a sufficiently huge hover tooltip')]);const set=h.QuickReplySet.get('A'),qr=set.qrList[0];const button=qr.render();
    button.dispatchEvent(new h.context.window.Event('mouseenter'));await new Promise(r=>setTimeout(r,0));assert.equal(h.runtime.snapshot().pinnedSets,1);
    qr.render();assert.equal(h.runtime.snapshot().pinnedSets,0);assert.equal(h.runtime.snapshot().bodyBytes,0);h.runtime.dispose();
});

test('account disposal rejects pending hydration, later execution and loaded mutation without submitting old data',async()=>{
    const h=await setup([body('A','private old account')]);const original=h.client.get;let finish;
    h.client.get=(...args)=>new Promise(resolve=>{finish=async()=>resolve(await original(...args));});
    const qr=h.QuickReplySet.get('A').qrList[0],pending=qr.execute();await Promise.resolve();h.runtime.dispose();h.runtime.dispose();await finish();
    await assert.rejects(pending,{name:'AbortError'});assert.throws(()=>qr.message,/not loaded/);await assert.rejects(qr.execute(),{name:'AbortError'});assert.equal(h.saved.length,0);
});

test('account disposal during the initial directory read cannot install old identities',async()=>{
    const env=native();let finish;const client={list:()=>new Promise(resolve=>finish=resolve)};
    const pending=mod.activateQuickReplyCatalog({client,...env,globals:env.context});await Promise.resolve();
    assert.equal(typeof env.context.__tavernSprintQuickReplies?.dispose,'function');env.context.__tavernSprintQuickReplies.dispose();
    finish({items:[descriptor(body('A','old'))],failed:[],generation:'g1'});await assert.rejects(pending,{name:'AbortError'});assert.equal(env.QuickReplySet.list.length,0);
});

test('config lookup and its pending lifetime choose native safely without leaving a fake active runtime',async()=>{
    const globals={fetch:async()=>Response.json({providers:{quickReplyLazy:'native'}})};
    assert.equal(await mod.loadQuickReplyCatalog({}, {globals}),false);assert.equal(globals.__tavernSprintQuickReplies,undefined);
    let finish;const pending=mod.loadQuickReplyCatalog({}, {globals,planPromise:new Promise(resolve=>finish=resolve)});
    globals.__tavernSprintQuickReplies.dispose();finish({providers:{quickReplyLazy:'native'}});
    await assert.rejects(pending,{name:'AbortError'});
});

test('writes use native metadata writer identity rather than assuming the original directory ID',async()=>{
    const h=await setup([body('A','original')]);const set=h.QuickReplySet.get('A');
    const api=new h.QuickReplyApi({}, {rerender(){}});
    // Native filename sanitizing of a renamed set is returned by the directory, not guessed in the browser.
    h.client.list=async()=>({generation:'g2',items:[{...descriptor(body('A/B','renamed')),id:'AB.json',metadata:{...descriptor(body('A/B','renamed')).metadata,nativeSaveId:'AB.json'}}],failed:[]});
    await h.runtime.withSet(set,async()=>{set.name='A/B';set.qrList[0].message='renamed body beyond cache budget';await set.save();});
    h.client.get=async(_,id)=>{assert.equal(id,'AB.json');return {id,revision:'r2',body:body('A/B','renamed body beyond cache budget')};};
    await set.qrList[0].execute();h.runtime.dispose();
});

test('slow saves retain at most active and latest pending snapshots, and latest caller waits for persistence',async()=>{
    const h=await setup([body('A','initial')]);const set=h.QuickReplySet.get('A');const requests=[],finish=[];
    h.context.fetch=async(_,options)=>{requests.push(JSON.parse(options.body));return new Promise(resolve=>finish.push(()=>resolve({ok:true})));};
    await h.runtime.withSet(set,async()=>{
        set.qrList[0].message='first';const first=set.save();await Promise.resolve();await Promise.resolve();
        const pending=[];for(let i=0;i<20;i++){set.qrList[0].message=`latest ${i}`;pending.push(set.save());}
        assert.equal(requests.length,1);finish.shift()();await first;await Promise.resolve();
        assert.equal(requests.length,2);assert.equal(requests[1].qrList[0].message,'latest 19');finish.shift()();await Promise.all(pending);
    });
    assert.equal(h.runtime.snapshot().dirtySets,0);h.runtime.dispose();
});

test('native rename and file import continuations cannot mutate after successful account logout',async()=>{
    const h=await setup([body('A','body')]);const ui=uiHarness(h);ui.currentQrSet=h.QuickReplySet.get('A');let resolveName;
    h.context.Popup={show:{input:()=>new Promise(resolve=>resolveName=resolve)}};
    const rename=ui.renameQrSet();while(!resolveName)await Promise.resolve();h.runtime.dispose();resolveName('other-account-name');
    await assert.rejects(rename,{name:'AbortError'});assert.equal(ui.currentQrSet.name,'A');assert.equal(h.saved.length,0);
    let resolveFile;const importing=ui.importSingleQrSet({name:'incoming.json',text:()=>new Promise(resolve=>resolveFile=resolve)});
    resolveFile(JSON.stringify(body('Imported','foreign')));await importing;
    assert.equal(h.QuickReplySet.list.length,1);assert.equal(h.saved.length,0);
});

test('a malformed later entry cannot partially install an earlier message or lose duplicate native IDs',async()=>{
    const value=body('A','first');value.qrList.push({id:1,label:'second',message:'second',contextList:[]});
    const h=await setup([value]);const set=h.QuickReplySet.get('A'),[first,second]=set.qrList,read=h.client.get;
    h.client.get=async(...args)=>{const data=await read(...args);data.body.qrList[1].contextList={};return data;};
    await assert.rejects(first.execute());assert.throws(()=>first.message,/not loaded/);assert.throws(()=>second.message,/not loaded/);assert.equal(h.runtime.snapshot().bodyBytes,0);
    h.client.get=read;await h.runtime.withSet(set,()=>{assert.equal(set.qrList[0],first);assert.equal(set.qrList[1],second);assert.notEqual(first,second);assert.equal(second.message,'second');});h.runtime.dispose();
});

test('all native event flags and WI automation pick metadata candidates and execute their full body',async()=>{
    const flags=['Startup','User','Ai','ChatChange','GroupMemberDraft','NewChat','BeforeGeneration'];
    for(const flag of flags){
        const field=`execute${flag==='BeforeGeneration'?'':'On'}${flag}`,value=body('Auto','/echo complete automated body',{[field]:true});value.disableSend=false;
        const h=await setup([value,body('Unused','never load')]);const handler=new h.AutoExecuteHandler({isEnabled:true,config:{setList:[{set:h.QuickReplySet.get('Auto')}]}});
        const method=flag==='ChatChange'?'handleChatChanged':`handle${flag}`;await handler[method]();
        assert.deepEqual(h.reads,['Auto.json']);assert.deepEqual(h.calls,['/echo complete automated body ']);h.runtime.dispose();
    }
    const value=body('WI','/echo automation',{automationId:'world-id'});value.disableSend=false;
    const h=await setup([value]);const handler=new h.AutoExecuteHandler({isEnabled:true,charConfig:{setList:[{set:h.QuickReplySet.get('WI')}]}});
    await handler.handleWIActivation([{automationId:'world-id'}]);assert.deepEqual(h.calls,['/echo automation ']);h.runtime.dispose();
});

test('account disposal aborts actual native slash controllers and does not return an old execution result',async()=>{
    const value=body('A','/wait long');value.disableSend=false;const h=await setup([value]);let abort,finish;
    h.context.executeSlashCommandsOnChatInput=async(_,options)=>{abort=options.abortController;await new Promise(resolve=>finish=resolve);return {pipe:'old account result'};};
    const executing=h.QuickReplySet.get('A').qrList[0].execute();while(!finish)await Promise.resolve();
    assert.ok(abort instanceof h.SlashCommandAbortController);h.runtime.dispose();assert.equal(abort.signal.aborted,true);finish();await assert.rejects(executing,{name:'AbortError'});
});

test('real producer handles empty and invalid-file lists, then reads only an executed valid body',async t=>{
    for(const withBadFile of [false,true]){
    const {EntityCatalogRegistry}=await import('../server/entity-catalog.js');
    const {createEntityClient}=await import('../frontend/entity-catalog.js');
    const {default:os}=await import('node:os'),{default:path}=await import('node:path');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'qr-producer-')),cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'qr-producer-cache-'));let reads=0;
    await fs.mkdir(path.join(root,'quickreplies'));if(withBadFile)await fs.writeFile(path.join(root,'quickreplies','bad.json'),'{invalid');await fs.writeFile(path.join(root,'quickreplies','different-file.json'),JSON.stringify(body('A','real producer body')));
    const registry=new EntityCatalogRegistry({cacheRoot,qrSaveId:name=>`${name}.json`,projectionRevision:"test-native-writer",onBodyRead:()=>reads++});
    t.after(async()=>{await registry.dispose();await fs.rm(root,{recursive:true,force:true});await fs.rm(cacheRoot,{recursive:true,force:true});});
    const catalog=await registry.forUser({directories:{root,quickreplies:path.join(root,'quickreplies')}},'quickreplies');
    while((await catalog.query({limit:50})).status===202)await catalog.waitForIdle();reads=0;
    const client=createEntityClient({getHeaders:()=>({}),wait:async()=>catalog.waitForIdle(),fetchImpl:async(url,options)=>{
        const action=url.split('/').at(-1),input=options.body?JSON.parse(options.body):undefined;
        if(action==='query'){const result=await catalog.query(input);return Response.json(result.body,{status:result.status});}
        if(action==='status')return Response.json(await catalog.status());
        return Response.json(await catalog.get(input));
    }});
    const h=native(),warnings=[];const runtime=await mod.activateQuickReplyCatalog({client,...h,globals:h.context,onError:error=>warnings.push(error)});
    assert.equal(warnings.length,withBadFile?1:0);if(withBadFile){assert.equal(warnings[0].failed[0].id,'bad.json');assert.equal(warnings[0].failed[0].code,'INVALID_JSON');}
    assert.equal(reads,0);assert.equal(h.QuickReplySet.list.length,1);await h.QuickReplySet.get('A').qrList[0].execute();assert.equal(reads,1);
    assert.equal(h.context.document.querySelector('#send_textarea').value,'real producer body ');runtime.dispose();client.dispose();
    }
});

test('native file import saves the original messages and reloads the new set through the directory',async()=>{
    const h=await setup([body('A','original')]);const ui=uiHarness(h);
    ui.prepareGlobalSetList=ui.prepareChatSetList=ui.prepareCharacterSetList=()=>{};
    const imported=body('Imported','complete imported body over budget');
    await ui.importSingleQrSet({name:'import.json',text:async()=>JSON.stringify(imported)});
    assert.equal(h.saved.at(-1).name,'Imported');assert.equal(h.saved.at(-1).qrList[0].message,imported.qrList[0].message);
    await h.runtime.withSet(h.QuickReplySet.get('Imported'),set=>assert.equal(set.qrList[0].message,imported.qrList[0].message));
    h.runtime.dispose();
});

test('native transfer waits for target persistence; a target write failure does not delete the source QR',async()=>{
    const h=await setup([body('Source','source message'),body('Target','target sibling')]);
    h.context.POPUP_TYPE={CONFIRM:1};h.context.POPUP_RESULT={AFFIRMATIVE:1};
    h.context.Popup=class{constructor(dom){dom.querySelector('select').value='Target';this.result=1;this.ok=h.context.document.createElement('button');}show(){return Promise.resolve();}};
    h.context.fetch=async(_,options)=>JSON.parse(options.body).name==='Target'?{ok:false,status:503}:{ok:true};
    const source=h.QuickReplySet.get('Source');
    await assert.rejects(h.runtime.withSet(source,()=>source.qrList[0].onTransfer()),/保存失败/);
    assert.equal(source.qrList.length,1);assert.equal(source.qrList[0].label,'Source');
    assert.equal(h.runtime.snapshot().dirtySets,1);h.runtime.dispose();
});

for (const [name, bridge, expected] of [
    ['active settings acceleration', { installed:true, settingsAccelerationEnabled:true }, false],
    ['settings acceleration disabled', { installed:true, settingsAccelerationEnabled:false }, true],
    ['bridge absent', undefined, true],
]) {
    test(`loader BB ownership: ${name}`, async()=>{
        const h=native();let lists=0;
        if(bridge)h.context.__baibaokuEarlyBridge=bridge;
        h.context.__tavernSprintPlan=Promise.resolve({providers:{quickReplyLazy:'tavern'},capabilities:{quickReplyLazy:{supported:true}}});
        const client={list:async()=>{lists++;return {generation:'g1',items:[descriptor(body('A','not eagerly loaded'))],failed:[]};}};
        const loaded=await mod.loadQuickReplyCatalog(h,{globals:h.context,client});
        assert.equal(loaded,expected);assert.equal(lists,expected?1:0);
        if(expected){assert.equal(h.QuickReplySet.list.length,1);h.context.__tavernSprintQuickReplies.dispose();}
        else {assert.equal(h.QuickReplySet.list.length,0);assert.equal(h.context.__tavernSprintQuickReplies,undefined);}
    });
}

function countQrEncoding(t) {
    const original=TextEncoder.prototype.encode, calls=[];
    TextEncoder.prototype.encode=function(value){calls.push(value.length);return original.call(this,value);};
    t.after(()=>{TextEncoder.prototype.encode=original;});
    return calls;
}

test('QR measurement: a cached native execution does not encode loaded or pinned bodies again',async t=>{
    const huge='x'.repeat(8*1024*1024);
    const h=await setup([body('A',huge),body('B',huge)],{maxBodyBytes:32*1024*1024,maxLoadedSets:4});
    for(const set of h.QuickReplySet.list)await h.runtime.withSet(set,()=>{});
    const calls=countQrEncoding(t);
    await h.runtime.withSet(h.QuickReplySet.get('B'),()=>h.QuickReplySet.get('A').qrList[0].execute());
    assert.equal(h.runtime.snapshot().bodyBytes,16*1024*1024);assert.deepEqual(calls,[]);
    h.runtime.dispose();
});

test('QR measurement: direct assignment and native message editing invalidate only the changed body',async t=>{
    const h=await setup([body('A','original'),body('B','unaffected')],{maxBodyBytes:1024,maxLoadedSets:4});
    for(const set of h.QuickReplySet.list)await h.runtime.withSet(set,()=>{});
    const calls=countQrEncoding(t),set=h.QuickReplySet.get('A'),qr=set.qrList[0];
    qr.message='你🙂';
    await h.runtime.withSet(set,()=>{});
    assert.equal(h.runtime.snapshot().bodyBytes,7+10);assert.deepEqual(calls,[3]);assert.equal(h.runtime.snapshot().dirtySets,0);
    qr.message='你🙂';await h.runtime.withSet(set,()=>{});assert.deepEqual(calls,[3]);
    h.context.fetch=async()=>({ok:false,status:503});
    qr.updateMessage('native edit');await assert.rejects(set.save(),/保存失败/);
    assert.equal(h.runtime.snapshot().bodyBytes,11+10);assert.deepEqual(calls,[3,11]);assert.equal(h.runtime.snapshot().dirtySets,1);
    h.runtime.dispose();
});

test('QR measurement: eviction discards the measurement body reference and rehydration measures afresh',async t=>{
    const h=await setup([body('A','body larger than idle budget')],{maxBodyBytes:1});
    const set=h.QuickReplySet.get('A'),qr=set.qrList[0],calls=countQrEncoding(t);
    await h.runtime.withSet(set,()=>assert.equal(h.runtime.snapshot().bodyBytes,28));
    assert.equal(h.runtime.snapshot().bodyBytes,0);assert.throws(()=>qr.message,/not loaded/);assert.deepEqual(calls,[28]);
    calls.length=0;
    await h.runtime.withSet(set,()=>assert.equal(set.qrList[0],qr));
    assert.deepEqual(calls,[28]);assert.equal(h.runtime.snapshot().bodyBytes,0);
    h.runtime.dispose();
});

const colorPickerSource=await fs.readFile(new URL('./fixtures/toolcool-color-picker.js',import.meta.url),'utf8');
const qrSettingsHtml=await fs.readFile(new URL('./fixtures/quick-reply-settings.html',import.meta.url),'utf8');
function nativeColorUi(h) {
    Object.assign(h.context,{customElements:h.context.window.customElements,CustomEvent:h.context.window.CustomEvent});
    vm.runInContext(colorPickerSource,h.context);
    const ui=new h.SettingsUi({}),errors=[];
    h.context.window.addEventListener('error',event=>{errors.push(event.error);event.preventDefault();});
    ui.dom=h.context.document.createRange().createContextualFragment(qrSettingsHtml).querySelector('#qr--settings');
    ui.prepareQrEditor();
    h.context.document.body.append(ui.dom);
    return {ui,errors};
}

test('QR color lifecycle: real connectedCallback and reconnect do not load or save unchanged metadata',async()=>{
    for(const color of ['transparent','#123456']) {
        const value={...body('A','full QR message'),color};const h=await setup([value]);
        const {ui,errors}=nativeColorUi(h);
        ui.dom.remove();h.context.document.body.append(ui.dom);
        await new Promise(resolve=>setTimeout(resolve,0));
        assert.deepEqual(errors,[]);assert.deepEqual(h.reads,[]);assert.deepEqual(h.saved,[]);
        assert.equal(h.runtime.snapshot().loadedSets,0);assert.equal(h.runtime.snapshot().dirtySets,0);
        assert.equal(ui.currentQrSet.color,color);ui.unrender();h.runtime.dispose();
    }
});

test('QR color lifecycle: real HSV change waits for a complete target body and preserves every message',async()=>{
    const value={...body('A','first complete message'),color:'#123456'};
    value.qrList.push({id:2,label:'second',message:'second complete message',contextList:[]});
    const h=await setup([value]),{ui,errors}=nativeColorUi(h),get=h.client.get;
    let finish,requests=0,resolveSaved;const written=new Promise(resolve=>resolveSaved=resolve);
    h.client.get=(...args)=>{requests++;return new Promise(resolve=>{finish=async()=>resolve(await get(...args));});};
    const save=h.context.fetch;h.context.fetch=async(...args)=>{const result=await save(...args);resolveSaved();return result;};
    h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    assert.equal(requests,1);assert.equal(h.saved.length,0);assert.equal(ui.currentQrSet.color,'#123456');
    await finish();await written;await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.length,1);assert.equal(h.saved[0].color,'rgb(0, 255, 0)');
    assert.deepEqual(h.saved[0].qrList.map(qr=>qr.message),['first complete message','second complete message']);
    ui.dom.remove();h.context.document.body.append(ui.dom);await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(requests,1);assert.equal(h.saved.length,1);ui.unrender();h.runtime.dispose();
});

test('QR color lifecycle: native Clear skips unchanged transparent and saves complete bodies after a real change',async()=>{
    const h=await setup([body('A','full body retained across color changes')]),{ui,errors}=nativeColorUi(h);
    ui.dom.querySelector('#qr--colorClear').click();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(h.reads,[]);assert.deepEqual(h.saved,[]);
    h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    await new Promise(resolve=>setTimeout(resolve,0));
    ui.dom.querySelector('#qr--colorClear').click();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.length,2);assert.equal(h.saved.at(-1).color,'rgba(0, 0, 0, 0)');
    assert.ok(h.saved.every(set=>set.qrList[0].message==='full body retained across color changes'));
    ui.unrender();h.runtime.dispose();
});

test('QR color lifecycle: failed hydration restores the picker and retry preserves message data',async()=>{
    const warnings=[],h=await setup([{...body('A','retry intact'),color:'#123456'}],{onError:error=>warnings.push(error)});
    const {ui,errors}=nativeColorUi(h),get=h.client.get;
    h.client.get=async()=>{throw new Error('offline color body');};
    const change=()=>h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    change();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(warnings.length,1);assert.match(warnings[0].message,/offline color body/);
    assert.equal(h.saved.length,0);assert.equal(ui.currentQrSet.color,'#123456');assert.equal(ui.color.rgb,'rgb(18, 52, 86)');
    assert.throws(()=>ui.currentQrSet.qrList[0].message,/not loaded/);
    h.client.get=get;change();await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(h.saved.length,1);assert.equal(h.saved[0].qrList[0].message,'retry intact');ui.unrender();h.runtime.dispose();
});

test('QR color lifecycle: rapid genuine changes share hydration and commit only the final color',async()=>{
    const h=await setup([body('A','original body')]),{ui,errors}=nativeColorUi(h),get=h.client.get;let finish,calls=0;
    h.client.get=(...args)=>{calls++;return new Promise(resolve=>finish=async()=>resolve(await get(...args)));};
    for(const hue of [120,240])h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:hue,s:100,v:100}}));
    assert.equal(calls,1);await finish();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.length,1);assert.equal(h.saved[0].color,'rgba(0, 0, 255, 0)');
    assert.equal(h.saved[0].qrList[0].message,'original body');ui.unrender();h.runtime.dispose();
});

test('QR color lifecycle: a delayed color change saves its captured set without repainting the newly selected set',async()=>{
    const h=await setup([{...body('A','A full body'),color:'#0000ff'},{...body('B','B full body'),color:'#ff0000'}]);
    const {ui,errors}=nativeColorUi(h),get=h.client.get;let finish;
    h.client.get=(collection,id,options)=>id==='A.json'?new Promise(resolve=>finish=async()=>resolve(await get(collection,id,options))):get(collection,id,options);
    h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    ui.currentSet.value='B';assert.equal(await ui.onQrSetChange(),true);assert.equal(ui.currentQrSet.name,'B');assert.equal(ui.color.rgb,'rgb(255, 0, 0)');
    await finish();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.length,1);assert.equal(h.saved[0].name,'A');assert.equal(h.saved[0].qrList[0].message,'A full body');
    assert.equal(ui.color.rgb,'rgb(255, 0, 0)');ui.unrender();h.runtime.dispose();
});

test('QR color lifecycle: full compatibility keeps the native picker consumer and complete serialization',async()=>{
    const h=native(),value={...body('Native','unchanged native body'),color:'#123456'};
    const set=h.QuickReplySet.from(structuredClone(value));h.QuickReplySet.list.push(set);set.qrList=value.qrList.map(qr=>h.QuickReply.from(qr));set.init();
    const {ui,errors}=nativeColorUi(h);
    h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.at(-1).color,'rgb(0, 255, 0)');assert.ok(h.saved.every(saved=>saved.qrList[0].message==='unchanged native body'));ui.unrender();
});

test('QR color lifecycle: account disposal prevents a pending control edit from committing old data',async()=>{
    const h=await setup([{...body('A','account private body'),color:'#123456'}]),{ui,errors}=nativeColorUi(h),get=h.client.get;let finish;
    h.client.get=(...args)=>new Promise(resolve=>finish=async()=>resolve(await get(...args)));
    h.context.document.dispatchEvent(new h.context.window.CustomEvent('tc-hsv-changed',{detail:{cid:ui.color.cid,h:120,s:100,v:100}}));
    h.runtime.dispose();await finish();await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(errors,[]);assert.equal(h.saved.length,0);assert.equal(ui.currentQrSet.color,'#123456');
    assert.throws(()=>ui.currentQrSet.qrList[0].message,/not loaded/);ui.unrender();
});

test('named snapshot reads a cold set without replacing its registry or hydrating its neighbours', async () => {
    const h = await setup([body('A','first'), body('B','second')]);
    const set = h.QuickReplySet.get('A'), entries = set.qrList;
    const snapshot = await h.runtime.readNamedSnapshot('A', new AbortController().signal);
    assert.equal(snapshot.qrList[0].message, 'first');
    assert.equal(set.qrList, entries);
    assert.throws(() => entries[0].message, /not loaded/);
    assert.deepEqual(h.reads, ['A.json']);
    assert.deepEqual(h.calls, []);
    h.runtime.dispose();
});
