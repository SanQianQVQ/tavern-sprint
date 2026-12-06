import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createDiagnostics} from '../frontend/diagnostics.js';

test('diagnostics uses flat private counters and live startup counters without inventing missing metrics',()=>{
    const dom=new JSDOM('<section></section>'),container=dom.window.document.querySelector('section');
    const diagnostics=createDiagnostics({container,read:()=>({runtime:{active:true,metrics:{readsCoalesced:3}}}),globals:{__tavernSprintStartupParallel:{started:2,completed:1,failed:0,active:1},__tavernSprintPrivateData:{snapshot:()=>({active:true,persistentHits:7,downloadedBodies:2,versionChecks:4,invalidations:1})},__tavernSprintQuickReplies:{snapshot(){throw new Error('Unavailable');}}}});
    diagnostics.refresh();const sections=[...container.querySelectorAll('.ts-diagnostic-section')];const get=title=>sections.find(section=>section.querySelector('h4').textContent===title);
    assert.deepEqual([...get('启动并发预取').querySelectorAll('dd')].map(node=>node.textContent),['2','1','0','1']);
    assert.deepEqual([...get('私人正文缓存').querySelectorAll('dd')].map(node=>node.textContent),['7','2','4','1']);
    assert.deepEqual([...get('本页累计计数').querySelectorAll('dd')].map(node=>node.textContent),['3']);
    assert.match(get('快速回复').textContent,/Unavailable/);dom.window.close();
});

test('diagnostics is one visible console and copies the complete current JSON with accessible success/error feedback',async t=>{
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});let reads=0,copied='',denied=false;
    Object.defineProperty(dom.window.navigator,'clipboard',{value:{writeText:async text=>{if(denied)throw Error('denied');copied=text;}}});
    const raw={runtime:{active:true,metrics:{readsCoalesced:3}},features:[{label:'角色索引',status:{state:'ready',label:'已就绪 · 等待扩展注册'},renderStatus:()=>i18n.t('已就绪'),tone:'running'}]};
    const diagnostics=createDiagnostics({container,i18n,globals:dom.window,read:()=>{reads++;return raw;}});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    assert.equal(container.querySelectorAll('[role=tab],select').length,0);
    for(const node of container.querySelectorAll('.ts-diagnostic-overview,.ts-diagnostic-features,.ts-diagnostic-json'))assert.equal(node.hidden,false);
    assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/角色索引/);
    assert.match(container.querySelector('.ts-diagnostic-features').textContent,/角色索引已就绪/);
    assert.ok(container.querySelector('.ts-diagnostic-head .ts-diagnostic-refresh svg'));
    const button=container.querySelector('.ts-diagnostic-copy');
    assert.ok(button.getAttribute('aria-label'));button.click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(copied,container.querySelector('pre').textContent);assert.equal(button.dataset.copied,'true');
    assert.equal(JSON.parse(copied).features[0].status.label,'已就绪 · 等待扩展注册');
    raw.runtime.metrics.readsCoalesced=7;container.querySelector('.ts-diagnostic-refresh').click();button.click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(JSON.parse(copied).runtime.metrics.readsCoalesced,7);assert.equal(reads,2);
    denied=true;button.click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(container.querySelector('.ts-diagnostic-copy-feedback').dataset.tone,'error');assert.equal(button.disabled,false);
    await i18n.setLanguage('ar');assert.equal(container.querySelectorAll('[role=tab]').length,0);
});
test('chat batch diagnostics show actual progress in both the overview and raw JSON', t => {
    const dom = new JSDOM('<section></section>');
    t.after(() => dom.window.close());
    const container = dom.window.document.querySelector('section');
    const globals = { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: { snapshot: () => ({ loading: true, completed: 3, total: 12, cancelled: 2 }) } };
    const diagnostics = createDiagnostics({ container, globals, read: () => ({ runtime: {} }) });
    t.after(() => diagnostics.dispose());
    diagnostics.refresh();
    const section = [...container.querySelectorAll('.ts-diagnostic-section')].find(node => node.querySelector('h4').textContent === '聊天历史分批加载');
    assert.ok(section);
    assert.match(section.textContent, /3\/12/);
    const raw = JSON.parse(container.querySelector('.ts-diagnostic-json').textContent);
    assert.deepEqual(raw.snapshots['聊天历史分批加载'], globals.__tavernSprintChatRenderScheduler.snapshot());
});

