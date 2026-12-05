import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const { createCachePanel } = await import('../frontend/cache-panel.js').catch(()=>({}));
const flush = () => new Promise(resolve=>setImmediate(resolve));
function mount(manager) {
    const dom = new JSDOM('<section></section>'); const toasts=[];dom.window.confirm=()=>true;
    const panel = createCachePanel({container:dom.window.document.querySelector('section'),manager,toastr:{success:m=>toasts.push(['success',m]),error:m=>toasts.push(['error',m])}});
    return {dom,panel,toasts};
}
test('cache manager panel is available',()=>assert.equal(typeof createCachePanel,'function'));
test('cache category loads bounded pages and replaces old items',async()=>{
    const calls=[];
    const manager={summary:async()=>({entries:52,bytes:null,categories:[{id:'worlds',entries:52,bytes:null,available:true}]}),list:async args=>{calls.push(args);return {items:[{id:args.cursor?'second':'first',label:args.cursor?'第二页':'第一页',categoryId:'worlds',bytes:null,effectivePolicy:{ttlMs:86400000,behavior:'cache',source:{}},capabilities:{}}],nextCursor:args.cursor?null:'next',total:52};}};
    const {dom,panel}=mount(manager); await panel.open();
    const category=dom.window.document.querySelector('.ts-cache-category');  await new Promise(r=>setTimeout(r,10));
    assert.equal(calls[0].limit,50); assert.match(category.textContent,/尚未统计/);
    category.querySelector('.ts-cache-next').click(); await flush();
    assert.doesNotMatch(category.querySelector('.ts-cache-items').textContent,/第一页/);
    assert.match(category.querySelector('.ts-cache-items').textContent,/第二页/);
    panel.close();dom.window.close();
});
test('failed and deferred operations never show completed success',async()=>{
    let result={removedEntries:0,deferredEntries:1,deferredBytes:30,failures:[]};
    const item={id:'entry',label:'条目',categoryId:'worlds',bytes:30,effectivePolicy:{ttlMs:86400000,behavior:'cache',source:{}},capabilities:{remove:{allowed:true},refresh:{allowed:false,reason:'不能更新'}}};
    const manager={summary:async()=>({categories:[{id:'worlds',available:true,entries:1,bytes:30}]}),list:async()=>({items:[item],total:1}),remove:async()=>result};
    const {dom,panel,toasts}=mount(manager);await panel.open();const category=dom.window.document.querySelector('.ts-cache-category');await new Promise(r=>setTimeout(r,10));
    category.querySelector('.ts-cache-remove').click();await flush();
    assert.equal(toasts.filter(t=>t[0]==='success').length,0);
    assert.match(category.textContent,/刷新/);assert.equal(category.querySelector('.ts-cache-item > .ts-cache-operation-status').dataset.tone,'warning');
    result={removedEntries:0,failures:[{id:'entry',message:'失败'}]};category.querySelector('.ts-cache-remove').click();await flush();
    assert.equal(toasts.filter(t=>t[0]==='success').length,0);assert.equal(toasts.at(-1)[0],'error');
    panel.close();dom.window.close();
});

test('panel consumes the real manager scope, TTL units and private store removal contract',async()=>{
    const {IDBFactory}=await import('fake-indexeddb');const {createPrivateStore}=await import('../frontend/private-store.js');const {createCacheManager}=await import('../frontend/cache-manager.js');
    const indexedDB=new IDBFactory();const store=createPrivateStore({indexedDB});let scope='alice';
    await store.put(scope,'world:example',{text:'正文',revision:'1'});
    const manager=createCacheManager({globals:{indexedDB,navigator:{},fetch:async()=>Response.json({privateData:{scope}})}});
    const {dom,panel,toasts}=mount(manager);await panel.open();const category=dom.window.document.querySelector('[data-category-id=worlds]');await waitFor(()=>category.querySelector('.ts-cache-item'));
    const policy=category.querySelector('.ts-cache-policy');policy.querySelector('[name=ttlSeconds]').value='60';policy.querySelector('.ts-cache-policy-save').click();await waitFor(()=>toasts.length===1&&!category.querySelector('.ts-cache-remove').disabled);
    assert.equal((await store.policies('alice'))['["category","worlds"]'].ttlMs,60000);
    assert.equal(toasts.at(-1)[0],'success');
    scope='bob';category.querySelector('.ts-cache-remove').click();await waitFor(()=>toasts.length===2);assert.equal(toasts.at(-1)[0],'error');assert.equal((await store.get('alice','world:example')).text,'正文');
    panel.close();await manager.dispose();await store.close();dom.window.close();
});

