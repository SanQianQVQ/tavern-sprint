const API='/api/plugins/tavern-sprint';
const READS={
    settings:{feature:'settingsStreaming',native:'/api/settings/get'},
    characters:{feature:'characterStreaming',native:'/api/characters/all'},
    'quick-replies':{feature:'settingsStreaming',native:'/api/settings/get'},
};
function characterBridgeAvailable(bridge) {
    return bridge?.installed === true && typeof bridge.characterListAccelerationEnabled === 'boolean'
        && typeof bridge.setCharacterListAccelerationEnabled === 'function';
}

export function settingsBridgeAvailable(bridge) {
    return bridge?.installed === true && typeof bridge.settingsAccelerationEnabled === 'boolean'
        && typeof bridge.setSettingsAccelerationEnabled === 'function';
}

export function settingsOwnershipTarget(providers) {
    const features = ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy', 'saveQueue'];
    const external = features.some(name => providers?.[name] === 'baibaoku');
    const tavern = features.some(name => providers?.[name] === 'tavern');
    if (external && tavern) throw new Error('柏宝库设置加速不能同时与 TavernSprint 设置读取、按需加载或保存队列启用。请统一这些项目的提供者，或将不接管的项目改为酒馆默认。');
    return external ? true : tavern ? false : undefined;
}

/** Settings reads and saves share one BaiBaoKu switch; its theme dependency must agree. */
export async function reconcileSettingsOwnership(providers, init, { globals = globalThis, fetchImpl = globals.fetch } = {}) {
    const enabled = settingsOwnershipTarget(providers);
    if (enabled === undefined) return;
    const checkCurrent = () => init.signal?.throwIfAborted();
    checkCurrent();
    const bridge = globals.__baibaokuEarlyBridge;
    if (bridge?.installed !== true && !enabled) return;
    if (!settingsBridgeAvailable(bridge)) throw new Error('柏宝库设置接口不可用，未切换读取方；请更新柏宝库后刷新重试');
    const response = await fetchImpl('/api/plugins/baibaoku/v1/fast-config', {
        method: 'POST', headers: init.headers, credentials: init.credentials, signal: init.signal, cache: 'no-store',
        body: JSON.stringify(enabled ? { settingsAccelerationEnabled: true }
            : { settingsAccelerationEnabled: false, lazyThemeLoadingEnabled: false }),
    });
    checkCurrent();
    if (!response.ok) throw new Error(`柏宝库配置保存失败 (${response.status})`);
    const result = await response.json();
    checkCurrent();
    if (result?.ok !== true || result.data?.settingsAccelerationEnabled !== enabled
        || (!enabled && result.data?.lazyThemeLoadingEnabled !== false)) throw new Error('柏宝库未确认设置加速及主题依赖开关，请保持当前页面并重试');
    bridge.setSettingsAccelerationEnabled(enabled);
    if (enabled && bridge.settingsAccelerationEnabled === false && globals[Symbol.for('tavern-sprint.runtime')]?.snapshot().companionReloadRequired) return { reloadRequired: true };
    if (bridge.settingsAccelerationEnabled !== enabled || (!enabled && bridge.lazyThemeLoadingEnabled !== false)) throw new Error('柏宝库当前页面未确认设置开关，请刷新后重试');
}

const TOOLKIT_CONTROLS = {
    lazyAvatars: { flag: 'characterListAvatarLazyLoadEnabled', id: 'bai_bai_toolkit_character_list_avatar_lazy_load_enabled', state: '__baiBaiToolkitCharacterListAvatarLazyLoad', field: 'enabled' },
    chatRendering: { flag: 'longChatDomRenderOptimizationEnabled', id: 'bai_bai_toolkit_long_chat_dom_render_optimization_enabled', state: 'longChatDomRenderOptimization', field: 'installed' },
};

