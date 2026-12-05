import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';
const { createChatRenderStatus } = await import('../frontend/chat-render-status.js').catch(() => ({}));

test('chat loading status keeps draft input usable and removes itself when ready', async t => {
    assert.equal(typeof createChatRenderStatus, 'function');
    const dom = new JSDOM('<div id="sheld"><div id="chat"></div><form><div id="send_form"><textarea id="send_textarea">draft</textarea></div></form></div>');
    t.after(() => dom.window.close());
    const { document } = dom.window;
    dom.window.ResizeObserver = class { observe() {} disconnect() {} };
    const view = createChatRenderStatus({ globals: dom.window, document });
    view.update({ loading: true, completed: 2, total: 10 });
    await new Promise(resolve => setTimeout(resolve, 275));
    const status = document.querySelector('[data-tavern-sprint-chat-status]');
    assert.ok(status);
    assert.equal(status.getAttribute('role'), 'status');
    assert.match(status.textContent, /2\/10/);
    assert.equal(document.querySelector('#send_textarea').value, 'draft');
    assert.equal(document.querySelector('#send_textarea').disabled, false);
    view.update({ loading: true, completed: 4, total: 10 });
    await new Promise(resolve => setTimeout(resolve, 275));
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), status);
    assert.match(status.textContent, /4\/10/);
    view.update({ loading: false, completed: 10, total: 10 });
    assert.equal(status.isConnected, false);
    view.dispose();
});

test('chat loading status follows language changes and releases bindings when disposed', async t => {
    assert.equal(typeof createChatRenderStatus, 'function');
    const dom = new JSDOM('<div id="sheld"><div id="chat"></div><div id="send_form"></div></div>');
    t.after(() => dom.window.close());
    dom.window.ResizeObserver = class { observe() {} disconnect() {} };
    const key = '已准备 {0}/{1} 条消息';
    const i18n = createI18n({ globals: dom.window, loadLocale: code => ({ [key]: code === 'fr' ? '{0}/{1} messages prêts' : '{0}/{1} messages ready' }) });
    await i18n.setLanguage('en');
    const view = createChatRenderStatus({ globals: dom.window, document: dom.window.document, i18n });
    view.update({ loading: true, completed: 1, total: 3 });
    await new Promise(resolve => setTimeout(resolve, 275));
    const node = dom.window.document.querySelector('[data-tavern-sprint-chat-status]');
    assert.equal(node.querySelector('[role=progressbar]').getAttribute('aria-valuetext'), '1/3 messages ready');
    await i18n.setLanguage('fr');
    assert.equal(node.querySelector('[role=progressbar]').getAttribute('aria-valuetext'), '1/3 messages prêts');
    view.dispose();
    view.update({ loading: true, completed: 2, total: 3 });
    assert.equal(dom.window.document.querySelector('[data-tavern-sprint-chat-status]'), null);
});