async function waitFor(check) { for(let i=0;i<500;i++){if(check())return;await flush();}assert.ok(check(),'UI did not settle'); }
test('real inventory mutations on page two reset paging and allow subsequent navigation',async t=>{
    const {IDBFactory}=await import('fake-indexeddb');const {createPrivateStore}=await import('../frontend/private-store.js');const {createCacheManager}=await import('../frontend/cache-manager.js');
    const indexedDB=new IDBFactory(),store=createPrivateStore({indexedDB});
    for(let i=0;i<52;i++)await store.put('alice',`world:${String(i).padStart(3,'0')}`,{text:'body',revision:'1'});
    const manager=createCacheManager({globals:{indexedDB,fetch:async()=>Response.json({privateData:{scope:'alice'}})}});
    const {dom,panel,toasts}=mount(manager);t.after(async()=>{panel.close();await manager.dispose();await store.close();dom.window.close();});
    await panel.open();const category=dom.window.document.querySelector('[data-category-id=worlds]');await waitFor(()=>category.querySelector('.ts-cache-item'));
    category.querySelector('.ts-cache-next').click();await waitFor(()=>category.querySelector('.ts-cache-pagination').textContent.includes('第 2 页'));
    category.querySelector('.ts-cache-remove').click();await waitFor(()=>toasts.length);await waitFor(()=>category.querySelector('.ts-cache-pagination').textContent.includes('第 1 页'));
    assert.equal(category.querySelectorAll('.ts-cache-resource').length,50);assert.equal(category.querySelector('.ts-cache-next').disabled,false);
    category.querySelector('.ts-cache-next').click();await waitFor(()=>category.querySelector('.ts-cache-pagination').textContent.includes('第 2 页'));
    category.querySelector('.ts-cache-item [name=ttlSeconds]').value='60';category.querySelector('.ts-cache-item .ts-cache-policy-save').click();await waitFor(()=>toasts.length===2);await waitFor(()=>category.querySelector('.ts-cache-pagination').textContent.includes('第 1 页'));
    assert.equal(category.querySelector('.ts-cache-next').disabled,false);assert.doesNotMatch(category.textContent,/inventory-changed/);
});
test('expired inventory cursors recover to first page and failed reads keep navigation usable',async t=>{
    let failure=null;const manager={summary:async()=>({categories:[{id:'worlds',available:true,entries:51,bytes:51}]}),list:async({cursor})=>{if(cursor&&failure)throw new Error(failure);return {items:[{id:'a',label:'a',capabilities:{}}],nextCursor:cursor?null:'next',total:51};}};
    const {dom,panel}=mount(manager);t.after(()=>{panel.close();dom.window.close();});await panel.open();const category=dom.window.document.querySelector('.ts-cache-category');await waitFor(()=>category.querySelector('.ts-cache-item'));
    failure='network unavailable';category.querySelector('.ts-cache-next').click();await waitFor(()=>category.textContent.includes(failure));assert.equal(category.querySelector('.ts-cache-next').disabled,false);
    failure='inventory-changed：缓存库存已变化，请重新加载';category.querySelector('.ts-cache-next').click();await flush();await flush();assert.match(category.querySelector('.ts-cache-pagination').textContent,/第 1 页/);assert.doesNotMatch(category.textContent,/inventory-changed/);assert.equal(category.querySelector('.ts-cache-next').disabled,false);
});

