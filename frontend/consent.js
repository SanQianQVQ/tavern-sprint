import { TERMS_VERSION } from '../shared/terms.js';
import { createTransport } from './transport.js';

const API = '/api/plugins/tavern-sprint';
const hasCurrentAcceptance = value => value?.version === TERMS_VERSION && value.accepted === true && value.deploymentAccepted === true && typeof value.scope === 'string' && value.scope.length > 0;
export const hasCurrentConsent = value => hasCurrentAcceptance(value) && value.activation?.state === 'active';
const failure = () => new Error('无法确认使用条款状态。请检查连接或请管理员升级服务端，然后重试。');
export function invalidateExtensionSession(globals, reason) {
    // Preserve a confirmed server rejection for the operation that discovered the change.
    (globals[Symbol.for('tavern-sprint.extension-session')] ??= new AbortController()).abort(reason);
    globals.tavernSprintInit?.dispose?.();
}

export function checkConsentAccount(globals, previous, result) {
    if (hasCurrentConsent(previous) && result?.version === TERMS_VERSION
        && typeof result.scope === 'string' && result.scope && result.scope !== previous.scope) {
        const error = Object.assign(new Error('当前账号已变化，请刷新页面。'), {code:'CONSENT_SCOPE_CHANGED'});
        invalidateExtensionSession(globals,error);
        throw error;
    }
}

// Shared by the early server entry and the native extension entry (including frontend-only installs).
export function installExtensionApi(globals = globalThis) {
    const namespace = globals.tavernSprint ??= {};
    if (namespace.api) return namespace.api;
    const load = () => import('./extension-api.js');
    const unsupported = () => Object.assign(new Error('TavernSprint operation unavailable on this page'), { code:'UNSUPPORTED' });
    const sessionKey = Symbol.for('tavern-sprint.extension-session');
    const api = { version:1 };
    for (const method of ['listCapabilities','getCapability','getStatus']) {
        api[method] = async (...args) => (await load())[method](globals, ...args);
    }
    for (const method of ['registerPanel','runBatch']) {
        api[method] = options => {
            if (globals[sessionKey]?.signal.aborted || typeof globals.tavernSprintInit?.[method] !== 'function') throw unsupported();
            return globals.tavernSprintInit[method](options);
        };
    }
    for (const method of ['readCharacter','readWorldBook','readPreset','readQuickReplySet']) {
        api[method] = async (...args) => {
            const runtime = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
            const consent = globals.__tavernSprintConsent;
            if (!consent || globals.__tavernSprintConsentAccepted !== true || !runtime || runtime.aborted || globals[sessionKey]?.signal.aborted) throw unsupported();
            const page = globals[sessionKey] ??= new AbortController();
            const signal = AbortSignal.any([runtime, page.signal]);
            const check = () => {
                signal.throwIfAborted();
                if (globals.__tavernSprintConsent !== consent || !globals.__tavernSprintConsentAccepted) throw new DOMException('Session changed', 'AbortError');
            };
            try {
                const implementation = await load();
                check();
                return await implementation[method]({globals, signal, check, unsupported}, ...args);
            } finally { check(); }
        };
    }
    return namespace.api = Object.freeze(api);
}

