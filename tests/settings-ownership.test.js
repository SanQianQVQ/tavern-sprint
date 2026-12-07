import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsOwnershipTarget, reconcileSettingsOwnership, captureCompanionOwnership, applyStartupOwnership } from '../frontend/startup.js';
import { providerOptions } from '../frontend/config.js';
const settingsFeatures = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'];
const externalFeatures = ['settingsStreaming', 'quickReplyRead', 'saveQueue'];
const init = { headers: { 'X-CSRF-Token': 'test' } };
function bridge(enabled) {
    return { installed: true, settingsAccelerationEnabled: enabled, lazyThemeLoadingEnabled: enabled,
        setSettingsAccelerationEnabled(value) { this.settingsAccelerationEnabled = value; if (!value) this.lazyThemeLoadingEnabled = false; } };
}
test('all shared settings provider combinations validate before any remote write', () => {
    for (const tavern of settingsFeatures) for (const external of externalFeatures) {
        if (tavern !== external) assert.throws(() => settingsOwnershipTarget({ [tavern]: 'tavern', [external]: 'baibaoku' }), /不能同时/);
    }
    assert.equal(settingsOwnershipTarget({ settingsStreaming: 'native', quickReplyRead: 'native', saveQueue: 'native' }), undefined);
    for (const name of settingsFeatures) assert.equal(settingsOwnershipTarget({ [name]: 'tavern' }), false);
    for (const name of externalFeatures) assert.equal(settingsOwnershipTarget({ [name]: 'baibaoku' }), true);
});
test('native selection does not change the external owner; missing bridge does not block standalone TavernSprint', async () => {
    const external = bridge(true); const fetchImpl = () => { throw new Error('Unexpected write'); };
    await reconcileSettingsOwnership({ settingsStreaming: 'native', saveQueue: 'native' }, init, { globals: { __baibaokuEarlyBridge: external }, fetchImpl });
    assert.equal(external.settingsAccelerationEnabled, true);
    await reconcileSettingsOwnership({ quickReplyRead: 'tavern' }, init, { globals: {}, fetchImpl });
    await assert.rejects(reconcileSettingsOwnership({ quickReplyRead: 'baibaoku' }, init, { globals: {}, fetchImpl }), /接口不可用/);
});
test('verified settings takeover uses actual CSRF, both dependency flags, and live setters', async () => {
    const external = bridge(true); const calls = [];
    await reconcileSettingsOwnership({ settingsStreaming: 'tavern' }, init, { globals: { __baibaokuEarlyBridge: external }, fetchImpl: async (url, options) => {
        calls.push({ url, options }); return Response.json({ ok: true, data: JSON.parse(options.body) });
    } });
    assert.equal(calls[0].options.headers['X-CSRF-Token'], 'test');
    assert.deepEqual(JSON.parse(calls[0].options.body), { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: false });
    assert.equal(external.settingsAccelerationEnabled, false); assert.equal(external.lazyThemeLoadingEnabled, false);
});
test('forbidden, mismatched, and ineffective live settings updates cannot claim takeover', async () => {
    for (const response of [new Response('', { status: 403 }), Response.json({ ok: false }), Response.json({ ok: true, data: { settingsAccelerationEnabled: false } })]) {
        const external = bridge(true);
        await assert.rejects(reconcileSettingsOwnership({ quickReplyRead: 'tavern' }, init, { globals: { __baibaokuEarlyBridge: external }, fetchImpl: async () => response }), /柏宝库/);
        assert.equal(external.settingsAccelerationEnabled, true);
    }
    await assert.rejects(reconcileSettingsOwnership({ quickReplyRead: 'tavern' }, init, { globals: { __baibaokuEarlyBridge: { ...bridge(true), setSettingsAccelerationEnabled() {} } }, fetchImpl: async () => Response.json({ ok: true, data: { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: false } }) }), /当前页面/);
});
test('active bridges without setters disable unsafe handover while inactive placeholders do not', () => {
    const input = { settingsStreaming: { supported: true }, quickReplyRead: { supported: true } };
    const broken = applyStartupOwnership(input, { __baibaokuEarlyBridge: { installed: true, settingsAccelerationEnabled: true } });
    for (const feature of ['settingsStreaming', 'quickReplyRead']) {
        assert.equal(providerOptions(feature, broken[feature], {}).find(option => option.value === 'tavern').disabled, true);
        assert.equal(broken[feature].providerAvailability.baibaoku.available, false);
    }
    const inactive = applyStartupOwnership(input, { __baibaokuEarlyBridge: { installed: false, settingsAccelerationEnabled: true } });
    assert.equal(inactive.quickReplyRead.supported, true);
});

