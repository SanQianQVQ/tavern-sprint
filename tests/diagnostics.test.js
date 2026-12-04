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
