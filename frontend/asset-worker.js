const API = '/api/plugins/tavern-sprint';
const PREFIX = 'tavern-sprint-assets-v1-';
const BINDINGS = `${PREFIX}clients`;
const POLICIES = 'tavern-sprint-asset-policies-v1';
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
    let storageWrites=Promise.resolve(), pinsReady;
    const clientPins=new Map(), namespacePins=new Map(), assetMaps=new WeakMap();
    const currentGeneration = generation => { if (generation !== epoch) throw new Error('Asset cache identity changed'); };
    const inventorySession=`${now()}-${Math.random()}`;
    const bindingKey=id=>`${origin}${META}client/${encodeURIComponent(id)}`;
    const key=(plan,item)=>`${origin}${META}body?source=${encodeURIComponent(item.url)}&revision=${encodeURIComponent(item.revision)}&bytes=${item.bytes}`;
    const controlKey = `${origin}${META}control`;
    const policyAddress = plan => `${origin}${META}policy/${encodeURIComponent(plan.namespace)}`;
    const codeKind = item => ['script', 'style', 'document', 'data'].includes(item.kind);
    const defaults = { ttlMs: 86400000, behavior: 'cache', cdnProvider: 'none', customLabel: '' };
    const operation = () => ({ removedEntries: 0, removedBytes: 0, deferredEntries: 0, deferredBytes: 0, updatedEntries: 0, requiresReload: false, failures: [] });
    function descriptor(url) {
        const parsed = new URL(url, origin), extension = parsed.origin === origin && parsed.pathname.match(/^\/scripts\/extensions\/third-party\/([^/]+)\//);
        const categoryId = parsed.origin !== origin ? 'external' : extension ? 'extensions' : 'static';
        return { id: JSON.stringify(['asset', parsed.origin === origin ? parsed.pathname : parsed.href]), categoryId,
            groupId: extension ? decodeURIComponent(extension[1]) : null, path: parsed.origin === origin ? parsed.pathname : parsed.href,
            label: decodeURIComponent(parsed.pathname.split('/').at(-1)) || parsed.hostname };
    }
    const targetKey = target => target.level === 'default' ? 'default' : JSON.stringify([target.level, target.id]);
    function policyFor(state, item) {
        const result = { ...defaults }, source = Object.fromEntries(Object.keys(defaults).map(key => [key, 'default']));
        for (const target of [{ level: 'default' }, { level: 'category', id: item.categoryId }, { level: 'item', id: item.id }]) {
            for (const [name, value] of Object.entries(state.policies[targetKey(target)] || {})) { result[name] = value; source[name] = target.level; }
        }
        return { ...result, source };
    }
    function validateTarget(target) {
        if (!target || !['default', 'category', 'item'].includes(target.level)) throw new Error('无效的缓存目标');
        if (target.level === 'category' && !['worlds', 'presets', 'extensions', 'static', 'external'].includes(target.id)) throw new Error('无效的缓存分类');
        if (target.level === 'item' && (typeof target.id !== 'string' || target.id.length > 8192)) throw new Error('无效的缓存项目');
    }
    const selected = (target, item) => target.level === 'default' || (target.level === 'category' ? target.id === item.categoryId : target.id === item.id);
    // Mutation fences are fixed-size records. Per-resource timestamps and deferred
    // deletion markers live in separate empty entries, enumerable without body reads.
    async function saveControl(data) { currentGeneration(data.epoch);await data.cache.put(controlKey, Response.json({ generation: data.state.generation, inventory: data.state.inventory }));currentGeneration(data.epoch); }
    const timestampKey = (target, time) => target.replace(`${META}body?`, `${META}time?`) + `&storedAt=${time}`;
    const deferredKey = target => target.replace(`${META}body?`, `${META}deferred?`);
    async function saveTimestamp(data, target, time) {
        currentGeneration(data.epoch);
        const previous = data.timestampKeys.get(target), next = timestampKey(target, time);
        await data.cache.put(next, new Response(null));currentGeneration(data.epoch);
        data.timestampKeys.set(target, next); data.state.storedAt[target] = time;
        if (previous && previous !== next) await data.cache.delete(previous);
    }
    async function defer(data, target) {
        currentGeneration(data.epoch);
        if (!data.state.deferred[target]) await data.cache.put(deferredKey(target), new Response(null));currentGeneration(data.epoch);
        data.state.deferred[target] = true;
    }
    async function removeEntry(data, target) {
        currentGeneration(data.epoch);
        await data.cache.delete(target);currentGeneration(data.epoch);
        data.bytes -= data.entries.get(target) || 0; data.entries.delete(target);
        const source=new URL(target).searchParams.get('source'),siblings=data.sources.get(source);
        siblings?.delete(target);if(!siblings?.size)data.sources.delete(source);
        if (data.timestampKeys.has(target)) await data.cache.delete(data.timestampKeys.get(target));
        if (data.state.deferred[target]) await data.cache.delete(deferredKey(target));
        currentGeneration(data.epoch);data.timestampKeys.delete(target); delete data.state.storedAt[target]; delete data.state.deferred[target];
        data.state.inventory++;
    }
    function dropPins(id) {
        const previous = clientPins.get(id); if (!previous) return;
        const counts = namespacePins.get(previous.namespace);
        for (const target of previous.keys) { const count = counts.get(target) - 1; if (count) counts.set(target, count); else counts.delete(target); }
        clientPins.delete(id);
    }
    function bindPins(id, plan) {
        dropPins(id);
        let counts = namespacePins.get(plan.namespace); if (!counts) namespacePins.set(plan.namespace, counts = new Map());
        const bypass = new Set(plan.networkOnly || []), keys = new Set();
        for (const item of plan.assets) if (codeKind(item) && !bypass.has(item.url)) keys.add(key(plan, item));
        for (const target of keys) counts.set(target, (counts.get(target) || 0) + 1);
        clientPins.set(id, { namespace: plan.namespace, keys });
    }
    async function pins(plan, prune = false, generation = epoch) {
        currentGeneration(generation);
        if (!pinsReady) pinsReady = (async () => {
            const cache = await cacheStorage.open(BINDINGS);currentGeneration(generation);
            for (const request of await cache.keys()) {
                const id = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1));
                const alive=await validClient(id);currentGeneration(generation);
                if (!alive) { await cache.delete(request);currentGeneration(generation); bindings.delete(id); continue; }
                const bound = bindings.get(id) || await (await cache.match(request))?.json();
                if (generation !== epoch) throw new Error('Asset cache identity changed');
                if (bound) bindPins(id, bound);
            }
        })();
        await pinsReady;currentGeneration(generation);
        if (prune) {
            const cache = await cacheStorage.open(BINDINGS);
            for (const id of clientPins.keys()) { const alive=await validClient(id);currentGeneration(generation);if (!alive) { await cache.delete(bindingKey(id));currentGeneration(generation); bindings.delete(id); dropPins(id); } }
        }
        return namespacePins.get(plan.namespace) || new Map();
    }
    function assetMap(plan) {
        if (!assetMaps.has(plan)) assetMaps.set(plan, new Map(plan.assets.map(item => [item.url, item])));
        return assetMaps.get(plan);
    }
    async function collectDeferred(plan, data, pinned) {
        currentGeneration(data.epoch);
        let changed = false;
        for (const target of Object.keys(data.state.deferred)) {
            if (pinned.has(target)) continue;
            await removeEntry(data, target); changed = true;
        }
        if (changed) { data.state.inventory++; await saveControl(data); }
    }
    async function rowsFor(plan, generation) {
        currentGeneration(generation);
        const data = await inventory(plan,generation), pinned = await pins(plan,true,generation);
        const rows = new Map();
        for (const [target, bytes] of data.entries) {
            const parsed = new URL(target), item = descriptor(parsed.searchParams.get('source'));
            let row = rows.get(item.id);
            if (!row) { const policy = policyFor(data.state, item); row = { ...item, bytes: 0, pinnedBytes: 0, revisionCount: 0, storedAt: null, expiresAt: null,
                storage: 'CacheStorage', behavior: policy.behavior, effectivePolicy: policy, requiresReload: false,
                capabilities: { remove: { allowed: true }, refresh: { allowed: true }, policy: { allowed: true } } }; rows.set(item.id, row); }
            row.bytes += bytes; row.revisionCount++;
            if (pinned.has(target)) row.pinnedBytes += bytes;
            if (data.state.deferred[target]) row.requiresReload = true;
            if (row.pinnedBytes) row.capabilities.remove.reason = '正在使用的代码版本会保留到相关页面关闭或刷新';
            const time = data.state.storedAt[target];
            if (time != null) { row.storedAt = Math.max(row.storedAt ?? 0, time); row.expiresAt = row.storedAt + row.effectivePolicy.ttlMs; }
            if (row.behavior === 'network-only') row.capabilities.refresh = { allowed: false, reason: '该项目策略为不保留缓存' };
        }
        return { data, pinned, rows: [...rows.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
    }
    async function verifiedPlan(id, generation) {
        currentGeneration(generation);
        const bound = await getBinding(id), current = await readPlan();
        if (generation !== epoch || !bound || current.namespace !== bound.namespace) throw new Error('用户身份已变化，请刷新页面后管理缓存');
        return { bound, current };
    }
    async function fence(plan, generation) {
        const job = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation);currentGeneration(generation); data.state.generation++; data.state.inventory++; await saveControl(data);return data.state.generation;
        }); storageWrites = job; return job;
    }
    async function replaceRevisions(data, item, keep, pinned) {
        for(const entry of [...(data.sources.get(item.url)||[])]) {
            if(entry===keep)continue;
            if(pinned.has(entry))await defer(data,entry);
            else await removeEntry(data,entry);
        }
    }
    async function finishReplacement(plan, item, generation = epoch, expectedMutation) {
        const job = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation), pinned = await pins(plan,false,generation), keep = key(plan, item);
            if(expectedMutation!==undefined&&data.state.generation!==expectedMutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
            await replaceRevisions(data,item,keep,pinned);
            data.state.inventory++; await saveControl(data);
        }); storageWrites = job; return job;
    }
    async function management(id, input, generation, progress = () => {}) {
        currentGeneration(generation);
        const { bound: plan, current } = await verifiedPlan(id,generation), { action, target } = input;
        currentGeneration(generation);
        if (['remove', 'setPolicy', 'refresh'].includes(action)) validateTarget(target);
        if (action === 'summary' || action === 'list') {
            await storageWrites.catch(() => {});
            const { data, rows } = await rowsFor(plan,generation);
            if (action === 'summary') return { entries: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0), policies: data.state.policies,
                categories: ['extensions', 'static', 'external'].map(id => ({ id, available: true, bytes: rows.filter(row => row.categoryId === id).reduce((sum, row) => sum + row.bytes, 0),
                    entries: rows.filter(row => row.categoryId === id).length, pinnedBytes: rows.filter(row => row.categoryId === id).reduce((sum, row) => sum + row.pinnedBytes, 0),
                    policy: data.state.policies[targetKey({ level: 'category', id })] || {}, effectivePolicy: policyFor(data.state, { categoryId: id }) })) };
            const limit = input.limit ?? 50;
            if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('每页项目数必须在 1 到 200 之间');
            let after = '';
            if (input.cursor) { const cursor = JSON.parse(input.cursor); if (cursor.session !== inventorySession || cursor.namespace !== plan.namespace || cursor.categoryId !== input.categoryId || cursor.inventory !== data.state.inventory) throw new Error('inventory-changed：缓存库存已变化，请重新加载'); after = cursor.after; }
            const filtered = rows.filter(row => !input.categoryId || row.categoryId === input.categoryId), page = filtered.filter(row => row.id > after).slice(0, limit + 1);
            const more = page.length > limit; if (more) page.pop();
            return { items: page, total: filtered.length, bytes: filtered.reduce((sum, row) => sum + row.bytes, 0), nextCursor: more ? JSON.stringify({ session: inventorySession, namespace: plan.namespace, categoryId: input.categoryId, inventory: data.state.inventory, after: page.at(-1).id }) : null };
        }
        if (action === 'refresh') {
            const mutation=await fence(plan,generation);
            const { rows, data } = await rowsFor(plan,generation), result = operation();
            const items = rows.filter(row => selected(target, row));
            if (target.level === 'item' && !items.length) result.failures.push({ id: target.id, message: '项目已不在缓存中，请刷新列表' });
            for (let index=0;index<items.length;index++) {
                const row=items[index];
                try {
                    currentGeneration(generation);
                    if(data.state.generation!==mutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
                    if (row.behavior === 'network-only') throw new Error('该项目策略为不保留缓存');
                    if (row.categoryId === 'external') {
                        await external(new Request(row.path, { credentials: 'omit', cache: 'no-store' }), plan, null, { force: true, confirm: true, generation, expectedMutation:mutation });
                        result.updatedEntries++;
                        if (/\.(?:m?js|css)(?:$|[?#])/i.test(row.path)) result.requiresReload = true;
                    } else {
                        const item = current.assets.find(item => descriptor(item.url).id === row.id);
                        if (!item) throw new Error('资源已移除，未删除仍在使用的版本');
                        const resultBody = await body(current, item, { force: true, confirm: true, generation, expectedMutation:mutation });
                        if (!resultBody) throw new Error('缓存未保存');
                        await finishReplacement(current, item, generation, mutation);
                        result.updatedEntries++;
                        if (codeKind(item)) { result.requiresReload = true; }
                        else {
                            const index = plan.assets.findIndex(value => value.url === item.url); if (index >= 0) { plan.assets[index] = item; assetMap(plan).set(item.url,item); }
                            await saveBinding(id, plan, generation);
                        }
                    }
                } catch (error) { result.failures.push({ id: row.id, message: error.message }); }
                if(generation===epoch)progress({completed:index+1,total:items.length,updatedEntries:result.updatedEntries,failedEntries:result.failures.length});
                if(generation!==epoch||data.state.generation!==mutation){
                    const message=generation!==epoch?'用户身份已变化，该批剩余更新已停止':'缓存已被其他操作修改，该批剩余更新已停止';
                    for(const remaining of items.slice(index+1))result.failures.push({id:remaining.id,message});
                    break;
                }
            }
            if (result.requiresReload && generation===epoch) {
                const client=await validClient(id);
                if(generation===epoch)client?.postMessage({ type: 'tavern-sprint-assets-updated', changes: items.filter(item => !result.failures.some(failure => failure.id === item.id)).map(item => ({ url: item.path, requiresReload: true, prepared: true })) });
            }
            return result;
        }
        const write = storageWrites.catch(() => {}).then(async () => {
            if (generation !== epoch) throw new Error('用户身份已变化');
            const data = await inventory(plan,generation), result = operation();
            if (action === 'setPolicy') {
                const patch = input.patch;
                if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的缓存策略');
                const next = { ...(data.state.policies[targetKey(target)] || {}) };
                for (const [name, value] of Object.entries(patch)) {
                    if (!(name in defaults)) throw new Error('无效的缓存策略字段');
                    if (value === null) { delete next[name]; continue; }
                    if (name === 'ttlMs' && (!Number.isInteger(value) || value < 60000 || value > 2592000000)) throw new Error('TTL 必须在 1 分钟到 30 天之间');
                    if (name === 'behavior' && !['cache', 'network-only'].includes(value)) throw new Error('无效的缓存行为');
                    if (name === 'cdnProvider' && !['none', 'cloudflare', 'aliyun', 'edgeone', 'custom'].includes(value)) throw new Error('无效的 CDN 标签');
                    if (name === 'customLabel' && (typeof value !== 'string' || value.length > 80)) throw new Error('自定义 CDN 标签不能超过 80 字符');
                    next[name] = value;
                }
                data.state.policies[targetKey(target)] = next; data.state.generation++; data.state.inventory++;
                await (await cacheStorage.open(POLICIES)).put(policyAddress(plan),Response.json(data.state.policies));
                await saveControl(data);
                result.policy = next;
                result.requiresReload = input.patch.behavior !== undefined && plan.assets.some(item => codeKind(item) && selected(target, descriptor(item.url)));
                return result;
            }
            if (action !== 'remove') throw new Error('未知缓存管理操作');
            data.state.generation++; data.state.inventory++;
            // Persist the fence before deleting: a late transfer may finish for its caller,
            // but it cannot restore an item removed in another page or worker lifetime.
            await saveControl(data);
            const pinned = await pins(plan,false,generation);
            for (const [entry, bytes] of [...data.entries]) {
                const item = descriptor(new URL(entry).searchParams.get('source')); if (!selected(target, item)) continue;
                if (pinned.has(entry)) { await defer(data, entry); result.deferredEntries++; result.deferredBytes += bytes; result.requiresReload = true; continue; }
                try { await removeEntry(data, entry); result.removedEntries++; result.removedBytes += bytes; }
                catch (error) { result.failures.push({ id: item.id, message: error.message }); }
            }
            await saveControl(data); metrics.bytes = [...data.entries.values()].reduce((sum, bytes) => sum + bytes, 0);
            return result;
        });
        storageWrites = write; return write;
    }
    async function validClient(id){const client=await clients.get(id);return client&&new URL(client.url).origin===origin?client:null;}
    async function readPlan(){const response=await fetchImpl(`${origin}${API}/static-assets/plan`,{cache:'no-store',credentials:'same-origin'});if(!response.ok)throw Object.assign(new Error('Static resource plan unavailable'),{status:response.status});return response.json();}
    async function saveBinding(id,plan,generation=epoch){
        const write=storageWrites.catch(()=>{}).then(async()=>{
            currentGeneration(generation);
            const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
            await cache.put(bindingKey(id),Response.json(plan));currentGeneration(generation);
            bindings.set(id,plan);
            await pins(plan,false,generation);currentGeneration(generation);bindPins(id,plan);
            const data=await inventory(plan,generation);currentGeneration(generation);
            const pinned=await pins(plan,true,generation);currentGeneration(generation);
            await collectDeferred(plan,data,pinned);currentGeneration(generation);
        });storageWrites=write;await write;
    }
    async function getBinding(id) {
        let generation=epoch;
        if(missingPages.has(id))return null;
        if(missingBindings.has(id))throw missingBindings.get(id);
        if(storageUnavailable||identityChanges)throw new Error('Local resource storage is unavailable');
        if(!id||!await validClient(id))return null;currentGeneration(generation);
        if(bindings.has(id))return bindings.get(id);
        if(!opening.has(id))opening.set(id,(async()=>{
            const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
            const stored=await cache.match(bindingKey(id));currentGeneration(generation);
            if(!stored){
                let retained=0;
                for(const request of await cache.keys()){
                    const previous=decodeURIComponent(new URL(request.url).pathname.split('/').at(-1));
                    const alive=await validClient(previous);currentGeneration(generation);
                    if(alive)retained++;
                    else {await cache.delete(request);currentGeneration(generation);bindings.delete(previous);dropPins(previous);}
                }
                if(retained>=64)return null;
            }
            try {
                // Worker restarts retain a page's code revision, not stale authentication.
                const current=await readPlan();
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                if(current?.version!==1||!Array.isArray(current.assets)||typeof current.namespace!=='string')throw new Error('Invalid resource cache plan');
                let plan=stored?await stored.json():current;currentGeneration(generation);
                if(!stored) { const data=await inventory(current,generation); plan.networkOnly=current.assets.filter(item=>policyFor(data.state,descriptor(item.url)).behavior==='network-only').map(item=>item.url); }
                if(plan.namespace!==current.namespace)plan=current;
                if(activeNamespace && activeNamespace!==current.namespace){
                    const nextGeneration=epoch+1;
                    if(!await invalidate({purge:true}))throw new Error('Old account cache could not be cleared');
                    currentGeneration(nextGeneration);generation=nextGeneration;
                }
                // Other account partitions are never removed by an inventory or management request.
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                activeNamespace=current.namespace;
                await saveBinding(id,plan,generation);currentGeneration(generation);return plan;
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
    async function inventory(plan, generation=epoch) {
        currentGeneration(generation);
        if(!inventories.has(plan.namespace))inventories.set(plan.namespace,(async()=>{
            const cache=await cacheStorage.open(PREFIX+plan.namespace),entries=new Map(),timestampKeys=new Map(),sources=new Map();
            const saved=await cache.match(controlKey), control=saved?await saved.json():{};
            const state={policies:{},storedAt:{},deferred:{},generation:control.generation||0,inventory:control.inventory||0};
            const policy=await (await cacheStorage.open(POLICIES)).match(policyAddress(plan));if(policy)state.policies=await policy.json();
            let bytes=0;
            for(const request of await cache.keys()) {
                const url=new URL(request.url);
                if(url.pathname===`${META}time`) {
                    const time=Number(url.searchParams.get('storedAt')),target=request.url.replace(`${META}time?`,`${META}body?`).replace(/&storedAt=[^&]*$/,'');
                    if(Number.isFinite(time)&&time>=(state.storedAt[target]??-Infinity)){state.storedAt[target]=time;timestampKeys.set(target,request.url);}
                } else if(url.pathname===`${META}deferred`) {
                    url.pathname=`${META}body`;state.deferred[url.href]=true;
                } else if(url.pathname===`${META}body`) {
                    const size=Number(url.searchParams.get('bytes'));
                    if(Number.isSafeInteger(size)&&size>=0&&size<=MAX_FILE){entries.set(request.url,size);bytes+=size;const source=url.searchParams.get('source');if(!sources.has(source))sources.set(source,new Set());sources.get(source).add(request.url);}
                }
            }
            currentGeneration(generation);
            return {cache,entries,state,timestampKeys,sources,bytes,epoch:generation};
        })());
        const data=await inventories.get(plan.namespace);currentGeneration(generation);return data;
    }
    async function put(plan,item,response,generation=epoch,bodyGeneration) {
        const write=storageWrites.catch(()=>{}).then(async()=>{
            if(generation!==epoch||retirement)return false;
            const data=await inventory(plan,generation),{cache,entries,state}=data,target=key(plan,item);
            if(bodyGeneration!==undefined&&bodyGeneration!==state.generation)return false;
            if(policyFor(state,descriptor(item.url)).behavior==='network-only')return false;
            let pinned=await pins(plan,false,generation);currentGeneration(generation);
            let bytes=data.bytes-(entries.get(target)||0);
            const incoming=Number(response.headers.get('content-length'))||0;
            const evictions=[];let count=entries.size-(entries.has(target)?1:0);
            if(bytes+incoming>MAX_BYTES||count>=2048){
                pinned=await pins(plan,true,generation);currentGeneration(generation);
                await collectDeferred(plan,data,pinned);currentGeneration(generation);
                bytes=data.bytes-(entries.get(target)||0);count=entries.size-(entries.has(target)?1:0);
            }
            for(const [old,size] of entries) {
                if(bytes+incoming<=MAX_BYTES&&count<2048)break;
                if(old===target||pinned.has(old))continue;
                evictions.push(old);bytes-=size;count--;
            }
            if(bytes+incoming>MAX_BYTES||count>=2048)return false;
            if(generation!==epoch)return false;
            // Cache.put is atomic for this representation. Do not discard the old
            // usable version before the replacement has actually been accepted.
            await cache.put(target,response);currentGeneration(generation);data.bytes+=incoming-(entries.get(target)||0);entries.set(target,incoming);state.inventory++;
            if(!data.sources.has(item.url))data.sources.set(item.url,new Set());data.sources.get(item.url).add(target);
            await saveTimestamp(data,target,now());currentGeneration(generation);
            for(const old of evictions)await removeEntry(data,old);
            await replaceRevisions(data,item,target,pinned);
            metrics.bytes=data.bytes;return true;
        });storageWrites=write;return write;
    }
    async function body(plan,item,{force=false,confirm=false,generation=epoch,expectedMutation}={}) {
        const url=key(plan,item);let stored,bodyGeneration;
        try {
            const {cache,state}=await inventory(plan,generation);bodyGeneration=state.generation;
            if(expectedMutation!==undefined&&bodyGeneration!==expectedMutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
            const policy=policyFor(state,descriptor(item.url));
            const pinned=codeKind(item)&&!(plan.networkOnly||[]).includes(item.url);
            const fresh=state.storedAt[url]!=null&&now()-state.storedAt[url]<policy.ttlMs;
            if(!force&&(pinned||(policy.behavior!=='network-only'&&fresh)))stored=await cache.match(url);
        }catch(error){metrics.storageFailures=(metrics.storageFailures||0)+1;if(confirm)throw error;}
        currentGeneration(generation);
        if(stored){metrics.hits++;return stored;}
        metrics.misses++;
        const jobKey=plan.namespace+'\0'+url+'\0'+bodyGeneration;
        const download=async()=>{
            await acquireRead(generation);
            try {
                const search=new URLSearchParams({url:item.url,revision:item.revision,namespace:plan.namespace});
                const response=await fetchImpl(`${origin}${API}/static-assets/read?${search}`,{cache:'no-store',credentials:'same-origin'});
                if(response.status!==200)throw Object.assign(new Error('Static resource read failed'),{status:response.status});
                const bytes=await boundedBody(response,Math.min(MAX_FILE,item.bytes));
                if(bytes.length!==item.bytes)throw new Error('Static resource length changed');
                const result=normalizedResponse(bytes,response,item);let retained=false;
                try{retained=await put(plan,item,result.clone(),generation,bodyGeneration);}catch(error){metrics.storageFailures=(metrics.storageFailures||0)+1;if(confirm)throw error;}
                if(generation!==epoch)throw new Error('Asset cache identity changed');
                if(confirm&&!retained)throw new Error('资源已读取但未保存：容量不足、策略禁止缓存或操作期间缓存已变化');
                return result;
            }finally{releaseRead();}
        };
        if(force)return download();
        if(!reading.has(jobKey)){const job=download().finally(()=>reading.delete(jobKey));reading.set(jobKey,job);}
        return (await reading.get(jobKey)).clone();
    }
    async function invalidate({purge=false,clientId}={}) {
        const recipients=[...bindings.keys()];
        void Promise.allSettled(recipients.map(async id=>(await validClient(id))?.postMessage({type:'tavern-sprint-assets-identity-changed'})));
        const owned=new Set([...bindings.values()].map(plan=>PREFIX+plan.namespace));if(activeNamespace)owned.add(PREFIX+activeNamespace);
        epoch++;bindings.clear();opening.clear();inventories.clear();clientPins.clear();namespacePins.clear();pinsReady=undefined;activeNamespace=undefined;
        await storageWrites.catch(()=>{});
        try {
            if(purge&&clientId){const previous=await (await cacheStorage.open(BINDINGS)).match(bindingKey(clientId));if(previous){const plan=await previous.json();if(typeof plan.namespace==='string')owned.add(PREFIX+plan.namespace);}}
            for(const name of await cacheStorage.keys())if(name===BINDINGS || (purge&&owned.has(name)))await cacheStorage.delete(name);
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
    async function external(request,plan,event,{force=false,confirm=false,generation=epoch,expectedMutation}={}) {
        currentGeneration(generation);
        const url=new URL(request.url),extension=/\.(?:m?js|css|woff2?|ttf|m4a|mp3|ogg|wav|webm|png|jpe?g|webp|svg|gif)$/i.test(url.pathname);
        if(!extension||url.protocol!=='https:'||request.credentials==='include'||request.headers.has('authorization'))return fetchImpl(request);
        // Only browser-readable, explicitly immutable public resources are retained.
        // Mutable remote code has no shared revision manifest, so it must validate normally.
        let cache,entries,state;try{({cache,entries,state}=await inventory(plan,generation));}catch(error){if(confirm)throw error;return fetchImpl(request);}
        const policy=policyFor(state,descriptor(request.url)),bodyGeneration=state.generation;
        if(expectedMutation!==undefined&&bodyGeneration!==expectedMutation)throw new Error('缓存已被其他操作修改，该批更新已停止');
        if(policy.behavior==='network-only'){if(confirm)throw new Error('该项目策略为不保留缓存');return fetchImpl(request);}
        const storedKey=[...entries.keys()].find(value=>{const parsed=new URL(value);return parsed.searchParams.get('source')===request.url&&parsed.searchParams.get('revision')==='external';});
        let stored;try{stored=storedKey?await cache.match(storedKey):null;}catch(error){if(confirm)throw error;return fetchImpl(request);}
        if(generation!==epoch){if(confirm)currentGeneration(generation);return fetchImpl(request);}
        if(!force && stored && (state.storedAt[storedKey]!=null&&now()-state.storedAt[storedKey]<policy.ttlMs) && Number(stored.headers.get('x-tavern-sprint-expires'))>now()){metrics.hits++;return rangeResponse(stored,request.headers.get('range'),request.headers.get('if-range'));}
        const response=await fetchImpl(request);
        if(generation!==epoch){if(confirm)currentGeneration(generation);return response;}
        const control=response.headers.get('cache-control')||'',ttl=/max-age=(\d+)/i.exec(control);
        const vary=(response.headers.get('vary')||'').split(',').map(value=>value.trim().toLowerCase()).filter(Boolean);
        const age=Number(response.headers.get('age')||0),fresh=ttl?Number(ttl[1])-age:0;
        if(response.status!==200||response.type==='opaque'||!ttl||!/(?:^|,)\s*public\s*(?:,|$)/i.test(control)||!/(?:^|,)\s*immutable\s*(?:,|$)/i.test(control)||/private|no-store|no-cache/i.test(control)||vary.some(value=>value!=='accept-encoding')||!Number.isFinite(age)||age<0||fresh<=0){if(confirm)throw new Error('外部资源未提供可安全保存的 public + immutable 响应，保留旧副本');return response;}
        const length=Number(response.headers.get('content-length'));
        if(!Number.isFinite(length)||length<=0||length>MAX_FILE){if(confirm)throw new Error('外部资源大小不适合缓存');return response;}
        const store=(async()=>{const bytes=await boundedBody(response.clone(),MAX_FILE);const result=normalizedResponse(bytes,response);result.headers.set('x-tavern-sprint-expires',String(now()+Math.min(fresh*1000,policy.ttlMs)));const item={url:request.url,revision:'external',bytes:bytes.length};const retained=await put(plan,item,result,generation,bodyGeneration);if(confirm&&!retained)throw new Error('外部资源未保存：容量不足或操作期间缓存已变化');if(retained)await finishReplacement(plan,item,generation,expectedMutation);})();
        if(confirm)await store;else event?.waitUntil(store.catch(()=>{}));return response;
    }
    async function handle(event) {
        const generation=epoch,request=event.request,url=new URL(request.url);
        if(url.origin===origin && IDENTITY.has(url.pathname) && request.method==='POST'){
            identityChanges++;
            const cleaning=invalidate({purge:true,clientId:event.clientId});
            const network=Promise.resolve().then(()=>fetchImpl(request));
            void Promise.allSettled([cleaning,network]).then(()=>{identityChanges--;});
            // respondWith keeps the network alive; waitUntil owns independent cleanup.
            event.waitUntil?.(cleaning);
            return network;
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
        if(generation!==epoch||!plan?.enabled)return fetchImpl(request);
        if(!local)return plan.external?external(request,plan,event,{generation}):fetchImpl(request);
        const item=assetMap(plan).get(url.pathname);if(!item)return fetchImpl(request);
        if((plan.networkOnly||[]).includes(item.url))return fetchImpl(request);
        const compressedSilence=plan.silencePreload===true && item.url==='/scripts/extensions/third-party/Extension-Silence/silence.m4a';
        if(item.kind==='media' && request.headers.has('range') && !compressedSilence){
            // A tiny cold media Range must not wait for an entire MP3/video download.
            // Reuse complete cached bodies, otherwise retain the original native Range.
            let stored;try{const {cache,state}=await inventory(plan,generation),policy=policyFor(state,descriptor(item.url)),target=key(plan,item);if(policy.behavior!=='network-only'&&(state.storedAt[target]!=null&&now()-state.storedAt[target]<policy.ttlMs))stored=await cache.match(target);}catch{}
            if(!stored || generation!==epoch)return fetchImpl(request);
            metrics.hits++;
            return rangeResponse(stored,request.headers.get('range'),request.headers.get('if-range'));
        }
        try {
            const response=await body(plan,item,{generation});
            if(generation!==epoch)return fetchImpl(request);
            if(event.resultingClientId)await saveBinding(event.resultingClientId,plan,generation);
            return rangeResponse(response,request.headers.get('range'),request.headers.get('if-range'));
        }catch(error){
            if([401,403].includes(error.status))await invalidate({purge:true});
            if(error.status===409 || ['script','style','document','data'].includes(item.kind)){(await validClient(event.clientId))?.postMessage({type:'tavern-sprint-assets-updated',changes:[{url:item.url,requiresReload:true,prepared:false,unavailable:error.status!==409}]});return new Response('Resource revision unavailable; refresh SillyTavern',{status:error.status||503});}
            return fetchImpl(request);
        }
    }
    async function refresh(id,generation=epoch) {
        currentGeneration(generation);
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
            try{await body(after,item,{confirm:true,generation});await finishReplacement(after,item,generation);prepared=true;if(!requiresReload){const index=before.assets.findIndex(value=>value.url===item.url);before.assets[index]=item;assetMap(before).set(item.url,item);}}catch{}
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
            currentGeneration(generation);
            const {type,urls=[]}=event.data||{};
            if(type==='tavern-sprint-assets-manage'){const result=await management(id,event.data,generation,value=>{if(generation===epoch)port?.postMessage({type:'tavern-sprint-assets-progress',...value});});currentGeneration(generation);port?.postMessage({ok:true,managementVersion:1,...result});return;}
            if(type==='tavern-sprint-assets-clear'){const result=await management(id,{action:'remove',target:{level:'default'}},generation);currentGeneration(generation);port?.postMessage({ok:true,...result});return;}
            if(type==='tavern-sprint-assets-dispose'){
                const plan=bindings.get(id);const job=storageWrites.catch(()=>{}).then(async()=>{
                    currentGeneration(generation);const cache=await cacheStorage.open(BINDINGS);currentGeneration(generation);
                    await cache.delete(bindingKey(id));currentGeneration(generation);bindings.delete(id);dropPins(id);
                    if(plan){const data=await inventory(plan,generation);await collectDeferred(plan,data,await pins(plan,true,generation));}
                });storageWrites=job;await job;currentGeneration(generation);port?.postMessage({ok:true});return;
            }
            if(type==='tavern-sprint-assets-refresh'){const result=await refresh(id,generation);currentGeneration(generation);port?.postMessage({ok:true,...result});return;}
            const plan=await getBinding(id);
            if(generation!==epoch)throw new Error('Asset cache identity changed');
            if(type==='tavern-sprint-assets-prepare' && plan?.enabled) {
                const requested=new Set(urls.slice(0,2048)),queue=plan.assets.filter(item=>requested.has(item.url));
                const worker=async()=>{while(queue.length){try{await body(plan,queue.shift(),{generation});}catch{}}};
                await Promise.all([worker(),worker()]);
            }
            const data=plan?await inventory(plan,generation):null;
            currentGeneration(generation);
            port?.postMessage({ok:true,enabled:plan?.enabled,...metrics,bytes:data?[...data.entries.values()].reduce((sum,bytes)=>sum+bytes,0):0});
        }catch(error){port?.postMessage({ok:false,error:generation!==epoch?'用户身份已变化，请刷新页面后重试':error.message});}
    }
    return {handle,message,refresh,invalidate,metrics};
}
if(typeof ServiceWorkerGlobalScope!=='undefined' && globalThis instanceof ServiceWorkerGlobalScope) {
    const runtime=createAssetWorker({origin:location.origin});
    self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
    self.addEventListener('fetch',event=>event.respondWith(runtime.handle(event)));
    self.addEventListener('message',event=>event.waitUntil(runtime.message(event)));
}
