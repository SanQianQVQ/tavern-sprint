import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProviders, providerOptions, featureStatus, mvuStatus, statusTone } from '../frontend/config.js';
test('unsupported native optimization is forced off, independent features remain on', () => {
 const state = normalizeProviders({corePreload:'tavern',readCoalescing:'tavern'}, {corePreload:{supported:false,reason:'missing entry'},readCoalescing:{supported:true}});
 assert.equal(state.corePreload,'native'); assert.equal(state.readCoalescing,'tavern');
});
test('unknown providers cannot activate hooks and third party options require active owner', () => {
 assert.equal(normalizeProviders({saveQueue:'bogus'},{}).saveQueue,'native');
 const options = providerOptions('saveQueue',{supported:false,reason:'conflict'}, {baibaoku:true});
 assert.equal(options.find(x=>x.value==='tavern').disabled,true);
 assert.equal(options.find(x=>x.value==='baibaoku').disabled,false);
 assert.equal(providerOptions('lazyAvatars',{supported:true},{}).find(x=>x.value==='baibaixiang').disabled,true);
});
test('a known overlap permits an explicit next-navigation handover, structural failure does not', () => {
 assert.equal(providerOptions('saveQueue',{supported:false,underlyingSupported:true,conflict:true},{baibaoku:true}).find(x=>x.value==='tavern').disabled,false);
});
test('a stored but unavailable external provider cannot remain selected', () => {
 const result=normalizeProviders({saveQueue:'baibaoku',lazyAvatars:'baibaixiang'}, {
  saveQueue:{supported:true,providerAvailability:{baibaoku:{available:false}}},
  lazyAvatars:{supported:true,providerAvailability:{baibaixiang:{available:true}}},
 });
 assert.equal(result.saveQueue,'native');
 assert.equal(result.lazyAvatars,'baibaixiang');
});

test('feature status separates unsaved, saved-for-refresh and actual runtime ownership', async () => {
 const { featureStatus } = await import('../frontend/config.js');
 assert.equal(typeof featureStatus,'function');
 const base={name:'readCoalescing',draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true},runtime:{active:true,providers:{readCoalescing:'tavern'}}};
 assert.equal(featureStatus(base).state,'active');
 assert.equal(featureStatus({...base,draft:'native'}).state,'unsaved');
 assert.equal(featureStatus({...base,boot:'native'}).state,'reload');
 assert.equal(featureStatus({...base,capability:{supported:false,requiresRestart:true}}).state,'restart');
 assert.equal(featureStatus({...base,runtime:{active:true,providers:{readCoalescing:'native'}}}).state,'inactive');
});

test('server support alone does not claim that startup consumers actually ran', async () => {
 const { featureStatus } = await import('../frontend/config.js');
 const base={name:'presetLazy',draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true},runtime:{active:true},globals:{}};
 assert.equal(featureStatus(base).state,'ready');
 assert.equal(featureStatus({...base,globals:{__tavernSprintPresetCatalog:{assertActive(){}}}}).state,'active');
 assert.equal(featureStatus({...base,capability:{supported:true,providerAvailability:{baibaoku:{active:true}}}}).label,'柏宝库运行中');
});

test('character status uses its completed runtime even when resource timing entries are absent', async () => {
 const { featureStatus } = await import('../frontend/config.js');
 const { createCharacterSearch } = await import('../frontend/character-search.js');
 const bridge = createCharacterSearch();
 const input = {name:'characterCatalog',draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true},globals:{__tavernSprintCharacterSearch:bridge},resources:[]};
 assert.equal(featureStatus(input).state,'active');
 bridge.dispose();
 assert.equal(featureStatus(input).state,'ready');
});

test('cache status reflects observed runtime rather than just the saved toggle', () => {
    const base={draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true}};
    assert.equal(featureStatus({...base,name:'assetCache',globals:{__tavernSprintAssetCache:{snapshot:()=>({active:false,supported:false,reason:'另一个 Service Worker 正在运行'})}}}).state,'unavailable');
    assert.equal(featureStatus({...base,name:'worldCache',globals:{__tavernSprintPrivateData:{snapshot:()=>({active:true,worldEnabled:true,storageError:false})}}}).state,'active');
});

