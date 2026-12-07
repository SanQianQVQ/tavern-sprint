import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { detectCapabilities, installRuntime } from '../frontend/runtime.js';

function environment(settings = {}) {
    const dom = new JSDOM(`<head></head><body><div id="character_template"><div class="character_select"><img src=""></div></div><div id="user_avatar_template"><div class="avatar-container"><img src=""></div></div><div id="inline_avatar_template"><img src=""></div><div id="chat"><div class="mes" mesid="1">Entire message<button>Edit</button></div></div><img id="unrelated" src="other.png"></body>`, {url:'https://tavern.test'});
    const globals=dom.window;
    globals.fetch=async()=>Response.json({});
    globals.Request=Request; globals.Response=Response;
    globals.CSS={supports:()=>true};
    Object.defineProperty(globals.HTMLImageElement.prototype,'loading',{configurable:true,writable:true,value:'eager'});
    globals.SillyTavern={getContext:()=>({extensionSettings:settings})};
    if(settings.baiBaiToolkit && !settings.disabledExtensions?.length) globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:settings.baiBaiToolkit.characterListAvatarLazyLoadEnabled!==false},longChatDomRenderOptimization:{installed:settings.baiBaiToolkit.longChatDomRenderOptimizationEnabled!==false}};
    return {globals,document:globals.document};
}

test('native lazy attributes are inherited by all avatar template clones, preserve src and restore on dispose',async()=>{
    const env=environment();
    const runtime=installRuntime({...env,providers:{lazyAvatars:'tavern'}});
    for(const id of ['character_template','user_avatar_template','inline_avatar_template']) {
        const template=env.document.getElementById(id);
        assert.equal(template.querySelector('img').getAttribute('loading'),'lazy');
        const clone=template.cloneNode(true); clone.removeAttribute('id'); clone.querySelector('img').src='/thumbnail?type=avatar&file=one';
        env.document.body.append(clone);
        assert.equal(clone.querySelector('img').getAttribute('loading'),'lazy');
        assert.match(clone.querySelector('img').src,/file=one/);
    }
    assert.equal(env.document.querySelector('#unrelated').getAttribute('loading'),null);
    await runtime.dispose();
    assert.equal(env.document.querySelector('#character_template img').getAttribute('loading'),null);
    assert.equal(env.document.querySelector('[data-tavern-sprint-avatar]'),null);
});

test('chat optimization leaves DOM, edit events and searchable message text intact',async()=>{
    const env=environment(); const chat=env.document.querySelector('#chat'); const before=chat.innerHTML;
    let clicks=0; chat.querySelector('button').addEventListener('click',()=>clicks++);
    const runtime=installRuntime({...env,providers:{chatRendering:'tavern'}});
    assert.equal(chat.innerHTML,before); assert.match(chat.textContent,/Entire message/);
    chat.querySelector('button').click(); assert.equal(clicks,1);
    assert.ok(env.document.querySelector('#tavern-sprint-chat-rendering'));
    assert.match(env.document.querySelector('#tavern-sprint-chat-rendering').textContent,/flex-shrink:\s*0/);
    await runtime.dispose(); assert.equal(chat.innerHTML,before); assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'),null);
});

test('actual third-party settings and bridge block only their overlapping capabilities',()=>{
    const env=environment({baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true,longChatDomRenderOptimizationEnabled:true}});
    env.globals.__baibaokuEarlyBridge={installed:true,settingsAccelerationEnabled:true};
    const caps=detectCapabilities(env.document,env.globals);
    for(const feature of ['lazyAvatars','chatRendering','saveQueue']) { assert.equal(caps[feature].supported,false); assert.match(caps[feature].reason,/柏宝/); }
    assert.equal(caps.readCoalescing.supported,true); assert.equal(caps.parallelBackgrounds.supported,true);
    assert.equal(caps.saveQueue.provider,'baibaoku');
});

test('unknown early extension settings remain pending and can be checked again after activation',()=>{
    const env=environment(); delete env.globals.SillyTavern;
    assert.equal(detectCapabilities(env.document,env.globals).lazyAvatars.pending,true);
    env.globals.extension_settings={};
    assert.equal(detectCapabilities(env.document,env.globals).lazyAvatars.supported,true);
});