export async function readConsent({ fetchImpl = globalThis.fetch, context } = {}) {
    const response = await fetchImpl(`${API}/consent`, { cache:'no-store' });
    if (response.ok) {
        const result = await response.json();
        if (typeof result.accepted !== 'boolean' || typeof result.deploymentAccepted !== 'boolean' || typeof result.version !== 'string' || typeof result.scope !== 'string') throw failure();
        return { ...result, accepted:hasCurrentAcceptance(result), mode:'server' };
    }
    if (response.status !== 404) throw failure();
    // A legacy server is not a frontend-only installation. Never bypass its gate.
    const health = await fetchImpl(`${API}/health`, { cache:'no-store' });
    if (health.status !== 404) throw failure();
    const record = context.extensionSettings?.tavernSprint?.consent;
    return { version:TERMS_VERSION, accepted:record?.version === TERMS_VERSION && record.accepted === true && typeof record.acceptedAt === 'string' && Number.isFinite(Date.parse(record.acceptedAt)), mode:'frontend' };
}
export async function saveNativeConsent({ context, globals = globalThis, importNative = () => import('/script.js') }) {
    const native = await importNative();
    const signal = new AbortController().signal;
    if (typeof native.tavernSprintSaveSettingsConfirmed === 'function') {
        await native.tavernSprintSaveSettingsConfirmed(signal);
        return;
    }
    if (typeof native.saveSettings !== 'function') throw new Error('酒馆未确认本次设置保存成功，请重试');
    const original = globals.fetch;
    const transport = createTransport({ fetch:original.bind(globals), origin:globals.location.origin });
    const id = globals.crypto.randomUUID();
    context.extensionSettings.tavernSprint.saveRequestId = id;
    globals.fetch = transport.fetch;
    try { await transport.confirmSettingsSave(id, () => native.saveSettings(), signal); }
    finally { if (globals.fetch === transport.fetch) globals.fetch = original; await transport.dispose(); }
}
export async function acceptDeployment({state,context,globals = globalThis,fetchImpl = globals.fetch}) {
    if (state.mode !== 'server' || state.isAdmin !== true) throw new Error('管理员尚未确认部署条款，请联系管理员后重试。');
    const response = await fetchImpl(`${API}/consent/deployment`, {method:'POST',cache:'no-store',headers:context.getRequestHeaders(),body:JSON.stringify({version:TERMS_VERSION,accepted:true})});
    if (!response.ok) throw failure();
    const result = await response.json();
    if (result.version !== TERMS_VERSION || result.deploymentAccepted !== true) throw failure();
    checkConsentAccount(globals,globals.__tavernSprintConsent,result);
    if (result.scope !== state.scope) throw failure();
    Object.assign(state,result);
    return state;
}
export async function acceptConsent({ state, context, globals = globalThis, fetchImpl = globals.fetch, saveNative = () => saveNativeConsent({context}) }) {
    if (state.mode === 'server') {
        const post = path => fetchImpl(`${API}/consent${path}`, { method:'POST', cache:'no-store', headers:context.getRequestHeaders(), body:JSON.stringify({version:TERMS_VERSION,accepted:true}) });
        let deploymentSaved = false;
        if (!state.deploymentAccepted) {
            await acceptDeployment({state,context,globals,fetchImpl});
            state.accepted = false;
            deploymentSaved = true;
        }
        try {
            const response = await post('');
            if (!response.ok) throw failure();
            const result = await response.json();
            checkConsentAccount(globals,globals.__tavernSprintConsent,result);
            if (!hasCurrentAcceptance(result) || result.scope !== state.scope) throw failure();
            return {...result,mode:'server'};
        } catch (error) {
            if (deploymentSaved && error.code !== 'CONSENT_SCOPE_CHANGED') throw new Error('部署确认已保存，但个人确认未完成。请重试；个人优化仍未启用。', {cause:error});
            throw error;
        }
    }
    const settings = context.extensionSettings.tavernSprint ||= {};
    const previous = settings.consent;
    settings.consent = { version:TERMS_VERSION, accepted:true, acceptedAt:new Date().toISOString() };
    try { await saveNative(); }
    catch (error) { if (previous === undefined) delete settings.consent; else settings.consent = previous; throw error; }
    return {version:TERMS_VERSION,accepted:true,mode:'frontend'};
}

/** Stop only TavernSprint-owned work; keep all user data and other plugins. */
export async function stopConsentFeatures(globals = globalThis) {
    delete globals.__tavernSprintConsent;
    for (const name of ['ConsentAccepted','ActiveApiStatus','ChatDepth','MarkdownSpanScan','ChatRenderBatch','HelperEvents','HelperHtml']) globals[`__tavernSprint${name}`] = false;
    const owners = [globals[Symbol.for('tavern-sprint.runtime')], globals[Symbol.for('tavern-sprint.avatar-hints')], globals[Symbol.for('tavern-sprint.startup-templates')], globals[Symbol.for('tavern-sprint.startup-read-ahead')],
        ...['PrivateData','AssetCache','ChatRenderScheduler','ChatRenderStatus','PresetCatalog','QuickReplies','QuickReplyLifecycle','CharacterSearch','CharacterBackground','BackgroundGallery'].map(name => globals[`__tavernSprint${name}`])];
    globals.tavernSprintInit?.disable?.();
    await Promise.all(owners.map(owner => owner?.dispose?.()));
}

/** Suspend only our worker. A legacy worker needs a clean navigation boundary. */
export async function suspendConsentWorker(globals = globalThis) {
    const service = globals.navigator?.serviceWorker;
    const worker = service?.controller;
    const ours = value => value && new URL(value.scriptURL, globals.location.href).pathname === `${API}/asset-worker.js`;
    if (!ours(worker)) return {reloadRequired:false};
    const result = await new Promise(resolve => {
        const channel = new globals.MessageChannel();
        const timer = setTimeout(() => { channel.port1.close(); resolve(null); }, 1500);
        channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); resolve(event.data); };
        worker.postMessage({type:'tavern-sprint-consent-suspend'}, [channel.port2]);
    });
    if (result?.consentVersion === TERMS_VERSION && result.ok) return {reloadRequired:false};
    const registrations = await service.getRegistrations();
    for (const registration of registrations) {
        if ([registration.active,registration.waiting,registration.installing].some(ours)
            && [registration.active,registration.waiting,registration.installing].every(value => !value || ours(value))) await registration.unregister();
    }
    return {reloadRequired:true};
}
