import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { safeFile } from './graph.js';
import { ASSET_CACHE_FEATURES } from '../shared/features.js';

const compressGzip = promisify(zlib.gzip);
const compressZstd = typeof zlib.zstdCompress==='function' ? promisify(zlib.zstdCompress) : null;
const ZSTD_TYPES = new Set(['text/javascript','text/css','text/html','image/svg+xml']);
const PREFIX = '/scripts/extensions/third-party/';
// These public filenames are middleware inputs or fallbacks, not the served bytes.
const NATIVE_ROUTES = new Set(['/lib.js','/css/user.css']);
const TYPES = { '.js':['script','text/javascript'], '.mjs':['script','text/javascript'], '.css':['style','text/css'], '.html':['document','text/html'], '.json':['data','application/json'], '.m4a':['media','audio/mp4'], '.mp3':['media','audio/mpeg'], '.ogg':['media','audio/ogg'], '.wav':['media','audio/wav'], '.webm':['media','video/webm'], '.woff':['font','font/woff'], '.woff2':['font','font/woff2'], '.ttf':['font','font/ttf'], '.svg':['image','image/svg+xml'], '.png':['image','image/png'], '.jpg':['image','image/jpeg'], '.jpeg':['image','image/jpeg'], '.webp':['image','image/webp'], '.gif':['image','image/gif'] };
const EXCLUDED = new Set(['.git','node_modules','tests','test','server-plugin','.github']);
export const ASSET_LIMITS = { maxFileBytes:32*1024*1024, maxBytes:256*1024*1024, maxEntries:2048 };
function error(message,status=400) { return Object.assign(new Error(message),{status}); }
const revision = stat => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
function allowed(url,providers) {
    if(NATIVE_ROUTES.has(url))return false;
    if(providers.assetCache==='tavern')return true;
    if(providers.silencePreload==='tavern' && url===`${PREFIX}Extension-Silence/silence.m4a`)return true;
    return providers.littleWhiteBoxPreload==='tavern' && url.startsWith(`${PREFIX}LittleWhiteBox/`);
}
function canonical(value) {
    if(typeof value!=='string'||!value.startsWith('/')||value.includes('\\')||value.includes('?')||value.includes('#')||/%2f|%5c|%00/i.test(value))throw error('Invalid asset path');
    let decoded;try{decoded=decodeURIComponent(value);}catch{throw error('Invalid asset path');}
    if(path.posix.normalize(decoded)!==decoded || decoded.includes('\0'))throw error('Invalid asset path');
    if(!TYPES[path.posix.extname(decoded).toLowerCase()])throw error('Unsupported asset type');
    if(!['/script.js','/lib.js'].includes(decoded) && !['/scripts/','/css/','/lib/','/webfonts/'].some(prefix=>decoded.startsWith(prefix)))throw error('Asset is outside static resource directories');
    return decoded;
}
function encodingQualities(header) {
    const qualities=new Map();
    for(const entry of header.toLowerCase().split(',')){
        const [rawName,...params]=entry.split(';');
        const name=rawName.trim(),weight=params.find(value=>/^\s*q\s*=/.test(value));
        const q=weight?Number(weight.split('=')[1]):1;
        // Explicit exclusions take priority over wildcards and duplicate offers.
        qualities.set(name,Math.min(qualities.get(name)??1,q>=0&&q<=1?q:0));
    }
    return qualities;
}
async function namespace(user) {
    const root=await fs.realpath(user.directories.root),file=path.join(root,'tavern-sprint-asset-id.json');
    let handle;
    try { handle=await fs.open(file,'wx',0o600);await handle.writeFile(JSON.stringify({id:randomUUID()})); }
    catch(error) { if(error.code!=='EEXIST')throw error; }
    finally {await handle?.close();}
    const identity=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);let data;
    try {if(!(await identity.stat()).isFile())throw error('Asset cache identity must be a regular file',503);data=JSON.parse(await identity.readFile('utf8'));}
    finally {await identity.close();}
    if(!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(data.id))throw error('Invalid asset cache identity',503);
    return data.id;
}
async function resolve(root,user,url,userExtensionsEnabled) {
    if(url.startsWith(PREFIX)) {
        const relative=url.slice(PREFIX.length);
        const publicFile=await safeFile(path.join(root,'public/scripts/extensions/third-party'),relative);
        if(publicFile)return {file:publicFile,isPublic:true};
        const file=await userExtensionsEnabled(user) ? await safeFile(user.directories.extensions,relative) : null;
        return file?{file,isPublic:false}:null;
    }
    const file=await safeFile(path.join(root,'public'),url.slice(1));
    return file?{file,isPublic:true}:null;
}