test('stale capability input cannot bypass a newly detected conflict or install duplicate runtime',async()=>{
    const env=environment(); const stale=detectCapabilities(env.document,env.globals);
    env.globals.SillyTavern.getContext=()=>({extensionSettings:{baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true}}});
    env.globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:true}};
    const runtime=installRuntime({...env,capabilities:stale,providers:{lazyAvatars:'tavern',readCoalescing:'native'}});
    assert.notEqual(runtime.snapshot().providers.lazyAvatars,'tavern');
    assert.equal(env.document.querySelector('#character_template img').getAttribute('loading'),null);
    assert.equal(installRuntime({...env,providers:{lazyAvatars:'tavern'}}),runtime);
    await runtime.dispose();
});

test('disabled third-party settings do not block independent capabilities, and conflicts retain underlying support',()=>{
    const env=environment({disabledExtensions:['third-party/ST-BaiBai-Tools'],baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true,longChatDomRenderOptimizationEnabled:true}});
    assert.equal(detectCapabilities(env.document,env.globals).lazyAvatars.supported,true);
    env.globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:true}};
    const cap=detectCapabilities(env.document,env.globals).lazyAvatars;
    assert.equal(cap.supported,false); assert.equal(cap.conflict,true); assert.equal(cap.underlyingSupported,true);
});

test('provider availability excludes disabled extensions and deleted extensions with residual settings',()=>{
    const env=environment({disabledExtensions:['third-party/ST-BaiBai-Tools'],baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true}});
    assert.equal(detectCapabilities(env.document,env.globals).lazyAvatars.providerAvailability.baibaixiang.available,false);
    env.globals.SillyTavern.getContext=()=>({extensionSettings:{baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true}}});
    const cap=detectCapabilities(env.document,env.globals,{findExtension:()=>null,getExtensionManifest:()=>null}).lazyAvatars;
    assert.equal(cap.supported,true); assert.equal(cap.providerAvailability.baibaixiang.available,false);
});

test('extension registry blocks overlap before enabled third-party scripts activate', async()=>{
    const env=environment({baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true,longChatDomRenderOptimizationEnabled:true}});
    delete env.globals.__baiBaiToolkitExtensionInstalled;
    const registry={findExtension:()=>({name:'third-party/ST-BaiBai-Tools',enabled:true}),getExtensionManifest:()=>({js:'dist/index.js'})};
    const caps=detectCapabilities(env.document,env.globals,registry);
    assert.equal(caps.lazyAvatars.pending,true);
    assert.equal(caps.lazyAvatars.conflict,undefined);
    assert.equal(caps.chatRendering.providerAvailability.baibaixiang.available,false);
    const runtime=installRuntime({...env,registry,providers:{lazyAvatars:'tavern',chatRendering:'tavern'}});
    assert.equal(env.document.querySelector('#character_template img').getAttribute('loading'),null);
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'),null);
    await runtime.dispose();
    registry.findExtension=()=>({name:'third-party/ST-BaiBai-Tools',enabled:false});
    assert.equal(detectCapabilities(env.document,env.globals,registry).lazyAvatars.supported,true);
});

test('older registry without discovery leaves unknown configured third-party ownership pending',()=>{
    const env=environment({baiBaiToolkit:{}}); delete env.globals.__baiBaiToolkitExtensionInstalled;
    const caps=detectCapabilities(env.document,env.globals,{});
    assert.equal(caps.lazyAvatars.pending,true); assert.equal(caps.chatRendering.pending,true);
});


test('settled activation does not mistake a registered extension or empty global object for feature support',async()=>{
    for(const extra of [{requires:['missing']},{dependencies:['missing-extension']},{minimum_client_version:'999.0.0'}]) {
        const env=environment({baiBaiToolkit:{}});
        env.globals.__baiBaiToolkitExtensionInstalled={};
        const registry={findExtension:()=>({name:'third-party/ST-BaiBai-Tools',enabled:true}),getExtensionManifest:()=>({js:'dist/index.js',...extra})};
        const early=detectCapabilities(env.document,env.globals,registry);
        assert.equal(early.lazyAvatars.pending,true);
        const settled=detectCapabilities(env.document,env.globals,registry,{activationSettled:true});
        for(const feature of ['lazyAvatars','chatRendering']) {
            assert.equal(settled[feature].supported,true);
            assert.equal(settled[feature].providerAvailability.baibaixiang.available,false);
        }
        const runtime=installRuntime({...env,registry,activationSettled:true,capabilities:early,providers:{lazyAvatars:'tavern',chatRendering:'tavern'}});
        assert.equal(runtime.snapshot().providers.lazyAvatars,'tavern');
        assert.ok(env.document.querySelector('#tavern-sprint-chat-rendering'));
    assert.match(env.document.querySelector('#tavern-sprint-chat-rendering').textContent,/flex-shrink:\s*0/);
        await runtime.dispose();
    }
});

