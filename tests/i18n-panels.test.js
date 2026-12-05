import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createI18n, LANGUAGES } from '../frontend/i18n.js';
import { createCachePanel } from '../frontend/cache-panel.js';
import { createCdnPanel } from '../frontend/cdn-panel.js';
import { createDiagnostics } from '../frontend/diagnostics.js';
const flush=()=>new Promise(resolve=>setTimeout(resolve,20));
function mount(t){
    const dom=new JSDOM('<section></section>',{url:'https://example.test'});t.after(()=>dom.window.close());
    const i18n=createI18n({globals:dom.window,loadLocale:async code=>JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url)))});
    return {dom,container:dom.window.document.querySelector('section'),i18n};
}
test('MVU actual loads distinguish cache, network and unknown from prior warmup in every locale', async t => {
 const {container,i18n,dom}=mount(t), url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js';
 const observation={supported:true,loads:[{url,source:'http-cache',prewarmed:true,transferBytes:0,duration:2},{url,source:'network',prewarmed:false,transferBytes:500,duration:50},{url,source:'unknown',prewarmed:true,transferBytes:null,duration:40}]};
 const panel=createDiagnostics({container,i18n,globals:dom.window,read:()=>({runtime:{mvu:{phase:'complete',observation}}})});t.after(()=>panel.dispose());panel.refresh();
 for(const locale of Object.keys(LANGUAGES)) {
  await i18n.setLanguage(locale); const text=container.querySelector('.ts-mvu-loads').textContent;
  assert.ok(text.includes(i18n.t('HTTP 缓存命中')));assert.ok(text.includes(i18n.t('已发生网络传输')));assert.ok(text.includes(i18n.t('来源无法确认')));
  assert.equal((text.match(/500/g)||[]).length,1);
  if(!locale.startsWith('zh'))assert.doesNotMatch(text,/[\u3400-\u9fff]/,locale);
 }
 observation.loads=[];panel.refresh();assert.ok(container.textContent.includes(i18n.t('尚未观察到实际加载')));
});

test('cache locale switching preserves policies, pagination, raw names and scoped actions',async t=>{
    const {dom,container,i18n}=mount(t);let summaries=0,lists=0;
    const effectivePolicy={ttlMs:86400000,behavior:'cache',cdnProvider:'none',source:{ttlMs:'default'}};
    const manager={summary:async()=>{summaries++;return {entries:52,bytes:100,effectivePolicy,categories:[{id:'worlds',entries:52,bytes:100,available:true,effectivePolicy}]}},list:async({cursor})=>{lists++;return {items:[{id:cursor?'second':'first',label:'保存设置',path:'删除',categoryId:'worlds',bytes:null,effectivePolicy,capabilities:{refresh:{allowed:false,reason:'该项目策略为不保留缓存'}}}],total:52,nextCursor:cursor?null:'next'}}};
    const panel=createCachePanel({container,manager,i18n});await panel.open();
    const category=container.querySelector('.ts-cache-category');await flush();
    category.querySelector('.ts-cache-next').click();await flush();
    const ttl=category.querySelector('[name=ttlSeconds]');ttl.value='123';
    const custom=category.querySelector('[name=customLabel]');custom.value='世界书';
    const pageLabel=category.querySelector('.ts-cache-pagination');const requests=[summaries,lists];
    for(const locale of Object.keys(LANGUAGES)){
        await i18n.setLanguage(locale);
        assert.equal(ttl.value,'123');assert.equal(custom.value,'世界书');assert.equal(category.hidden,false);
        assert.equal(container.querySelector('.ts-cache-name').textContent,i18n.t('世界书'));
        assert.equal(category.querySelector('.ts-cache-item .ts-cache-name').textContent,'保存设置');
        assert.match(category.querySelector('.ts-cache-item-meta').textContent,/删除/);
        assert.equal(pageLabel.querySelector('span').textContent,i18n.t('第 {0} 页 · 共 {1} 项',2,52));
        assert.equal(category.querySelector('[name=ttlSeconds]'),ttl);
        assert.deepEqual([summaries,lists],requests);
        const copy=container.cloneNode(true);copy.querySelectorAll('.ts-cache-item .ts-cache-name,.ts-cache-resource .ts-cache-name,.ts-cache-item-meta').forEach(node=>node.remove());
        if(!locale.startsWith('zh'))assert.doesNotMatch(copy.textContent,/[\u3400-\u9fff]/,locale);
    }
    panel.close();
});
test('CDN locale switching preserves credential drafts, raw public paths and makes no requests',async t=>{
    const {container,i18n}=mount(t);let requests=0;
    const state={config:{enabled:true,provider:'cloudflare',customName:'',publicOrigin:'https://example.test',publicPaths:['/保存设置.js'],edgeTtl:3600,zoneId:''},credentials:{configured:false},capabilities:{canConfigure:true,canSaveCredentials:true,credentialsProtected:true,canPurge:true,canVerify:true}};
    const panel=createCdnPanel({container,i18n,fetchImpl:async()=>{requests++;return Response.json(state)}});await panel.open();
    const secret=container.querySelector('[name=token]');secret.value='draft-secret';
    const path=container.querySelector('[data-purge-path]');path.checked=true;
    const credential=container.querySelector('.ts-cdn-credentials');container.querySelector('[aria-controls=ts-cdn-credentials]').click();
    for(const locale of Object.keys(LANGUAGES)){
        await i18n.setLanguage(locale);
        assert.equal(secret.value,'draft-secret');assert.equal(container.querySelector('[name=token]'),secret);
        assert.equal(path.checked,true);assert.equal(path.parentNode.textContent,'/保存设置.js');assert.equal(path.parentNode.querySelector('bdi').dir,'ltr');assert.equal(container.querySelector('[name=publicPaths]').dir,'ltr');assert.equal(credential.hidden,false);assert.equal(requests,1);
        const copy=container.cloneNode(true);copy.querySelector('.ts-cdn-purge-paths').remove();
        if(!locale.startsWith('zh'))assert.doesNotMatch(copy.textContent,/[\u3400-\u9fff]/,locale);
    }
    panel.close();
});
test('diagnostics localizes overview while preserving raw JSON and all console regions',async t=>{
    const {container,i18n,dom}=mount(t);
    const raw={runtime:{active:true,identityChanging:false,mvu:{available:true,completed:1}},features:[{label:'角色索引',status:{state:'ready',label:'已就绪 · 等待扩展注册'},renderStatus:()=>i18n.t('已就绪 · 等待扩展注册')}]};
    dom.window.__tavernSprintCharacterBackground={snapshot:()=>({phase:'indexing',complete:false,progress:{done:1}})};
    const diagnostics=createDiagnostics({container,i18n,globals:dom.window,read:()=>raw});diagnostics.refresh();
    const json=container.querySelector('pre').textContent;
    assert.equal(container.querySelector('[data-diagnostic-view]'),null);
    for(const locale of Object.keys(LANGUAGES)){
        await i18n.setLanguage(locale);
        assert.equal(container.querySelector('pre').textContent,json);
        assert.equal(container.querySelector('pre').hidden,false);
        assert.equal(container.querySelector('h4').textContent,i18n.t('当前页面'));
        assert.ok([...container.querySelectorAll('dd')].some(node=>node.textContent===i18n.t('已就绪 · 等待扩展注册')));
        if(!locale.startsWith('zh'))assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/[\u3400-\u9fff]/,locale);
    }
});

