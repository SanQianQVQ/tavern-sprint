import { FEATURES } from './features.js';

// Debug exports are a projection, not a scrubbed copy of user-controlled objects.
const counters = new Set(('active available predictiveAvailable supported complete requiresRestart background pendingSaves inflightReads prefetchedReads identityChanging requested started completed failed skipped scheduled discovered receivedBytes bytes loaded inventoryCount done total sets loadedSets bodyBytes pinnedSets dirtySets persistentHits downloadedBodies versionChecks invalidations oversizedBypasses worldEnabled presetEnabled loading disposed processed fastReturns registered released activeListeners readsCoalesced savesQueued backgroundReadsReused avatarTemplates baibaiSortablesDestroyed transferBytes duration prewarmed frames hits savedBytes networkRequests bypasses refreshes refreshFailures').split(' '));
const enums = new Set(('native tavern baibaoku baibaixiang waiting preparing interactive indexing complete error queued active completed failed skipped cancelled auto reload plugin http network http-cache cache-storage revalidated unknown ready running off').split(' '));
const children = new Set(['metrics','mvu','observation','progress','core','extensions']);
const snapshots = ['角色索引','快速回复','私人正文缓存','聊天历史分批加载','酒馆助手 HTML 预处理优化','酒馆助手事件回收','缩略图本地缓存'];
function countersOnly(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 5) return {};
    const result = {};
    for (const key of counters) {
        if (typeof value[key] === 'boolean' || (typeof value[key] === 'number' && Number.isFinite(value[key]))) result[key] = value[key];
    }
    for (const key of ['phase','status','source','cacheMode','refreshMode']) if (enums.has(value[key])) result[key] = value[key];
    for (const key of children) if (value[key]) result[key] = countersOnly(value[key], depth + 1);
    for (const key of ['resources','loads']) if (Array.isArray(value[key])) result[key] = value[key].slice(-32).map(item=>countersOnly(item,depth+1));
    if (value.error || value.storageError || value.reason) result.hasErrorDetail = true;
    return result;
}
export function projectDiagnostics(value = {}) {
    const runtime = countersOnly(value.runtime);
    runtime.providers = {}; runtime.capabilities = {};
    for (const name of Object.keys(FEATURES)) {
        const provider = value.runtime?.providers?.[name];
        if (FEATURES[name].providers.includes(provider)) runtime.providers[name] = provider;
        if (value.runtime?.capabilities?.[name]) runtime.capabilities[name] = countersOnly(value.runtime.capabilities[name]);
    }
    const states = new Set(['active','external','inactive','pending','ready','reload','restart','unavailable','unchecked','unsaved','error','processing','warning']);
    const features = (value.features || []).filter(item=>Object.hasOwn(FEATURES,item.id)).slice(0,Object.keys(FEATURES).length).map(item=>({
        id:item.id, state:states.has(item.status?.state) ? item.status.state : 'unchecked',
        provider:FEATURES[item.id].providers.includes(item.provider) ? item.provider : null,
        savedProvider:FEATURES[item.id].providers.includes(item.savedProvider) ? item.savedProvider : null,
        externalProviders:(item.externalProviders || []).filter(provider=>['baibaoku','baibaixiang'].includes(provider)),
    }));
    return { runtime, features, preload:countersOnly(value.preload), startup:countersOnly(value.startup),
        snapshots:Object.fromEntries(snapshots.filter(name=>value.snapshots?.[name]).map(name=>[name,countersOnly(value.snapshots[name])])) };
}
const errorNames = new Set(['Error','TypeError','RangeError','ReferenceError','SyntaxError','AbortError','TimeoutError','QuotaExceededError','SecurityError','InvalidStateError','NetworkError','NotAllowedError']);
const errorCodes = new Set(['ENOENT','EACCES','EPERM','ENOSPC','EIO','EBUSY','ENOMEM','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','ERR_NETWORK','ERR_ABORTED']);
const modules = new Set(['index','runtime','transport','startup','early','diagnostics','debug-export','debug-log','debug-context','asset-cache','cache-panel','cache-manager','cdn-panel','mvu-preload','mvu-observation','private-data','private-store','character-catalog','character-background','quick-reply-catalog','preset-catalog','consent','consent-bootstrap','consent-ui','updates','chat-render-scheduler']);
export function pluginFrames(stack = '') {
    const frames = [];
    for (const match of String(stack).slice(0,16000).matchAll(/(?:third-party\/tavern-sprint|api\/plugins\/tavern-sprint\/assets)\/frontend\/([\w-]+)\.js(?:\?[^\s)]*?)?:(\d+):(\d+)/g)) {
        if (modules.has(match[1])) frames.push({file:match[1]+'.js',line:Number(match[2]),column:Number(match[3])});
        if (frames.length === 8) break;
    }
    return frames;
}
export function errorMetadata(error) {
    return { name:errorNames.has(error?.name) ? error.name : 'Error',
        ...(errorCodes.has(error?.code) ? {code:error.code} : {}), frames:pluginFrames(error?.stack) };
}
export function safeVersion(value) {
    return typeof value === 'string' && /^v?\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[\w.-]{1,32})?$/.test(value) ? value : null;
}
