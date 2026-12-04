const API = '/api/plugins/tavern-sprint';
const PREFIX = 'tavern-sprint-assets-v1-';
const BINDINGS = `${PREFIX}clients`;
const META = '/__tavern_sprint_assets__/';
const IDENTITY = new Set(['/api/users/login','/api/users/logout']);
const MAX_FILE = 32*1024*1024;
const MAX_BYTES = 256*1024*1024;

export function rangeResponse(response, header, ifRange) {
    if(!header || (ifRange && ifRange!==response.headers.get('etag')))return Promise.resolve(response);
    return (async()=>{
        const match=/^bytes=(\d*)-(\d*)$/.exec(header);
        if(!match||(!match[1]&&!match[2]))return response;
        const body=await response.arrayBuffer(),size=body.byteLength;
        let start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
        let end=match[1]?(match[2]?Math.min(size-1,Number(match[2])):size-1):size-1;
        const headers=new Headers(response.headers);headers.delete('content-encoding');headers.set('accept-ranges','bytes');
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size){headers.set('content-range',`bytes */${size}`);headers.set('content-length','0');return new Response(null,{status:416,headers});}
        headers.set('content-range',`bytes ${start}-${end}/${size}`);headers.set('content-length',String(end-start+1));
        return new Response(body.slice(start,end+1),{status:206,headers});
    })();
}
async function boundedBody(response,limit) {
    const reader=response.body?.getReader();if(!reader)return new Uint8Array();
    const chunks=[];let length=0;
    try {while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>limit){await reader.cancel();throw new Error('Static resource exceeds cache budget');}chunks.push(value);}}
    finally{reader.releaseLock();}
    const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}return bytes;
}
function normalizedResponse(bytes,response,item) {
    const headers=new Headers(response.headers);
    for(const key of ['content-encoding','content-range','transfer-encoding','set-cookie','vary'])headers.delete(key);
    headers.set('content-length',String(bytes.length));headers.set('cache-control','private, no-store');headers.set('accept-ranges','bytes');
    if(item)headers.set('etag',`"ts-${item.revision}"`);
    return new Response(bytes,{status:200,headers});
}
function sameRevision(a,b){return a?.revision===b?.revision;}