test('cache identity failures retranslate their status without retrying the request',async t=>{
    const {container,i18n,dom}=mount(t);let requests=0;
    const {createCacheManager}=await import('../frontend/cache-manager.js');
    const manager=createCacheManager({i18n,globals:{fetch:async()=>{requests++;return new Response('',{status:403})}}});
    t.after(()=>manager.dispose());
    const panel=createCachePanel({container,manager,i18n});
    await i18n.setLanguage('en');await panel.open();
    const status=container.querySelector('.ts-cache-inventory-status');
    assert.equal(status.textContent,i18n.t('无法确认当前用户身份 ({0})，未操作本地缓存',403));
    await i18n.setLanguage('zh-CN');
    assert.equal(status.textContent,'无法确认当前用户身份 (403)，未操作本地缓存');assert.equal(requests,1);
    panel.close();
});

test('post-operation statistics failures preserve nested dynamic translations',async t=>{
    const {container,i18n,dom}=mount(t);dom.window.confirm=()=>true;let summaries=0;
    const failure=new Error('无法确认当前用户身份 (403)，未操作本地缓存');failure.render=()=>i18n.t('无法确认当前用户身份 ({0})，未操作本地缓存',403);
    const manager={summary:async()=>{if(summaries++)throw failure;return {entries:1,bytes:10,categories:[{id:'worlds',entries:1,bytes:10,available:true}]}},list:async()=>({items:[],total:0}),remove:async()=>({removedEntries:1,removedBytes:10,failures:[]})};
    const panel=createCachePanel({container,manager,i18n});await i18n.setLanguage('en');await panel.open();
    container.querySelector('.ts-cache-category-remove').click();await flush();
    const status=container.querySelector('.ts-cache-inventory-status');assert.equal(status.textContent,i18n.t('目录统计更新失败：{0}',failure.render()));assert.doesNotMatch(status.textContent,/[\u3400-\u9fff]/);
    await i18n.setLanguage('fr');assert.equal(status.textContent,i18n.t('目录统计更新失败：{0}',failure.render()));assert.doesNotMatch(status.textContent,/[\u3400-\u9fff]/);
    panel.close();
});