test('helper diagnostics expose aggregate listener counts without frame references', t => {
    const dom = new JSDOM('<section></section>');
    t.after(() => dom.window.close());
    const container = dom.window.document.querySelector('section');
    const globals = { __tavernSprintHelperEventsState: { active: true, registered: 8, released: 6, activeListeners: 2 } };
    const diagnostics = createDiagnostics({ container, globals, read: () => ({ runtime: {} }) });
    t.after(() => diagnostics.dispose());
    diagnostics.refresh();
    const section = [...container.querySelectorAll('.ts-diagnostic-section')].find(node => node.querySelector('h4').textContent === '酒馆助手事件回收');
    assert.ok(section);
    assert.deepEqual([...section.querySelectorAll('dd')].map(node => node.textContent), ['运行中', '8', '6', '2']);
    const raw = JSON.parse(container.querySelector('.ts-diagnostic-json').textContent);
    assert.deepEqual(raw.snapshots['酒馆助手事件回收'], globals.__tavernSprintHelperEventsState);
});

test('disabled chat batching never appears running even when an idle scheduler exists', t => {
    const dom = new JSDOM('<section></section>');
    t.after(() => dom.window.close());
    const container = dom.window.document.querySelector('section');
    const globals = { __tavernSprintChatRenderBatch: false, __tavernSprintChatRenderScheduler: { snapshot: () => ({ loading: false, completed: 0, total: 0, disposed: false }) } };
    const diagnostics = createDiagnostics({ container, globals, read: () => ({ runtime: {} }) });
    t.after(() => diagnostics.dispose());
    diagnostics.refresh();
    const section = [...container.querySelectorAll('.ts-diagnostic-section')].find(node => node.querySelector('h4').textContent === '聊天历史分批加载');
    assert.equal(section.querySelector('dd').dataset.tone, 'off');
    assert.match(section.textContent, /本页未启用/);
    assert.doesNotMatch(section.textContent, /0\/0|已就绪/);
});

test('visible chat diagnostics follow progress events and stop listening on disposal', t => {
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');
    let completed=1;dom.window.__tavernSprintChatRenderBatch=true;
    dom.window.__tavernSprintChatRenderScheduler={snapshot:()=>({loading:true,completed,total:8})};
    const diagnostics=createDiagnostics({container,globals:dom.window,read:()=>({runtime:{}})});diagnostics.refresh();
    completed=4;dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:chat-render-status'));
    assert.match(container.querySelector('.ts-diagnostic-overview').textContent,/4\/8/);
    container.hidden=true;completed=5;dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:chat-render-status'));
    assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/5\/8/);
    container.hidden=false;diagnostics.dispose();completed=6;dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:chat-render-status'));
    assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/6\/8/);
});
test('chat scheduler read errors remain errors rather than fabricated zero progress',t=>{
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');
    const diagnostics=createDiagnostics({container,globals:{__tavernSprintChatRenderBatch:true,__tavernSprintChatRenderScheduler:{snapshot(){throw Error('unreadable scheduler');}}},read:()=>({runtime:{}})});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    assert.match(container.textContent,/unreadable scheduler/);assert.doesNotMatch(container.textContent,/0\/0/);assert.equal(container.querySelector('[data-tone="error"]').textContent,'unreadable scheduler');
});

test('helper HTML diagnostics expose real counts and keep disabled state grey', t => {
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());
    const container=dom.window.document.querySelector('section');
    const globals={__tavernSprintHelperHtml:true,__tavernSprintHelperHtmlState:{active:true,processed:7,fastReturns:3}};
    const diagnostics=createDiagnostics({container,globals,read:()=>({runtime:{}})});t.after(()=>diagnostics.dispose());
    diagnostics.refresh();
    const section=()=>[...container.querySelectorAll('.ts-diagnostic-section')].find(node=>node.querySelector('h4').textContent==='酒馆助手 HTML 预处理优化');
    assert.ok(section());assert.deepEqual([...section().querySelectorAll('dd')].map(node=>node.textContent),['运行中','7','3']);
    globals.__tavernSprintHelperHtml=false;diagnostics.refresh();
    assert.equal(section().querySelector('dd').dataset.tone,'off');
    assert.equal(section().querySelector('dd').textContent,'本页未启用');
});

