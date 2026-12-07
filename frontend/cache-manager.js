import { getI18n } from './i18n.js';
import { checkConsentAccount, invalidateExtensionSession } from './consent.js';
import { createPrivateStore } from './private-store.js';
import { installAssetCache } from './asset-cache.js';
import { CACHE_CATEGORIES, effectivePolicy, policyKey, privateKey, validatePolicy, emptyOperation } from './cache-policy.js';

/** One authenticated facade for the two independently partitioned browser stores. */
export function createCacheManager({ globals = globalThis, getHeaders = () => ({ 'Content-Type': 'application/json' }), i18n = getI18n(globals), getExpectedScope, prepareConfigConfirmation } = {}) {
    const t = i18n.t;
    let store, scope, closed = false;
    const lifetime = new AbortController();
    const privateStore = () => store ||= createPrivateStore({ indexedDB: globals.indexedDB });
    const check = signal => { if (closed) throw new DOMException('缓存管理已关闭', 'AbortError'); signal?.throwIfAborted(); };
    async function identity(signal) {
        check(signal);
        const confirm = prepareConfigConfirmation?.();
        const response = await globals.fetch('/api/plugins/tavern-sprint/config', { cache: 'no-store', signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal });
        if (!response.ok) {
            const error = new Error(`无法确认当前用户身份 (${response.status})，未操作本地缓存`);
            error.render = () => t`无法确认当前用户身份 (${response.status})，未操作本地缓存`;
            throw error;
        }
        const config = await response.json(); check(signal);
        checkConsentAccount(globals, globals.__tavernSprintConsent, config.consent);
        const current = config.privateData?.scope;
        if (typeof current !== 'string' || !current) throw new Error('用户身份已变化，请重新打开缓存管理');
        const expected = getExpectedScope?.();
        if ((scope && current !== scope) || (typeof expected === 'string' && expected && current !== expected)) {
            const error = new Error('用户身份已变化，请重新打开缓存管理');
            invalidateExtensionSession(globals, error);
            throw error;
        }
        const runtime = globals.__tavernSprintPrivateData?.snapshot();
        if (runtime?.active && runtime.scope !== current) {
            const error = new Error('用户身份已变化，请刷新页面后管理缓存');
            if (typeof runtime.scope === 'string' && runtime.scope) invalidateExtensionSession(globals, error);
            throw error;
        }
        scope = current;
        confirm?.(config);
        return config;
    }
    async function assets(action, options = {}) {
        check(options.signal);
        let runtime = globals.__tavernSprintAssetCache;
        if (!runtime && globals.navigator?.serviceWorker) {
            const registrations = await globals.navigator.serviceWorker.getRegistrations();
            const own = registrations.some(item => { const worker = item.active || item.waiting || item.installing; return worker && new URL(worker.scriptURL).pathname === '/api/plugins/tavern-sprint/asset-worker.js'; });
            if (own) runtime = installAssetCache({ globals, connectOnly: true });
        }
        if (!runtime?.manage) throw new Error('Service Worker 资源缓存尚未连接');
        const operationSignal=options.signal?AbortSignal.any([options.signal,lifetime.signal]):lifetime.signal;
        const result = await runtime.manage(action, { ...options, signal: operationSignal }); check(options.signal); return result;
    }
    function privateCategories(target) {
        if (target.level === 'default') return ['worlds', 'presets'];
        if (target.level === 'category') return ['worlds', 'presets'].includes(target.id) ? [target.id] : [];
        const id = JSON.parse(target.id); return id[0] === 'world' ? ['worlds'] : ['preset', 'private'].includes(id[0]) ? ['presets'] : [];
    }
    function usesAssets(target) { return target.level === 'default' || (target.level === 'category' ? ['extensions', 'static', 'external', 'thumbnails'].includes(target.id) : JSON.parse(target.id)[0] === 'asset'); }
    function merge(result, next) {
        for (const key of ['removedEntries', 'removedBytes', 'removedUnknownSizeEntries', 'deferredEntries', 'deferredBytes', 'updatedEntries']) result[key] += next[key] || 0;
        result.requiresReload ||= Boolean(next.requiresReload); result.failures.push(...(next.failures || []));
        if (next.policy) result.policy = next.policy;
        if (next.effectivePolicy) result.effectivePolicy = next.effectivePolicy;
    }
    function decorate(page) {
        const runtime = globals.__tavernSprintPrivateData?.snapshot();
        for (const item of page.items) {
            const enabled = runtime?.active && (item.categoryId === 'worlds' ? runtime.worldEnabled : runtime.presetEnabled);
            if (!enabled || item.behavior === 'network-only') item.capabilities.refresh = { allowed: false, reason: enabled ? '该项目策略为不保留缓存' : '该类正文缓存未启用，请启用后刷新页面' };
        }
        return page;
    }
    async function mutate(action, { target, patch, signal, onProgress } = {}) {
        validatePolicy(target, action === 'setPolicy' ? patch : {}); await identity(signal);
        const result = emptyOperation(), categories = privateCategories(target);
        if (!categories.length && !usesAssets(target)) throw new Error('无效的缓存项目');
        if (categories.length) {
            try {
                if (action === 'setPolicy') merge(result, await privateStore().setPolicy(scope, target, patch));
                else if (action === 'remove') merge(result, target.level === 'item' ? await privateStore().remove(scope, privateKey(target.id)) : await privateStore().clear(scope, target.level === 'default' ? '' : target.id === 'worlds' ? 'world:' : 'preset:'));
                else {
                    const runtime = globals.__tavernSprintPrivateData;
                    if (!runtime?.snapshot().active) throw new Error('正文缓存未启用，请启用后刷新页面');
                    // Only retain metadata identifiers. Read each body on demand, never collect them in memory.
                    const ids = [];
                    if (target.level === 'item') ids.push(target.id);
                    else for (const categoryId of categories) {
                        let cursor = null;
                        do { const page = await privateStore().list(scope, { categoryId, cursor, limit: 200 }); ids.push(...page.items.map(item => item.id)); cursor = page.nextCursor; } while (cursor);
                    }
                    for (const id of ids) {
                        check(signal);
                        try { merge(result, await runtime.refreshItem(id, getHeaders())); }
                        catch (error) { result.failures.push({ id, message: error.message }); }
                    }
                }
            } catch (error) { result.failures.push({ id: target.id || 'IndexedDB', message: error.message }); }
        }
        if (usesAssets(target)) {
            try { merge(result, await assets(action, { target, patch, signal, onProgress })); }
            catch (error) { result.failures.push({ id: target.id || 'CacheStorage', message: error.message }); }
        }
        check(signal); return result;
    }
    return {
        async summary({ signal } = {}) {
            const config = await identity(signal);
            const errors = [], categories = []; let policies = {}, assetPolicies;
            try {
                policies = await privateStore().policies(scope);
                for (const id of ['worlds', 'presets']) {
                    const page = await privateStore().list(scope, { categoryId: id, limit: 1 });
                    categories.push({ id, bytes: page.bytes, knownBytes: page.bytes, unknownSizeEntries: 0, entries: page.total, pinnedBytes: 0, available: true, reason: '', storage: 'IndexedDB',
                        policy: policies[policyKey({ level: 'category', id })] || {}, effectivePolicy: effectivePolicy(policies, id) });
                }
            } catch (error) {
                errors.push({ storage: 'IndexedDB', message: error.message });
                for (const id of ['worlds', 'presets']) categories.push({ id, bytes: null, entries: null, pinnedBytes: null, available: false, reason: error.message, storage: 'IndexedDB' });
            }
            try { const inventory = await assets('summary', { signal }); assetPolicies = inventory.policies; categories.push(...inventory.categories.filter(category=>category.id!=='thumbnails'||config.providers?.thumbnailCache==='tavern').map(category => ({ ...category, storage: 'CacheStorage', reason: '' }))); }
            catch (error) {
                errors.push({ storage: 'CacheStorage', message: error.message });
                for (const id of ['extensions', 'static', 'external', ...(config.providers?.thumbnailCache==='tavern'?['thumbnails']:[])]) categories.push({ id, bytes: null, entries: null, pinnedBytes: null, available: false, reason: error.message, storage: 'CacheStorage' });
            }
            check(signal);
            return { version: 1, sizeBasis: 'payload', bytes: errors.length || categories.some(item => item.bytes === null) ? null : categories.reduce((sum, item) => sum + item.bytes, 0),
                entries: errors.length ? null : categories.reduce((sum, item) => sum + item.entries, 0),
                knownBytes: categories.reduce((sum, item) => sum + (item.knownBytes ?? item.bytes ?? 0), 0),
                unknownSizeEntries: categories.reduce((sum, item) => sum + (item.unknownSizeEntries || 0), 0), categories, errors,
                policy: policies.default || {}, effectivePolicy: effectivePolicy(policies),
                defaultPolicyPartial: errors.some(error => error.storage === 'IndexedDB') || !assetPolicies || JSON.stringify(effectivePolicy(policies)) !== JSON.stringify(effectivePolicy(assetPolicies)),
                defaultPolicies: { IndexedDB: policies.default || {}, CacheStorage: assetPolicies?.default ?? null } };
        },
        async list({ categoryId, cursor = null, limit = 50, sourceKind = 'all', signal } = {}) {
            if (!CACHE_CATEGORIES.includes(categoryId)) throw new Error('无效的缓存分类');
            await identity(signal);
            const page = ['worlds', 'presets'].includes(categoryId) ? decorate(await privateStore().list(scope, { categoryId, cursor, limit })) : await assets('list', { categoryId, cursor, limit, sourceKind, signal });
            if (sourceKind !== 'all' && page.sourceKind !== sourceKind) throw new Error('资源缓存尚不支持来源筛选，请关闭本站所有页面后重新打开。');
            check(signal); return page;
        },
        setPolicy: options => mutate('setPolicy', options),
        remove: options => mutate('remove', options),
        refresh: options => mutate('refresh', options),
        async dispose() { if (closed) return; closed = true; lifetime.abort(); if (store) await store.close().catch(() => {}); },
    };
}