function timedView(t, mode) {
    const dom=new JSDOM('<div id="sheld" style="position:relative"><div id="chat"><div class="mes">Existing chat</div></div><form><div id="send_form"><textarea>draft</textarea></div></form></div>',{url:'https://example.test'});
    const globals=dom.window, document=globals.document;
    let now=0,id=0;const timers=new Map();
    globals.ResizeObserver = class { observe() {} disconnect() {} };
    globals.performance.now=()=>now;
    globals.setTimeout=(fn,delay)=>{timers.set(++id,{fn,at:now+delay});return id;};
    globals.clearTimeout=key=>timers.delete(key);
    const tick=ms=>{const end=now+ms;while(true){const next=[...timers.entries()].filter(([,x])=>x.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;now=next[1].at;timers.delete(next[0]);next[1].fn();}now=end;};
    if(mode)globals.localStorage.setItem('tavernSprint.chatProgressStyle',mode);
    const toasts=[];globals.toastr={info(message,title,options){const container=document.createElement('div');container.className='toast';container.append(message);document.body.append(container);const toast={0:container,remove(){container.remove();}};toasts.push({toast,options});return toast;},remove(){throw Error('Native remove can clear unrelated focused notifications');},clear(){throw Error('Native clear inherits a completion fade delay');}};
    globals.toastr.success=(message,title,options)=>{const container=document.createElement('div');container.className='toast toast-success';container.textContent=message;document.body.append(container);const toast={0:container,remove(){container.remove();}};toasts.push({toast,options,message,type:'success'});return toast;};
    const view=createChatRenderStatus({globals,document});
    t.after(()=>{view.dispose();dom.window.close();});
    return {globals,document,view,tick,timers,toasts};
}
const loading=(navigation=1)=>({loading:true,phase:'loading',completed:0,total:0,navigation});
const building=(completed=12,navigation=1)=>({loading:true,phase:'building',completed,total:20,navigation});
const ready=(navigation=1)=>({loading:false,phase:'ready',completed:20,total:20,navigation});
test('default C removes the overlay and restores chat before its success toast',t=>{
    const {view,document,tick,toasts}=timedView(t);
    view.update(loading());assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
    tick(250);const node=document.querySelector('[data-tavern-sprint-chat-status]');
    assert.equal(node.dataset.mode,'overlay');assert.equal(node.parentElement.id,'sheld');
    assert.equal(document.querySelector('#chat').inert,true);
    assert.equal(document.querySelector('textarea').value,'draft');assert.equal(document.querySelector('textarea').disabled,false);
    assert.equal(node.querySelector('[role=progressbar]').hasAttribute('aria-valuenow'),false);
    view.update(building());tick(250);assert.equal(node.querySelector('[role=progressbar]').getAttribute('aria-valuenow'),'12');
    view.update(ready());assert.equal(node.isConnected,false);assert.equal(document.querySelector('#chat').inert,false);
    tick(2000);assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);assert.equal(toasts.length,1);assert.equal(toasts[0].type,'success');
});
test('fast navigation never flashes C after completion',t=>{
    const {view,document,tick}=timedView(t);view.update(loading());tick(100);view.update(ready());tick(1000);
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
});
test('A keeps one real-count indicator above composer and clears its completion before a new navigation',t=>{
    const {view,document,tick}=timedView(t,'inline');view.update(building());tick(250);
    const node=document.querySelector('[data-tavern-sprint-chat-status]');assert.equal(node.dataset.mode,'inline');assert.equal(node.nextElementSibling.id,'send_form');
    assert.equal(document.querySelector('#chat').inert,undefined);
    view.update(ready());assert.equal(node.isConnected,false);
    view.update(loading(2));assert.equal(node.isConnected,false);tick(250);const next=document.querySelector('[data-tavern-sprint-chat-status]');
    tick(800);assert.ok(next.isConnected);assert.doesNotMatch(next.textContent,/聊天已显示/);
    view.update(ready(1));assert.ok(next.isConnected,'stale completion cannot clear current navigation');
});
test('B updates one native hint, dismisses without cancelling and restores on next navigation',t=>{
    const {view,document,tick,toasts}=timedView(t,'toast');view.update(loading());tick(250);view.update(building());
    assert.equal(toasts.length,1);assert.equal(toasts[0].options.timeOut,0);assert.equal(toasts[0].options.progressBar,false);assert.equal(toasts[0].options.escapeHtml,false);
    document.querySelector('.ts-chat-progress-close').click();view.update(building(18));tick(1000);assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
    view.update(loading(2));tick(250);assert.equal(toasts.length,2);view.update(ready(2));tick(800);
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
});
test('changing the preference during loading replaces the view and restores covered chat',t=>{
    const {view,document,tick,globals,toasts}=timedView(t);view.update(building());tick(250);
    globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:chat-progress-style',{detail:'toast'}));
    assert.equal(document.querySelectorAll('[data-tavern-sprint-chat-status]').length,1);assert.equal(document.querySelector('#chat').inert,false);assert.equal(toasts.length,1);
    view.dispose();tick(2000);globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:chat-progress-style',{detail:'inline'}));
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
});