test('MVU load observations keep full addresses, separate facts, and one semantic source icon',t=>{
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');
    const sources=['http-cache','cache-storage','network','revalidated','unknown','failed'];
    const loads=sources.map((source,i)=>({url:'https://example.test/mvu/script'+i+'.js?version=1',source,prewarmed:i<2,transferBytes:i===4?null:i*1024,duration:2.4}));
    const diagnostics=createDiagnostics({container,globals:dom.window,read:()=>({runtime:{mvu:{phase:'complete',observation:{supported:true,loads},resources:[]}}})});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    const rows=[...container.querySelectorAll('.ts-mvu-load-row')];assert.equal(rows.length,6);
    for(const [i,row] of rows.entries()){
        assert.equal(row.querySelector('.ts-mvu-load-address').textContent,loads[i].url);
        assert.equal(row.querySelector('.ts-mvu-load-name').textContent,'script'+i+'.js');
        assert.equal(row.querySelectorAll('.ts-mvu-load-source svg').length,1);
        assert.equal(row.querySelector('.ts-mvu-load-source').hasAttribute('data-tone'),false);
    }
    assert.match(rows[0].textContent,/0 B/);assert.doesNotMatch(rows[4].textContent,/0 B/);
    assert.match(container.querySelector('.ts-mvu-loads').textContent,/未记录不代表缓存命中/);
});


test('MVU partial warmup stays orange while resource outcomes and successful storage remain visible', t => {
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());
    const container=dom.window.document.querySelector('section');
    const mvu={phase:'complete',completed:1,failed:1,skipped:1,cacheMode:'plugin',resources:[
        {url:'https://example.test/success.js',status:'completed',bytes:512000,storage:'CacheStorage'},
        {url:'https://example.test/fail.js',status:'failed',bytes:0,error:'HTTP 503'},
        {url:'https://example.test/skipped.js',status:'skipped',bytes:0,error:'page-byte-budget'},
    ]};
    const diagnostics=createDiagnostics({container,globals:dom.window,read:()=>({runtime:{active:true,mvu}})});
    t.after(()=>diagnostics.dispose());diagnostics.refresh();
    const section=title=>[...container.querySelectorAll('.ts-diagnostic-section')].find(node=>node.querySelector('h4')?.textContent===title);
    const state=()=>section('MVU 静态脚本预热').querySelector('dd');
    assert.equal(state().dataset.tone,'warning');assert.equal(state().textContent,'部分预热未完成');
    const rows=[...section('MVU 资源明细').querySelectorAll('dd')];
    assert.deepEqual(rows.map(node=>node.dataset.tone),['running','error','warning']);
    assert.match(rows[0].textContent,/512000 B · CacheStorage/);assert.match(rows[1].textContent,/HTTP 503/);
    assert.match(rows[2].textContent,/page-byte-budget/);
    assert.equal(JSON.parse(container.querySelector('pre').textContent).runtime.mvu.resources[0].storage,'CacheStorage');
    mvu.completed=0;mvu.failed=2;dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:mvu-status'));
    assert.equal(state().dataset.tone,'error');assert.equal(state().textContent,'预热失败');
    mvu.phase='disposed';diagnostics.refresh();assert.equal(state().dataset.tone,'off');
});

