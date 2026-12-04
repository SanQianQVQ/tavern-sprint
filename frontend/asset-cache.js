const WORKER = '/api/plugins/tavern-sprint/asset-worker.js';
const KEYS = ['assetCache','silencePreload','littleWhiteBoxPreload','externalAssetCache'];
export const assetCacheRequested = providers => KEYS.some(name=>providers?.[name]==='tavern');

/** The browser keeps its native module URLs, order, and HTTP authentication. */
export function installAssetCache({globals=globalThis,document=globals.document,signal}={}) {
    if(globals.__tavernSprintAssetCache)return globals.__tavernSprintAssetCache;
    let registration,closed=false,timer,refreshing;
    const state={supported:true,active:false,reason:'正在连接本地资源缓存',hits:0,misses:0,bytes:0};
    const service=globals.navigator?.serviceWorker;
    const isOurs=worker=>worker && new URL(worker.scriptURL,globals.location.href).pathname===WORKER;
    function changed(){globals.dispatchEvent?.(new globals.CustomEvent('tavern-sprint:asset-cache-status'));}
    async function request(type,extra={}) {
        if(closed)throw new DOMException('Resource cache closed','AbortError');
        const worker=service?.controller || registration?.active;
        if(!isOurs(worker))throw new Error('资源缓存尚未接管页面，请刷新后重试');
        return new Promise((resolve,reject)=>{
            const channel=new globals.MessageChannel();
            const timeout=globals.setTimeout(()=>finish(new Error('资源缓存操作超时')),120000);
            const abort=()=>finish(signal.reason);
            function finish(error,value){globals.clearTimeout(timeout);signal?.removeEventListener('abort',abort);channel.port1.close();channel.port2.close();if(error)reject(error);else resolve(value);}
            channel.port1.onmessage=event=>event.data?.ok?finish(null,event.data):finish(new Error(event.data?.error||'资源缓存操作失败'));
            signal?.addEventListener('abort',abort,{once:true});
            if(signal?.aborted){abort();return;}
            try { worker.postMessage({type,...extra},[channel.port2]); } catch(error) { finish(error); }
        });
    }
    const onMessage=event=>{
        if(event.data?.type!=='tavern-sprint-assets-updated'||closed)return;
        const changes=event.data.changes||[];if(!changes.length)return;
        state.pendingReload=changes.some(item=>item.requiresReload);
        const names=[...new Set(changes.map(item=>{try{return decodeURIComponent(new URL(item.url,globals.location.href).pathname.split('/').at(-1));}catch{return '资源';}}))].slice(0,4).join('、');
        const incomplete=changes.some(item=>item.prepared===false);
        const message=changes.some(item=>item.unavailable)?`${names} 当前无法读取固定版本，请重试或刷新酒馆页面。`:incomplete?`${names} 已变化，刷新酒馆后读取最新版本。`:state.pendingReload?`${names} 的缓存已更新，保存当前工作后刷新酒馆生效。`:`${names} 的缓存已更新，下次读取时生效。`;
        globals.toastr?.info(message,'TavernSprint 资源缓存',{escapeHtml:true});changed();
    };
    const focus=()=>{if(!closed&&document?.visibilityState!=='hidden'&&state.active)void runtime.refresh().catch(()=>{});};
    function schedule(){globals.clearTimeout(timer);if(closed)return;timer=globals.setTimeout(async()=>{try{if(document?.visibilityState!=='hidden')await runtime.refresh();}catch{}finally{schedule();}},10*60*1000);}
    const runtime={
        ready:null,
        snapshot:()=>({...state}),
        async prepare({modules=[],styles=[],providers={}}={}) {
            if(!await runtime.ready)return;
            const active=new Set(modules.map(url=>new URL(url,globals.location.href).pathname));
            const urls=[];
            if(providers.silencePreload==='tavern'&&[...active].some(url=>url.startsWith('/scripts/extensions/third-party/Extension-Silence/')))urls.push('/scripts/extensions/third-party/Extension-Silence/silence.m4a');
            if(providers.littleWhiteBoxPreload==='tavern'&&[...active].some(url=>url.startsWith('/scripts/extensions/third-party/LittleWhiteBox/'))) {
                // The built manifest and entry styles are needed before lazy app chunks.
                // Unopened applications remain lazy; their hashed chunks cache on actual use.
                urls.push('/scripts/extensions/third-party/LittleWhiteBox/dist/manifest.json',...styles.filter(url=>url.startsWith('/scripts/extensions/third-party/LittleWhiteBox/')));
            }
            if(urls.length){const result=await request('tavern-sprint-assets-prepare',{urls});Object.assign(state,{hits:result.hits,misses:result.misses,bytes:result.bytes});}
            changed();
        },
        async refresh(){if(!await runtime.ready)return;if(!refreshing)refreshing=request('tavern-sprint-assets-refresh').then(result=>{if(result.changes?.length)state.pendingReload=result.changes.some(item=>item.requiresReload);changed();return result;}).finally(()=>{refreshing=null;});return refreshing;},
        async clear(){await runtime.ready;await request('tavern-sprint-assets-clear');state.hits=0;state.misses=0;state.bytes=0;changed();},
        dispose(){if(closed)return;const worker=service?.controller||registration?.active;if(isOurs(worker))worker.postMessage({type:'tavern-sprint-assets-dispose'});closed=true;globals.clearTimeout(timer);service?.removeEventListener('message',onMessage);globals.removeEventListener?.('focus',focus);state.active=false;changed();},
    };
    globals.__tavernSprintAssetCache=runtime;
    runtime.ready=(async()=>{
        if(!globals.isSecureContext||!service||!globals.caches||!globals.MessageChannel)throw new Error('资源缓存需要 HTTPS（或 localhost）和支持 Service Worker 的浏览器');
        const registrations=await service.getRegistrations();
        const root=new URL('/',globals.location.href).href;
        if((service.controller&&!isOurs(service.controller))||registrations.some(item=>item.scope===root&&!isOurs(item.active||item.waiting||item.installing)))throw new Error('当前站点已有其他 Service Worker；未接管其缓存');
        // Chromium module-worker registration can omit HTTP auth and session cookies.
        // The server serves a standalone classic script; all routes remain authenticated.
        registration=await service.register(WORKER,{scope:'/',type:'classic',updateViaCache:'none'});
        if(!registration.active)await new Promise((resolve,reject)=>{
            const worker=registration.installing||registration.waiting;
            if(!worker){reject(new Error('资源缓存未完成注册'));return;}
            const timeout=globals.setTimeout(()=>done(new Error('资源缓存注册超时，请刷新后重试')),15000);
            const listener=()=>{if(worker.state==='activated')done();else if(worker.state==='redundant')done(new Error('资源缓存注册失败'));};
            function done(error){globals.clearTimeout(timeout);worker.removeEventListener('statechange',listener);error?reject(error):resolve();}
            worker.addEventListener('statechange',listener);listener();
        });
        if(closed)return false;
        const status=await request('tavern-sprint-assets-status');
        if(closed)return false;
        Object.assign(state,{active:status.enabled,reason:status.enabled?'本地资源缓存已连接':'本地资源缓存未启用',hits:status.hits,misses:status.misses,bytes:status.bytes});
        service.addEventListener('message',onMessage);globals.addEventListener?.('focus',focus);schedule();changed();return state.active;
    })().catch(error=>{
        state.supported=false;state.active=false;
        const message=String(error?.message||error);
        state.reason=/\b401\b|unauthori[sz]ed/i.test(message)
            ? '资源缓存未通过登录验证。请重新登录后刷新；若刚更新插件，请重启酒馆服务端。'
            : /register.*service.?worker|script evaluation failed/i.test(message)
                ? '资源缓存脚本未能启动。请同步更新前端与服务端插件，重启酒馆服务端后刷新页面。'
                : message;
        changed();return false;
    });
    signal?.addEventListener('abort',()=>runtime.dispose(),{once:true});
    globals.addEventListener?.('pagehide',()=>runtime.dispose(),{once:true});
    return runtime;
}
