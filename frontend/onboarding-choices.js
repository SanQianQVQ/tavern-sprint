import { FEATURES, defaultProviders } from '../shared/features.js';
import { cacheCapability } from './cache-capabilities.js';
import { detectCapabilities } from './runtime.js';
import * as startup from './startup.js';
import { chatUploadCompanion } from './companion-upload.js';
import { browserUploadEncodings } from './upload-compression.js';

const CHARACTERS = ['characterCatalog', 'characterStreaming'];
const SETTINGS = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'];
const EXTENSIONS = ['silencePreload', 'littleWhiteBoxPreload'];
const COHORTS = {
    characters: { features: CHARACTERS, companion: 'baibaoku' },
    settings: { features: SETTINGS, companion: 'baibaoku' },
    avatars: { features: ['lazyAvatars'], companion: 'baibaixiang' },
    rendering: { features: ['chatRendering'], companion: 'baibaixiang' },
};

function isReady(capability, { forTakeover = false } = {}) {
    return Boolean(capability && !capability.pending && !capability.requiresRestart && capability.checked !== false
        && (capability.supported === true || (forTakeover && capability.underlyingSupported === true)));
}

function characterTarget(providers, eligible) {
    const modes = CHARACTERS.filter(name => providers[name] === 'tavern' && eligible(name));
    // Keep existing compatible choices; choose the catalog first when there is no active mode.
    if (!modes.length) {
        const preferred = CHARACTERS.find(eligible);
        if (!preferred) return null;
        modes.push(preferred);
    }
    return Object.fromEntries(CHARACTERS.map(name => [name, modes.includes(name) ? 'tavern' : 'native']));
}

function settingsAvailable(bridge) {
    return startup.settingsBridgeAvailable(bridge) && typeof bridge.lazyThemeLoadingEnabled === 'boolean';
}

function toolkitAvailable(ownership, feature, globals) {
    return typeof ownership.reconcileToolkitOwnership === 'function'
        && ownership.toolkitOwnershipAvailable?.(feature, { globals }) === true;
}

function diffProviders(target, providers) {
    return Object.fromEntries(Object.entries(target).filter(([name, provider]) => provider !== providers[name]));
}

/** Read the same live interfaces as the settings panel without installing or updating any runtime. */
export function buildOnboardingPlan({
    providers: stored, capabilities: server, extensions, settingsSaveSupported, uploadCompression, compression, globals = globalThis,
    document = globals.document, registry, toolkitOwnership = startup,
}) {
    const providers = { ...defaultProviders(), ...stored };
    const browser = detectCapabilities(document, globals, registry, { activationSettled: true });
    const capabilities = startup.applyStartupOwnership({
        ...browser,
        ...Object.fromEntries(Object.entries(FEATURES).filter(([, feature]) => feature.server)
            .map(([name]) => [name, cacheCapability(name, server?.[name] ?? { supported: false }, globals)])),
    }, globals);
    const bridge = globals.__baibaokuEarlyBridge;
    const libraryDetected = bridge?.installed === true;
    const toolkitDetected = Boolean(globals.__baiBaiToolkitExtensionInstalled)
        || registry?.findExtension?.('ST-BaiBai-Tools')?.enabled === true;
    const enabledExtension = name => extensions?.[name] === true;
    const eligible = name => isReady(capabilities[name]) && (!EXTENSIONS.includes(name) || enabledExtension(name))
        && (name !== 'mvuPreload' || typeof globals.TavernHelper?.getScriptTrees === 'function');
    const takeoverEligible = name => isReady(capabilities[name], { forTakeover: true });
    const reserve = new Set();
    const takeovers = [];
    const takeoverTargets = {};
    const takeoverChanges = {};
    const cohortState = {};

    for (const [id, { features, companion }] of Object.entries(COHORTS)) {
        const found = companion === 'baibaoku' ? libraryDetected : toolkitDetected;
        const selected = features.some(name => providers[name] === companion);
        const owner = capabilities[features[0]]?.providerAvailability?.[companion];
        if (!found && !selected && !owner?.active) continue;
        for (const name of features) reserve.add(name);

        let target;
        if (id === 'characters' && owner?.available) {
            target = characterTarget(providers, takeoverEligible);
        } else if (id === 'settings' && settingsAvailable(bridge) && features.every(takeoverEligible)) {
            target = Object.fromEntries(features.map(name => [name, 'tavern']));
        } else if (companion === 'baibaixiang' && settingsSaveSupported === true && owner?.available && takeoverEligible(features[0])
                && toolkitAvailable(toolkitOwnership, features[0], globals)) {
            target = { [features[0]]: 'tavern' };
        }
        takeovers.push({ id, available: Boolean(target) });
        if (target) {
            takeoverTargets[id] = target;
            takeoverChanges[id] = diffProviders(target, providers);
        }
        cohortState[id] = [found, owner?.active ?? null, ...features.map(name => providers[name])];
    }

    const regularTargets = {};
    for (const [name, feature] of Object.entries(FEATURES)) {
        if (feature.experimental || CHARACTERS.includes(name) || name === 'presetCache'
                || reserve.has(name) || !eligible(name)) continue;
        regularTargets[name] = 'tavern';
    }
    const existingLazyPresets = providers.presetLazy === 'tavern' && eligible('presetLazy')
        && (!libraryDetected || bridge.settingsAccelerationEnabled === false)
        && !SETTINGS.some(name => providers[name] === 'baibaoku');
    if (eligible('presetCache') && (regularTargets.presetLazy === 'tavern' || existingLazyPresets)) regularTargets.presetCache = 'tavern';
    if (eligible('presetCache') && takeoverTargets.settings?.presetLazy === 'tavern' && providers.presetCache !== 'tavern') {
        takeoverChanges.settings.presetCache = 'tavern';
    }
    if (!reserve.has('characterCatalog')) Object.assign(regularTargets, characterTarget(providers, eligible));

    const changes = diffProviders(regularTargets, providers);
    const skippedExtensions = EXTENSIONS.filter(name => !eligible(name));
    const themeLazyLoading = libraryDetected ? bridge.lazyThemeLoadingEnabled ?? null : null;
    const uploadReady = uploadCompression?.clientSupported === true
        && browserUploadEncodings(uploadCompression.encodings,globals).includes('gzip');
    const transfers = {
        upload:uploadReady && !uploadCompression.configured,
        download:compression?.supported === true && compression.isAdmin === true && !compression.configured,
    };
    const uploadOwner = chatUploadCompanion({globals,registry});
    if (uploadCompression && uploadOwner.installed) takeovers.push({
        id:'upload',available:uploadOwner.available && uploadReady
            && (transfers.upload || uploadCompression.configured && uploadCompression.policy?.mode !== 'native')
            && !uploadCompression.policy?.takeOverChat,
    });
    const transportState = uploadCompression || compression ? {uploadCompression,compression} : undefined;
    return {
        features: Object.keys(changes),
        takeovers,
        skippedExtensions,
        includedExtensions: EXTENSIONS.filter(name => changes[name] === 'tavern'),
        changes,
        takeoverChanges,
        takeoverTargets,
        transfers, transportState,
        fingerprint: JSON.stringify({ changes, skippedExtensions, takeovers, takeoverChanges, takeoverTargets, cohortState, themeLazyLoading, transfers, transportState }),
    };
}

