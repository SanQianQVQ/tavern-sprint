import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { patchQuickReplyCatalogConsumer } from '../server/quick-reply-catalog-patch.js';
const sources=JSON.parse(await fs.readFile(new URL('./fixtures/quick-reply-native.json',import.meta.url)));
const emitter=(await fs.readFile(new URL('./fixtures/quick-reply-eventemitter.js',import.meta.url),'utf8')).replace('export { EventEmitter }','');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
async function harness({lazy=false}={}) {
    const load=deferred(),startup=deferred(),calls=[],errors=[],listeners=new Map();
    const context=vm.createContext({Promise,DOMException,console:{debug(){},trace(){},warn(){},error:e=>errors.push(e)},localStorage:{getItem:()=>null},
        addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type);},
        document:{querySelector:()=>({append(){}})},log(){},debug(){},
        SettingsUi:class{async render(){return {};}},ButtonUi:class{show(){}refresh(){}},
        QuickReplyApi:class{},SlashCommandHandler:class{init(){}},QuickReplySet:class{},QuickReply:class{},getRequestHeaders:()=>({}),
        AutoExecuteHandler:class{async handleStartup(){calls.push('startup');await startup.promise;}},
        loadSets:()=>load.promise,
        catalogModule:{async loadQuickReplyCatalog(){if(!lazy)return false;await load.promise;return true;}},
    });
    let source=patchQuickReplyCatalogConsumer(sources['index.js'],'public/scripts/extensions/quick-reply/index.js');
    // Keep the actual patched init/finalize/queue; replace only imports and unrelated loaders/UI.
    const start=source.indexOf('export async function init()');
    // The lifecycle helpers are adjacent to init; retain them if installed.
    const lifecycle=source.indexOf('/* TavernSprint quick replies: ready-start */');
    const init=source.slice(lifecycle>=0?lifecycle:start,source.indexOf('\n\nconst purgeCharacterQuickReplySets'))
        .replace('export async function init()','async function init()')
        .replace(/await import\('[^']+'\)\.catch\(async error => \{[\s\S]*?\n    \}\)/,'catalogModule');
    const queue=source.slice(source.indexOf('const executeIfReadyElseQueue ='),source.indexOf('\nconst handleCharChange'));
    vm.runInContext(`${emitter}\nconst event_types={APP_READY:'app_ready'};const eventSource=new EventEmitter(['app_ready']);
        let isReady=false,executeQueue=[],settings,manager,buttons,autoExec,quickReplyApi;
        async function loadSettings(){settings={config:{setList:[]}};}
        ${queue}\n${init}
        globalThis.events=eventSource;globalThis.start=init;globalThis.enqueue=fn=>executeIfReadyElseQueue(fn,[]);
        globalThis.state=()=>({ready:isReady,queued:executeQueue.length,api:!!globalThis.quickReplyApi});`,context);
    const emit=()=>context.events.emit('app_ready');
    return {context,load,startup,calls,errors,emit,start:()=>context.start(),exit:()=>listeners.get('pagehide')?.(),state:()=>context.state()};
}
for(const lazy of [false,true]) {
    test(`QR lifecycle ${lazy?'lazy':'full'}: early init keeps APP_READY awaiting startup and queue exactly once`,async()=>{
        const h=await harness({lazy});h.load.resolve();await h.start();let drained=0;
        await h.context.enqueue(async()=>{drained++;});let complete=false;const emit=h.emit().then(()=>{complete=true;});
        await Promise.resolve();assert.equal(complete,false);h.startup.resolve();await emit;
        await h.emit();assert.equal(h.state().ready,true);assert.equal(drained,1);assert.deepEqual(h.calls,['startup']);
    });
    test(`QR lifecycle ${lazy?'lazy':'full'}: completed APP_READY before load resumes still finalizes once`,async()=>{
        const h=await harness({lazy});const init=h.start();await h.emit();h.load.resolve();h.startup.resolve();await init;
        await new Promise(r=>setImmediate(r));await h.emit();assert.equal(h.state().ready,true);assert.deepEqual(h.calls,['startup']);
    });
}
test('QR lifecycle: initialization has started and loading finishes during APP_READY emission',async()=>{
    const h=await harness(),block=deferred();h.context.events.on('app_ready',()=>block.promise);
    const init=h.start(),emit=h.emit();h.load.resolve();h.startup.resolve();await init;block.resolve();await emit;
    assert.equal(h.state().ready,true);assert.deepEqual(h.calls,['startup']);
});
test('QR lifecycle: reentrant APP_READY during queued execution cannot deadlock or execute startup twice',async()=>{
    const h=await harness();h.load.resolve();await h.start();h.startup.resolve();let drained=0;
    await h.context.enqueue(async()=>{drained++;await h.emit();});
    const result=await Promise.race([h.emit().then(()=>true),new Promise(r=>setTimeout(()=>r(false),100))]);
    assert.equal(result,true);assert.equal(drained,1);assert.deepEqual(h.calls,['startup']);assert.equal(h.state().ready,true);
});
test('QR lifecycle: failed init removes pending readiness and does not execute startup',async()=>{
    const h=await harness(),init=h.start();h.load.reject(Error('load failed'));await assert.rejects(init,/load failed/);
    h.startup.resolve();await h.emit();assert.deepEqual(h.calls,[]);assert.equal(h.state().ready,false);
});
test('QR lifecycle: page exit during loading prevents publishing API or running old startup',async()=>{
    const h=await harness(),init=h.start();h.exit();h.load.resolve();h.startup.resolve();
    await assert.rejects(init,{name:'AbortError'});await h.emit();assert.deepEqual(h.calls,[]);assert.equal(h.state().api,false);
});
test('QR lifecycle: identity disposal during startup prevents queued old-account scripts',async()=>{
    const h=await harness();h.load.resolve();await h.start();let drained=0;await h.context.enqueue(async()=>drained++);
    const emit=h.emit();await Promise.resolve();h.context.__tavernSprintQuickReplyLifecycle?.dispose();h.startup.resolve();await emit;
    assert.equal(drained,0);assert.equal(h.state().ready,false);
});
test('QR lifecycle: disposed native event consumers do not retain new queued work',async()=>{
    const h=await harness(),init=h.start();h.exit();h.load.resolve();await assert.rejects(init,{name:'AbortError'});
    await h.context.enqueue(async()=>{});assert.equal(h.state().queued,0);
});
test('QR lifecycle: actual native autoexecute stops starting scripts after identity disposal',async()=>{
    const h=await harness();h.load.resolve();await h.start();
    const nativeAuto=patchQuickReplyCatalogConsumer(sources['src/AutoExecuteHandler.js'],'public/scripts/extensions/quick-reply/src/AutoExecuteHandler.js')
        .replace(/^import .*;\n/gm,'').replace('export class AutoExecuteHandler','class NativeAutoExecuteHandler');
    vm.runInContext(`${nativeAuto}\nglobalThis.auto=new NativeAutoExecuteHandler({});globalThis.warn=()=>{};`,h.context);
    const running=deferred(),calls=[];
    const execution=h.context.auto.performAutoExecute([
        {async execute(){calls.push('first');await running.promise;}},
        {async execute(){calls.push('second');}},
    ]);
    h.context.__tavernSprintQuickReplyLifecycle.dispose();running.resolve();await execution;
    assert.deepEqual(calls,['first']);assert.equal(h.context.auto.preventAutoExecuteStack.length,0);
});
test('QR lifecycle: startup failure is reported once and repeated notification cannot restart it',async()=>{
    const h=await harness();h.load.resolve();await h.start();const emit=h.emit();h.startup.reject(Error('startup failed'));await emit;await h.emit();
    assert.deepEqual(h.calls,['startup']);assert.equal(h.errors.length,1);assert.equal(h.state().ready,false);
});
test('QR lifecycle: helper imported after exit cannot start new lazy directory work',async()=>{
    const {loadQuickReplyCatalog}=await import('../frontend/quick-reply-catalog.js');let reads=0;
    await assert.rejects(loadQuickReplyCatalog({getRequestHeaders:()=>({})},{globals:{
        __tavernSprintQuickReplyLifecycle:{check(){throw new DOMException('Closed','AbortError');}},
        __tavernSprintPlan:Promise.resolve({providers:{quickReplyLazy:'tavern'},capabilities:{quickReplyLazy:{supported:true}}}),
    },client:{async list(){reads++;return {items:[],failed:[]};}}}),{name:'AbortError'});
    assert.equal(reads,0);
});
test('QR lifecycle: disposal is idempotent across identity and pagehide',async()=>{
    const h=await harness();h.load.resolve();await h.start();let disposed=0;
    h.context.__tavernSprintQuickReplies={check(){},dispose(){disposed++;}};
    h.context.__tavernSprintQuickReplyLifecycle.dispose();h.context.__tavernSprintQuickReplyLifecycle.dispose();h.exit();
    assert.equal(disposed,1);assert.equal(h.context.__tavernSprintQuickReplyLifecycle.snapshot().closed,true);
});

test('QR completion promise waits for startup and queued work, disposal resolves false', async () => {
    const h=await harness();h.load.resolve();await h.start();
    assert.equal(typeof h.context.__tavernSprintQuickReplyLifecycle.whenReady,'function');
    let complete=false;
    const ready=h.context.__tavernSprintQuickReplyLifecycle.whenReady().then(value=>{complete=value;return value;});
    const queue=deferred();await h.context.enqueue(()=>queue.promise);
    const emit=h.emit();h.startup.resolve();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(complete,false);
    queue.resolve();await emit;assert.equal(await ready,true);
    const closed=await harness(),init=closed.start();
    const cancelled=closed.context.__tavernSprintQuickReplyLifecycle.whenReady();
    closed.exit();assert.equal(await cancelled,false);
    closed.load.resolve();await assert.rejects(init,{name:'AbortError'});
});