/** Availability describes the live control, not a saved flag or a disabled extension. */
export function toolkitOwnershipAvailable(feature, { globals = globalThis } = {}) {
    const control = TOOLKIT_CONTROLS[feature];
    if (!control) return false;
    const input = globals.document?.getElementById(control.id);
    const state = globals.__baiBaiToolkitExtensionInstalled?.[control.state];
    return Boolean(input && !input.disabled && typeof state?.[control.field] === 'boolean');
}

/** Capture selected units; restore uses native handlers without another fast-config write. */
export function captureCompanionOwnership(providers, { globals = globalThis } = {}) {
    const restores = [], lifetime = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
    for (const [feature, control] of Object.entries(TOOLKIT_CONTROLS)) {
        if (!providers[feature] || providers[feature] === 'native') continue;
        const state = globals.__baiBaiToolkitExtensionInstalled?.[control.state];
        const enabled = state?.[control.field];
        if (typeof enabled !== 'boolean') continue;
        restores.push(() => {
            if (state[control.field] !== enabled) reconcileToolkitOwnership({ [feature]: enabled ? 'baibaixiang' : 'tavern' }, { globals });
        });
    }
    const bridge = globals.__baibaokuEarlyBridge;
    if (settingsOwnershipTarget(providers) !== undefined && settingsBridgeAvailable(bridge)) {
        const settings = bridge.settingsAccelerationEnabled, themes = bridge.lazyThemeLoadingEnabled;
        restores.push(() => {
            if (bridge.settingsAccelerationEnabled !== settings) bridge.setSettingsAccelerationEnabled(settings);
            if (typeof themes === 'boolean' && bridge.lazyThemeLoadingEnabled !== themes) bridge.setLazyThemeLoadingEnabled?.(themes);
            if (bridge.settingsAccelerationEnabled !== settings || typeof themes === 'boolean' && bridge.lazyThemeLoadingEnabled !== themes) throw new Error('柏宝库当前页面未确认设置开关，请刷新后重试');
        });
    }
    if ((providers.characterCatalog === 'baibaoku' || ['characterCatalog', 'characterStreaming'].some(name => providers[name] === 'tavern')) && characterBridgeAvailable(bridge)) {
        const enabled = bridge.characterListAccelerationEnabled;
        restores.push(() => { if (bridge.characterListAccelerationEnabled !== enabled) bridge.setCharacterListAccelerationEnabled(enabled); });
    }
    return {
        restore({ signal } = {}) {
            signal?.throwIfAborted(); lifetime?.throwIfAborted();
            const failures = [];
            for (const restore of restores) { try { restore(); } catch (error) { failures.push(error); } }
            if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('; '));
        },
    };
}

/** Use the toolkit's bound control: its settings live in a separate module object. */
export function reconcileToolkitOwnership(providers, { globals = globalThis } = {}) {
    for (const [feature, { flag, id, state: stateKey, field }] of Object.entries(TOOLKIT_CONTROLS)) {
        const provider = providers[feature];
        if (!provider || provider === 'native') continue;
        const state = globals.__baiBaiToolkitExtensionInstalled?.[stateKey];
        if (typeof state?.[field] !== 'boolean' && provider === 'tavern') continue;
        if (!toolkitOwnershipAvailable(feature, { globals })) throw new Error('柏宝箱运行设置接口不可用，请等待扩展就绪或更新后重试');
        const input = globals.document.getElementById(id);
        const enabled = provider === 'baibaixiang';
        input.checked = enabled;
        const event = new globals.Event('input', { bubbles: true });
        Object.defineProperty(event, Symbol.for('tavern-sprint.companion-handoff'), { value: input });
        input.dispatchEvent(event);
        const saved = (globals.extension_settings ?? globals.SillyTavern?.getContext?.()?.extensionSettings)?.baiBaiToolkit;
        if (saved?.[flag] !== enabled || state[field] !== enabled) {
            input.checked = state[field];
            throw new Error('柏宝箱未确认运行设置切换；已保留实际状态，请重试');
        }
    }
}

