import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOnboardingPlan, onboardingChanges, reconcileOnboardingTakeovers } from '../frontend/onboarding-choices.js';

const SETTINGS = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'];
const EXTENSIONS = ['silencePreload', 'littleWhiteBoxPreload'];
const supported = (...names) => Object.fromEntries(names.map(name => [name, { supported: true }]));
const native = (...names) => Object.fromEntries(names.map(name => [name, 'native']));
const globalsWithBrowser = {
    fetch, Request, Response, indexedDB: {}, isSecureContext: true, navigator: { serviceWorker: {} }, caches: {},
    HTMLImageElement: class { get loading() { return 'eager'; } },
    CSS: { supports: (name, value) => name === 'content-visibility' && value === 'auto' }, MutationObserver: class {},
    document: { querySelector: () => ({}), getElementById: () => null },
};

function bridge(initial = true) {
    return {
        installed: true, characterListAccelerationEnabled: initial, settingsAccelerationEnabled: initial, lazyThemeLoadingEnabled: initial,
        setCharacterListAccelerationEnabled(value) { this.characterListAccelerationEnabled = value; },
        setSettingsAccelerationEnabled(value) {
            this.settingsAccelerationEnabled = value;
            if (!value) this.lazyThemeLoadingEnabled = false;
        },
    };
}
function environment({ library, toolkit, ...options } = {}) {
    return {
        settingsSaveSupported: true,
        capabilities: supported('characterCatalog', 'characterStreaming', ...SETTINGS, 'presetCache', ...EXTENSIONS),
        providers: { ...native('characterCatalog', 'characterStreaming', ...SETTINGS, 'presetCache', 'lazyAvatars', 'chatRendering', 'presetMemoryCleanup'), mvuPreload: 'tavern' },
        globals: {
            ...globalsWithBrowser, extension_settings: {},
            __baibaokuEarlyBridge: library, __baiBaiToolkitExtensionInstalled: toolkit,
        },
        ...options,
    };
}

test('recommend only supported regular changes and choose a single supported character mode', () => {
    const input = {
        providers: { characterStreaming: 'tavern', mvuPreload: 'tavern', saveQueue: 'tavern' },
        capabilities: {
            ...supported('characterCatalog', 'characterStreaming', 'presetCache', 'activeApiStatus', 'heavyTaskBudget'),
            chatIndex: { supported: true, requiresRestart: true }, worldNames: { supported: true, pending: true },
        },
        globals: globalsWithBrowser,
    };
    assert.deepEqual(onboardingChanges(buildOnboardingPlan(input), []), { activeApiStatus: 'tavern' });

    input.capabilities.characterStreaming.requiresRestart = true;
    assert.deepEqual(onboardingChanges(buildOnboardingPlan(input), []), {
        activeApiStatus: 'tavern', characterCatalog: 'tavern', characterStreaming: 'native',
    });

    input.capabilities.presetLazy = { supported: true };
    const plan = buildOnboardingPlan(input);
    assert.equal(plan.changes.presetCache, 'tavern');
    assert.equal(plan.changes.presetLazy, 'tavern');
});

test('dependent extensions are distinguished from unsupported browser caching', () => {
    for (const enabled of [[], ['silencePreload'], ['littleWhiteBoxPreload'], EXTENSIONS]) {
        const extensions = Object.fromEntries(enabled.map(name => [name, true]));
        const input = { globals: globalsWithBrowser, extensions, capabilities: supported(...EXTENSIONS), providers: { mvuPreload: 'tavern', saveQueue: 'tavern' } };
        const plan = buildOnboardingPlan(input);
        assert.deepEqual(plan.includedExtensions, enabled);
        assert.deepEqual(plan.skippedExtensions, EXTENSIONS.filter(name => !enabled.includes(name)));
        assert.deepEqual(plan.features, enabled);
        const insecure = buildOnboardingPlan({ ...input, globals: { ...globalsWithBrowser, isSecureContext: false } });
        assert.deepEqual(insecure.includedExtensions, []);
        assert.deepEqual(insecure.skippedExtensions, EXTENSIONS);
    }
});

test('without an active TavernHelper consumer the guide leaves MVU warmup unchanged', () => {
    const input = environment();
    input.providers.mvuPreload = 'native';
    assert.equal(buildOnboardingPlan(input).changes.mvuPreload, undefined);
    input.globals.TavernHelper = {getScriptTrees() { assert.fail('do not read user scripts in the guide'); }};
    assert.equal(buildOnboardingPlan(input).changes.mvuPreload, 'tavern');
});

test('an enabled toolkit with no compatible interface still reserves its overlap units', () => {
    const input = environment({registry:{findExtension:name=>name === 'ST-BaiBai-Tools' ? {enabled:true} : null}});
    const plan = buildOnboardingPlan(input);
    assert.deepEqual(plan.takeovers,[{id:'avatars',available:false},{id:'rendering',available:false}]);
    assert.equal(plan.changes.lazyAvatars,undefined);
    assert.equal(plan.changes.chatRendering,undefined);
});

