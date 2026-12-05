import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createCachePanel } from '../frontend/cache-panel.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function settled(check){for(let n=0;n<2000;n++){if(check())return;await tick();}assert.ok(check());}
const item=(id,path=id)=>({id,label:id,path,categoryId:'worlds',bytes:10,effectivePolicy:{behavior:'cache',ttlMs:86400000,source:{}},capabilities:{}});
function mount(t,manager){const dom=new JSDOM('<section id="tavern-sprint-settings"><div id="cache"></div></section>');const container=dom.window.document.querySelector('#cache');dom.window.confirm=()=>true;const panel=createCachePanel({container,manager});t.after(()=>{panel.close();dom.window.close();});return {dom,container,panel};}
test('search finds metadata beyond the loaded page and suppresses category-wide mutation',async t=>{
 const calls=[];const manager={summary:async()=>({categories:[{id:'worlds',entries:51,available:true}]}),list:async args=>{calls.push(args);return {items:args.cursor?[item('later','/deep/needle')]:[item('first')],total:51,nextCursor:args.cursor?null:'second'};}};
 const {dom,container,panel}=mount(t,manager);await panel.open();await settled(()=>container.querySelector('.ts-cache-resource'));
 const search=container.querySelector('.ts-cache-search');assert.ok(search,'category has a search control');search.value='needle';search.dispatchEvent(new dom.window.Event('input'));
 await settled(()=>container.querySelector('.ts-cache-resource')?.textContent.includes('later'));
 assert.equal(container.querySelectorAll('.ts-cache-resource').length,1);assert.equal(container.querySelector('.ts-cache-category-actions').hidden,true);assert.equal(container.querySelector('.ts-cache-category-policy-open').hidden,true);
 assert.ok(calls.some(call=>call.cursor==='second'));assert.equal(calls.some(call=>'query' in call),false);
 container.querySelector('.ts-cache-resource').click();container.querySelector('.ts-cache-back').click();assert.equal(search.value,'needle');assert.equal(container.querySelector('.ts-cache-resource').getAttribute('aria-pressed'),'true');
});
test('a newer search and closing abort outstanding metadata scans and discard late responses',async t=>{
 let pending,oldSignal;const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async args=>{if(args.limit===200){oldSignal=args.signal;return new Promise(resolve=>pending=resolve);}return {items:[item('first')],total:1};}};
 const {dom,container,panel}=mount(t,manager);await panel.open();await settled(()=>container.querySelector('.ts-cache-resource'));
 const search=container.querySelector('.ts-cache-search');search.value='late';search.dispatchEvent(new dom.window.Event('input'));await settled(()=>pending);
 search.value='';search.dispatchEvent(new dom.window.Event('input'));assert.equal(oldSignal.aborted,true);await tick();pending({items:[item('late')],total:1});await tick();assert.match(container.querySelector('.ts-cache-items').textContent,/first/);
 search.value='pending';search.dispatchEvent(new dom.window.Event('input'));await tick();panel.close();assert.equal(oldSignal.aborted,true);
});
test('policy drafts survive switching inspected resources and returning to the list',async t=>{
 const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>({items:[item('a'),item('b')],total:2})};
 const {dom,container,panel}=mount(t,manager);await panel.open();await settled(()=>container.querySelectorAll('.ts-cache-resource').length===2);
 container.querySelectorAll('.ts-cache-resource')[0].click();let ttl=container.querySelector('.ts-cache-item [name=ttlSeconds]');ttl.value='123';ttl.dispatchEvent(new dom.window.Event('input',{bubbles:true}));container.querySelectorAll('.ts-cache-resource')[1].click();container.querySelectorAll('.ts-cache-resource')[0].click();assert.equal(container.querySelector('.ts-cache-item [name=ttlSeconds]').value,'123');
 assert.equal(container.querySelector('details'),null);assert.equal(container.querySelector('.ts-cache-workspace').classList.contains('is-inspecting'),true);
});
test('closing during post-mutation statistics aborts work and cannot announce success later',async t=>{
 let reads=0,finish,operationSignal;
 const manager={summary:async()=>{if(reads++)return new Promise(resolve=>finish=resolve);return {categories:[{id:'worlds',available:true}]};},list:async()=>({items:[{...item('a'),capabilities:{remove:{allowed:true}}}],total:1}),remove:async args=>{operationSignal=args.signal;return {removedEntries:1,removedBytes:10,failures:[]};}};
 const {container,panel}=mount(t,manager);await panel.open();container.querySelector('.ts-cache-remove').click();await settled(()=>finish);panel.close();assert.equal(operationSignal.aborted,true);finish({categories:[]});await tick();await tick();assert.doesNotMatch(container.querySelector('.ts-cache-inventory-status').textContent,/已删除/);assert.doesNotMatch(container.querySelector('.ts-cache-item > .ts-cache-operation-status').textContent,/已删除/);
});
test('failed identity confirmation on reopen does not expose a prior user inventory or policy drafts',async t=>{
 let deny=false;const manager={summary:async()=>{if(deny)throw new Error('identity-changed');return {categories:[{id:'worlds',available:true}]};},list:async()=>({items:[item('private-alice')],total:1})};
 const {container,panel}=mount(t,manager);await panel.open();panel.close();deny=true;await panel.open();assert.doesNotMatch(container.textContent,/private-alice/);assert.equal(container.querySelector('.ts-cache-item'),null);
});
test('a legacy worker never offers unsupported source filtering',async t=>{
 const manager={summary:async()=>({categories:[{id:'external',available:true}]}),list:async()=>({items:[],total:0})};const {container,panel}=mount(t,manager);await panel.open();assert.equal(container.querySelector('.ts-cache-source-filter'),null);assert.match(container.textContent,/尚不支持来源筛选/);
});
test('real private inventory search spans metadata pages and paginates all matching resources',async t=>{
 const {IDBFactory}=await import('fake-indexeddb');const {createPrivateStore}=await import('../frontend/private-store.js');const {createCacheManager}=await import('../frontend/cache-manager.js');
 const indexedDB=new IDBFactory(),store=createPrivateStore({indexedDB});
 for(let n=0;n<205;n++)await store.put('alice',`world:${n<151?'a':'match'}-${String(n).padStart(3,'0')}`,{text:'private body',revision:'1'});
 const manager=createCacheManager({globals:{indexedDB,fetch:async()=>Response.json({privateData:{scope:'alice'}})}});const {dom,container,panel}=mount(t,manager);t.after(async()=>{await manager.dispose();await store.close();});await panel.open();
 const search=container.querySelector('.ts-cache-search');search.value='match';search.dispatchEvent(new dom.window.Event('input'));await settled(()=>container.querySelector('.ts-cache-pagination').textContent.includes('54'));
 assert.equal(container.querySelectorAll('.ts-cache-category:not([hidden]) .ts-cache-resource').length,50);container.querySelector('.ts-cache-next').click();await settled(()=>container.querySelector('.ts-cache-pagination').textContent.includes('第 2 页'));assert.equal(container.querySelectorAll('.ts-cache-category:not([hidden]) .ts-cache-resource').length,4);assert.match(container.querySelector('.ts-cache-pagination').textContent,/第 2 页/);assert.doesNotMatch(container.textContent,/private body/);
 container.querySelector('.ts-cache-resource').click();container.querySelector('.ts-cache-back').click();assert.match(container.querySelector('.ts-cache-pagination').textContent,/第 2 页/);assert.equal(search.value,'match');
});
test('identity changes discovered during paging redact the old inventory immediately',async t=>{
 let deny=false;const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>{if(deny)throw new Error('用户身份已变化，请重新打开缓存管理');return {items:[item('private-alice')],nextCursor:'next',total:51};}};
 const {container,panel}=mount(t,manager);await panel.open();deny=true;container.querySelector('.ts-cache-next').click();await tick();assert.doesNotMatch(container.textContent,/private-alice/);assert.match(container.querySelector('.ts-cache-inventory-status').textContent,/用户身份已变化/);
});
test('ordinary close and catalog refresh preserve filters, page, selection and policy drafts',async t=>{
 const entries=Array.from({length:54},(_,n)=>({...item(`match-${n}`),categoryId:'external',sourceKind:'character'}));
 const manager={summary:async()=>({categories:[{id:'external',available:true,sourceTracking:true,entries:54}]}),list:async({cursor,limit})=>({items:entries.slice(cursor?50:0,(cursor?50:0)+limit),total:54,nextCursor:limit===50&&!cursor?'next':null})};
 const {dom,container,panel}=mount(t,manager);await panel.open();
 const source=container.querySelector('.ts-cache-source-filter');source.value='character';source.dispatchEvent(new dom.window.Event('change'));await tick();
 const search=container.querySelector('.ts-cache-search');search.value='match';search.dispatchEvent(new dom.window.Event('input'));await tick();container.querySelector('.ts-cache-next').click();await tick();container.querySelectorAll('.ts-cache-resource')[2].click();
 const ttl=container.querySelector('.ts-cache-item [name=ttlSeconds]');ttl.value='123';ttl.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
 for(const refresh of [async()=>{panel.close();await panel.open();},async()=>{container.querySelector('.ts-cache-reload').click();await settled(()=>container.querySelector('.ts-cache-item')?.dataset.itemId==='match-52');}]){
  await refresh();assert.equal(container.querySelector('.ts-cache-search').value,'match');assert.equal(container.querySelector('.ts-cache-source-filter').value,'character');assert.match(container.querySelector('.ts-cache-pagination').textContent,/第 2 页/);assert.equal(container.querySelector('.ts-cache-item').dataset.itemId,'match-52');assert.equal(container.querySelector('.ts-cache-item [name=ttlSeconds]').value,'123');assert.equal(container.querySelector('.ts-cache-workspace').classList.contains('is-inspecting'),true);
 }
});
test('identity failure discards saved browser state and drafts before a later reopen',async t=>{
 let denied=false;const manager={summary:async()=>{if(denied)throw new Error('用户身份已变化，请重新打开缓存管理');return {categories:[{id:'worlds',available:true}]};},list:async()=>({items:[item('a')],total:1})};
 const {dom,container,panel}=mount(t,manager);await panel.open();const search=container.querySelector('.ts-cache-search');search.value='a';search.dispatchEvent(new dom.window.Event('input'));await tick();const ttl=container.querySelector('.ts-cache-item [name=ttlSeconds]');ttl.value='123';ttl.dispatchEvent(new dom.window.Event('input',{bubbles:true}));panel.close();denied=true;await panel.open();denied=false;await panel.open();assert.equal(container.querySelector('.ts-cache-search').value,'');assert.equal(container.querySelector('.ts-cache-item [name=ttlSeconds]').value,'');
});
test('policy save feedback follows the rebuilt inspector and failure remains visible after selection changes',async t=>{
 let complete;const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>({items:[item('a'),item('b')],total:2}),setPolicy:()=>new Promise(resolve=>complete=resolve)};
 const {container,panel}=mount(t,manager);await panel.open();container.querySelector('.ts-cache-item .ts-cache-policy-save').click();complete({effectivePolicy:{behavior:'cache',ttlMs:60000,source:{}},failures:[]});await settled(()=>container.querySelector('.ts-cache-item .ts-cache-policy > .ts-cache-operation-status').textContent.includes('策略已保存'));assert.equal(container.querySelector('.ts-cache-item .ts-cache-policy-save').disabled,false);
 container.querySelector('.ts-cache-item .ts-cache-policy-save').click();container.querySelectorAll('.ts-cache-resource')[1].click();complete({failures:[{message:'save-failed'}]});await tick();assert.match(container.querySelector('.ts-cache-inventory-status').textContent,/save-failed/);assert.equal(container.querySelector('.ts-cache-item .ts-cache-policy-save').disabled,false);
});
test('search pagination revalidates real manager identity before reusing matching metadata',async t=>{
 const {IDBFactory}=await import('fake-indexeddb');const {createPrivateStore}=await import('../frontend/private-store.js');const {createCacheManager}=await import('../frontend/cache-manager.js');
 const indexedDB=new IDBFactory(),store=createPrivateStore({indexedDB});let scope='alice',identityReads=0;
 for(let n=0;n<60;n++)await store.put('alice',`world:alice-${n}`,{text:'private body',revision:'1'});
 const manager=createCacheManager({globals:{indexedDB,fetch:async()=>{identityReads++;return Response.json({privateData:{scope}});}}});const {dom,container,panel}=mount(t,manager);t.after(async()=>{await manager.dispose();await store.close();});await panel.open();
 const search=container.querySelector('.ts-cache-search');search.value='alice';search.dispatchEvent(new dom.window.Event('input'));await settled(()=>container.querySelector('.ts-cache-category-actions').hidden&&container.querySelector('.ts-cache-next').disabled===false);
 const reads=identityReads;scope='bob';container.querySelector('.ts-cache-next').click();await tick();await tick();assert.ok(identityReads>reads);assert.doesNotMatch(container.textContent,/alice-/);assert.equal(container.querySelector('.ts-cache-search'),null);assert.match(container.querySelector('.ts-cache-inventory-status').textContent,/用户身份已变化/);
});
test('default and category policy drafts and expanded editors survive an ordinary reopen',async t=>{
 const manager={summary:async()=>({effectivePolicy:{ttlMs:86400000,behavior:'cache',cdnProvider:'none'},categories:[{id:'worlds',available:true}]}),list:async()=>({items:[item('a')],total:1})};const {dom,container,panel}=mount(t,manager);await panel.open();container.querySelector('.ts-cache-default-open').click();container.querySelector('.ts-cache-category-policy-open').click();
 for(const [selector,value] of [['.ts-cache-default [name=ttlSeconds]','234'],['.ts-cache-browser-list [name=ttlSeconds]','345']]){const field=container.querySelector(selector);field.value=value;field.dispatchEvent(new dom.window.Event('input',{bubbles:true}));}
 panel.close();await panel.open();assert.equal(container.querySelector('.ts-cache-default [name=ttlSeconds]').value,'234');assert.equal(container.querySelector('.ts-cache-browser-list [name=ttlSeconds]').value,'345');assert.equal(container.querySelector('.ts-cache-default .ts-cache-policy').hidden,false);assert.equal(container.querySelector('.ts-cache-browser-list .ts-cache-policy').hidden,false);
});
test('ending the panel lifetime clears private metadata and cannot restore saved drafts',async t=>{
 const dom=new JSDOM('<section></section>'),container=dom.window.document.querySelector('section'),lifetime=new AbortController();t.after(()=>dom.window.close());const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>({items:[item('private-alice')],total:1})};const panel=createCachePanel({container,manager,signal:lifetime.signal});await panel.open();const ttl=container.querySelector('.ts-cache-item [name=ttlSeconds]');ttl.value='123';ttl.dispatchEvent(new dom.window.Event('input',{bubbles:true}));panel.close();lifetime.abort();await panel.open();assert.doesNotMatch(container.textContent,/private-alice/);assert.equal(container.querySelector('[name=ttlSeconds]'),null);
});
test('failed category operations restore usable pagination without changing the current page',async t=>{
 const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async({cursor})=>({items:[item(cursor?'b':'a')],total:51,nextCursor:cursor?null:'next'}),refresh:async()=>{throw new Error('refresh-failed');}};const {container,panel}=mount(t,manager);await panel.open();container.querySelector('.ts-cache-category-refresh').click();await tick();assert.equal(container.querySelector('.ts-cache-next').disabled,false);assert.match(container.querySelector('.ts-cache-category > .ts-cache-operation-status').textContent,/refresh-failed/);container.querySelector('.ts-cache-next').click();await tick();assert.match(container.querySelector('.ts-cache-pagination').textContent,/第 2 页/);
});
test('canceling native deletion confirmation leaves both item and category caches untouched',async t=>{
 const prompts=[],removals=[];const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>({items:[{...item('保存设置'),capabilities:{remove:{allowed:true}}}],total:1}),remove:async({target})=>{removals.push(target);return {removedEntries:0,failures:[]};}};
 const {dom,container,panel}=mount(t,manager);dom.window.confirm=message=>{prompts.push(message);return false;};await panel.open();container.querySelector('.ts-cache-remove').click();container.querySelector('.ts-cache-category-remove').click();await tick();assert.deepEqual(removals,[]);assert.deepEqual(prompts,['删除缓存：保存设置？源文件不会被删除。','删除缓存：世界书？源文件不会被删除。']);assert.equal(container.querySelector('.ts-cache-remove').disabled,false);
 dom.window.confirm=()=>true;container.querySelector('.ts-cache-remove').click();await tick();assert.deepEqual(removals,[{level:'item',id:'保存设置'}]);
});
test('completed updates that require reload are warnings rather than ongoing progress',async t=>{
 const manager={summary:async()=>({categories:[{id:'worlds',available:true}]}),list:async()=>({items:[{...item('a'),capabilities:{refresh:{allowed:true}}}],total:1}),refresh:async()=>({updatedEntries:1,requiresReload:true,failures:[]})};const {container,panel}=mount(t,manager);await panel.open();container.querySelector('.ts-cache-refresh').click();await settled(()=>container.querySelector('.ts-cache-item > .ts-cache-operation-status').textContent.includes('刷新后'));assert.equal(container.querySelector('.ts-cache-item > .ts-cache-operation-status').dataset.tone,'warning');
});
test('external strategy drafts survive navigation and blank values submit inherited policy fields',async t=>{
 const patches=[];const effectivePolicy={behavior:'cache',ttlMs:86400000,externalStrategy:'network-first',externalRefreshMs:600000,source:{externalStrategy:'default',externalRefreshMs:'default'}};
 const external={...item('asset'),categoryId:'external',effectivePolicy};
 const manager={summary:async()=>({effectivePolicy,categories:[{id:'external',available:true,effectivePolicy}]}),list:async()=>({items:[external],total:1}),setPolicy:async({target,patch})=>{patches.push({target,patch});return {effectivePolicy,failures:[]};}};
 const {dom,container,panel}=mount(t,manager);await panel.open();
 let strategy=container.querySelector('.ts-cache-item [name=externalStrategy]'),refresh=container.querySelector('.ts-cache-item [name=externalRefreshSeconds]');
 assert.equal(strategy.value,'');assert.equal(refresh.value,'');strategy.value='stale-while-revalidate';strategy.dispatchEvent(new dom.window.Event('change',{bubbles:true}));refresh.value='120';refresh.dispatchEvent(new dom.window.Event('input',{bubbles:true}));panel.close();await panel.open();
 strategy=container.querySelector('.ts-cache-item [name=externalStrategy]');refresh=container.querySelector('.ts-cache-item [name=externalRefreshSeconds]');assert.equal(strategy.value,'stale-while-revalidate');assert.equal(refresh.value,'120');
 refresh.value='59';container.querySelector('.ts-cache-item .ts-cache-policy-save').click();await tick();assert.equal(patches.length,0);
 refresh.value='120';container.querySelector('.ts-cache-item .ts-cache-policy-save').click();await settled(()=>patches.length===1&&!container.querySelector('.ts-cache-item .ts-cache-policy-save').disabled);assert.equal(patches[0].patch.externalRefreshMs,120000);assert.equal(patches[0].patch.externalStrategy,'stale-while-revalidate');assert.equal(patches[0].patch.ttlMs,null);
 container.querySelector('.ts-cache-item [name=externalStrategy]').value='';container.querySelector('.ts-cache-item [name=externalRefreshSeconds]').value='';container.querySelector('.ts-cache-item .ts-cache-policy-save').click();await settled(()=>patches.length===2);assert.equal(patches[1].patch.externalStrategy,null);assert.equal(patches[1].patch.externalRefreshMs,null);
});
test('selected category stays in view on selection and language changes only while the panel is open',async t=>{
 const {createI18n}=await import('../frontend/i18n.js');const dom=new JSDOM('<section></section>');t.after(()=>dom.window.close());const container=dom.window.document.querySelector('section'),lifetime=new AbortController(),scrolls=[];
 dom.window.HTMLElement.prototype.scrollIntoView=function(options){scrolls.push({category:this.dataset.category,options});};
 const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})}),manager={summary:async()=>({categories:[{id:'worlds',available:true},{id:'external',available:true}]}),list:async()=>({items:[],total:0})};
 const panel=createCachePanel({container,manager,i18n,signal:lifetime.signal});await panel.open();container.querySelector('[data-category=external]').click();await tick();assert.equal(scrolls.at(-1)?.category,'external');
 await i18n.setLanguage('ar');assert.deepEqual(scrolls.at(-1),{category:'external',options:{block:'nearest',inline:'nearest'}});
 const count=scrolls.length;panel.close();await i18n.setLanguage('en');assert.equal(scrolls.length,count);await panel.open();const reopened=scrolls.length;await i18n.setLanguage('ar');assert.equal(scrolls.length,reopened+1);assert.equal(scrolls.at(-1).category,'external');lifetime.abort();const stopped=scrolls.length;await i18n.setLanguage('en');assert.equal(scrolls.length,stopped);
});
