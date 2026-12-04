import fs from 'node:fs/promises';
import path from 'node:path';
import {CDN_DEFAULTS,cdnError,validateCdnConfig,validateCdnCredentials,validatePurge} from '../shared/cdn.js';
import {atomicWrite} from './patch.js';
import {createCdnVault,readCdnFile} from './cdn-vault.js';
import {cdnPatchStatus} from './cdn-patch.js';
import {staticAssetCapability} from './static-routing.js';
import {createCdnHeaderHandler} from './cdn-headers.js';
const requireAdmin=user=>{if(user?.profile?.admin!==true)throw cdnError('仅管理员可以管理 CDN 配置和凭据',403,'CDN_ADMIN_REQUIRED');};
const storageMessage='CDN 配置或凭据存储不可用；请恢复密钥备份或检查文件权限';
const apiOrigin='https://api.cloudflare.com/client/v4';

export async function createCdnService(root,{dataRoot=globalThis.DATA_ROOT??path.join(root,'data'),globals=globalThis,fetch=globalThis.fetch}={}) {
    root=await fs.realpath(root);
    await fs.mkdir(dataRoot,{recursive:true,mode:0o700});dataRoot=await fs.realpath(dataRoot);
    const file=path.join(dataRoot,'tavern-sprint-cdn.json'),vault=createCdnVault(dataRoot);
    let config={...CDN_DEFAULTS,publicPaths:[]},envelope=null,authMode=null,storageIssue='',configReadable=true,closed=false,writes=Promise.resolve(),busy=false;
    try {
        const stored=await readCdnFile(file);
        if(stored.version!==1)throw new Error('version');
        config=validateCdnConfig(stored.config,{stored:true});envelope=stored.credentials??null;
    } catch(error) {if(error.code!=='ENOENT'){storageIssue=storageMessage;configReadable=false;}}
    if(envelope)try{authMode=(await vault.decrypt(envelope)).authMode;}catch{storageIssue=storageMessage;}
    const patch=await cdnPatchStatus(root),routing=await staticAssetCapability(root),slot=globals.__tavernSprintCdn;
    const loaded=slot?.version===2&&await fs.realpath(slot.root).catch(()=>null)===root;
    const supported=patch.supported&&routing.supported&&loaded;
    const handler=createCdnHeaderHandler(root,()=>closed||storageIssue?{enabled:false}:config);
    if(supported)slot.handle=handler;
    function status(user) {
        const isAdmin=user?.profile?.admin===true;
        const available=isAdmin&&!closed&&!storageIssue;
        return {isAdmin,config:{...config,publicPaths:[...config.publicPaths]},credentials:{configured:Boolean(envelope),authMode},storageIssue,
            capabilities:{canConfigure:available,canSaveCredentials:available&&loaded,canDeleteCredentials:isAdmin&&!closed&&configReadable,credentialsProtected:loaded,canPurge:available&&config.provider==='cloudflare'&&Boolean(envelope&&config.zoneId&&config.publicOrigin&&config.publicPaths.length),
                canVerify:available&&config.provider==='cloudflare'&&Boolean(envelope&&config.zoneId),headersActive:supported&&!closed&&!storageIssue&&config.enabled,
                requiresRestart:patch.supported&&!loaded,reason:storageIssue||(!patch.supported?patch.reason:!routing.supported?routing.reason:!loaded?'CDN 公共文件入口已准备；需要重启酒馆服务器':'')}};
    }
    function ensureStorage() {if(closed)throw cdnError('CDN 服务已关闭',503,'CDN_CLOSED');if(storageIssue)throw cdnError(storageMessage,503,'CDN_STORAGE_UNAVAILABLE');}
    function exclusive(task) {const operation=writes.catch(()=>{}).then(task);writes=operation;return operation;}
    async function persist(nextConfig,nextEnvelope) {
        try {await atomicWrite(file,JSON.stringify({version:1,config:nextConfig,credentials:nextEnvelope},null,2));}
        catch {throw cdnError(storageMessage,503,'CDN_STORAGE_UNAVAILABLE');}
        config=nextConfig;envelope=nextEnvelope;
    }
    async function saveConfig(user,input) {
        requireAdmin(user);const next=validateCdnConfig(input);
        return exclusive(async()=>{
            ensureStorage();
            for(const url of next.publicPaths) {
                const expected=path.join(root,'public',url.slice(1));
                try {if(await fs.realpath(expected)!==expected||!(await fs.stat(expected)).isFile())throw new Error('file');}
                catch {throw cdnError('公开路径必须对应 public 目录内的真实普通文件，不能是符号链接或用户扩展回退');}
            }
            await persist(next,envelope);return status(user);
        });
    }
    async function saveCredentials(user,input) {
        requireAdmin(user);
        return exclusive(async()=>{
            ensureStorage();
            if(!loaded)throw cdnError('凭据保护入口需要重启酒馆后生效',409,'CDN_RESTART_REQUIRED');
            const current=envelope?await vault.decrypt(envelope):null;
            const next=validateCdnCredentials(input,current),encrypted=await vault.encrypt(next,{hasEnvelope:Boolean(envelope)});
            await persist(config,encrypted);authMode=next.authMode;return status(user);
        });
    }
    async function deleteCredentials(user) {
        requireAdmin(user);
        return exclusive(async()=>{
            if(closed)throw cdnError('CDN 服务已关闭',503,'CDN_CLOSED');
            if(!configReadable)throw cdnError(storageMessage,503,'CDN_STORAGE_UNAVAILABLE');
            await persist(config,null);authMode=null;storageIssue='';return status(user);
        });
    }
    async function request(method,suffix,body) {
        ensureStorage();
        if(config.provider!=='cloudflare'||!envelope||!config.zoneId)throw cdnError('当前 CDN 未配置可用的 Cloudflare API 凭据和 Zone ID',409,'CDN_API_UNAVAILABLE');
        if(busy)throw cdnError('CDN 请求正在进行，请稍后重试',429,'CDN_BUSY');
        busy=true;
        try {
            const selectedZone=config.zoneId,savedEnvelope=envelope;
            const credentials=await vault.decrypt(savedEnvelope);
            const headers={'Content-Type':'application/json'};
            if(credentials.authMode==='token')headers.Authorization=`Bearer ${credentials.token}`;
            else {headers['X-Auth-Key']=credentials.globalKey;headers['X-Auth-Email']=credentials.email;}
            const response=await fetch(`${apiOrigin}/zones/${selectedZone}${suffix}`,{method,headers,redirect:'error',signal:AbortSignal.timeout(15000),...(body?{body:JSON.stringify(body)}:{})});
            if(!response.ok) {await response.body?.cancel();throw cdnError('CDN 拒绝请求；请检查站点、凭据及此操作权限',502,'CDN_UPSTREAM_REJECTED');}
            if(Number(response.headers.get('content-length'))>65536){await response.body?.cancel();throw cdnError('CDN 响应超出大小限制',502,'CDN_RESPONSE_INVALID');}
            const reader=response.body?.getReader();if(!reader)throw cdnError('CDN 响应无效',502,'CDN_RESPONSE_INVALID');
            const chunks=[];let size=0;
            try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();throw cdnError('CDN 响应超出大小限制',502,'CDN_RESPONSE_INVALID');}chunks.push(Buffer.from(value));}}
            finally {reader.releaseLock();}
            let result;try{result=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw cdnError('CDN 响应无效',502,'CDN_RESPONSE_INVALID');}
            if(result?.success!==true)throw cdnError('CDN 拒绝请求；请检查站点、凭据及此操作权限',502,'CDN_UPSTREAM_REJECTED');
            return result.result;
        } catch(error) {
            if(error.code==='CDN_STORAGE_UNAVAILABLE')storageIssue=storageMessage;
            if(error.cdnSafe)throw error;
            throw cdnError('CDN 连接失败或超时，请稍后重试',502,'CDN_CONNECTION_FAILED');
        } finally {busy=false;}
    }
    async function verify(user) {
        requireAdmin(user);const selectedZone=config.zoneId,zone=await request('GET','');
        if(zone?.id!==selectedZone||typeof zone.name!=='string'||typeof zone.status!=='string')throw cdnError('CDN 站点响应无效',502,'CDN_RESPONSE_INVALID');
        return {accepted:true,zone:{id:zone.id,name:zone.name,status:zone.status}};
    }
    async function purge(user,input) {
        requireAdmin(user);ensureStorage();const paths=validatePurge(input,config);
        if(!config.publicOrigin)throw cdnError('尚未配置公共站点来源',409,'CDN_API_UNAVAILABLE');
        await request('POST','/purge_cache',{files:paths.map(value=>config.publicOrigin+value)});
        return {accepted:true,count:paths.length,message:'CDN 清除请求已接受'};
    }
    return {status,saveConfig,saveCredentials,deleteCredentials,verify,purge,async dispose(){closed=true;await writes.catch(()=>{});if(supported&&slot.handle===handler)slot.handle=null;}};
}
export function mountCdnRoutes(router,service) {
    const route=handler=>async(req,res)=>{
        res.set('Cache-Control','private, no-store');res.set('CDN-Cache-Control','no-store');
        if(!req.user?.directories?.root)return res.sendStatus(401);
        try {res.json(await handler(req));}
        catch(error){res.status(error.cdnSafe?error.status:500).json({error:error.cdnSafe?error.message:'CDN 请求失败',code:error.cdnSafe?error.code:'CDN_REQUEST_FAILED'});}
    };
    router.get('/cdn',route(req=>service.status(req.user)));
    router.post('/cdn/config',route(req=>service.saveConfig(req.user,req.body)));
    router.post('/cdn/credentials',route(req=>service.saveCredentials(req.user,req.body)));
    router.post('/cdn/credentials/delete',route(req=>service.deleteCredentials(req.user)));
    router.post('/cdn/verify',route(req=>service.verify(req.user)));
    router.post('/cdn/purge',route(req=>service.purge(req.user,req.body)));
}