test('settled third-party feature state overrides stale saved flags independently per feature',()=>{
    const env=environment({baiBaiToolkit:{characterListAvatarLazyLoadEnabled:true,longChatDomRenderOptimizationEnabled:true}});
    env.globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:false}};
    env.globals.__baibaokuEarlyBridge={};
    const caps=detectCapabilities(env.document,env.globals,{}, {activationSettled:true});
    assert.equal(caps.lazyAvatars.supported,true);
    assert.equal(caps.lazyAvatars.providerAvailability.baibaixiang.available,true);
    assert.equal(caps.lazyAvatars.providerAvailability.baibaixiang.active,false);
    assert.equal(caps.chatRendering.supported,true);
    assert.equal(caps.chatRendering.providerAvailability.baibaixiang.available,false);
    assert.equal(caps.saveQueue.supported,true);
    assert.equal(caps.saveQueue.providerAvailability.baibaoku.available,false);
});

test('lazy-only mode clears entity readers on account change and page exit',async()=>{
    const env=environment();let presets=0,replies=0;
    env.globals.__tavernSprintPresetCatalog={dispose:()=>presets++};
    env.globals.__tavernSprintQuickReplies={dispose:()=>replies++};
    const original=env.globals.fetch;
    const runtime=installRuntime({globals:env.globals,providers:{presetLazy:'tavern'},activationSettled:true});
    assert.notEqual(env.globals.fetch,original);
    await env.globals.fetch('/api/users/logout',{method:'POST'});
    assert.deepEqual([presets,replies],[1,1]);
    env.globals.dispatchEvent(new env.globals.Event('pagehide'));
    assert.deepEqual([presets,replies],[2,2]);
    await runtime.dispose();
    env.globals.dispatchEvent(new env.globals.Event('pagehide'));
    assert.deepEqual([presets,replies],[2,2]);
});

test('full collection readers also close the QR readiness lifecycle on identity changes',async()=>{
    for(const feature of ['quickReplyRead','settingsStreaming']) {
        const env=environment();let closed=0;
        env.globals.__tavernSprintQuickReplyLifecycle={dispose:()=>closed++};
        const original=env.globals.fetch;
        const runtime=installRuntime({globals:env.globals,providers:{[feature]:'tavern'},activationSettled:true});
        assert.notEqual(env.globals.fetch,original);
        await env.globals.fetch('/api/users/logout',{method:'POST'});
        assert.equal(closed,1);
        env.globals.dispatchEvent(new env.globals.Event('pagehide'));
        assert.equal(closed,2);
        await runtime.dispose();
        env.globals.dispatchEvent(new env.globals.Event('pagehide'));
        assert.equal(closed,2);
    }
});

test('runtime disposal retains the confirmation gate until native compression can no longer submit a late write', async () => {
    const env = environment(), sent = [];
    env.globals.fetch = async (...args) => { sent.push(args); return Response.json({ result: 'ok' }); };
    const runtime = installRuntime({ ...env, configurationWrites: true });
    let release;
    const compression = new Promise(resolve => { release = resolve; });
    const pending = runtime.confirmSettingsSave('old-page', async () => {
        await compression;
        try {
            await env.globals.fetch('/api/settings/save', { method: 'POST', body: JSON.stringify({ extension_settings: { tavernSprint: { saveRequestId: 'old-page' } } }) });
        } catch { /* native save catches fetch errors */ }
    }, runtime.configurationSignal);
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await new Promise(resolve => setImmediate(resolve));
    const disposing = runtime.dispose(); await rejected;
    release(); await disposing; await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 0);
});