test('toolkit switching uses its live settings handler so unrelated saves cannot restore stale flags', async () => {
    const { JSDOM } = await import('jsdom');
    const { reconcileToolkitOwnership } = await import('../frontend/startup.js');
    const dom = new JSDOM('<input id="bai_bai_toolkit_character_list_avatar_lazy_load_enabled" type="checkbox"><input id="bai_bai_toolkit_long_chat_dom_render_optimization_enabled" type="checkbox">');
    const settings = {characterListAvatarLazyLoadEnabled:true,longChatDomRenderOptimizationEnabled:true};
    const persisted = {...settings};
    const globals = dom.window;
    globals.SillyTavern = {getContext:()=>({extensionSettings:{baiBaiToolkit:persisted}})};
    const toolkit = globals.__baiBaiToolkitExtensionInstalled = {__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:true},longChatDomRenderOptimization:{installed:true}};
    const save = () => Object.assign(persisted,settings);
    for (const [id,flag,state,key] of [
        ['bai_bai_toolkit_character_list_avatar_lazy_load_enabled','characterListAvatarLazyLoadEnabled',toolkit.__baiBaiToolkitCharacterListAvatarLazyLoad,'enabled'],
        ['bai_bai_toolkit_long_chat_dom_render_optimization_enabled','longChatDomRenderOptimizationEnabled',toolkit.longChatDomRenderOptimization,'installed'],
    ]) {
        const input = globals.document.getElementById(id);input.checked=true;
        input.addEventListener('input',()=>{settings[flag]=input.checked;save();state[key]=input.checked;});
    }
    assert.equal(typeof reconcileToolkitOwnership, 'function');
    reconcileToolkitOwnership({lazyAvatars:'tavern',chatRendering:'tavern'},{globals});
    save();
    assert.deepEqual(persisted,{characterListAvatarLazyLoadEnabled:false,longChatDomRenderOptimizationEnabled:false});
    assert.equal(toolkit.longChatDomRenderOptimization.installed,false);
    reconcileToolkitOwnership({lazyAvatars:'native',chatRendering:'baibaixiang'},{globals});
    save();assert.equal(persisted.characterListAvatarLazyLoadEnabled,false);assert.equal(persisted.longChatDomRenderOptimizationEnabled,true);
    dom.window.close();
});

test('missing toolkit handler fails without pretending a persisted-only change succeeded', async () => {
    const { JSDOM } = await import('jsdom');
    const { reconcileToolkitOwnership } = await import('../frontend/startup.js');
    const dom = new JSDOM('<input id="bai_bai_toolkit_character_list_avatar_lazy_load_enabled" type="checkbox" checked>');
    const globals = dom.window, persisted = {characterListAvatarLazyLoadEnabled:true};
    globals.SillyTavern={getContext:()=>({extensionSettings:{baiBaiToolkit:persisted}})};
    globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:true}};
    assert.equal(typeof reconcileToolkitOwnership,'function');
    assert.throws(()=>reconcileToolkitOwnership({lazyAvatars:'tavern'},{globals}),/柏宝箱/);
    assert.equal(persisted.characterListAvatarLazyLoadEnabled,true);
    assert.equal(globals.document.querySelector('input').checked,true);
    dom.window.close();
});

test('toolkit ownership availability is read-only and requires a bound usable control plus live state',async()=>{
    const {JSDOM}=await import('jsdom'),{toolkitOwnershipAvailable}=await import('../frontend/startup.js');
    const dom=new JSDOM('<input type="checkbox" id="bai_bai_toolkit_character_list_avatar_lazy_load_enabled">'),globals=dom.window;
    globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:false}};
    assert.equal(typeof toolkitOwnershipAvailable,'function');
    assert.equal(toolkitOwnershipAvailable('lazyAvatars',{globals}),true);
    assert.equal(toolkitOwnershipAvailable('chatRendering',{globals}),false);
    assert.equal(toolkitOwnershipAvailable('saveQueue',{globals}),false);
    assert.equal(globals.document.querySelector('input').checked,false);
    dom.window.close();
});
test('toolkit ownership availability rejects disabled controls and missing runtime state',async()=>{
    const {JSDOM}=await import('jsdom'),{toolkitOwnershipAvailable}=await import('../frontend/startup.js');
    const dom=new JSDOM('<input type="checkbox" id="bai_bai_toolkit_long_chat_dom_render_optimization_enabled" disabled>'),globals=dom.window;
    globals.__baiBaiToolkitExtensionInstalled={longChatDomRenderOptimization:{installed:false}};
    assert.equal(typeof toolkitOwnershipAvailable,'function');
    assert.equal(toolkitOwnershipAvailable('chatRendering',{globals}),false);
    globals.document.querySelector('input').disabled=false;delete globals.__baiBaiToolkitExtensionInstalled.longChatDomRenderOptimization.installed;
    assert.equal(toolkitOwnershipAvailable('chatRendering',{globals}),false);
    dom.window.close();
});

test('ownership rollback snapshots only selected units and does not write or restore native choices',()=>{
    const live={...bridge(false),characterListAccelerationEnabled:false,setCharacterListAccelerationEnabled(value){this.characterListAccelerationEnabled=value;},setLazyThemeLoadingEnabled(value){this.lazyThemeLoadingEnabled=value;}};
    const globals={__baibaokuEarlyBridge:live,fetch(){throw new Error('No request allowed');}};
    const change=captureCompanionOwnership({saveQueue:'tavern',characterCatalog:'native'},{globals});
    live.settingsAccelerationEnabled=true;live.characterListAccelerationEnabled=true;change.restore();
    assert.equal(live.settingsAccelerationEnabled,false);assert.equal(live.characterListAccelerationEnabled,true);
    const native=captureCompanionOwnership({saveQueue:'native'},{globals});live.settingsAccelerationEnabled=true;native.restore();assert.equal(live.settingsAccelerationEnabled,true);
});
test('ownership rollback restores the theme dependency and refuses a switched identity',()=>{
    const lifetime=new AbortController(),live={...bridge(true),setLazyThemeLoadingEnabled(value){this.lazyThemeLoadingEnabled=value;}};
    const globals={__baibaokuEarlyBridge:live,[Symbol.for('tavern-sprint.runtime')]:{configurationSignal:lifetime.signal}};
    const change=captureCompanionOwnership({saveQueue:'tavern'},{globals});live.setSettingsAccelerationEnabled(false);change.restore();
    assert.equal(live.settingsAccelerationEnabled,true);assert.equal(live.lazyThemeLoadingEnabled,true);
    live.setSettingsAccelerationEnabled(false);lifetime.abort();assert.throws(()=>change.restore(),{name:'AbortError'});assert.equal(live.settingsAccelerationEnabled,false);
});