/** Only explicit character ownership may change BaiBaoKu's overlapping reader. */
export async function reconcileCharacterOwnership(plan, init, { globals = globalThis, fetchImpl = globals.fetch, force = false } = {}) {
    const lifetime = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
    const checkCurrent = () => { init.signal?.throwIfAborted(); lifetime?.throwIfAborted(); };
    checkCurrent();
    const providers = plan?.providers;
    const external = providers?.characterCatalog === 'baibaoku';
    const tavern = ['characterCatalog', 'characterStreaming'].some(name => providers?.[name] === 'tavern' && plan?.capabilities?.[name]?.supported === true);
    if (external && providers?.characterStreaming === 'tavern') throw new Error('柏宝库角色读取与 TavernSprint 角色分帧不能同时启用，请只选择一个读取方');
    if (!external && !tavern) return;
    const bridge = globals.__baibaokuEarlyBridge;
    if (bridge?.installed !== true && !external) return;
    if (!external && bridge.characterListAccelerationEnabled === false && (!force || !characterBridgeAvailable(bridge))) return;
    if (!characterBridgeAvailable(bridge)) throw new Error('柏宝库角色接口不可用，未切换读取方；请更新柏宝库或将角色读取改为酒馆默认后刷新');
    if (!force && bridge.characterListAccelerationEnabled === external) return;
    try {
        const response = await fetchImpl('/api/plugins/baibaoku/v1/fast-config', {
            method: 'POST', headers: init.headers, credentials: init.credentials, signal: init.signal || lifetime, cache: 'no-store',
            body: JSON.stringify({ characterListAccelerationEnabled: external }),
        });
        checkCurrent();
        if (!response.ok) throw new Error(`配置保存失败 (${response.status})`);
        const result = await response.json();
        checkCurrent();
        if (result?.ok !== true || result.data?.characterListAccelerationEnabled !== external) throw new Error('配置回包未确认角色读取开关');
        bridge.setCharacterListAccelerationEnabled(external);
        if (bridge.characterListAccelerationEnabled !== external) throw new Error('当前页面未确认角色读取开关');
    } catch (error) {
        if (error.name === 'AbortError') throw error;
        throw new Error(`柏宝库角色接管失败：${error.message}。未开始角色读取；请重试或调整角色读取方后刷新`, { cause: error });
    }
}