test('per-message progress updates coalesce and a visible C stays stable on rapid navigation',t=>{
    const {view,document,tick}=timedView(t);view.update(building(1));tick(250);
    const node=document.querySelector('[data-tavern-sprint-chat-status]'),bar=node.querySelector('[role=progressbar]');
    for(let n=2;n<=19;n++)view.update(building(n));
    assert.equal(bar.getAttribute('aria-valuenow'),'1');tick(250);assert.equal(bar.getAttribute('aria-valuenow'),'19');
    view.update(loading(2));assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),node);
    assert.equal(bar.hasAttribute('aria-valuenow'),false);view.update(ready(1));assert.ok(node.isConnected);
    view.update(ready(2));assert.equal(node.isConnected,false);
});

const detailed = (overrides = {}) => ({ ...building(128), total:240, historyTotal:2000, stage:'building', startedAt:0, stageStartedAt:480, stages:[{id:'character',elapsedMs:80},{id:'reading',elapsedMs:340},{id:'extras',elapsedMs:60}], ...overrides });
test('details default closed, show measured stages and truncated history, reset on navigation',t=>{
    const {view,document,tick}=timedView(t);view.update(detailed());tick(1500);
    const node=document.querySelector('[data-tavern-sprint-chat-status]');
    assert.match(node.querySelector('.ts-chat-progress-message').textContent,/准备消息/);
    assert.match(node.querySelector('.ts-chat-progress-time').textContent,/1.02.*1.50/);
    assert.match(node.querySelector('.ts-chat-progress-window').textContent,/240.*2,000/);
    const details=node.querySelector('details');assert.equal(details.open,false);
    assert.equal(details.querySelectorAll('li').length,0,'collapsed details must not render hidden rows');
    details.open=true;details.dispatchEvent(new document.defaultView.Event('toggle'));
    assert.equal(details.querySelectorAll('li').length,5);
    assert.match(details.textContent,/0.08/);assert.match(details.textContent,/0.34/);assert.match(details.textContent,/待处理/);
    view.update(detailed({navigation:2,stage:'character',startedAt:1400,stageStartedAt:1400,stages:[],total:0,completed:0,historyTotal:0}));
    assert.equal(details.open,false);assert.equal(details.querySelectorAll('li').length,0);
});
test('all styles remove progress immediately; only C adds success feedback',t=>{
    for(const mode of ['inline','toast','overlay']){
        const {view,document,tick,toasts,timers}=timedView(t,mode);view.update(detailed());tick(250);view.update(ready());
        assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null,mode);assert.equal(timers.size,0,mode);
        assert.equal(toasts.length,mode==='inline'?0:1);
    }
});
test('closed details do not rebuild rows and DOM updates are coalesced',t=>{
    const {view,document,tick}=timedView(t);view.update(detailed());tick(250);
    const node=document.querySelector('[data-tavern-sprint-chat-status]'),details=node.querySelector('details');
    let writes=0;const observe=new document.defaultView.MutationObserver(records=>{writes+=records.length;});observe.observe(node,{subtree:true,childList:true,attributes:true,characterData:true});
    for(let n=1;n<=2000;n++)view.update(detailed({completed:n%240}));
    assert.equal(observe.takeRecords().length,0);tick(250);assert.ok(observe.takeRecords().length<25);assert.equal(details.querySelectorAll('li').length,0);
    observe.disconnect();assert.equal(writes,0);
});
test('writing is an indeterminate stage, never a false overall 100 percent',t=>{
    const {view,document,tick}=timedView(t);view.update(detailed({stage:'writing',completed:240,stageStartedAt:1400}));tick(250);
    const node=document.querySelector('[data-tavern-sprint-chat-status]');assert.match(node.textContent,/显示对话/);
    assert.equal(node.querySelector('[role=progressbar]').hasAttribute('aria-valuenow'),false);
});

