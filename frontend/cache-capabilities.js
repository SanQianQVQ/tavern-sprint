import { ASSET_CACHE_FEATURES } from '../shared/features.js';

/** Server compatibility and browser storage support are independent prerequisites. */
export function cacheCapability(name, capability, globals = globalThis) {
    if (capability?.supported !== true) return capability;
    if (['worldCache', 'presetCache'].includes(name) && !globals.indexedDB) return { supported:false, reason:'当前浏览器不支持 IndexedDB，使用酒馆原生读取' };
    if (ASSET_CACHE_FEATURES.includes(name)) {
        if (!globals.isSecureContext || !globals.navigator?.serviceWorker || !globals.caches) return { supported:false, reason:'资源缓存需要 HTTPS 或 localhost，以及 Service Worker / CacheStorage 支持' };
        const runtime = globals.__tavernSprintAssetCache?.snapshot?.();
        if (runtime?.supported === false) return { supported:false, reason:runtime.reason };
    }
    return capability;
}