test('MVU events refresh visible diagnostics, keep JSON visible, and stop after disposal', async t => {
    const {container,i18n,dom}=mount(t);
    const mvu={available:true,phase:'idle',discovered:0,scheduled:9,completed:0,failed:0,active:0,bytes:0,resources:[]};
    const diagnostics=createDiagnostics({container,i18n,globals:dom.window,read:()=>({runtime:{active:true,mvu}})});
    diagnostics.refresh();
    mvu.phase='complete';mvu.completed=1;mvu.bytes=123;
    mvu.resources=[{url:'https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js',status:'completed',bytes:123,error:''}];
    dom.window.dispatchEvent(new dom.window.CustomEvent('tavern-sprint:mvu-status'));
    assert.equal(JSON.parse(container.querySelector('pre').textContent).runtime.mvu.completed,1);
    assert.equal(container.querySelector('pre').hidden,false);
    assert.match(container.querySelector('.ts-diagnostic-overview').textContent,/123/);
    for (const locale of Object.keys(LANGUAGES)) {
        await i18n.setLanguage(locale);
        if(!locale.startsWith('zh')) assert.doesNotMatch(container.querySelector('.ts-diagnostic-overview').textContent,/[\u3400-\u9fff]/,locale);
    }
    diagnostics.dispose();mvu.completed=2;
    dom.window.dispatchEvent(new dom.window.CustomEvent('tavern-sprint:mvu-status'));
    assert.equal(JSON.parse(container.querySelector('pre').textContent).runtime.mvu.completed,1);
});

test('external source labels translate in every locale without translating card names or resetting the filter',async t=>{
    const {dom,container,i18n}=mount(t);let calls=0;
    const manager={summary:async()=>({categories:[{id:'external',entries:1,bytes:1,available:true,sourceTracking:true}]}),list:async()=>{calls++;return {items:[{id:'x',label:'image.png',categoryId:'external',bytes:null,knownBytes:0,unknownSizeEntries:1,sourceKind:'character',sources:[{kind:'character',id:'卡片.png',label:'保存设置'}],capabilities:{}}],total:1};}};
    const panel=createCachePanel({container,manager,i18n});t.after(panel.close);await panel.open();
    await flush();
    const select=container.querySelector('.ts-cache-source-filter');select.value='character';select.dispatchEvent(new dom.window.Event('change'));await flush();
    const strategy=container.querySelector('.ts-cache-item [name=externalStrategy]'),interval=container.querySelector('.ts-cache-item [name=externalRefreshSeconds]');
    strategy.value='network-first';interval.value='123';
    const requests=calls;
    for(const locale of Object.keys(LANGUAGES)){
        await i18n.setLanguage(locale);assert.equal(select.value,'character');assert.equal(calls,requests);assert.equal(strategy.value,'network-first');assert.equal(interval.value,'123');
        assert.equal(container.querySelector('.ts-cache-source-kind').textContent,i18n.t('角色卡引用'));
        assert.match(container.querySelector('.ts-cache-item-meta').textContent,/保存设置 \(卡片.png\)/);
        const copy=container.cloneNode(true);copy.querySelector('.ts-cache-item-meta').remove();
        if(!locale.startsWith('zh'))assert.doesNotMatch(copy.textContent,/[\u3400-\u9fff]/,locale);
    }
});

test('MVU retry controls and schedules translate live without changing source URLs or submitting requests',async t=>{
    const {dom,container,i18n}=mount(t);let calls=0;
    const resource={url:'https://example.test/source.js',status:'failed',bytes:0,error:'HTTP 503',attempts:2,autoRetries:1,nextRetryAt:Date.UTC(2026,11,6,10,30),canRetry:true,retryBlockedReason:''};
    const diagnostics=createDiagnostics({container,i18n,globals:dom.window,retryMvu:()=>{calls++;return true;},read:()=>({runtime:{mvu:{phase:'complete',failed:1,resources:[resource]}}})});t.after(()=>diagnostics.dispose());diagnostics.refresh();
    const button=container.querySelector('.ts-mvu-retry');
    for(const locale of Object.keys(LANGUAGES)){
        await i18n.setLanguage(locale);
        assert.equal(container.querySelector('.ts-mvu-retry'),button);assert.equal(button.textContent,i18n.t('重试'));
        assert.equal(button.getAttribute('aria-label'),i18n.t('重试资源：{0}',resource.url));
        assert.match(container.querySelector('.ts-mvu-retry-time').textContent,/2026|٢٠٢٦|২০২৬|۲۰۲۶/);
        assert.equal(container.querySelector('.ts-mvu-warmup-list dt').textContent,resource.url);assert.equal(calls,0);
        if(!locale.startsWith('zh'))assert.doesNotMatch(container.querySelector('.ts-mvu-warmup-list').textContent,/[\u3400-\u9fff]/,locale);
    }
});