test('progress tasks can run between native scheduler.yield continuations',t=>{
    const {view,globals,tick,document}=timedView(t);const tasks=[];
    globals.scheduler={postTask(callback,options){tasks.push(options);return new Promise(resolve=>{const timer=globals.setTimeout(()=>resolve(callback()),options.delay);options.signal.addEventListener('abort',()=>{globals.clearTimeout(timer);resolve();},{once:true});});}};
    view.update(detailed());assert.equal(tasks[0]?.priority,'user-blocking');assert.equal(tasks[0].delay,250);
    tick(250);assert.ok(document.querySelector('[data-tavern-sprint-chat-status]'));
    view.update(detailed({completed:200}));assert.equal(tasks.length,2,'message reports reuse the existing display clock');
    view.dispose();assert.equal(tasks.slice(1).every(task=>task.signal.aborted),true);
});


test('C success reports exact current navigation time once, including fast loads',t=>{
    const {view,tick,toasts,document}=timedView(t);
    view.update({...loading(),startedAt:0});tick(1234);view.update(ready());
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'),null);
    assert.equal(document.querySelector('#chat').inert,false);
    assert.match(toasts[0].message,/加载成功.*1.23/);
    assert.equal(toasts[0].options.iconClass,'toast-success');
    assert.equal(toasts[0].options.timeOut,2500);
    view.update(ready());assert.equal(toasts.length,1);
    view.update({...loading(2),startedAt:1234});assert.equal(toasts[0].toast[0].isConnected,false);
    tick(100);view.update(ready(1));assert.equal(toasts.length,1);
    view.update(ready(2));assert.match(toasts[1].message,/0.10/);
    view.dispose();assert.equal(toasts[1].toast[0].isConnected,false);
});
test('C does not report success for failed, cancelled or disposed loads',t=>{
    const {view,tick,toasts}=timedView(t);
    view.update(loading());tick(250);view.update({...ready(),phase:'idle'});
    view.update(ready());assert.equal(toasts.length,0);
    view.update(loading(2));view.dispose();view.update(ready(2));assert.equal(toasts.length,0);
});

test('C does not announce success when native fallback becomes ready after a read failure', t => {
    const { view, tick, toasts, document } = timedView(t);
    view.update(loading()); tick(250);
    view.update({ ...ready(), failed: true });
    assert.equal(toasts.length, 0);
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), null);
    assert.equal(document.querySelector('#chat').inert, false);
});

test('off suppresses loading UI and completion without scheduling display work', t => {
    const { view, tick, timers, toasts, document } = timedView(t, 'off');
    view.update(loading()); assert.equal(timers.size, 0);
    tick(1000); view.update(building()); view.update(ready());
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), null);
    assert.notEqual(document.querySelector('#chat').inert, true);
    assert.equal(toasts.length, 0); assert.equal(timers.size, 0);
});

test('off toggles immediately during loading, restores current progress and clears owned completion', t => {
    const { view, tick, timers, toasts, document, globals } = timedView(t);
    const mode = value => globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:chat-progress-style', { detail: value }));
    view.update(loading()); tick(100); mode('off'); assert.equal(timers.size, 0);
    mode('overlay'); tick(149); assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), null);
    tick(1); assert.ok(document.querySelector('[data-tavern-sprint-chat-status]'));
    mode('off'); assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), null);
    assert.equal(document.querySelector('#chat').inert, false); assert.equal(timers.size, 0);
    tick(100); mode('overlay'); assert.ok(document.querySelector('[data-tavern-sprint-chat-status]'));
    view.update(ready()); assert.equal(toasts.length, 1);
    mode('off'); assert.equal(toasts[0].toast[0].isConnected, false);
    view.update(loading(2)); tick(1000); view.update(ready(2)); assert.equal(toasts.length, 1);
});