function unavailableTakeover() {
    return Object.assign(new Error('Companion takeover is unavailable'), { code: 'ONBOARDING_TAKEOVER_UNAVAILABLE' });
}

function selectedTakeovers(plan, selectedIds) {
    const selected = new Set(selectedIds);
    const units = plan.takeovers.filter(({ id, available }) => available && selected.has(id));
    if (units.length !== selected.size) throw unavailableTakeover();
    return units.map(({ id }) => id);
}

export function onboardingChanges(plan, selectedIds) {
    return Object.assign({}, plan.changes, ...selectedTakeovers(plan, selectedIds).map(id => plan.takeoverChanges[id]));
}

/** Only checked units may reach the companion write interfaces. */
export async function reconcileOnboardingTakeovers(plan, selectedIds, {
    context, globals = globalThis, signal, fetchImpl = globals.fetch, saveNative, toolkitOwnership = startup,
} = {}) {
    const selected = selectedTakeovers(plan, selectedIds);
    if (!selected.length) return;
    signal?.throwIfAborted();

    const bridge = globals.__baibaokuEarlyBridge;
    const toolkitFeatures = selected.flatMap(id => COHORTS[id].companion === 'baibaixiang' ? COHORTS[id].features : []);
    if (selected.includes('characters') && !startup.applyStartupOwnership({ characterCatalog: {} }, globals)
            .characterCatalog.providerAvailability.baibaoku.available) throw unavailableTakeover();
    if (selected.includes('settings') && !settingsAvailable(bridge)) throw unavailableTakeover();
    if (toolkitFeatures.length && (typeof saveNative !== 'function'
            || !toolkitFeatures.every(name => toolkitAvailable(toolkitOwnership, name, globals)))) throw unavailableTakeover();

    if (selected.includes('characters') || selected.includes('settings')) {
        const init = { headers: context.getRequestHeaders(), signal };
        if (selected.includes('characters')) {
            const providers = plan.takeoverTargets.characters;
            const capabilities = Object.fromEntries(CHARACTERS.map(name => [name, { supported: providers[name] === 'tavern' }]));
            await startup.reconcileCharacterOwnership({ providers, capabilities }, init, { globals, fetchImpl, force: true });
        }
        if (selected.includes('settings')) {
            await startup.reconcileSettingsOwnership(plan.takeoverTargets.settings, init, { globals, fetchImpl });
        }
    }
    signal?.throwIfAborted();
    if (toolkitFeatures.length) {
        const providers = Object.fromEntries(toolkitFeatures.map(name => [name, 'tavern']));
        toolkitOwnership.reconcileToolkitOwnership(providers, { globals, signal });
        await saveNative(signal);
        signal?.throwIfAborted();
    }
}