test('batch progress stays processing until the final successful response', async t => {
    let progress, finish;
    const manager = {
        summary: async () => ({ categories: [{ id: 'extensions', available: true, entries: 3, bytes: 30 }] }),
        list: async () => ({items:[],total:0}),
        refresh: ({ onProgress }) => { progress = onProgress; return new Promise(resolve => { finish = resolve; }); },
    };
    const { dom, panel, toasts } = mount(manager);
    t.after(() => { panel.close(); dom.window.close(); });
    await panel.open();
    const category = dom.window.document.querySelector('.ts-cache-category');
    category.querySelector('.ts-cache-category-refresh').click();
    assert.equal(typeof progress, 'function');
    progress({ completed: 2, total: 3, updatedEntries: 2, failedEntries: 0 });
    const feedback = category.querySelector(':scope > .ts-cache-operation-status');
    assert.match(feedback.textContent, /2\/3/);
    assert.equal(feedback.dataset.tone, 'processing');
    assert.equal(toasts.length, 0);
    assert.equal(category.querySelector('.ts-cache-category-refresh').disabled, true);
    finish({ updatedEntries: 3, failures: [] });
    await waitFor(() => toasts.length === 1);
    assert.equal(toasts[0][0], 'success');
});

test('external source filters reset pagination, show actual card names, and keep category-wide actions out of filtered views',async t=>{
 const calls=[],manager={summary:async()=>({categories:[{id:'external',available:true,sourceTracking:true,entries:3,bytes:30}]}),list:async args=>{
  calls.push(args);return {items:[{id:'x',categoryId:'external',label:'image.png',sourceKind:'character',sources:[{kind:'character',id:'alice.png',label:'Alice <img>'}],capabilities:{}}],total:args.sourceKind==='character'?1:3,nextCursor:args.sourceKind==='all'&&!args.cursor?'next':null};
 }};
 const {dom,panel}=mount(manager);t.after(()=>{panel.close();dom.window.close();});await panel.open();
 const category=dom.window.document.querySelector('[data-category-id=external]');await waitFor(()=>calls.length);
 const filter=category.querySelector('.ts-cache-source-filter');assert.ok(filter);
 category.querySelector('.ts-cache-next').click();await waitFor(()=>calls.length===2);
 filter.value='character';filter.dispatchEvent(new dom.window.Event('change'));await waitFor(()=>calls.length===3);
 assert.equal(calls.at(-1).sourceKind,'character');assert.equal(calls.at(-1).cursor,null);
 assert.match(category.textContent,/Alice <img>/);assert.equal(category.querySelector('img'),null);
 assert.equal(category.querySelector('.ts-cache-category-remove').parentElement.hidden,true);
 filter.value='all';filter.dispatchEvent(new dom.window.Event('change'));await waitFor(()=>calls.length===4);
 assert.equal(category.querySelector('.ts-cache-category-remove').parentElement.hidden,false);
});