test('no automatic character change is needed when existing TavernSprint modes already work', () => {
    const input = environment();
    input.providers.characterCatalog = 'tavern';
    input.providers.characterStreaming = 'tavern';
    const plan = buildOnboardingPlan(input);
    assert.equal(plan.changes.characterCatalog, undefined);
    assert.equal(plan.changes.characterStreaming, undefined);
});

test('detected companions reserve overlapping capabilities without opting into a takeover', () => {
    const toolkit = { __baiBaiToolkitCharacterListAvatarLazyLoad: { enabled: false }, longChatDomRenderOptimization: { installed: false } };
    const cases = [
        [null, null, [], ['characterCatalog', 'settingsStreaming', 'lazyAvatars', 'chatRendering']],
        [bridge(false), null, ['characters', 'settings'], ['lazyAvatars', 'chatRendering']],
        [null, toolkit, ['avatars', 'rendering'], ['characterCatalog', 'settingsStreaming']],
        [bridge(false), toolkit, ['characters', 'settings', 'avatars', 'rendering'], []],
    ];
    const overlaps = ['characterCatalog', 'settingsStreaming', 'lazyAvatars', 'chatRendering'];
    for (const [library, toolkitApi, ids, remaining] of cases) {
        const plan = buildOnboardingPlan(environment({ library, toolkit: toolkitApi }));
        assert.deepEqual(plan.takeovers.map(({ id }) => id), ids);
        assert.deepEqual(overlaps.filter(name => plan.features.includes(name)), remaining);
        assert.equal(plan.features.includes('presetMemoryCleanup'), Boolean(toolkitApi));
        assert.equal(plan.features.includes('presetCache'), !library);
    }
});

test('stored external choices reserve their cohorts even without installed APIs', () => {
    const input = environment();
    Object.assign(input.providers, { characterCatalog: 'baibaoku', quickReplyRead: 'baibaoku', lazyAvatars: 'baibaixiang' });
    const plan = buildOnboardingPlan(input);
    assert.deepEqual(plan.takeovers, [
        { id: 'characters', available: false }, { id: 'settings', available: false }, { id: 'avatars', available: false },
    ]);
    assert.deepEqual(onboardingChanges(plan, []), { chatRendering: 'tavern' });
    assert.throws(() => onboardingChanges(plan, ['characters']), { code: 'ONBOARDING_TAKEOVER_UNAVAILABLE' });
});

test('only checked BaiBaoKu units submit scoped writes through the existing helper', async () => {
    const library = bridge();
    const input = environment({ library });
    const plan = buildOnboardingPlan(input);
    const calls = [];
    const context = { getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }) };
    const options = { globals: input.globals, context, fetchImpl: async (url, init) => {
        assert.equal(url, '/api/plugins/baibaoku/v1/fast-config');
        assert.equal(init.headers['X-CSRF-Token'], 'test');
        const body = JSON.parse(init.body);
        calls.push(body);
        return Response.json({ ok: true, data: body });
    }};

    await reconcileOnboardingTakeovers(plan, [], options);
    assert.deepEqual(calls, []);
    await reconcileOnboardingTakeovers(plan, ['characters'], options);
    assert.deepEqual(calls, [{ characterListAccelerationEnabled: false }]);
    assert.equal(library.characterListAccelerationEnabled, false);
    assert.equal(library.settingsAccelerationEnabled, true);
    assert.equal(library.lazyThemeLoadingEnabled, true);
    assert.deepEqual(plan.takeoverChanges.characters, { characterCatalog: 'tavern' });
    assert.deepEqual(onboardingChanges(plan, ['characters']), {
        lazyAvatars: 'tavern', chatRendering: 'tavern', characterCatalog: 'tavern',
    });

    await reconcileOnboardingTakeovers(plan, ['settings'], options);
    assert.deepEqual(calls[1], { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: false });
    assert.deepEqual(plan.takeoverChanges.settings, {
        settingsStreaming: 'tavern', quickReplyRead: 'tavern', presetLazy: 'tavern', quickReplyLazy: 'tavern', saveQueue: 'tavern',
        presetCache: 'tavern',
    });
    assert.equal(onboardingChanges(plan, []).presetCache, undefined);
    assert.notDeepEqual(buildOnboardingPlan(input).fingerprint, plan.fingerprint);
});