/** Discover source metadata, using effective bytes for the narrowly adapted helper entry. */
export function createStaticAssetService(root,{userExtensionsEnabled=()=>false,helperResources}={}) {
    const compressed=new Map(),inflight=new Map(),identities=new Map();let compressedBytes=0,closed=false,activeReads=0;
    async function identity(user) {
        const key=await fs.realpath(user.directories.root);
        if(!identities.has(key))identities.set(key,namespace(user).finally(()=>identities.delete(key)));
        return identities.get(key);
    }
    async function plan(user,providers={}) {
        if(closed)throw error('Static resource service closed',503);
        const id=await identity(user),entries=new Map();
        const enabled=providers.mvuPreload==='tavern'||ASSET_CACHE_FEATURES.some(name=>providers[name]==='tavern');
        if(!enabled)return {version:1,namespace:id,enabled:false,thumbnails:false,mvu:false,external:false,characterResources:false,silencePreload:false,assets:[],limits:ASSET_LIMITS};
        let visited=0,truncated=false;
        async function walk(directory,base) {
            let children;try{children=await fs.readdir(directory,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
            for(const child of children) {
                if(EXCLUDED.has(child.name)||child.name.startsWith('.'))continue;
                if(++visited>20000){truncated=true;return;}
                const url=base+encodeURIComponent(child.name);
                if(child.isDirectory()){await walk(path.join(directory,child.name),url+'/');continue;}
                const type=TYPES[path.extname(child.name).toLowerCase()];
                if(!type||!allowed(decodeURIComponent(url),providers)||entries.has(url))continue;
                const file=await safeFile(directory,child.name);if(!file)continue;
                const stat=await fs.stat(file,{bigint:true});if(stat.size>BigInt(ASSET_LIMITS.maxFileBytes))continue;
                const effective=await helperResources?.metadata(file,stat);
                entries.set(url,{url,revision:effective?.revision||revision(stat),bytes:effective?.bytes??Number(stat.size),kind:type[0]});
            }
        }
        const localAssets=providers.assetCache==='tavern'||providers.silencePreload==='tavern'||providers.littleWhiteBoxPreload==='tavern';
        // express.static(public) runs before the authenticated user extension route.
        if(providers.assetCache==='tavern') {
            for(const name of ['script.js']) {
                const file=await safeFile(path.join(root,'public'),name);if(!file)continue;
                const stat=await fs.stat(file,{bigint:true});if(stat.size<=BigInt(ASSET_LIMITS.maxFileBytes))entries.set('/'+name,{url:'/'+name,revision:revision(stat),bytes:Number(stat.size),kind:'script'});
            }
            for(const name of ['scripts','css','lib','webfonts'])await walk(path.join(root,'public',name),`/${name}/`);
        } else if(localAssets) await walk(path.join(root,'public/scripts/extensions/third-party'),PREFIX);
        if(localAssets&&await userExtensionsEnabled(user))await walk(user.directories.extensions,PREFIX);
        return {version:1,namespace:id,enabled:true,thumbnails:providers.thumbnailCache==='tavern',mvu:providers.mvuPreload==='tavern',external:providers.externalAssetCache==='tavern',characterResources:providers.characterResourceCache==='tavern',silencePreload:providers.silencePreload==='tavern',assets:[...entries.values()],limits:ASSET_LIMITS,truncated};
    }
    async function readResource(user,providers,input,{acceptEncoding='',compressionMode='native',gzipLevel=6,zstdLevel=6,range}={}) {
        if(closed)throw error('Static resource service closed',503);
        const url=canonical(input?.url);
        if(!allowed(url,providers))throw error('Resource caching is disabled',404);
        if(input.namespace!==await identity(user))throw error('Resource cache account changed',403);
        const source=await resolve(root,user,url,userExtensionsEnabled);if(!source)throw error('Static resource not found',404);
        const {file,isPublic}=source;
        const [kind,type]=TYPES[path.extname(url).toLowerCase()];
        const zstdEligible=compressZstd&&compressionMode==='auto-zstd'&&isPublic&&ZSTD_TYPES.has(type);
        let encoding,level;
        if(!range&&compressionMode!=='off'&&(zstdEligible||kind==='media')){
            const qualities=encodingQualities(acceptEncoding);
            const quality=name=>qualities.get(name)??qualities.get('*')??0;
            const zstd=qualities.get('zstd')??0;
            if(zstdEligible&&zstd>0&&zstd>=Math.max(quality('br'),quality('gzip'),quality('deflate'),qualities.get('identity')??0)){
                encoding='zstd';level=zstdLevel;
            }else if(kind==='media'&&quality('gzip')>0){
                encoding='gzip';level=gzipLevel;
            }
        }
        const key=encoding?`${input.namespace}\0${url}\0${input.revision}\0${encoding}\0${level}`:null;
        const handle=await fs.open(file,'r');let body,stat;
        try {
            stat=await handle.stat({bigint:true});
            const effective=await helperResources?.read(file,{stat});
            if((effective?.revision||revision(stat))!==input.revision)throw error('Static resource changed; refresh the page',409);
            if(stat.size>BigInt(ASSET_LIMITS.maxFileBytes))throw error('Resource exceeds local cache item limit',413);
            const cached=key&&compressed.get(key);
            if(cached)return {body:cached,type,encoding,revision:input.revision};
            if(effective?.body)body=effective.body;
            else {
                body=Buffer.alloc(Number(stat.size));let offset=0;
                while(offset<body.length){const read=await handle.read(body,offset,body.length-offset,offset);if(!read.bytesRead)break;offset+=read.bytesRead;}
                if(offset!==body.length)throw error('Static resource changed during reading',409);
            }
            if(revision(await handle.stat({bigint:true}))!==revision(stat))throw error('Static resource changed during reading',409);
        }finally{await handle.close();}
        if(key&&body.length>=1024) {
            let packed=compressed.get(key);
            if(!packed) {
                let job=inflight.get(key);
                if(!job){
                    // HTTP zstd receivers are only required to accept windows up to 8 MiB (RFC 9659).
                    const compression=encoding==='zstd'?compressZstd(body,{params:{[zlib.constants.ZSTD_c_compressionLevel]:level,[zlib.constants.ZSTD_c_windowLog]:23}}):compressGzip(body,{level});
                    job=compression.finally(()=>inflight.delete(key));inflight.set(key,job);
                }
                const value=await job;
                if(value.length<body.length*.9) {
                    packed=value;
                    if(!closed && packed.length<=16*1024*1024 && !compressed.has(key)) {
                        while((compressedBytes+packed.length>32*1024*1024 || compressed.size>=ASSET_LIMITS.maxEntries) && compressed.size){const [old,bytes]=compressed.entries().next().value;compressed.delete(old);compressedBytes-=bytes.length;}
                        compressed.set(key,packed);compressedBytes+=packed.length;
                    }
                }
            }
            if(packed)return {body:packed,type,encoding,revision:input.revision};
        }
        return {body,type,revision:input.revision};
    }
    async function read(...args) {
        if(activeReads>=4)throw error('Resource reader busy; use native loading',429);
        activeReads++;try{return await readResource(...args);}finally{activeReads--;}
    }
    return {plan,read,dispose(){closed=true;compressed.clear();compressedBytes=0;}};
}

export { staticAssetCapability } from "./static-routing.js";