test('preset memory cleanup follows its frontend provider instead of installing unconditionally', async () => {
    const env=environment();
    const container=env.document.createElement('div');container.id='completion_prompt_manager';env.document.body.append(container);
    env.globals.__baiBaiToolkitExtensionInstalled={};
    let runtime=installRuntime({...env,providers:{presetMemoryCleanup:'native'}});
    assert.equal(runtime.snapshot().metrics.baibaiSortableCleanupStatus,undefined);
    await runtime.dispose();
    runtime=installRuntime({...env,providers:{presetMemoryCleanup:'tavern'}});
    assert.equal(runtime.snapshot().providers.presetMemoryCleanup,'tavern');
    assert.equal(runtime.snapshot().metrics.baibaiSortableCleanupStatus,'observing');
    await runtime.dispose();
    assert.equal(runtime.snapshot().metrics.baibaiSortableCleanupStatus,'disposed');
});

test('MVU predictive activation waits for APP_READY without helper and honors disabled intent and teardown', async t => {
    const { EventEmitter } = await import('node:events');
    const url = 'https://gcore.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@master/artifact/bundle.js';
    for (const mode of ['enabled', 'disabled', 'disposed']) {
        const env = environment(), events = new EventEmitter(), calls = [];
        t.after(() => env.globals.close());
        env.globals.SillyTavern.getContext = () => ({ extensionSettings:{}, eventTypes:{APP_READY:'ready',CHAT_CHANGED:'chat'}, eventSource:events });
        env.globals.fetch = async input => { calls.push(input); return new Response('framework body'); };
        env.globals.requestIdleCallback = fn => setTimeout(fn,0); env.globals.cancelIdleCallback = clearTimeout;
        const runtime = installRuntime({...env, providers:{mvuPreload:mode === 'disabled' ? 'native' : 'tavern'}});
        assert.equal(runtime.snapshot().mvu?.phase, mode === 'disabled' ? undefined : 'waiting');
        if (mode === 'disposed') await runtime.dispose();
        events.emit('ready');
        for (let i=0;i<30 && mode==='enabled' && runtime.snapshot().mvu?.completed !== 9;i++) await new Promise(resolve=>setTimeout(resolve,5));
        assert.equal(calls.length, mode === 'enabled' ? 9 : 0);
        if (mode === 'enabled') {
            assert.equal(runtime.snapshot().providers.mvuPreload, 'tavern');
            assert.equal(runtime.snapshot().capabilities.mvuPreload.supported, true);
        }
        await runtime.dispose();
        assert.equal(events.listenerCount('ready') + events.listenerCount('chat'), 0);
    }
});

test('runtime exposes failed-source retry and cancels it on identity changes',async()=>{
    const env=environment(),globals=env.globals;let calls=0;
    globals.requestIdleCallback=fn=>setImmediate(fn);globals.cancelIdleCallback=clearImmediate;
    globals.__tavernSprintAssetCache={warmMvu:async()=>{calls++;throw new Error('storage failed');}};
    const runtime=installRuntime({...env,providers:{mvuPreload:'tavern'},activationSettled:true});
    try {
        for(let i=0;i<100&&runtime.snapshot().mvu?.failed!==9;i++)await new Promise(resolve=>setImmediate(resolve));
        const item=runtime.snapshot().mvu.resources[0];assert.equal(calls,9);
        assert.equal(runtime.retryMvu(item.url),true);assert.equal(runtime.retryMvu(item.url),false);
        await globals.fetch('/api/users/logout',{method:'POST'});
        assert.equal(runtime.snapshot().mvu.phase,'disposed');
        assert.equal(runtime.snapshot().mvu.resources[0].status,'cancelled');
        assert.equal(runtime.retryMvu(item.url),false);
    } finally {await runtime.dispose();}
    const disabled=installRuntime({...env,providers:{}});assert.equal(disabled.retryMvu('https://example.test'),false);await disabled.dispose();
});

