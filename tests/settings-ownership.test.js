import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsOwnershipTarget, reconcileSettingsOwnership, applyStartupOwnership } from '../frontend/startup.js';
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
