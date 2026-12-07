import { getI18n } from './i18n.js';
import { ASSET_CACHE_FEATURES } from '../shared/features.js';

const WORKER = '/api/plugins/tavern-sprint/asset-worker.js';
export const assetCacheRequested = providers => providers?.mvuPreload==='tavern' || ASSET_CACHE_FEATURES.some(name=>providers?.[name]==='tavern');

/** The browser keeps its native module URLs, order, and HTTP authentication. */
export function installAssetCache({globals=globalThis,document=globals.document,signal,connectOnly=false}={}) {
    const existingRuntime=globals.__tavernSprintAssetCache;
    if(existingRuntime && (!existingRuntime.snapshot().closed || globals.__tavernSprintConsentAccepted===false))return existingRuntime;
    let registration,closed=false,timer,externalTimer,noticeTimer,thumbnailTimer,refreshing,identityChanged=false,managedWorker;
    const t=getI18n(globals).t, externalNotices=new Map();
    const requests=new Set();
    const state={supported:true,active:false,reason:'正在连接本地资源缓存',hits:0,misses:0,bytes:0};
    const service=globals.navigator?.serviceWorker;
    const isOurs=worker=>worker && new URL(worker.scriptURL,globals.location.href).pathname===WORKER;
    function changed(){globals.dispatchEvent?.(new globals.CustomEvent('tavern-sprint:asset-cache-status'));}
    const currentWorker=()=>service?.controller || registration?.active;
    function checkLive(operationSignal) {
        if(closed)throw new DOMException('Resource cache closed','AbortError');
        signal?.throwIfAborted();operationSignal?.throwIfAborted();
        if(identityChanged)throw new Error('用户身份已变化，请刷新页面后管理缓存');
    }
    function checkOwnership(candidate) {
        if((service.controller&&!isOurs(service.controller))||[candidate?.active,candidate?.waiting,candidate?.installing].some(worker=>worker&&!isOurs(worker)))throw new Error('当前站点已有其他 Service Worker；未接管其缓存');
    }
    function rootRegistration(registrations) {
        const root=new URL('/',globals.location.href).href;
        const candidates=registrations.filter(item=>item.scope===root);
        checkOwnership();
        for(const candidate of candidates)checkOwnership(candidate);
        return candidates[0];
    }
    // Browser registration jobs cannot be cancelled, but callers can stop waiting.
    // Keep late fulfillment local: only the still-live caller may start the next job.
    function waitForBrowser(start,operationSignal) {
        checkLive(operationSignal);
        return new Promise((resolve,reject)=>{
            let finished=false;
            const abort=()=>finish(operationSignal.reason);
            function finish(error,value) {
                if(finished)return;finished=true;requests.delete(finish);
                operationSignal?.removeEventListener('abort',abort);
                error?reject(error):resolve(value);
            }
            requests.add(finish);operationSignal?.addEventListener('abort',abort,{once:true});
            try{Promise.resolve(start()).then(value=>finish(null,value),error=>finish(error));}
            catch(error){finish(error);}
        });
    }
    function registrationError(error) {
        const message=String(error?.message||error);
        return /\b401\b|unauthori[sz]ed/i.test(message)
            ? '资源缓存未通过登录验证。请重新登录后刷新；若刚更新插件，请重启酒馆服务端。'
            : /(?:register|update).*service.?worker|script evaluation failed/i.test(message)
                ? '资源缓存脚本未能启动。请同步更新前端与服务端插件，重启酒馆服务端后刷新页面。'
                : message;
    }
    function waitForWorker(worker,{activated=false,operationSignal}={}) {
        return new Promise((resolve,reject)=>{
            let finished=false;
            const timeout=globals.setTimeout(()=>finish(new Error('资源缓存注册超时，请刷新后重试')),15000);
            const abort=()=>finish(operationSignal.reason);
            const listener=()=>{
                if(worker.state==='activated'||(!activated&&['installed','activating'].includes(worker.state)))finish();
                else if(worker.state==='redundant')finish(new Error('资源缓存注册失败'));
            };
            function finish(error){
                if(finished)return;finished=true;requests.delete(finish);globals.clearTimeout(timeout);worker.removeEventListener('statechange',listener);operationSignal?.removeEventListener('abort',abort);
                error?reject(error):resolve();
            }
            requests.add(finish);worker.addEventListener('statechange',listener);operationSignal?.addEventListener('abort',abort,{once:true});
            if(operationSignal?.aborted)abort();else if(closed)finish(new DOMException('Resource cache closed','AbortError'));else listener();
        });
    }
    function waitForController() {
        checkLive();
        return new Promise((resolve,reject)=>{
            let finished=false;
            const timeout=globals.setTimeout(()=>finish(new Error('资源缓存接管超时，使用酒馆原生预加载')),15000);
            const listener=()=>{
                try { checkLive();checkOwnership(registration); }
                catch(error){finish(error);return;}
                if(isOurs(service.controller))finish(null,service.controller);
            };
            function finish(error,worker){
                if(finished)return;finished=true;requests.delete(finish);
                globals.clearTimeout(timeout);service.removeEventListener('controllerchange',listener);
                error?reject(error):resolve(worker);
            }
            requests.add(finish);service.addEventListener('controllerchange',listener);listener();
        });
    }
    async function managementWorker(operationSignal) {
        checkLive(operationSignal);
        const worker=currentWorker();
        if(managedWorker===worker)return {worker};
        let result=await request('tavern-sprint-assets-manage',{action:'summary'},{worker,operationSignal});
        if(result.managementVersion===1){managedWorker=worker;return {worker,result};}
        // Updating an existing registration also upgrades legacy module workers to
        // the authenticated classic script. Never install in a missing connect-only session.
        const existing=rootRegistration(await waitForBrowser(()=>service.getRegistrations(),operationSignal));
        checkLive(operationSignal);
        if(!existing)throw new Error('资源缓存未启用；管理面板不会安装 Service Worker');
        try{
            registration=await waitForBrowser(()=>service.register(WORKER,{scope:'/',type:'classic',updateViaCache:'none'}),operationSignal);
            checkLive(operationSignal);checkOwnership(registration);
            await waitForBrowser(()=>registration.update(),operationSignal);
        }
        catch(error){
            checkLive(operationSignal);
            if(error.name==='AbortError')throw error;
            throw new Error(registrationError(error));
        }
        checkLive(operationSignal);
        if(registration.installing)await waitForWorker(registration.installing,{operationSignal});
        checkLive(operationSignal);
        const next=currentWorker();
        if(next!==worker){
            result=await request('tavern-sprint-assets-manage',{action:'summary'},{worker:next,operationSignal});
            if(result.managementVersion===1){managedWorker=next;return {worker:next,result};}
        }
        // Keep native activation: forcibly replacing a running worker can overlap
        // writes and invalidate the old pages' fixed resource-version bindings.
        if(registration.waiting)throw new Error('新版资源缓存已安装，等待旧页面关闭。请保存工作，关闭本站所有页面（包括当前页），再重新打开；仅刷新页面无法完成更新。');
        throw new Error('资源缓存脚本仍不支持缓存管理。请同步更新前端与服务端插件，重启酒馆服务端后重试。');
    }
    async function request(type,extra={}, {onProgress,operationSignal,worker=currentWorker()}={}) {
        checkLive(operationSignal);
        if(!isOurs(worker))throw new Error('资源缓存尚未接管页面，请刷新后重试');
        return new Promise((resolve,reject)=>{
            const channel=new globals.MessageChannel();let timeout,finished=false,completed=-1;
            const abort=()=>finish(operationSignal?.aborted?operationSignal.reason:signal.reason);
            const reset=()=>{globals.clearTimeout(timeout);timeout=globals.setTimeout(()=>finish(Object.assign(new Error('资源缓存操作超时：连续 120 秒未收到进度，结果未确认，后台可能仍在更新；请稍后刷新库存'),{code:'ASSET_CACHE_TIMEOUT'})),120000);};
            function finish(error,value){
                if(finished)return;finished=true;requests.delete(finish);globals.clearTimeout(timeout);
                signal?.removeEventListener('abort',abort);operationSignal?.removeEventListener('abort',abort);
                if (error && type === 'tavern-sprint-mvu-prepare') channel.port1.postMessage({cancel:true});
                channel.port1.onmessage=null;channel.port1.close();channel.port2.close();
                if(error)reject(error);else resolve(value);
            }
            requests.add(finish);reset();
            channel.port1.onmessage=event=>{
                if(finished||closed||identityChanged)return;
                const data=event.data;
                if(data?.type==='tavern-sprint-assets-progress') {
                    if(!Number.isInteger(data.completed)||!Number.isInteger(data.total)||data.completed<=completed||data.completed<0||data.total<data.completed||data.total>2048)return;
                    completed=data.completed;reset();
                    onProgress?.({completed:data.completed,total:data.total,updatedEntries:data.updatedEntries,failedEntries:data.failedEntries});
                    return;
                }
                data?.ok?finish(null,data):finish(Object.assign(new Error(data?.error||'资源缓存操作失败'),{...(['MVU_TIMEOUT','MVU_NETWORK'].includes(data?.code)?{code:data.code}:{}),...(Number.isInteger(data?.httpStatus)&&data.httpStatus>=100&&data.httpStatus<=599?{httpStatus:data.httpStatus}:{}),...(Number.isFinite(data?.receivedBytes)&&data.receivedBytes>=0?{receivedBytes:data.receivedBytes}:{})}));
            };
            signal?.addEventListener('abort',abort,{once:true});operationSignal?.addEventListener('abort',abort,{once:true});
            if(signal?.aborted||operationSignal?.aborted){abort();return;}
            try { worker.postMessage({type,...extra},[channel.port2]); } catch(error) { finish(error); }
        });
    }
    function resourceName(item) {try{return decodeURIComponent(new URL(item.url,globals.location.href).pathname.split('/').at(-1));}catch{return t('资源');}}
    function queueExternalNotices(changes) {
        for(const item of changes) {
            externalNotices.set(item.url,{...item,phase:item.phase ?? 'updated'});
            if(externalNotices.size>64)externalNotices.delete(externalNotices.keys().next().value);
        }
        if(noticeTimer || !externalNotices.size)return;
        noticeTimer=globals.setTimeout(()=>{
            noticeTimer=undefined;if(closed||identityChanged)return;
            const batch=[...externalNotices.values()];externalNotices.clear();
            const names=(phase,kind)=>[...new Set(batch.filter(item=>item.phase===phase && (!kind || item.changeKind===kind)).map(resourceName))].slice(0,4).join('、');
            const messages=[];
            const updating=names('updating','changed'),unverifiable=names('updating','unverifiable'),failed=names('failed');
            if(updating)messages.push(t`${updating} 检测到可读资源变化，正在更新缓存。`);
            if(unverifiable)messages.push(t`${unverifiable} 已重新获取不透明资源，正在替换缓存；内容变化无法确认。`);
            if(failed)messages.push(t`${failed} 外部缓存更新未完成，请稍后重试。`);
            const changedNames=names('updated','changed'),opaqueNames=names('updated','unverifiable');
            if(changedNames)messages.push(t`${changedNames} 的外部缓存已更新；已比较正文并确认变化。`);
            if(opaqueNames)messages.push(t`${opaqueNames} 的外部资源已重新获取，但浏览器不允许比较正文，无法确认内容是否变化。`);
            if(changedNames || opaqueNames)messages.push(t(batch.some(item=>item.phase==='updated' && item.requiresReload) ? '保存工作后强制刷新页面；已加载的内容不会自动替换。' : '已加载的内容不会自动替换；保存工作后刷新或重新加载对应内容。'));
            if(messages.length)globals.toastr?.info(messages.join(' '),'TavernSprint',{escapeHtml:true});
        },250);
    }
    const onMessage=event=>{
        if(closed)return;
        if(event.data?.type==='tavern-sprint-thumbnail-status' && !identityChanged){
            state.thumbnails=event.data.stats;
            if(!thumbnailTimer)thumbnailTimer=globals.setTimeout(()=>{thumbnailTimer=undefined;globals.dispatchEvent?.(new globals.CustomEvent('tavern-sprint:thumbnail-cache-status'));},150);
            return;
        }
        if(event.data?.type==='tavern-sprint-assets-identity-changed'){
            (globals[Symbol.for('tavern-sprint.extension-session')] ??= new AbortController()).abort();
            globals.tavernSprintInit?.dispose?.();
            state.thumbnails=undefined;globals.clearTimeout(thumbnailTimer);
            identityChanged=true;globals.clearTimeout(timer);globals.clearTimeout(externalTimer);globals.clearTimeout(noticeTimer);
            for(const finish of [...requests])finish(new Error('用户身份已变化，缓存操作结果未确认，请刷新页面'));
            state.active=false;state.reason='用户身份已变化，请刷新页面';changed();return;
        }
        if(event.data?.type!=='tavern-sprint-assets-updated'||identityChanged)return;
        const allChanges=event.data.changes||[];if(!allChanges.length)return;
        state.pendingReload ||= allChanges.some(item=>(item.phase ?? 'updated')==='updated' && item.requiresReload);
        queueExternalNotices(allChanges.filter(item=>item.external));
        const changes=allChanges.filter(item=>!item.external);
        if(!changes.length){changed();return;}
        const names=[...new Set(changes.map(item=>{try{return decodeURIComponent(new URL(item.url,globals.location.href).pathname.split('/').at(-1));}catch{return '资源';}}))].slice(0,4).join('、');
        const incomplete=changes.some(item=>item.prepared===false);
        const message=changes.some(item=>item.unavailable)?`${names} 当前无法读取固定版本，请重试或刷新酒馆页面。`:incomplete?`${names} 已变化，刷新酒馆后读取最新版本。`:state.pendingReload?`${names} 的缓存已更新，保存当前工作后刷新酒馆生效。`:`${names} 的缓存已更新，下次读取时生效。`;
        globals.toastr?.info(message,'TavernSprint 资源缓存',{escapeHtml:true});changed();
    };
    const onControllerChange=()=>{managedWorker=undefined;};
    const focus=()=>{if(!closed&&document?.visibilityState!=='hidden'&&state.active)void runtime.refresh().catch(()=>{});};
    function schedule(){globals.clearTimeout(timer);if(closed||identityChanged)return;timer=globals.setTimeout(async()=>{try{if(document?.visibilityState!=='hidden')await runtime.refresh();}catch{}finally{schedule();}},10*60*1000);}
    function scheduleExternal(){
        globals.clearTimeout(externalTimer);if(closed||identityChanged||!state.active)return;
        externalTimer=globals.setTimeout(async()=>{
            try{if(document?.visibilityState!=='hidden'&&state.active)await request('tavern-sprint-assets-external-refresh');}catch{}finally{scheduleExternal();}
        },60000);
    }
    const runtime={
        ready:null,
        snapshot:()=>({...state,closed}),
        async prepare({core=[],modules=[],styles=[],providers={}}={}) {
            if(!await runtime.ready)return;
            const active=new Set(modules.map(url=>new URL(url,globals.location.href).pathname));
            const urls=providers.assetCache==='tavern'?core.map(value=>new URL(value,globals.location.href)).filter(url=>url.origin===new URL(globals.location.href).origin&&/\.m?js$/.test(url.pathname)).map(url=>url.pathname):[];
            if(providers.silencePreload==='tavern'&&[...active].some(url=>url.startsWith('/scripts/extensions/third-party/Extension-Silence/')))urls.push('/scripts/extensions/third-party/Extension-Silence/silence.m4a');
            if(providers.littleWhiteBoxPreload==='tavern'&&[...active].some(url=>url.startsWith('/scripts/extensions/third-party/LittleWhiteBox/'))) {
                // The built manifest and entry styles are needed before lazy app chunks.
                // Unopened applications remain lazy; their hashed chunks cache on actual use.
                urls.push('/scripts/extensions/third-party/LittleWhiteBox/dist/manifest.json',...styles.filter(url=>url.startsWith('/scripts/extensions/third-party/LittleWhiteBox/')));
            }
            if(urls.length){const result=await request('tavern-sprint-assets-prepare',{urls:[...new Set(urls)]});Object.assign(state,{hits:result.hits,misses:result.misses,bytes:result.bytes});}
            changed();
        },
        async refreshThumbnail(thumbnail) {
            if(!await runtime.ready)return;
            const result=await request('tavern-sprint-thumbnail-refresh',{thumbnail});
            state.thumbnails=result.thumbnails;return result;
        },
        async refreshStats() {
            if(!await runtime.ready || !state.active)return;
            const result=await request('tavern-sprint-assets-status');
            Object.assign(state,{hits:result.hits,misses:result.misses,bytes:result.bytes,thumbnails:result.thumbnails});
            return runtime.snapshot();
        },
        async warmMvu(url,{refreshMode='auto',byteBudget,signal:operationSignal}={}) {
            if (!await runtime.ready) throw new Error(state.reason);
            checkLive(operationSignal);
            const status = await request('tavern-sprint-assets-status',{}, {operationSignal});
            if (status.mvuCacheVersion !== 1) throw new Error('MVU 插件缓存需要更新服务端并关闭旧页面后重新打开');
            const result = await request('tavern-sprint-mvu-prepare',{url,refreshMode,byteBudget},{operationSignal});
            if (result.stored !== true) throw new Error('MVU 资源未保存到插件缓存');
            return result;
        },
        async refresh(){if(!await runtime.ready)return;if(!refreshing)refreshing=request('tavern-sprint-assets-refresh').then(result=>{if(result.changes?.length)state.pendingReload ||= result.changes.some(item=>(item.phase ?? 'updated')==='updated' && item.requiresReload);changed();return result;}).finally(()=>{refreshing=null;});return refreshing;},
        async manage(action,options={}) {
            await runtime.ready;
            if(!state.supported)throw new Error(state.reason);
            const {signal:operationSignal,onProgress,...input}=options;
            operationSignal?.throwIfAborted();
            const {worker,result:summary}=await managementWorker(operationSignal);
            operationSignal?.throwIfAborted();
            const result=action==='summary'&&summary?summary:await request('tavern-sprint-assets-manage',{action,...input},{onProgress,operationSignal,worker});
            if(result.managementVersion!==1)throw new Error('资源缓存脚本仍不支持缓存管理。请同步更新前端与服务端插件，重启酒馆服务端后重试。');
            operationSignal?.throwIfAborted();
            if(result.requiresReload)state.pendingReload=true;
            changed();return result;
        },
        async reportSources(entries, { signal: operationSignal } = {}) {
            if (!await runtime.ready || !state.sourceTracking) return;
            checkLive(operationSignal);
            return request('tavern-sprint-assets-sources', { entries }, { operationSignal });
        },
        async clear(){const result=await runtime.manage('remove',{target:{level:'default'}});state.bytes=Math.max(0,state.bytes-(result.removedBytes||0));if(result.requiresReload)state.pendingReload=true;changed();return result;},
        dispose(){if(closed)return;const worker=service?.controller||registration?.active;closed=true;try{if(isOurs(worker))worker.postMessage({type:'tavern-sprint-assets-dispose'});}catch{};for(const finish of [...requests])finish(signal?.reason || new DOMException('Resource cache closed','AbortError'));globals.clearTimeout(timer);globals.clearTimeout(externalTimer);globals.clearTimeout(noticeTimer);globals.clearTimeout(thumbnailTimer);service?.removeEventListener('message',onMessage);service?.removeEventListener('controllerchange',onControllerChange);globals.removeEventListener?.('focus',focus);state.active=false;changed();},
    };
    globals.__tavernSprintAssetCache=runtime;
    runtime.ready=(async()=>{
        if(!globals.isSecureContext||!service||!globals.caches||!globals.MessageChannel)throw new Error('资源缓存需要 HTTPS（或 localhost）和支持 Service Worker 的浏览器');
        const existing=rootRegistration(await waitForBrowser(()=>service.getRegistrations()));
        checkLive();
        // Chromium module-worker registration can omit HTTP auth and session cookies.
        // The server serves a standalone classic script; all routes remain authenticated.
        registration=connectOnly?existing:await waitForBrowser(()=>service.register(WORKER,{scope:'/',type:'classic',updateViaCache:'none'}));
        checkLive();checkOwnership(registration);
        if(!registration)throw new Error('资源缓存未启用；管理面板不会安装 Service Worker');
        if(!registration.active){
            const worker=registration.installing||registration.waiting;
            if(!worker)throw new Error('资源缓存未完成注册');
            await waitForWorker(worker,{activated:true});
        }
        if(closed)return false;
        // An activated registration can still be awaiting clients.claim(). Only
        // its actual controller can intercept this page's upcoming preloads.
        const worker=connectOnly?currentWorker():await waitForController();
        const status=await request('tavern-sprint-assets-status',{}, {worker});
        if(closed)return false;
        if(!connectOnly&&service.controller!==worker)throw new Error('资源缓存连接已变化，使用酒馆原生预加载');
        Object.assign(state,{sourceTracking:status.sourceTracking===true,active:status.enabled,reason:status.enabled?'本地资源缓存已连接':'本地资源缓存未启用',hits:status.hits,misses:status.misses,bytes:status.bytes,thumbnails:status.thumbnails});
        service.addEventListener('message',onMessage);service.addEventListener('controllerchange',onControllerChange);globals.addEventListener?.('focus',focus);schedule();scheduleExternal();changed();return state.active;
    })().catch(error=>{
        state.supported=false;state.active=false;
        state.reason=registrationError(error);
        changed();return false;
    });
    signal?.addEventListener('abort',()=>runtime.dispose(),{once:true});
    globals.addEventListener?.('pagehide',()=>runtime.dispose(),{once:true});
    return runtime;
}