/** Requests retain their original URL; cache storage is partitioned by authenticated user. */
export function createAssetWorker({origin,fetchImpl=globalThis.fetch,cacheStorage=globalThis.caches,clients=globalThis.clients,registration=globalThis.registration,now=Date.now}={}) {
    const bindings=new Map(),opening=new Map(),reading=new Map(),inventories=new Map(),metrics={hits:0,misses:0,bytes:0};
    let epoch=0,activeNamespace,storageUnavailable=false,activeReads=0,identityChanges=0;
    const readWaiters=[],missingPages=new Set(),missingBindings=new Map();
    let retirement;
    const releaseRead=()=>{if(readWaiters.length)readWaiters.shift()();else activeReads--;};
    async function acquireRead(generation){if(activeReads<4)activeReads++;else await new Promise(resolve=>readWaiters.push(resolve));if(generation!==epoch){releaseRead();throw new Error('Asset cache identity changed');}}
    let storageWrites=Promise.resolve();
    const bindingKey=id=>`${origin}${META}client/${encodeURIComponent(id)}`;
    const key=(plan,item)=>`${origin}${META}body?source=${encodeURIComponent(item.url)}&revision=${encodeURIComponent(item.revision)}&bytes=${item.bytes}`;
    async function validClient(id){const client=await clients.get(id);return client&&new URL(client.url).origin===origin?client:null;}
    async function readPlan(){const response=await fetchImpl(`${origin}${API}/static-assets/plan`,{cache:'no-store',credentials:'same-origin'});if(!response.ok)throw Object.assign(new Error('Static resource plan unavailable'),{status:response.status});return response.json();}
    async function saveBinding(id,plan,generation=epoch){
        const write=storageWrites.catch(()=>{}).then(async()=>{
            if(generation!==epoch)return;
            const cache=await cacheStorage.open(BINDINGS);
            if(generation!==epoch)return;
            await cache.put(bindingKey(id),Response.json(plan));bindings.set(id,plan);
        });storageWrites=write;await write;
    }
    async function getBinding(id) {
        let generation=epoch;
        if(missingPages.has(id))return null;
        if(missingBindings.has(id))throw missingBindings.get(id);
        if(storageUnavailable||identityChanges)throw new Error('Local resource storage is unavailable');
        if(!id||!await validClient(id))return null;
        if(bindings.has(id))return bindings.get(id);
        if(!opening.has(id))opening.set(id,(async()=>{
            const cache=await cacheStorage.open(BINDINGS),stored=await cache.match(bindingKey(id));
            if(!stored){
                let retained=0;
                for(const request of await cache.keys()){
                    const previous=decodeURIComponent(new URL(request.url).pathname.split('/').at(-1));
                    if(await validClient(previous))retained++;
                    else {await cache.delete(request);bindings.delete(previous);}
                }
                if(retained>=64)return null;
            }
            try {
                // Worker restarts retain a page's code revision, not stale authentication.
                const current=await readPlan();
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                if(current?.version!==1||!Array.isArray(current.assets)||typeof current.namespace!=='string')throw new Error('Invalid resource cache plan');
                let plan=stored?await stored.json():current;
                if(plan.namespace!==current.namespace)plan=current;
                if(activeNamespace && activeNamespace!==current.namespace){
                    if(!await invalidate({purge:true}))throw new Error('Old account cache could not be cleared');
                    generation=epoch;
                }
                // This also removes orphan partitions left by Basic Auth account changes.
                for(const name of await cacheStorage.keys())if(name.startsWith(PREFIX)&&name!==BINDINGS&&name!==PREFIX+current.namespace)await cacheStorage.delete(name);
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                activeNamespace=current.namespace;
                await saveBinding(id,plan,generation);return plan;
            }catch(error){
                if(stored)error.boundPage=true;
                if(error.status===404){
                    if(stored)missingBindings.set(id,error);
                    else {missingPages.add(id);error.cleanup=retireMissingService();}
                }
                throw error;
            }
        })());
        const pending=opening.get(id);pending.finally(()=>{if(opening.get(id)===pending)opening.delete(id);}).catch(()=>{});
        return opening.get(id);
    }
    async function inventory(plan) {
        if(!inventories.has(plan.namespace))inventories.set(plan.namespace,(async()=>{
            const cache=await cacheStorage.open(PREFIX+plan.namespace),entries=new Map();
            for(const request of await cache.keys()) {
                const size=Number(new URL(request.url).searchParams.get('bytes'));
                if(Number.isSafeInteger(size)&&size>=0&&size<=MAX_FILE)entries.set(request.url,size);
                else await cache.delete(request);
            }
            return {cache,entries};
        })());
        return inventories.get(plan.namespace);
    }
    async function put(plan,item,response,generation=epoch) {
        const write=storageWrites.catch(()=>{}).then(async()=>{
            if(generation!==epoch||retirement)return;
            const {cache,entries}=await inventory(plan),target=key(plan,item);
            let bytes=[...entries.values()].reduce((sum,size)=>sum+size,0)-(entries.get(target)||0);
            const incoming=Number(response.headers.get('content-length'))||0;
            entries.delete(target);
            while((bytes+incoming>MAX_BYTES||entries.size>=2048)&&entries.size){const [old,size]=entries.entries().next().value;await cache.delete(old);entries.delete(old);bytes-=size;}
            if(generation!==epoch)return;
            await cache.put(target,response);entries.set(target,incoming);metrics.bytes=bytes+incoming;
        });storageWrites=write;return write;
    }
    async function body(plan,item) {
        const generation=epoch,url=key(plan,item);let stored;
        try{const {cache}=await inventory(plan);stored=await cache.match(url);}catch{metrics.storageFailures=(metrics.storageFailures||0)+1;}
        if(stored){metrics.hits++;return stored;}
        metrics.misses++;
        const jobKey=plan.namespace+'\0'+url;
        if(!reading.has(jobKey)) {
            const job=(async()=>{
                await acquireRead(generation);
                try {
                const search=new URLSearchParams({url:item.url,revision:item.revision,namespace:plan.namespace});
                const response=await fetchImpl(`${origin}${API}/static-assets/read?${search}`,{cache:'no-store',credentials:'same-origin'});
                if(response.status!==200)throw Object.assign(new Error('Static resource read failed'),{status:response.status});
                const bytes=await boundedBody(response,Math.min(MAX_FILE,item.bytes));
                if(bytes.length!==item.bytes)throw new Error('Static resource length changed');
                const result=normalizedResponse(bytes,response,item);
                try{await put(plan,item,result.clone(),generation);}catch{metrics.storageFailures=(metrics.storageFailures||0)+1;}if(generation!==epoch)throw new Error('Asset cache identity changed');return result;
                }finally{releaseRead();}
            })().finally(()=>reading.delete(jobKey));reading.set(jobKey,job);
        }
        return (await reading.get(jobKey)).clone();
    }
    async function invalidate({purge=false}={}) {
        epoch++;bindings.clear();opening.clear();inventories.clear();activeNamespace=undefined;
        await storageWrites.catch(()=>{});
        try {
            for(const name of await cacheStorage.keys())if(name===BINDINGS || (purge&&name.startsWith(PREFIX)))await cacheStorage.delete(name);
            storageUnavailable=false;delete metrics.storageError;return true;
        }catch(error){storageUnavailable=true;metrics.storageError=error.message||'Local resource cleanup failed';return false;}
    }
    async function clearBodies() {
        // Clearing downloaded bytes must not let an already executing page adopt
        // a different JavaScript/CSS revision on its next dynamic request.
        const clear=storageWrites.catch(()=>{}).then(async()=>{
            for(const name of await cacheStorage.keys())if(name.startsWith(PREFIX)&&name!==BINDINGS)await cacheStorage.delete(name);
            inventories.clear();metrics.hits=0;metrics.misses=0;metrics.bytes=0;
        });
        storageWrites=clear;await clear;
    }
    function retireMissingService() {
        if(retirement)return retirement;
        // Unregister only this worker. Existing controlled pages retain their
        // bindings until they leave, so uninstall cannot mix their code versions.
        const own=registration?.active?.scriptURL;
        const unregister=Promise.resolve().then(()=>{
            if(own && new URL(own,origin).href===`${origin}${API}/asset-worker.js`)return registration.unregister();
        });
        retirement=Promise.allSettled([unregister,clearBodies()]);
        return retirement;
    }
    async function external(request,plan,event) {
        const url=new URL(request.url),extension=/\.(?:m?js|css|woff2?|ttf|m4a|mp3|ogg|wav|webm|png|jpe?g|webp|svg|gif)$/i.test(url.pathname);
        if(!extension||url.protocol!=='https:'||request.credentials==='include'||request.headers.has('authorization'))return fetchImpl(request);
        // Only browser-readable, explicitly immutable public resources are retained.
        // Mutable remote code has no shared revision manifest, so it must validate normally.
        let cache,entries;try{({cache,entries}=await inventory(plan));}catch{return fetchImpl(request);}
        const storedKey=[...entries.keys()].find(value=>{const parsed=new URL(value);return parsed.searchParams.get('source')===request.url&&parsed.searchParams.get('revision')==='external';});
        let stored;try{stored=storedKey?await cache.match(storedKey):null;}catch{return fetchImpl(request);}
        if(stored && Number(stored.headers.get('x-tavern-sprint-expires'))>now()){metrics.hits++;return rangeResponse(stored,request.headers.get('range'),request.headers.get('if-range'));}
        const response=await fetchImpl(request);
        const control=response.headers.get('cache-control')||'',ttl=/max-age=(\d+)/i.exec(control);
        const vary=(response.headers.get('vary')||'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean);
        const age=Number(response.headers.get('age')||0),fresh=ttl?Number(ttl[1])-age:0;
        if(response.status!==200||response.type==='opaque'||!ttl||!/(?:^|,)\s*public\s*(?:,|$)/i.test(control)||!/(?:^|,)\s*immutable\s*(?:,|$)/i.test(control)||/private|no-store|no-cache/i.test(control)||vary.some(value=>value!=='accept-encoding')||!Number.isFinite(age)||age<0||fresh<=0)return response;
        const length=Number(response.headers.get('content-length'));
        if(!Number.isFinite(length)||length<=0||length>MAX_FILE)return response;
        const generation=epoch;
        const store=(async()=>{const bytes=await boundedBody(response.clone(),MAX_FILE);const result=normalizedResponse(bytes,response);result.headers.set('x-tavern-sprint-expires',String(now()+Math.min(fresh*1000,86400000)));await put(plan,{url:request.url,revision:'external',bytes:bytes.length},result,generation);})();
        event?.waitUntil(store.catch(()=>{}));return response;
    }
    async function handle(event) {
        const generation=epoch,request=event.request,url=new URL(request.url);
        if(url.origin===origin && IDENTITY.has(url.pathname) && request.method==='POST'){
            identityChanges++;
            const cleaning=invalidate({purge:true});event.waitUntil?.(cleaning);
            try{return await fetchImpl(request);}finally{identityChanges--;}
        }
        if(request.method!=='GET'||url.pathname.startsWith(API+'/'))return fetchImpl(request);
        const local=url.origin===origin;
        // These URLs are generated or overridden by ST middleware, not public files.
        if(local && ['/lib.js','/css/user.css'].includes(url.pathname))return fetchImpl(request);
        if(local && !['/script.js','/lib.js'].includes(url.pathname) && !['/scripts/','/css/','/lib/','/webfonts/'].some(prefix=>url.pathname.startsWith(prefix)))return fetchImpl(request);
        let plan;try{plan=await getBinding(event.clientId);}catch(error){
            if(error.cleanup)event.waitUntil?.(error.cleanup);
            if(!error.boundPage)return fetchImpl(request);
            (await validClient(event.clientId))?.postMessage({type:'tavern-sprint-assets-updated',changes:[{url:request.url,requiresReload:true,prepared:false,unavailable:true}]});
            return new Response('Resource cache identity could not be confirmed; refresh SillyTavern',{status:error.status||503});
        }
        if(!plan?.enabled)return fetchImpl(request);
        if(!local)return plan.external?external(request,plan,event):fetchImpl(request);
        const item=plan.assets.find(item=>item.url===url.pathname);if(!item)return fetchImpl(request);
        const compressedSilence=plan.silencePreload===true && item.url==='/scripts/extensions/third-party/Extension-Silence/silence.m4a';
        if(item.kind==='media' && request.headers.has('range') && !compressedSilence){
            // A tiny cold media Range must not wait for an entire MP3/video download.
            // Reuse complete cached bodies, otherwise retain the original native Range.
            let stored;try{const {cache}=await inventory(plan);stored=await cache.match(key(plan,item));}catch{}
            if(!stored || generation!==epoch)return fetchImpl(request);
            metrics.hits++;
            return rangeResponse(stored,request.headers.get('range'),request.headers.get('if-range'));
        }
        try {
            const response=await body(plan,item);
            if(generation!==epoch)return fetchImpl(request);
            if(event.resultingClientId)await saveBinding(event.resultingClientId,plan);
            return rangeResponse(response,request.headers.get('range'),request.headers.get('if-range'));
        }catch(error){
            if([401,403].includes(error.status))await invalidate({purge:true});
            if(error.status===409 || ['script','style','document','data'].includes(item.kind)){(await validClient(event.clientId))?.postMessage({type:'tavern-sprint-assets-updated',changes:[{url:item.url,requiresReload:true,prepared:false,unavailable:error.status!==409}]});return new Response('Resource revision unavailable; refresh SillyTavern',{status:error.status||503});}
            return fetchImpl(request);
        }
    }
    async function refresh(id) {
        const generation=epoch;
        const before=await getBinding(id),after=await readPlan();if(!before||before.namespace!==after.namespace){await invalidate({purge:true});return {changes:[],accountChanged:true};}
        if(generation!==epoch)return {changes:[],accountChanged:true};
        const previous=new Map(before.assets.map(item=>[item.url,item]));
        before.announced ||= {};
        const cache=await cacheStorage.open(PREFIX+before.namespace),changes=[];
        for(const item of after.assets) {
            const old=previous.get(item.url);if(!old||sameRevision(old,item)||!await cache.match(key(before,old)))continue;
            if(before.announced[item.url]===item.revision)continue;
            const requiresReload=['script','style','document','data'].includes(item.kind);
            let prepared=false;
            try{await body(after,item);prepared=true;if(!requiresReload){const index=before.assets.findIndex(value=>value.url===item.url);before.assets[index]=item;}}catch{}
            if(prepared)before.announced[item.url]=item.revision;
            changes.push({url:item.url,requiresReload,prepared});
        }
        const remaining=new Set(after.assets.map(item=>item.url));
        for(const old of before.assets)if(!remaining.has(old.url)&&before.announced[old.url]!=='removed'&&await cache.match(key(before,old))){before.announced[old.url]='removed';changes.push({url:old.url,requiresReload:true,prepared:false,removed:true});}
        if(generation!==epoch)return {changes:[],accountChanged:true};
        if(changes.length){await saveBinding(id,before,generation);(await validClient(id))?.postMessage({type:'tavern-sprint-assets-updated',changes});}
        return {changes};
    }
    async function message(event) {
        const generation=epoch;
        const id=event.source?.id,port=event.ports?.[0];if(!id||!await validClient(id))return;
        try {
            const {type,urls=[]}=event.data||{};
            if(type==='tavern-sprint-assets-clear'){await clearBodies();port?.postMessage({ok:true});return;}
            if(type==='tavern-sprint-assets-dispose'){bindings.delete(id);await (await cacheStorage.open(BINDINGS)).delete(bindingKey(id));port?.postMessage({ok:true});return;}
            if(type==='tavern-sprint-assets-refresh'){port?.postMessage({ok:true,...await refresh(id)});return;}
            const plan=await getBinding(id);
            if(generation!==epoch)throw new Error('Asset cache identity changed');
            if(type==='tavern-sprint-assets-prepare' && plan?.enabled) {
                const requested=new Set(urls.slice(0,2048)),queue=plan.assets.filter(item=>requested.has(item.url));
                const worker=async()=>{while(queue.length){try{await body(plan,queue.shift());}catch{}}};
                await Promise.all([worker(),worker()]);
            }
            port?.postMessage({ok:true,enabled:plan?.enabled,...metrics});
        }catch(error){port?.postMessage({ok:false,error:error.message});}
    }
    return {handle,message,refresh,invalidate,metrics};
}
if(typeof ServiceWorkerGlobalScope!=='undefined' && globalThis instanceof ServiceWorkerGlobalScope) {
    const runtime=createAssetWorker({origin:location.origin});
    self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
    self.addEventListener('fetch',event=>event.respondWith(runtime.handle(event)));
    self.addEventListener('message',event=>event.waitUntil(runtime.message(event)));
}