test('character background status distinguishes partial usability, completion and failure', () => {
    const base = { name:'characterCatalog', draft:'tavern', saved:'tavern', boot:'tavern', capability:{supported:true,background:true} };
    const status = snapshot => featureStatus({...base,globals:{__tavernSprintCharacterBackground:{snapshot:()=>snapshot}}});
    assert.deepEqual(status({phase:'interactive',complete:false,progress:{done:20,total:1004}}), {state:'pending',label:'后台索引 20/1004 · 完整目录依赖稍后启用'});
    assert.deepEqual(status({phase:'complete',complete:true}), {state:'active',label:'角色目录已完整加载 · 正文按需读取'});
    assert.deepEqual(status({phase:'error',error:'磁盘读取失败'}), {state:'unavailable',label:'磁盘读取失败'});
});

test('external active owners are running and cache pending refresh is processing', () => {
    const input = {name:'assetCache', draft:'tavern', saved:'tavern', boot:'tavern', capability:{supported:true}};
    assert.deepEqual(featureStatus({...input,globals:{__tavernSprintAssetCache:{snapshot:()=>({active:true,pendingReload:true})}}}),{state:'reload',label:'缓存已更新 · 待刷新'});
    assert.equal(featureStatus({...input,capability:{providerAvailability:{baibaoku:{active:true}}}}).label,'柏宝库运行中');
});

test('startup pipeline experiments require an explicit provider choice', async () => {
    const { FEATURES, defaultProviders } = await import('../shared/features.js');
    for (const name of ['helperHtml', 'helperEvents', 'chatRenderBatch', 'markdownSpanScan', 'chatDepth', 'startupReadAhead', 'backgroundGalleryLazy', 'characterWorker', 'heavyTaskBudget', 'extensionInitTasks']) {
        assert.equal(FEATURES[name]?.experimental, true, name);
        assert.equal(defaultProviders()[name], 'native', name);
        assert.equal(normalizeProviders({}, {})[name], 'native', name);
        assert.equal(normalizeProviders({[name]:'tavern'}, {[name]:{supported:false}})[name], 'native', name);
    }
});

test('startup task status reflects observed work and registered extension tasks', () => {
    const base = { draft:'tavern', saved:'tavern', boot:'tavern', capability:{supported:true} };
    assert.equal(featureStatus({...base,name:'startupReadAhead',globals:{__tavernSprintStartupReadAhead:{started:3,completed:3,failed:0}}}).state, 'active');
    assert.equal(featureStatus({...base,name:'backgroundGalleryLazy',globals:{__tavernSprintBackgroundGallery:{snapshot:()=>({deferred:true,materialized:false,disposed:false})}}}).state, 'active');
    assert.equal(featureStatus({...base,name:'extensionInitTasks',globals:{tavernSprintInit:{snapshot:()=>({enabled:true,settled:true,disposed:false,panels:[],tasks:[]})}}}).label, '已就绪 · 等待扩展注册');
    assert.equal(featureStatus({...base,name:'extensionInitTasks',globals:{tavernSprintInit:{snapshot:()=>({enabled:true,settled:true,disposed:false,panels:[{id:'sample',state:'waiting'}],tasks:[]})}}}).state, 'active');
});

test('MVU reports waiting, completed and failed warmup instead of a generic enabled badge', () => {
    const input = {name:'mvuPreload',draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true}};
    const status = mvu => featureStatus({...input,runtime:{active:true,providers:{mvuPreload:'tavern'},mvu}});
    assert.equal(status({phase:'waiting'}).state,'pending');
    assert.equal(status({phase:'idle'}).state,'pending');
    assert.equal(status({phase:'running'}).label,'正在预热 MVU');
    assert.equal(status({phase:'complete',completed:9,failed:0}).label,'预热完成（不代表加速命中）');
    assert.equal(status({phase:'complete',completed:8,failed:1}).state,'warning');
    assert.equal(status({phase:'disposed'}).state,'inactive');
});

