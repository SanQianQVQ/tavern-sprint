import { FEATURES } from '../shared/features.js';

const extras = {
    uploadCompression:['上传压缩','仅适用于符合当前账号策略的聊天、群聊与设置保存请求；不重复压缩。'],
    downloadCompression:['下载压缩','服务端按全站策略与浏览器协商；不代表反向代理实际使用的编码。'],
    cdn:['公共资源 CDN','仅适用于管理员明确声明的公共资源；配置不代表缓存命中。'],
    macro:['长文本宏处理','保留原生同步宏接口；依赖宿主兼容补丁，不单独切换。'],
    png:['角色 PNG 读写','依赖兼容的角色 PNG 处理器与角色目录或分帧选择；无独立开关。'],
};
const actions = {
    characterCatalog:['readCharacter'], characterWorker:['readCharacter'], worldCache:['readWorldBook'],
    presetLazy:['readPreset'], presetCache:['readPreset'], quickReplyLazy:['readQuickReplySet'],
    extensionInitTasks:['registerPanel','runBatch'],
};
export function getCapability(_globals, id) {
    if (typeof id !== 'string') return null;
    if (Object.hasOwn(FEATURES,id)) {
        const { label, description, providers, server } = FEATURES[id];
        return {id, kind:'feature', label, description, providers:[...providers], requiresServer:server,
            modes:[...(id === 'extensionInitTasks' ? [] : ['passive']), 'compatible', ...(actions[id] ? ['active'] : [])], actions:[...(actions[id] || [])]};
    }
    if (!Object.hasOwn(extras,id)) return null;
    const [label,description] = extras[id];
    return {id, kind:['macro','png'].includes(id) ? 'support' : 'policy', label, description, requiresServer:true, modes:['passive','compatible'], actions:[]};
}
export const listCapabilities = globals => [...Object.keys(FEATURES), ...Object.keys(extras)].map(id => getCapability(globals,id));

const unknown = id => ({id, selected:null, supported:null, effective:null, state:'unknown'});
export async function getStatus(globals, id) {
    if (!getCapability(globals,id)) return null;
    const consent = globals.__tavernSprintConsent;
    const signal = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
    const current = () => consent && globals.__tavernSprintConsent === consent && globals.__tavernSprintConsentAccepted === true && signal && !signal.aborted
        && !globals[Symbol.for('tavern-sprint.extension-session')]?.signal.aborted;
    const read = globals[Symbol.for('tavern-sprint.extension-status')];
    if (!current() || !read) return unknown(id);
    const status = await read(id);
    return current() ? status : unknown(id);
}

function key(value) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError('A non-empty entity key is required');
    return value;
}
async function post({globals, signal, check}, url, body) {
    const response = await globals.fetch(url, {method:'POST', headers:globals.SillyTavern.getContext().getRequestHeaders(),
        body:JSON.stringify(body), signal, cache:'no-store', redirect:'error'});
    check();
    if (!response.ok) throw Object.assign(new Error(`Named read failed (${response.status})`), {status:response.status});
    return response.json();
}
export async function readCharacter(session, avatar) {
    const body = await post(session, '/api/characters/get', {avatar_url:key(avatar)});
    session.check();
    const { DOMPurify } = await import('/lib.js');
    session.check();
    body.name = DOMPurify.sanitize(body.name);
    body.chat = String(body.chat);
    return body;
}
export function readWorldBook(session, name) {
    key(name);
    const cache = session.globals.__tavernSprintPrivateData;
    const state = cache?.snapshot();
    if (state?.active && state.worldEnabled) {
        if (!cache.readSavedWorld) throw session.unsupported();
        return cache.readSavedWorld(name,session.globals.SillyTavern.getContext().getRequestHeaders(),session.signal);
    }
    return post(session, '/api/worldinfo/get', {name});
}
export async function readPreset({globals, signal, unsupported}, apiId, name) {
    key(apiId); key(name);
    const manager = globals.SillyTavern.getContext().getPresetManager?.(apiId);
    if (!manager?.getCompletionPresetByName) throw unsupported();
    const catalog = globals.__tavernSprintPresetCatalog;
    if (catalog && !catalog.readNamedSnapshot) throw unsupported();
    if (catalog) return catalog.readNamedSnapshot(manager,name,signal);
    return structuredClone(manager.getCompletionPresetByName(name));
}
export function readQuickReplySet({globals, signal, unsupported}, name) {
    key(name);
    const catalog = globals.__tavernSprintQuickReplies;
    if (!catalog?.readNamedSnapshot || !globals.quickReplyApi?.loadSet) throw unsupported();
    return catalog.readNamedSnapshot(name,signal);
}