test('manual refresh animates and confirms updated data; automatic refresh stays quiet', t => {
    const dom = new JSDOM('<section></section>');
    t.after(() => dom.window.close());
    const globals = dom.window, container = globals.document.querySelector('section');
    const notifications = [], timers = new Map(); let serial = 0, reads = 0, fail = false;
    globals.setTimeout = callback => { timers.set(++serial, callback); return serial; };
    globals.clearTimeout = id => timers.delete(id);
    const notify = type => (message, title, options) => {
        const item = { type, message, options, value: JSON.parse(container.querySelector('pre').textContent), removed: false };
        notifications.push(item); return { remove() { item.removed = true; } };
    };
    globals.toastr = { success: notify('success'), error: notify('error') };
    const diagnostics = createDiagnostics({ container, globals, read: () => { if (fail) throw Error('read failed'); return { runtime: { pendingSaves: ++reads } }; } });
    t.after(() => diagnostics.dispose());
    diagnostics.refresh();
    globals.dispatchEvent(new globals.Event('tavern-sprint:mvu-status'));
    assert.equal(notifications.length, 0);
    const button = container.querySelector('.ts-diagnostic-refresh');
    button.click();
    assert.equal(button.classList.contains('ts-refresh-feedback'), true);
    assert.equal(notifications[0].type, 'success');
    assert.equal(notifications[0].message, '运行详情已更新');
    assert.equal(notifications[0].value.runtime.pendingSaves, 3);
    assert.equal(notifications[0].options.timeOut, 2500);
    for (const callback of timers.values()) callback(); timers.clear();
    assert.equal(button.classList.contains('ts-refresh-feedback'), false);
    fail = true; button.click();
    assert.equal(notifications[0].removed, true);
    assert.equal(notifications[1].type, 'error');
    assert.equal(notifications[1].message, '运行详情刷新失败，请重试');
    assert.equal(button.classList.contains('ts-refresh-feedback'), false);
    fail = false; button.click(); diagnostics.dispose();
    assert.equal(notifications.at(-1).removed, true);
    assert.equal(button.classList.contains('ts-refresh-feedback'), false);
    assert.equal(timers.size, 0);
    button.click(); assert.equal(reads, 4);
});

test('MVU retry controls target only the failed resource and prevent duplicate stale-button submissions', t => {
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());
    const container=dom.window.document.querySelector('section'),calls=[];
    const failed={url:'https://example.test/fail.js',status:'failed',bytes:0,error:'HTTP 503',attempts:1,autoRetries:0,nextRetryAt:Date.UTC(2026,11,6,10,30),canRetry:true,retryBlockedReason:''};
    const success={...failed,url:'https://example.test/ok.js',status:'completed',bytes:512000,storage:'CacheStorage',canRetry:false,nextRetryAt:null,error:''};
    const mvu={phase:'complete',completed:1,failed:1,resources:[failed,success]};
    const diagnostics=createDiagnostics({container,globals:dom.window,read:()=>({runtime:{active:true,mvu}}),retryMvu:url=>{
        calls.push(url);failed.status='queued';failed.canRetry=false;failed.nextRetryAt=null;mvu.failed=0;
        dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:mvu-status'));return true;
    }});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    const button=container.querySelector('.ts-mvu-retry');assert.ok(button);assert.equal(container.querySelectorAll('.ts-mvu-retry').length,1);
    assert.match(button.getAttribute('aria-label'),/fail\.js/);assert.match(container.textContent,/尝试次数：1/);assert.match(container.textContent,/自动重试时间：/);
    button.focus();button.click();button.click();assert.deepEqual(calls,[failed.url]);
    assert.equal(container.querySelector('.ts-mvu-retry'),null);assert.match(container.querySelector('.ts-mvu-warmup-list').textContent,/已安排/);
    assert.equal(container.querySelector('.ts-mvu-warmup-list dd').dataset.tone,'processing');
    failed.status='completed';failed.bytes=1024;failed.attempts=2;mvu.completed=2;
    dom.window.dispatchEvent(new dom.window.Event('tavern-sprint:mvu-status'));
    assert.equal(container.querySelector('.ts-mvu-warmup-list dd').dataset.tone,'running');assert.match(container.textContent,/尝试次数：2/);
});