test('hot companion ownership removes Sprint DOM effects and restores only its saved selection', async () => {
    const env = environment({baiBaiToolkit:{characterListAvatarLazyLoadEnabled:false,longChatDomRenderOptimizationEnabled:false}});
    const runtime = installRuntime({...env, providers:{lazyAvatars:'tavern',chatRendering:'tavern'},activationSettled:true});
    const toolkit = env.globals.__baiBaiToolkitExtensionInstalled;
    toolkit.__baiBaiToolkitCharacterListAvatarLazyLoad.enabled = true;
    toolkit.longChatDomRenderOptimization.installed = true;
    assert.equal(env.document.querySelector('[data-tavern-sprint-avatar]'), null);
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'), null);
    assert.equal(runtime.snapshot().providers.lazyAvatars, 'baibaixiang');
    assert.equal(runtime.snapshot().providers.chatRendering, 'baibaixiang');
    toolkit.__baiBaiToolkitCharacterListAvatarLazyLoad.enabled = false;
    toolkit.longChatDomRenderOptimization.installed = false;
    await Promise.resolve();
    assert.equal(runtime.snapshot().providers.lazyAvatars, 'tavern');
    assert.ok(env.document.querySelector('#tavern-sprint-chat-rendering'));
    await runtime.dispose();
    toolkit.longChatDomRenderOptimization.installed = true;
    toolkit.longChatDomRenderOptimization.installed = false;
    await Promise.resolve();
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'), null);
    env.globals.close();
});

test('late companion feature activation yields before a paint without replacing other fetch wrappers', async () => {
    const env = environment();
    const runtime = installRuntime({...env, providers:{chatRendering:'tavern'}, configurationWrites:true, activationSettled:true});
    const original = env.globals.fetch, wrapper = (...args) => original(...args);
    env.globals.fetch = wrapper;
    env.globals.__baiBaiToolkitExtensionInstalled = {longChatDomRenderOptimization:{installed:true}};
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'), null);
    assert.equal(runtime.snapshot().providers.chatRendering, 'baibaixiang');
    await runtime.dispose();
    assert.equal(env.globals.fetch, wrapper);
    env.globals.close();
});

test('hot settings owner drains accepted writes in order then stops Sprint queueing', async () => {
    const env = environment(), sent = [], releases = [];
    env.globals.fetch = input => { sent.push(input); return new Promise(resolve => releases.push(() => resolve(Response.json({result:'ok'})))); };
    const bridge = env.globals.__baibaokuEarlyBridge = {installed:true,settingsAccelerationEnabled:false,setSettingsAccelerationEnabled(value){this.settingsAccelerationEnabled=value;}};
    const runtime = installRuntime({...env, providers:{saveQueue:'tavern'},activationSettled:true});
    const save = body => env.globals.fetch('/api/settings/save',{method:'POST',body});
    const first = save('one'), second = save('two');
    bridge.setSettingsAccelerationEnabled(true);
    const third = save('three');
    assert.equal(runtime.snapshot().providers.saveQueue, 'baibaoku');
    assert.equal(sent.length, 1);
    releases.shift()(); await first; await new Promise(resolve => setImmediate(resolve));
    assert.equal(await sent[1].clone().text(), 'two');
    releases.shift()(); await second; await new Promise(resolve => setImmediate(resolve));
    assert.equal(await sent[2].clone().text(), 'three');
    releases.shift()(); await third; await new Promise(resolve => setImmediate(resolve));
    const queued = runtime.snapshot().metrics.savesQueued;
    const fourth = save('four'); releases.shift()(); await fourth;
    assert.equal(runtime.snapshot().metrics.savesQueued, queued);
    bridge.setSettingsAccelerationEnabled(false); await Promise.resolve();
    assert.equal(runtime.snapshot().providers.saveQueue, 'tavern');
    await runtime.dispose(); env.globals.close();
});

test('active lazy settings protect their data service when companion settings or theme acceleration is re-enabled', async () => {
    for (const feature of ['presetLazy','quickReplyLazy']) {
        const env = environment();
        env.globals[feature === 'presetLazy' ? '__tavernSprintPresetCatalog' : '__tavernSprintQuickReplies'] = {dispose(){throw new Error('Live lazy data must not be discarded');}};
        const bridge = env.globals.__baibaokuEarlyBridge = {
            installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false,
            setSettingsAccelerationEnabled(value){this.settingsAccelerationEnabled=value;if(!value)this.lazyThemeLoadingEnabled=false;},
            setLazyThemeLoadingEnabled(value){this.lazyThemeLoadingEnabled=value;if(value)this.setSettingsAccelerationEnabled(true);},
        };
        const runtime = installRuntime({...env, providers:{[feature]:'tavern',saveQueue:'tavern'},activationSettled:true});
        bridge.setLazyThemeLoadingEnabled(true);
        assert.equal(bridge.settingsAccelerationEnabled, false);
        assert.equal(bridge.lazyThemeLoadingEnabled, false);
        assert.equal(runtime.snapshot().companionReloadRequired, true);
        assert.equal(runtime.snapshot().providers.saveQueue, 'tavern');
        bridge.setSettingsAccelerationEnabled(false);
        assert.equal(runtime.snapshot().companionReloadRequired, false);
        await runtime.dispose(); env.globals.close();
    }
});