test('incompatible settings cohort or lost bridge does not save any selected unit', async () => {
    const library = bridge();
    const input = environment({ library });
    input.capabilities.quickReplyLazy = { supported: false, requiresRestart: true };
    const plan = buildOnboardingPlan(input);
    assert.deepEqual(plan.takeovers, [{ id: 'characters', available: true }, { id: 'settings', available: false }]);
    const fetchImpl = () => { throw new Error('unexpected request'); };
    await assert.rejects(reconcileOnboardingTakeovers(plan, ['characters', 'settings'], { globals: input.globals, fetchImpl }), { code: 'ONBOARDING_TAKEOVER_UNAVAILABLE' });
    delete library.setCharacterListAccelerationEnabled;
    await assert.rejects(reconcileOnboardingTakeovers(plan, ['characters'], { globals: input.globals, fetchImpl }), { code: 'ONBOARDING_TAKEOVER_UNAVAILABLE' });
    assert.equal(library.characterListAccelerationEnabled, true);
});

test('toolkit choices require the shared bound-control interface and await native confirmation', async () => {
    const toolkit = { __baiBaiToolkitCharacterListAvatarLazyLoad: { enabled: true }, longChatDomRenderOptimization: { installed: true } };
    const targets = [];
    const toolkitOwnership = {
        toolkitOwnershipAvailable: feature => feature === 'lazyAvatars',
        reconcileToolkitOwnership(providers, { globals }) {
            targets.push(providers);
            globals.__baiBaiToolkitExtensionInstalled.__baiBaiToolkitCharacterListAvatarLazyLoad.enabled = false;
        },
    };
    const input = environment({ toolkit, toolkitOwnership });
    const plan = buildOnboardingPlan(input);
    assert.deepEqual(plan.takeovers, [{ id: 'avatars', available: true }, { id: 'rendering', available: false }]);
    assert.deepEqual(buildOnboardingPlan({...input,settingsSaveSupported:false}).takeovers,
        [{ id: 'avatars', available: false }, { id: 'rendering', available: false }]);
    const failure = new Error('native save did not confirm');
    const controller = new AbortController();
    const options = {
        globals: input.globals, toolkitOwnership, signal: controller.signal,
        saveNative: async signal => {
            assert.equal(signal, controller.signal);
            assert.equal(toolkit.__baiBaiToolkitCharacterListAvatarLazyLoad.enabled, false);
            throw failure;
        },
    };
    await reconcileOnboardingTakeovers(plan, [], options);
    assert.deepEqual(targets, []);
    await assert.rejects(reconcileOnboardingTakeovers(plan, ['avatars'], options), failure);
    assert.deepEqual(targets, [{ lazyAvatars: 'tavern' }]);
    assert.equal(toolkit.longChatDomRenderOptimization.installed, true);
});

test('unavailable native confirmation prevents any selected ownership writes', async () => {
    const library = bridge();
    const toolkit = { __baiBaiToolkitCharacterListAvatarLazyLoad: { enabled: true } };
    const toolkitOwnership = {
        toolkitOwnershipAvailable: () => true,
        reconcileToolkitOwnership() { assert.fail('unexpected toolkit write'); },
    };
    const input = environment({ library, toolkit, toolkitOwnership });
    const plan = buildOnboardingPlan(input);
    await assert.rejects(reconcileOnboardingTakeovers(plan, ['characters', 'avatars'], {
        globals: input.globals, toolkitOwnership, fetchImpl: () => assert.fail('unexpected bridge write'),
    }), { code: 'ONBOARDING_TAKEOVER_UNAVAILABLE' });
    assert.equal(library.characterListAccelerationEnabled, true);
});

test('a fresh preview compares equal until a recommendation or companion intent changes', () => {
    const input = environment({ library: bridge() });
    const visible = buildOnboardingPlan(input);
    const fresh = buildOnboardingPlan({ ...input, providers: { ...input.providers }, capabilities: { ...input.capabilities } });
    assert.equal(visible.fingerprint, fresh.fingerprint);
    assert.notEqual(visible.fingerprint, buildOnboardingPlan({ ...input, extensions: { silencePreload: true } }).fingerprint);
    input.globals.__baibaokuEarlyBridge.settingsAccelerationEnabled = false;
    assert.notEqual(visible.fingerprint, buildOnboardingPlan(input).fingerprint);
});

test('preset cache may use existing compatible lazy presets without changing reserved settings ownership', () => {
    const input = environment({ library: bridge(false) });
    input.providers.presetLazy = 'tavern';
    const plan = buildOnboardingPlan(input);
    assert.equal(plan.changes.presetCache, 'tavern');
    assert.equal(plan.changes.presetLazy, undefined);
    input.globals.__baibaokuEarlyBridge.settingsAccelerationEnabled = true;
    assert.equal(buildOnboardingPlan(input).changes.presetCache, undefined);
});

test('settings takeover is unavailable if the live theme dependency cannot be confirmed', () => {
    const library = bridge();
    delete library.lazyThemeLoadingEnabled;
    const plan = buildOnboardingPlan(environment({ library }));
    assert.deepEqual(plan.takeovers, [{ id: 'characters', available: true }, { id: 'settings', available: false }]);
});