test('blocked MVU retries explain their cause and disposed diagnostics cannot submit',t=>{
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');let calls=0;
    const resources=['disposed','budget-unknown','page-byte-budget','not-failed'].map((reason,index)=>({url:`https://example.test/${index}.js`,status:'failed',bytes:0,error:'failed',attempts:1,autoRetries:0,canRetry:false,retryBlockedReason:reason,nextRetryAt:null}));
    const retryable={...resources[0],url:'https://example.test/retry.js',canRetry:true,retryBlockedReason:''};resources.push(retryable);
    const diagnostics=createDiagnostics({container,globals:dom.window,read:()=>({runtime:{mvu:{phase:'complete',failed:5,resources}}}),retryMvu:()=>{calls++;return false;}});diagnostics.refresh();
    const buttons=[...container.querySelectorAll('.ts-mvu-retry')];assert.equal(buttons.length,5);
    for(const button of buttons.slice(0,4)){assert.equal(button.disabled,true);assert.ok(button.getAttribute('aria-describedby'));}
    assert.match(container.textContent,/本页下载预算已用完/);assert.match(container.textContent,/下载结果尚未确认/);
    buttons[4].click();assert.equal(calls,1);assert.match(container.textContent,/未能安排重试/);
    const old=container.querySelector('.ts-mvu-retry:not(:disabled)');diagnostics.dispose();old.click();assert.equal(calls,1);
});

test('MVU narrow-layout rule outranks both generic diagnostic and resource grids',async()=>{
    const {readFile}=await import('node:fs/promises');
    const css=await readFile(new URL('../frontend/style.css',import.meta.url),'utf8');
    const mobile=css.match(/@container tavern-sprint \(max-width:540px\) \{([\s\S]*?)\n\}/)?.[1];
    assert.ok(mobile);
    assert.match(mobile,/#tavern-sprint-settings \.ts-mvu-resources \.ts-mvu-warmup-list\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
});

test('thumbnail diagnostics show actual counters only for the active optimization',()=>{
 const dom=new JSDOM('<section></section>');let enabled=false;
 dom.window.__tavernSprintAssetCache={snapshot:()=>({active:true,thumbnails:{hits:3,savedBytes:2048,networkRequests:1,refreshes:1,refreshFailures:0,bypasses:0}})};
 const panel=createDiagnostics({container:dom.window.document.querySelector('section'),globals:dom.window,read:()=>({runtime:{active:true,providers:{thumbnailCache:enabled?'tavern':'native'}}})});
 panel.refresh();assert.doesNotMatch(dom.window.document.body.textContent,/节省下载/);enabled=true;panel.refresh();assert.match(dom.window.document.body.textContent,/节省下载/);assert.match(dom.window.document.body.textContent,/2.0 KiB/);panel.dispose();dom.window.close();
});

test('live thumbnail counters preserve MVU retry controls and refresh feedback',async t=>{
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const w=dom.window,container=w.document.querySelector('section');let reads=0,retries=0,toasts=0;
    const stats={hits:1,savedBytes:512,networkRequests:1,refreshes:0,refreshFailures:0,bypasses:0};
    w.__tavernSprintAssetCache={snapshot:()=>({active:true,thumbnails:stats}),refreshStats:async()=>{reads++;}};
    w.toastr={success:()=>{toasts++;return {remove(){}};}};
    const resource={url:'https://example.test/mvu.js',status:'failed',bytes:0,error:'HTTP 503',canRetry:true};
    const panel=createDiagnostics({container,globals:w,read:()=>({runtime:{active:true,providers:{thumbnailCache:'tavern'},mvu:{phase:'complete',failed:1,resources:[resource]}}}),retryMvu:()=>{retries++;resource.status='queued';return true;}});t.after(()=>panel.dispose());
    panel.refresh();await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,1);
    stats.hits=2;w.dispatchEvent(new w.Event('tavern-sprint:thumbnail-cache-status'));
    assert.equal(reads,1);assert.equal(container.querySelector('.ts-mvu-retry').disabled,false);assert.ok(container.querySelector('.ts-debug-export'));
    const snapshot=JSON.parse(container.querySelector('.ts-diagnostic-json').textContent);assert.equal(snapshot.snapshots['缩略图本地缓存'].hits,2);
    container.querySelector('.ts-mvu-retry').click();assert.equal(retries,1);
    container.querySelector('.ts-diagnostic-refresh').click();assert.equal(toasts,1);
});
