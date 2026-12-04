import { FEATURES, defaultProviders } from '../shared/features.js';
export const PROVIDER_LABELS = { tavern: 'TavernSprint', native: '酒馆默认（不接管）', baibaoku: '柏宝库', baibaixiang: '柏宝箱' };
export function normalizeProviders(input, capabilities) {
    const result = defaultProviders();
    for (const [key, feature] of Object.entries(FEATURES)) {
        if (feature.providers.includes(input?.[key])) result[key] = input[key];
        if (!['tavern','native'].includes(result[key]) && capabilities[key]?.providerAvailability?.[result[key]]?.available !== true) result[key] = 'native';
        if (result[key] === 'tavern' && capabilities[key]?.supported === false) result[key] = 'native';
    }
    return result;
}
export function providerOptions(key, capability, thirdParty) {
    return FEATURES[key].providers.map(value => ({
        value, label: PROVIDER_LABELS[value],
        disabled: value === 'tavern' ? capability?.supported === false && !(capability.conflict && capability.underlyingSupported) : value !== 'native' && !thirdParty[value],
    }));
}