export function applyStartupOwnership(capabilities,globals=globalThis) {
    const result={...capabilities},bridge=globals.__baibaokuEarlyBridge;
    const available = characterBridgeAvailable(bridge);
    const active = bridge?.installed === true && bridge.characterListAccelerationEnabled === true;
    for (const feature of ['characterCatalog', 'characterStreaming']) {
        if (!result[feature]) continue;
        const capability = result[feature];
        result[feature] = { ...capability, underlyingSupported: capability.supported,
            providerAvailability: { baibaoku: { available, active, reason: available ? '' : '未检测到可切换的柏宝库角色读取接口' } },
        };
        if (active && capability.supported) result[feature] = { ...result[feature], supported: false, conflict: available,
            reason: available ? '柏宝库正在读取角色列表；选择 TavernSprint 并保存只关闭重叠的角色加速，其他功能保留' : '柏宝库正在读取角色列表，但缺少可切换接口；请更新柏宝库后重试',
        };
    }
    const settingsAvailable = settingsBridgeAvailable(bridge);
    const settingsActive = bridge?.installed === true && bridge.settingsAccelerationEnabled === true;
    for (const feature of ['settingsStreaming', 'quickReplyRead', 'presetLazy', 'quickReplyLazy']) {
        if (!result[feature]) continue;
        const capability = result[feature];
        result[feature] = { ...capability, underlyingSupported: capability.supported,
            providerAvailability: { baibaoku: { available: settingsAvailable, active: settingsActive } },
        };
        if (settingsActive && capability.supported) result[feature] = { ...result[feature], supported: false, conflict: settingsAvailable,
            reason: settingsAvailable ? '柏宝库正在读取设置；选择 TavernSprint 并保存只关闭重叠的设置加速及主题懒加载，刷新后生效'
                : '柏宝库正在读取设置，但缺少可切换接口；请更新柏宝库后刷新重试',
        };
    }
    return result;
}
export async function parseFrames(response,kind) {
    if(!['text/x-ndjson','application/x-ndjson'].includes(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()))throw new Error('Unexpected startup frame content type');
    if(!response.body)throw new Error('Startup response has no body');
    const reader=response.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
    const arrays=new Map(); let result,shape,started=false,ended=false,fields=0,items=0,fragments=[];
    const own=(key,value)=>Object.defineProperty(result,key,{value,enumerable:true,configurable:true,writable:true});
    function frame(line) {
        if(ended)throw new Error('Frame after end marker');
        const value=JSON.parse(line);
        if(!started) {
            if(value.type!=='start' || value.protocol!==1 || value.kind!==kind || !['object','array'].includes(value.shape))throw new Error('Invalid startup start frame');
            if(value.shape!==(kind==='characters'?'array':'object'))throw new Error('Unexpected startup root shape');
            shape=value.shape; result=shape==='array'?[]:{};started=true;return;
        }
        if(value.type==='field' || value.type==='array') {
            if(shape!=='object' || typeof value.key!=='string' || Object.hasOwn(result,value.key))throw new Error('Duplicate or invalid startup field');
            fields++;
            if(value.type==='array') {
                if(value.length!==null && (!Number.isSafeInteger(value.length)||value.length<0))throw new Error('Invalid array count');
                own(value.key,[]);arrays.set(value.key,value.length);
            } else {if(!Object.hasOwn(value,'value'))throw new Error('Missing startup field value');own(value.key,value.value);}
        } else if(value.type==='item') {
            if(!Object.hasOwn(value,'value'))throw new Error('Missing startup item value');
            const target=shape==='array'?result:arrays.has(value.key)?result[value.key]:null;
            if(!target || value.index!==target.length)throw new Error('Invalid startup item index');
            target.push(value.value);items++;
        } else if(value.type==='end') {
            if(value.fields!==fields || value.items!==items || !value.arrays || typeof value.arrays!=='object' || Object.keys(value.arrays).length!==arrays.size)throw new Error('Startup end count mismatch');
            for(const [key,length] of arrays)if(value.arrays[key]!==result[key].length || (length!==null && length!==result[key].length))throw new Error('Startup array count mismatch');
            ended=true;
        } else throw new Error('Unknown startup frame');
    }
    function text(chunk) {
        let start=0,index;
        while((index=chunk.indexOf('\n',start))!==-1) {
            fragments.push(chunk.slice(start,index));frame(fragments.join(''));fragments=[];start=index+1;
        }
        if(start<chunk.length)fragments.push(chunk.slice(start));
    }
    try {
        while(true) { const {value,done}=await reader.read();if(done)break;text(decoder.decode(value,{stream:true})); }
        text(decoder.decode());
        if(fragments.length || !ended)throw new Error('Startup stream missing complete end marker');
        return result;
    } catch(error) { await reader.cancel(error).catch(()=>{});throw error; }
    finally {reader.releaseLock();}
}
let preparedSettings;

