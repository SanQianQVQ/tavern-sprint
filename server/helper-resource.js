import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { adaptHelperEvents, HELPER_EVENT_ADAPTER_VERSION } from './helper-event-adapter.js';
import { adaptHelperHtml, HELPER_HTML_ADAPTER_VERSION } from './helper-html-adapter.js';
import { safeFile } from './graph.js';
import { helperResourcePatchStatus, HELPER_RESOURCE_PATCH_FILES } from './helper-resource-patch.js';
import { CapabilityCache } from './capability-cache.js';

const PREFIX='/scripts/extensions/third-party/';
const LIMIT=8*1024*1024, CACHE_LIMIT=16*1024*1024;
export const helperSourceRevision=stat=>`${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const changed=()=>Object.assign(Error('Helper source changed during reading'),{status:409});
const candidate=file=>path.basename(file)==='index.js'&&path.basename(path.dirname(file))==='dist';
async function readManifest(manifestFile) {
    let stat;
    try {stat=await fs.lstat(manifestFile,{bigint:true});}
    catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))return null;throw error;}
    if(!stat.isFile()||stat.size>65536n)return null;
    let manifest;try{manifest=JSON.parse(await fs.readFile(manifestFile,'utf8'));}catch(error){if(error instanceof SyntaxError)return null;throw error;}
    if(helperSourceRevision(await fs.stat(manifestFile,{bigint:true}))!==helperSourceRevision(stat))throw changed();
    if(manifest===null||typeof manifest!=='object'||Array.isArray(manifest))return null;
    return {manifest,revision:helperSourceRevision(stat),modified:Number(stat.mtimeMs>stat.ctimeMs?stat.mtimeMs:stat.ctimeMs)};
}
function isHelperManifest(manifest) {
    return manifest.js==='dist/index.js'&&manifest.homePage==='https://github.com/N0VI028/JS-Slash-Runner';
}
async function manifestFor(file,readManifest) {
    if(!candidate(file))return null;
    const record=await readManifest(path.resolve(path.dirname(file),'../manifest.json'));
    if(!record||!isHelperManifest(record.manifest))return null;
    return {version:record.manifest.version,revision:record.revision,modified:record.modified};
}

/** Compose independent adapters once, so native delivery and cache bytes agree. */
export function adaptHelperEntry(source) {
    const events = adaptHelperEvents(source);
    const html = adaptHelperHtml(events.supported ? events.source : source, { sourceMapRemoved: events.supported });
    const features = Object.fromEntries([['helperEvents', events], ['helperHtml', html]].map(([name, result]) => [name, { supported: result.supported, reason: result.reason }]));
    return { source: html.supported ? html.source : events.source, supported: events.supported || html.supported, features };
}

/** One producer for authorized native delivery and the local static-resource cache. */
export async function createHelperResourceService(root,{globals=globalThis,userExtensionsEnabled=()=>false}={}) {
    root=path.resolve(root);
    const cached=new Map(),inflight=new Map(),adapterLoadedAt=Date.now();let cacheBytes=0,closed=false;
    const manifests=new Map(),manifestJobs=new Map(),scans=new Map();
    const patchStatus=new CapabilityCache(HELPER_RESOURCE_PATCH_FILES.map(file=>path.join(root,file)),()=>helperResourcePatchStatus(root));
    // Validate metadata on demand, including negative parses. No watcher event is
    // needed to notice an in-place edit, atomic replacement, or permission change.
    async function cachedManifest(file) {
        let stat;
        try {stat=await fs.lstat(file,{bigint:true});}
        catch(error){if(['ENOENT','ENOTDIR'].includes(error.code)){manifests.delete(file);return null;}throw error;}
        const key=helperSourceRevision(stat);
        const existing=manifests.get(file);if(existing?.key===key)return existing.value;
        const jobKey=`${file}\0${key}`;if(manifestJobs.has(jobKey))return manifestJobs.get(jobKey);
        const job=(async()=>{
            const value=await readManifest(file);
            if(helperSourceRevision(await fs.lstat(file,{bigint:true}))!==key)throw changed();
            if(!closed){
                if(manifests.size>=1024)manifests.delete(manifests.keys().next().value);
                manifests.set(file,{key,value});
            }
            return value;
        })().finally(()=>manifestJobs.delete(jobKey));
        manifestJobs.set(jobKey,job);return job;
    }
    let nativeSend;
    try {nativeSend=createRequire(path.join(root,'package.json'))('send');}
    catch(error){if(error.code!=='MODULE_NOT_FOUND')throw error;}
    const probe=typeof nativeSend==='function'?nativeSend({headers:{}},'/'):null;
    const canSend=typeof probe?.send==='function'&&typeof probe?.stream==='function'
        &&probe.send.toString().includes('this.setHeader(path, stat)')
        &&probe.send.toString().includes('this.stream(path, opts)')
        &&typeof probe.setHeader==='function'&&probe.setHeader.toString().includes('this._lastModified');
    function loaded() {
        return globals.__tavernSprintHelperResourceHook?.version===1
            &&path.resolve(globals.__tavernSprintHelperResourceHook.root||'')===root
            &&globals.__tavernSprintHelperPrivateHook?.version===1;
    }
    async function read(file,{stat,body}={}) {
        if(closed)throw Object.assign(Error('Helper resource service is closed'),{status:503});
        if(!canSend||!loaded())return null;
        const manifest=await manifestFor(file,cachedManifest);if(!manifest)return null;
        const current=await fs.stat(file,{bigint:true});
        if(stat&&helperSourceRevision(stat)!==helperSourceRevision(current))throw changed();
        stat=current;
        const sourceRevision=helperSourceRevision(stat);
        const key=`${sourceRevision}:${manifest.revision}:${HELPER_EVENT_ADAPTER_VERSION}:${HELPER_HTML_ADAPTER_VERSION}`;
        const found=cached.get(file);if(found?.key===key)return found.value;
        const jobKey=`${file}\0${key}`;if(inflight.has(jobKey))return inflight.get(jobKey);
        const job=(async()=>{
            if(stat.size>BigInt(LIMIT))return {adapted:false,supported:false,reason:'Helper entry exceeds the adapter size limit',revision:sourceRevision,bytes:Number(stat.size),body:null,version:manifest.version};
            const sourceBody=body||await fs.readFile(file);
            if(sourceBody.length!==Number(stat.size)||helperSourceRevision(await fs.stat(file,{bigint:true}))!==sourceRevision)throw changed();
            const result=adaptHelperEntry(sourceBody.toString('utf8'));
            const effective=result.supported?Buffer.from(result.source):sourceBody;
            const value={adapted:result.supported,supported:result.supported,reason:result.supported?'':result.features.helperEvents.reason,features:result.features,revision:`${key}:${result.supported?'fixed':'native'}`,bytes:effective.length,body:effective,version:manifest.version,modified:Math.max(adapterLoadedAt,manifest.modified,Number(stat.mtimeMs),Number(stat.ctimeMs))};
            const old=cached.get(file);if(old){cached.delete(file);cacheBytes-=old.value.bytes;}
            while((cacheBytes+value.bytes>CACHE_LIMIT||cached.size>=32)&&cached.size){const [key,entry]=cached.entries().next().value;cached.delete(key);cacheBytes-=entry.value.bytes;}
            if(!closed&&value.bytes<=CACHE_LIMIT){cached.set(file,{key,value});cacheBytes+=value.bytes;}
            return value;
        })().finally(()=>inflight.delete(jobKey));
        inflight.set(jobKey,job);return job;
    }
    async function metadata(file,stat) {
        if(!candidate(file))return null;
        const value=await read(file,{stat});if(!value)return null;
        const {body,...metadata}=value;return metadata;
    }
    function serveEffective(stream,req,res,file,stat,value,isPublic,originalSend) {
        // Date validators must include this loaded adapter, not just the source file.
        res.setHeader('Last-Modified',new Date(value.modified).toUTCString());
        res.setHeader('ETag',`W/"${value.revision}"`);
        res.setHeader('Content-Type','text/javascript; charset=UTF-8');
        res.setHeader('Cache-Control',isPublic?'public, max-age=0, must-revalidate':'private, no-cache');
        if(isPublic)globals.__tavernSprintCdn?.handle?.(req,res,file,stat);
        // Keep send's HEAD, conditional GET and Range logic; only its file stream is
        // replaced on this instance, after the native resolver chose the real file.
        stream.stream=(_file,options)=>res.end(value.body.subarray(options.start,options.end+1));
        originalSend.call(stream,file,{...stat,size:value.bytes});
    }
    function publicMiddleware(req,res,next) {
        if(closed||!canSend||!loaded()||!['GET','HEAD'].includes(req.method))return next();
        const pathname=(req.url||'').split('?')[0];
        if(!pathname.startsWith(PREFIX)||!pathname.endsWith('/dist/index.js'))return next();
        const stream=nativeSend(req,pathname,{root:path.join(root,'public')});
        const native=stream.send;let selected=false;
        stream.on('directory',()=>next());
        stream.on('error',error=>selected||error.statusCode>=500?next(error):next());
        stream.send=function(file,stat){
            selected=true;
            read(file).then(value=>{
                if(res.destroyed)return;
                if(value?.adapted)serveEffective(this,req,res,file,stat,value,true,native);
                else {
                    this.on('headers',(res,file,stat)=>globals.__tavernSprintCdn?.handle?.(req,res,file,stat));
                    native.call(this,file,stat);
                }
            }).catch(next);
        };
        stream.pipe(res);
    }
    async function send(req,res,file) {
        if(closed||!canSend||!loaded()||!['GET','HEAD'].includes(req.method))return false;
        const value=await read(file);if(!value?.adapted)return false;
        const stream=nativeSend(req,path.basename(file),{root:path.dirname(file)});
        const native=stream.send;
        stream.on('error',error=>{if(req.next)req.next(error);else{res.statusCode=error.statusCode||500;res.end();}});
        stream.on('directory',()=>{res.statusCode=404;res.end();});
        stream.send=function(selected,stat){
            read(selected).then(current=>{
                if(res.destroyed)return;
                if(current?.adapted)serveEffective(this,req,res,selected,stat,current,false,native);
                else native.call(this,selected,stat);
            }).catch(error=>{if(req.next)req.next(error);else res.destroy(error);});
        };
        stream.pipe(res);return true;
    }
    async function discover(user,disabledExtensions) {
        const publicRoot=path.join(root,'public/scripts/extensions/third-party');
        const privateEnabled=await userExtensionsEnabled(user);
        const directories=privateEnabled?[publicRoot,user.directories.extensions]:[publicRoot];
        const key=JSON.stringify([path.resolve(user.directories.root),directories, [...disabledExtensions].sort()]);
        if(scans.has(key))return scans.get(key);
        const job=(async()=>{
            const seen=new Set(),entries=[];
            for(const directory of directories){
                let folders;try{folders=await fs.readdir(directory,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
                const records=await Promise.all(folders.filter(folder=>folder.isDirectory()&&!seen.has(folder.name)&&!disabledExtensions.includes(`third-party/${folder.name}`)).map(async folder=>{
                    // Resolve the current path before consulting cached contents;
                    // a cached manifest must never bypass symlink containment.
                    const file=await safeFile(directory,`${folder.name}/manifest.json`);
                    return {name:folder.name,record:file?await cachedManifest(file):null};
                }));
                for(const {name,record} of records){
                    if(!record)continue;
                    seen.add(name);
                    const {manifest}=record;
                    if(!isHelperManifest(manifest))continue;
                    const relative=`${name}/dist/index.js`;
                    const file=await safeFile(publicRoot,relative)||(privateEnabled?await safeFile(user.directories.extensions,relative):null);
                    const value=file?await metadata(file):null;
                    entries.push({extension:`third-party/${name}`,version:manifest.version,features:value?.features,
                        reason:value?value.reason:(!file?'酒馆助手入口文件不存在':'酒馆助手入口身份不匹配')});
                }
            }
            return entries;
        })().finally(()=>scans.delete(key));
        scans.set(key,job);return job;
    }
    async function capabilities(user,{disabledExtensions=[],features=['helperEvents','helperHtml']}={}) {
        if(closed)throw Object.assign(Error('Helper resource service is closed'),{status:503});
        const result=Object.fromEntries(['helperEvents','helperHtml'].map(feature=>[feature,{supported:null,checked:false,reason:'尚未检测',entries:[]}]));
        if(!features.length)return result;
        // Preserve the patch adapter's unavailable result for unreadable host paths.
        const installed=await patchStatus.get().catch(()=>helperResourcePatchStatus(root));
        const ready=loaded();
        const unavailable=!installed.supported?installed:!ready||!canSend
            ?{supported:false,requiresRestart:!ready,reason:!ready?'酒馆助手资源入口尚未在本进程载入，请重启酒馆':'原生静态文件发送接口不兼容'}:null;
        if(unavailable||!user){
            for(const feature of features)result[feature]={...(unavailable||{supported:true,reason:'',scope:'native-route'}),checked:true,entries:[]};
            return result;
        }
        const discovered=await discover(user,disabledExtensions);
        for(const feature of features){
            const entries=discovered.map(entry=>{
                const capability=entry.features?.[feature];
                return {extension:entry.extension,version:entry.version,supported:capability?.supported===true,reason:capability?capability.reason:entry.reason};
            });
            const supported=entries.length>0&&entries.every(entry=>entry.supported);
            result[feature]={supported,checked:true,reason:supported?'':entries.find(entry=>!entry.supported)?.reason||'当前用户未安装可适配的酒馆助手',entries};
        }
        return result;
    }
    async function status(user,{disabledExtensions=[],feature='helperEvents'}={}) {
        return (await capabilities(user,{disabledExtensions,features:[feature]}))[feature];
    }
    const service={metadata,read,send,public:publicMiddleware,status,capabilities,dispose(){closed=true;cached.clear();manifests.clear();cacheBytes=0;if(globals.__tavernSprintHelperResource===service)delete globals.__tavernSprintHelperResource;}};
    globals.__tavernSprintHelperResource=service;
    return service;
}