test('MVU source success never hides a different source failure', () => {
 const result=featureStatus({name:'mvuPreload',draft:'tavern',saved:'tavern',boot:'tavern',capability:{supported:true},runtime:{active:true,providers:{mvuPreload:'tavern'},mvu:{phase:'complete',completed:1,failed:1,scheduledGroups:1,completedGroups:1}}});
 assert.equal(result.label,'部分预热未完成');
});

test('chat batching reports actual per-page activation and loading progress', () => {
    const base = { name: 'chatRenderBatch', draft: 'tavern', saved: 'tavern', boot: 'tavern', capability: { supported: true } };
    const globals = { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: { snapshot: () => ({ loading: true, completed: 2, total: 10 }) } };
    assert.deepEqual(featureStatus({ ...base, globals }), { state: 'pending', label: '已准备 2/10 条消息' });
    globals.__tavernSprintChatRenderScheduler.snapshot = () => ({ loading: false, completed: 10, total: 10 });
    assert.equal(featureStatus({ ...base, globals }).state, 'active');
    globals.__tavernSprintChatRenderBatch = false;
    assert.equal(featureStatus({ ...base, globals }).state, 'inactive');
});

test('helper cleanup becomes active only after an adapted frontend registers a listener', () => {
    const base = { name: 'helperEvents', draft: 'tavern', saved: 'tavern', boot: 'tavern', capability: { supported: true } };
    const globals = { __tavernSprintHelperEvents: true };
    assert.equal(featureStatus({ ...base, globals }).state, 'ready');
    globals.__tavernSprintHelperEventsState = { active: true, activeListeners: 1 };
    assert.equal(featureStatus({ ...base, globals }).state, 'active');
    globals.__tavernSprintHelperEvents = false;
    assert.equal(featureStatus({ ...base, globals }).state, 'inactive');
});
test('helper HTML preprocessing reports actual use and is independently opt-in', async () => {
    const { FEATURES } = await import('../shared/features.js');
    assert.equal(FEATURES.helperHtml.default, 'native');
    assert.equal(FEATURES.helperHtml.experimental, true);
    const base = { name:'helperHtml', draft:'tavern', saved:'tavern', boot:'tavern', capability:{supported:true} };
    const globals = { __tavernSprintHelperHtml:true };
    assert.equal(featureStatus({...base,globals}).state,'ready');
    globals.__tavernSprintHelperHtmlState={active:true,processed:1,fastReturns:0};
    assert.equal(featureStatus({...base,globals}).state,'active');
    globals.__tavernSprintHelperHtml=false;
    assert.equal(featureStatus({...base,globals}).state,'inactive');
});

test('unchecked helper capabilities remain selectable without being presented as confirmed compatibility', () => {
    const capability={supported:null,checked:false};
    for(const name of ['helperEvents','helperHtml']){
        assert.equal(providerOptions(name,capability,{}).find(option=>option.value==='tavern').disabled,false);
        assert.equal(normalizeProviders({[name]:'tavern'},{[name]:capability})[name],'tavern');
        assert.equal(featureStatus({name,draft:'native',saved:'native',boot:'native',capability}).label,'尚未检测');
        assert.equal(featureStatus({name,draft:'tavern',saved:'native',boot:'native',capability}).state,'unsaved');
    }
});


test('MVU source failures are warnings while useful warmup remains and errors only when no source completed', () => {
    for (const phase of ['idle','running','complete']) {
        const partial = mvuStatus({phase,completed:1,failed:1,skipped:0});
        assert.deepEqual(partial,{state:'warning',label:'部分预热未完成'});
        assert.equal(statusTone(partial.state),'warning');
    }
    assert.equal(mvuStatus({phase:'complete',completed:8,skipped:1}).state,'warning');
    assert.equal(mvuStatus({phase:'complete',completed:0,skipped:9}).state,'warning');
    assert.deepEqual(mvuStatus({phase:'complete',completed:0,failed:9}),{state:'error',label:'预热失败'});
    assert.equal(mvuStatus({phase:'running',completed:0,failed:1}).state,'warning');
    assert.equal(mvuStatus({phase:'running',failed:0}).state,'processing');
    assert.equal(mvuStatus({phase:'complete',completed:9,failed:0,skipped:0}).state,'active');
    assert.equal(mvuStatus({phase:'disposed',completed:8,failed:1}).state,'inactive');
});