test('external policy separates refresh from retention and opaque rows disclose unknown size and immediate invalidation', async t => {
    const patches=[],removals=[];
    const effectivePolicy={ttlMs:86400000,externalStrategy:'stale-while-revalidate',externalRefreshMs:600000,behavior:'cache',source:{}};
    const item={id:'["asset","https://cdn.test/a.js"]',categoryId:'external',label:'a.js',bytes:null,knownBytes:0,unknownSizeEntries:1,effectivePolicy,
        capabilities:{remove:{allowed:true},refresh:{allowed:false,reason:'此资源随原始页面请求更新；立即失效后重新加载对应内容。'}}};
    const manager={summary:async()=>({bytes:null,knownBytes:100,unknownSizeEntries:1,entries:2,effectivePolicy,categories:[{id:'worlds',available:true,bytes:100,entries:1},{id:'external',available:true,bytes:null,knownBytes:0,unknownSizeEntries:1,entries:1,effectivePolicy}]}),
        list:async({categoryId})=>({items:categoryId==='external'?[item]:[],total:categoryId==='external'?1:0}),setPolicy:async value=>{patches.push(value);return {policy:value.patch}},remove:async value=>{removals.push(value);return {removedEntries:1,removedBytes:0,removedUnknownSizeEntries:1}}};
    const {dom,panel,toasts}=mount(manager);t.after(()=>{panel.close();dom.window.close();});await panel.open();const doc=dom.window.document;
    assert.match(doc.querySelector('.ts-cache-inventory-summary').textContent,/100 B.*1.*大小不可读/);
    assert.equal(doc.querySelector('[data-category-id=worlds] [name=externalStrategy]'),null);
    const defaults=doc.querySelector('.ts-cache-default');assert.equal(defaults.querySelector('[name=externalStrategy]').value,'stale-while-revalidate');
    assert.match(defaults.querySelector('[name=externalStrategy]').parentElement.textContent,/不透明响应无法核验状态或远端登录变化，缓存优先可能复用旧版或失效内容；异常时请立即失效并改用网络优先。/);
    const category=doc.querySelector('[data-category-id=external]');assert.match(category.textContent,/立即失效仅清理插件缓存，不会热替换已加载内容；必要时保存工作后强制刷新页面。/);doc.querySelector('[data-category=external]').click();await waitFor(()=>category.querySelector('.ts-cache-item'));
    assert.match(category.querySelector('.ts-cache-category-summary .ts-cache-size').textContent,/大小不可读/);
    assert.match(category.querySelector('.ts-cache-resource .ts-cache-size').textContent,/大小不可读/);
    const sizeLabel=[...category.querySelectorAll('.ts-cache-item-meta dt')].find(node=>node.textContent==='正文大小');assert.match(sizeLabel.nextElementSibling.textContent,/大小不可读/);
    const policy=category.querySelector('.ts-cache-browser-list > .ts-cache-policy');policy.querySelector('[name=externalStrategy]').value='network-first';policy.querySelector('[name=externalRefreshSeconds]').value='60';policy.querySelector('.ts-cache-policy-save').click();await waitFor(()=>patches.length);
    assert.equal(patches[0].patch.externalRefreshMs,60000);assert.equal(patches[0].patch.externalStrategy,'network-first');assert.equal(patches[0].patch.ttlMs,null);
    await waitFor(()=>!policy.querySelector('.ts-cache-policy-save').disabled);
    const row=category.querySelector('.ts-cache-item');assert.match(row.querySelector('.ts-cache-size').textContent,/大小不可读/);assert.equal(row.querySelector('.ts-cache-refresh').disabled,true);
    assert.equal(row.querySelector('.ts-cache-remove').textContent,'立即失效并删除');row.querySelector('.ts-cache-remove').click();await waitFor(()=>removals.length);
    await waitFor(()=>toasts.length===2);assert.match(toasts.at(-1)[1],/1.*大小不可读/);
});

test('cache categories wrap inside narrow host panels and allow long translated labels', async t => {
    const { readFile } = await import('node:fs/promises');
    const { dom, panel } = mount({
        summary: async () => ({ categories: ['worlds', 'presets', 'extensions', 'static', 'external', 'thumbnails'].map(id => ({ id, available: true })) }),
        list: async () => ({ items: [], total: 0 }),
    });
    t.after(() => { panel.close(); dom.window.close(); });
    const style = dom.window.document.createElement('style');
    style.textContent = await readFile(new URL('../frontend/cache-panel.css', import.meta.url), 'utf8');
    dom.window.document.head.append(style);
    dom.window.document.querySelector('section').id = 'tavern-sprint-settings';
    await panel.open();
    const tabs = dom.window.document.querySelector('.ts-cache-category-tabs');
    assert.equal(dom.window.getComputedStyle(tabs).flexWrap, 'wrap');
    for (const button of tabs.children) {
        const css = dom.window.getComputedStyle(button);
        assert.equal(css.whiteSpace, 'normal');
        assert.equal(css.overflowWrap, 'anywhere');
        assert.equal(css.maxWidth, '100%');
        button.click();
        assert.equal(button.getAttribute('aria-pressed'), 'true');
    }
});
