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