test('queue requested at boot can resume after companion releases it without needing other network features', async () => {
    const env=environment();
    const bridge=env.globals.__baibaokuEarlyBridge={installed:true,settingsAccelerationEnabled:true,setSettingsAccelerationEnabled(value){this.settingsAccelerationEnabled=value;}};
    const runtime=installRuntime({...env,providers:{saveQueue:'tavern'},activationSettled:true});
    bridge.setSettingsAccelerationEnabled(false);await Promise.resolve();
    await env.globals.fetch('/api/settings/save',{method:'POST',body:'one'});
    assert.equal(runtime.snapshot().metrics.savesQueued,1);
    await runtime.dispose();env.globals.close();
});

test('persisted companion handoff may wait for refresh without discarding active lazy data', async () => {
    const {reconcileSettingsOwnership}=await import('../frontend/startup.js');
    const env=environment();
    env.globals.__tavernSprintPresetCatalog={dispose(){throw new Error('Must preserve loaded data');}};
    const bridge=env.globals.__baibaokuEarlyBridge={installed:true,settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false,setSettingsAccelerationEnabled(value){this.settingsAccelerationEnabled=value;}};
    const runtime=installRuntime({...env,providers:{presetLazy:'tavern'},activationSettled:true});
    const result=await reconcileSettingsOwnership({presetLazy:'native',saveQueue:'baibaoku'},{},{globals:env.globals,fetchImpl:async()=>Response.json({ok:true,data:{settingsAccelerationEnabled:true}})});
    assert.equal(result.reloadRequired,true);
    assert.equal(bridge.settingsAccelerationEnabled,false);
    assert.equal(runtime.snapshot().companionReloadRequired,true);
    await runtime.dispose();env.globals.close();
});

test('completed identity change still rejects old-page saves after ownership cleanup disables the queue', async () => {
    const env=environment(), paths=[];
    env.globals.fetch=async input=>{paths.push(typeof input==='string'?input:input.url);return Response.json({result:'ok'});};
    const runtime=installRuntime({...env,providers:{saveQueue:'tavern'},activationSettled:true});
    await env.globals.fetch('/api/users/logout',{method:'POST'});
    await assert.rejects(env.globals.fetch('/api/settings/save',{method:'POST',body:'old account'}),{name:'InvalidStateError'});
    assert.deepEqual(paths,['/api/users/logout']);
    await runtime.dispose();env.globals.close();
});

test('saved native ownership and revoked consent cannot restart Sprint when a companion turns off', async () => {
    const {stopConsentFeatures}=await import('../frontend/consent.js');
    const env=environment({baiBaiToolkit:{characterListAvatarLazyLoadEnabled:false,longChatDomRenderOptimizationEnabled:false}});
    const toolkit=env.globals.__baiBaiToolkitExtensionInstalled;
    const runtime=installRuntime({...env,providers:{chatRendering:'tavern',lazyAvatars:'tavern'},activationSettled:true});
    toolkit.longChatDomRenderOptimization.installed=true;
    runtime.updateProviders({chatRendering:'native',lazyAvatars:'native'});
    assert.equal(toolkit.longChatDomRenderOptimization.installed,true);
    toolkit.longChatDomRenderOptimization.installed=false;await Promise.resolve();
    assert.equal(runtime.snapshot().providers.chatRendering,'native');
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'),null);
    runtime.updateProviders({chatRendering:'tavern',lazyAvatars:'tavern'});
    assert.ok(env.document.querySelector('#tavern-sprint-chat-rendering'));
    await stopConsentFeatures(env.globals);
    toolkit.longChatDomRenderOptimization.installed=true;
    toolkit.longChatDomRenderOptimization.installed=false;await Promise.resolve();
    assert.equal(env.document.querySelector('#tavern-sprint-chat-rendering'),null);
    assert.equal(env.document.querySelector('[data-tavern-sprint-avatar]'),null);
    assert.equal(env.globals.__tavernSprintConsentAccepted,false);
    env.globals.close();
});
