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

test('diagnostics has three RTL-aware peer tabs with feature takeover separate from full raw status',async t=>{
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section');
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});let reads=0;
    const raw={runtime:{active:true,metrics:{readsCoalesced:3}},features:[{label:'角色索引',status:{state:'ready',label:'已就绪 · 等待扩展注册'},renderStatus:()=>i18n.t('已就绪'),tone:'running'}]};
    const diagnostics=createDiagnostics({container,i18n,globals:dom.window,read:()=>{reads++;return raw;}});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    const tabs=[...container.querySelectorAll('[role=tab]')];assert.equal(tabs.length,3);
    assert.deepEqual(tabs.map(tab=>tab.textContent),['概览','功能接管','原始 JSON']);
    assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/角色索引/);
    assert.match(container.querySelector('.ts-diagnostic-features').textContent,/角色索引已就绪/);
    tabs[0].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));assert.equal(tabs[1].getAttribute('aria-selected'),'true');
    await i18n.setLanguage('ar');tabs[1].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));assert.equal(tabs[0].getAttribute('aria-selected'),'true');
    tabs[0].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'End',bubbles:true}));assert.equal(tabs[2].getAttribute('aria-selected'),'true');
    assert.equal(reads,1);assert.equal(JSON.parse(container.querySelector('pre').textContent).features[0].status.label,'已就绪 · 等待扩展注册');
    diagnostics.refresh();assert.equal(tabs[2].getAttribute('aria-selected'),'true');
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
