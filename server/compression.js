import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import { atomicWrite } from './patch.js';
import { compressionPatchStatus } from './compression-patch.js';
const DEFAULT = {mode:'native',gzipLevel:6,brotliQuality:4,zstdLevel:6};
const zstdSupported=typeof zlib.zstdCompress==='function';
const error = (message,status) => Object.assign(new Error(message),{status});
export function validateCompression(input) {
    const zstdLevel=input?.zstdLevel===undefined?DEFAULT.zstdLevel:input.zstdLevel;
    if(!input || !['native','off','auto','gzip','auto-zstd'].includes(input.mode)
        || !Number.isInteger(input.gzipLevel) || input.gzipLevel<1 || input.gzipLevel>9
        || !Number.isInteger(input.brotliQuality) || input.brotliQuality<0 || input.brotliQuality>11
        || !Number.isInteger(zstdLevel) || zstdLevel<1 || zstdLevel>9)throw error('请选择有效的压缩模式、gzip 等级 1–9、Brotli 等级 0–11 和 Zstd 等级 1–9',400);
    return {mode:input.mode,gzipLevel:input.gzipLevel,brotliQuality:input.brotliQuality,zstdLevel};
}
function acceptsGzip(header) {
    // Explicit gzip;q=0 must override a wildcard; identity preference is respected.
    const values=new Map(String(header||'').toLowerCase().split(',').map(value=>{
        const [name,...params]=value.trim().split(';');const q=params.find(part=>/^\s*q\s*=/.test(part));
        return [name.trim(),q?Number(q.split('=')[1]):1];
    }));
    const quality=values.get('gzip')??values.get('*')??0;
    const identity=values.get('identity')??0;
    return Number.isFinite(quality)&&quality>0&&quality<=1&&quality>=identity;
}
function middleware(factory, policy) {
    if(policy.mode==='native')return null;
    // Retain res.flush() and the native response stream API even with compression off.
    const handler=factory({level:policy.gzipLevel,brotli:{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:policy.brotliQuality}},
        filter(req,res){
            if(policy.mode==='off'||req.headers.range||res.statusCode===206)return false;
            if(String(res.getHeader('Content-Type')||'').split(';')[0].trim().toLowerCase()==='text/event-stream')return false;
            return factory.filter(req,res);
        }});
    if(policy.mode!=='gzip')return handler;
    return (req,res,next)=>{
        // Only the codec negotiator sees the restricted offer. Downstream handlers
        // retain the actual request headers, including upstream proxy requests.
        const offer=Object.create(req);
        offer.headers={...req.headers,'accept-encoding':acceptsGzip(req.headers['accept-encoding'])?'gzip':'identity'};
        return handler(offer,res,next);
    };
}
export async function createCompressionService(root,{dataRoot=globalThis.DATA_ROOT??path.join(root,'data'),globals=globalThis,compression}={}) {
    root=await fs.realpath(root);
    const patch=await compressionPatchStatus(root);
    const slot=globals.__tavernSprintCompression;
    const loaded=slot?.version===1&&await fs.realpath(slot.root).catch(()=>null)===root;
    let factory=compression,issue='';
    try{factory??=createRequire(path.join(root,'package.json'))('compression');}
    catch(e){issue=`无法载入酒馆压缩模块 (${e.code||e.message})`;}
    const file=path.join(dataRoot,'tavern-sprint-compression.json');
    let policy={...DEFAULT},configured=false,storageIssue='';
    try {
        const stat=await fs.lstat(file);
        if(!stat.isFile()||stat.isSymbolicLink())throw new Error('压缩策略必须是普通文件');
        policy=validateCompression(JSON.parse(await fs.readFile(file,'utf8')));
        configured=true;
    }catch(e){if(e.code!=='ENOENT')storageIssue=`无法读取压缩策略 (${e.code||e.message})`;}
    const supported=patch.supported&&loaded&&typeof factory?.filter==='function'&&!storageIssue;
    const capability={supported,requiresRestart:patch.supported&&!loaded,reason:storageIssue||issue||(!patch.supported?patch.reason:!loaded?'压缩入口已准备；首次启用需要重启酒馆服务器':'')};
    let owned,closed=false,writes=Promise.resolve();
    function apply(next){owned=middleware(factory,next);slot.handle=owned;}
    if(supported)apply(policy);
    function status(user){
        const active=supported&&!closed?{...policy}:null;
        if(active?.mode==='auto-zstd'&&!zstdSupported)active.mode='auto';
        return {policy:{...policy},active,isAdmin:user?.profile?.admin===true,configured,zstdSupported,...capability};
    }
    async function writePolicy(user,input,onlyIfUnconfigured){
        if(!user?.profile?.admin)throw error('全局压缩影响所有用户，仅管理员可以修改',403);
        const next=validateCompression(input);
        const operation=writes.catch(()=>{}).then(async()=>{
            if(closed)throw error('压缩服务已关闭',503);
            if(onlyIfUnconfigured&&configured)return status(user);
            if(!supported)throw error(capability.reason||'全局压缩不可用',409);
            if(next.mode==='auto-zstd'&&!zstdSupported)throw error('当前 Node.js 不支持 Zstd 响应压缩',409);
            await atomicWrite(file,JSON.stringify(next,null,2));
            configured=true;policy=next;apply(next);return status(user);
        });writes=operation;return operation;
    }
    return {
        status,save:(user,input)=>writePolicy(user,input,false),
        enableRecommended:user=>writePolicy(user,{...DEFAULT,mode:'auto'},true),
        policy:()=>({...policy}),async dispose(){closed=true;await writes.catch(()=>{});if(loaded&&slot.handle===owned)slot.handle=null;}
    };
}