/** Keep prefetch data private until getSettings reaches its original consumption point. */
export function prepareStartupSettings(init, options = {}) {
    const globals = options.globals || globalThis;
    const bridge = globals.__baibaokuEarlyBridge;
    if (bridge?.installed === true && bridge.settingsAccelerationEnabled === true) return false;
    if (preparedSettings) return true;
    preparedSettings = readStartupNow('settings', init, { ...options, activatePresets: async () => {} });
    preparedSettings.catch(() => {}); // Errors are observed at the native getSettings await.
    return true;
}
export function disposeStartupSettings() { preparedSettings = undefined; }
export async function readStartup(kind, init, options = {}) {
    if (kind !== 'settings' || !preparedSettings) return readStartupNow(kind, init, options);
    const pending = preparedSettings;
    preparedSettings = undefined;
    const result = await pending;
    if (result.data?.tavernSprintLazyPresets) {
        const activate = options.activatePresets || (await import('./preset-catalog.js')).activatePresetCatalog;
        await activate(result.data, { fetchImpl: options.fetchImpl || ((...args) => (options.globals || globalThis).fetch(...args)), getHeaders: () => init.headers });
    }
    return result;
}
async function readStartupNow(kind,init,{fetchImpl,planPromise=globalThis.__tavernSprintPlan,activatePresets,globals=globalThis}={}) {
    if (fetchImpl === undefined) fetchImpl = (...args) => globals.fetch(...args);
    const read=READS[kind]; if(!read)throw new Error('Unknown startup read');
    const lifetime=kind==='characters' ? globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal : undefined;
    const checkCurrent=()=>{if(kind==='characters'){init.signal?.throwIfAborted();lifetime?.throwIfAborted();}};
    const request=kind==='characters' ? {...init,signal:init.signal || lifetime} : init;
    checkCurrent();
    let plan;
    if(planPromise) {
        try {plan=await planPromise;}
        catch(error) {if(error.status!==404 && error.status!==503)throw error;}
    }
    else {
        const response=await fetchImpl(`${API}/config`,{cache:'no-store',signal:request.signal});
        checkCurrent();
        if(response.status===404 || response.status===503)plan=null;
        else if(!response.ok)return {response,data:undefined};
        else plan=await response.json();
    }
    checkCurrent();
    if(kind==='characters')await reconcileCharacterOwnership(plan,request,{globals,fetchImpl});
    checkCurrent();
    const bridge=globals.__baibaokuEarlyBridge;
    const thirdParty=bridge?.installed===true && (kind==='characters' ? bridge.characterListAccelerationEnabled===true : bridge.settingsAccelerationEnabled===true);
    const lazyPresets=!thirdParty && kind==='settings' && plan?.providers?.presetLazy==='tavern' && plan?.capabilities?.presetLazy?.supported===true;
    let enabled=!thirdParty && plan?.providers?.[read.feature]==='tavern' && plan?.capabilities?.[read.feature]?.supported===true;
    const quickOnly=!thirdParty && kind==='quick-replies' && plan?.providers?.quickReplyRead==='tavern' && plan?.capabilities?.quickReplyRead?.supported===true;
    // The core private settings stream deliberately omits QR; opting out of QR
    // optimization must still use the complete native response.
    if(kind==='quick-replies' && !quickOnly)enabled=false;
    const frameKind=kind;
    const target=lazyPresets?`${API}/startup/settings-lazy`:enabled?`${API}/startup/${frameKind}`:quickOnly?`${API}/quick-replies`:read.native;
    let response=await fetchImpl(target,kind==='characters' && enabled ? {...request,redirect:'error'} : request),fellBack=false;
    checkCurrent();
    if(kind==='characters' && enabled && (response.status===404 || response.status===503)) {
        await response.body?.cancel();
        throw new Error(`角色分帧读取不可用 (${response.status})，未改读完整角色；请检查服务器插件后重试`);
    }
    if(target!==read.native && (response.status===404 || response.status===503)) {
        await response.body?.cancel();fellBack=true;
        response=await fetchImpl(read.native,init);
    }
    if(!response.ok)return {response,data:undefined};
    const data=(enabled || lazyPresets) && !fellBack && !response.redirected
        ? await parseFrames(response,frameKind) : await response.json();
    checkCurrent();
    if(lazyPresets && !fellBack && !response.redirected) {
        data.tavernSprintLazyPresets=true;
        const activate=activatePresets || (await import('./preset-catalog.js')).activatePresetCatalog;
        await activate(data,{fetchImpl,getHeaders:()=>init.headers});
    }
    // A worker can conceal redirects in Resource Timing. Record the completed read, not the URL request.
    const direct = target !== read.native && !fellBack && response.redirected === false;
    const key = Symbol.for('tavern-sprint.startup-read-status');
    if (direct || globals[key]) {
        (globals[key] ??= {})[kind === 'quick-replies' ? 'quickReplyRead' : read.feature] = direct;
    }
    return {response,data};
}
