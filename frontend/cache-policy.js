export const CACHE_CATEGORIES = ['worlds', 'presets', 'extensions', 'static', 'external', 'thumbnails'];
export const DEFAULT_CACHE_POLICY = { ttlMs: 86400000, behavior: 'cache', cdnProvider: 'none', customLabel: '', externalStrategy: 'stale-while-revalidate', externalRefreshMs: 600000 };
export function validatePolicy(target, patch) {
    if (!target || !['default', 'category', 'item'].includes(target.level)) throw new Error('无效的缓存策略目标');
    if (target.level === 'category' && !CACHE_CATEGORIES.includes(target.id)) throw new Error('无效的缓存分类');
    if (target.level === 'item' && (typeof target.id !== 'string' || target.id.length > 8192)) throw new Error('无效的缓存项目');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的缓存策略');
    for (const [key, value] of Object.entries(patch)) {
        if (!(key in DEFAULT_CACHE_POLICY)) throw new Error('无效的缓存策略字段');
        if (value === null) continue;
        if (key === 'ttlMs' && (!Number.isInteger(value) || value < 60000 || value > 2592000000)) throw new Error('TTL 必须在 1 分钟到 30 天之间');
        if (key === 'externalStrategy' && !['stale-while-revalidate', 'network-first'].includes(value)) throw new Error('无效的外部资源刷新方式');
        if (key === 'externalRefreshMs' && (!Number.isInteger(value) || value < 60000 || value > 2592000000)) throw new Error('自动检查间隔必须在 1 分钟到 30 天之间');
        if (key === 'behavior' && !['cache', 'network-only'].includes(value)) throw new Error('无效的缓存行为');
        if (key === 'cdnProvider' && !['none', 'cloudflare', 'aliyun', 'edgeone', 'custom'].includes(value)) throw new Error('无效的 CDN 标签');
        if (key === 'customLabel' && (typeof value !== 'string' || value.length > 80)) throw new Error('自定义 CDN 标签不能超过 80 字符');
    }
}
export function policyKey(target) { return target.level === 'default' ? 'default' : JSON.stringify([target.level, target.id]); }
export function effectivePolicy(policies = {}, categoryId, id) {
    const value = { ...DEFAULT_CACHE_POLICY }, source = Object.fromEntries(Object.keys(value).map(key => [key, 'default']));
    for (const target of [{ level: 'default' }, { level: 'category', id: categoryId }, { level: 'item', id }]) {
        for (const [key, field] of Object.entries(policies[policyKey(target)] || {})) { value[key] = field; source[key] = target.level; }
    }
    return { ...value, source };
}
export function applyPolicy(policies, target, patch) {
    validatePolicy(target, patch);
    const key = policyKey(target), next = { ...(policies[key] || {}) };
    for (const [name, value] of Object.entries(patch)) { if (value === null) delete next[name]; else next[name] = value; }
    return { ...policies, [key]: next };
}
export function privateItem(key) {
    if (key.startsWith('world:')) { const name = key.slice(6); return { id: JSON.stringify(['world', name]), categoryId: 'worlds', label: name, path: name, groupId: null }; }
    const match = /^preset:([^:]+):(.*)$/s.exec(key);
    if (match) return { id: JSON.stringify(['preset', match[1], match[2]]), categoryId: 'presets', label: match[2], path: `${match[1]}/${match[2]}`, groupId: match[1] };
    return { id: JSON.stringify(['private', key]), categoryId: 'presets', label: key, path: key, groupId: null };
}
export function privateKey(id) {
    const item = JSON.parse(id);
    if (item[0] === 'world' && item.length === 2 && typeof item[1] === 'string') return `world:${item[1]}`;
    if (item[0] === 'preset' && item.length === 3 && item.slice(1).every(value => typeof value === 'string')) return `preset:${item[1]}:${item[2]}`;
    if (item[0] === 'private' && item.length === 2) return item[1];
    throw new Error('无效的私人缓存项目');
}
export const emptyOperation = () => ({ removedEntries: 0, removedBytes: 0, removedUnknownSizeEntries: 0, deferredEntries: 0, deferredBytes: 0, updatedEntries: 0, requiresReload: false, failures: [] });
