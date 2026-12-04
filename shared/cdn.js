export const CDN_PROVIDERS = Object.freeze(['cloudflare','aliyun','edgeone','custom']);
export const CDN_DEFAULTS = Object.freeze({enabled:false,provider:'cloudflare',customName:'',publicOrigin:'',publicPaths:Object.freeze([]),edgeTtl:3600,zoneId:''});
export function cdnError(message,status=400,code='CDN_INVALID_INPUT') { return Object.assign(new Error(message),{status,code,cdnSafe:true}); }
function object(input,keys) {
    if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(key=>!keys.includes(key)))throw cdnError('CDN 配置包含无效字段');
}
export function validatePublicPath(value) {
    if(typeof value!=='string' || value.length>1024 || !/^\/[A-Za-z0-9_./@+-]+$/.test(value) || value.includes('//') || value.split('/').some(part=>part==='.'||part==='..'||part.startsWith('.')))throw cdnError('公开资源必须是无编码、无查询参数的精确路径');
    if(value==='/lib.js'||value==='/css/user.css' || !/\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpe?g|webp|gif|ico|m4a|mp3|ogg|wav|webm)$/i.test(value))throw cdnError('此资源类型不能公开缓存');
    if(value!=='/script.js'&&!['/scripts/','/css/','/lib/','/webfonts/','/img/','/sounds/'].some(prefix=>value.startsWith(prefix)))throw cdnError('只能授权酒馆 public 目录中的静态资源');
    return value;
}
export function validateCdnConfig(input,{stored=false}={}) {
    object(input,['enabled','provider','customName','publicOrigin','publicPaths','edgeTtl','zoneId','sharedRiskAccepted']);
    if(typeof input.enabled!=='boolean'||!CDN_PROVIDERS.includes(input.provider)||typeof input.customName!=='string'||input.customName.length>40||/[\x00-\x1f\x7f]/.test(input.customName))throw cdnError('请选择有效的 CDN 供应商和名称');
    if(!Number.isInteger(input.edgeTtl)||input.edgeTtl<60||input.edgeTtl>2592000)throw cdnError('CDN 有效期应为 60–2592000 秒');
    if(typeof input.publicOrigin!=='string')throw cdnError('请填写 HTTPS 站点来源');
    let origin=input.publicOrigin;
    if(origin) {
        let url;try{url=new URL(origin);}catch{throw cdnError('请填写有效的 HTTPS 站点来源');}
        if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.port||origin!==url.origin)throw cdnError('站点来源只允许 HTTPS 域名，不含路径、凭据或自定义端口');
        origin=url.origin;
    }
    if(!Array.isArray(input.publicPaths)||input.publicPaths.length>256)throw cdnError('最多授权 256 个精确公共资源路径');
    const publicPaths=[...new Set(input.publicPaths.map(validatePublicPath))];
    if(typeof input.zoneId!=='string'||(input.zoneId!==''&&!/^[a-f\d]{32}$/i.test(input.zoneId)))throw cdnError('Cloudflare Zone ID 应为 32 位十六进制字符');
    if(input.enabled && (!origin||!publicPaths.length))throw cdnError('启用 CDN 需要站点来源和明确授权的公共资源');
    if(input.enabled&&!stored&&input.sharedRiskAccepted!==true)throw cdnError('请确认所选资源可公开共享缓存');
    return {enabled:input.enabled,provider:input.provider,customName:input.customName.trim(),publicOrigin:origin,publicPaths,edgeTtl:input.edgeTtl,zoneId:input.zoneId.toLowerCase()};
}
export function validateCdnCredentials(input,current) {
    object(input,['authMode','token','globalKey','email']);
    if(!['token','globalKey'].includes(input.authMode))throw cdnError('请选择 API Token 或 Global API Key');
    const secretName=input.authMode==='token'?'token':'globalKey';
    if(input.authMode==='token'&&(input.globalKey!==undefined||input.email!==undefined)||input.authMode==='globalKey'&&input.token!==undefined)throw cdnError('凭据字段与认证方式不匹配');
    if(input[secretName]===undefined && current?.authMode===input.authMode && input.email===undefined)return current;
    const secret=input[secretName];
    if(typeof secret!=='string'||secret.length<1||secret.length>4096||!/^[\x21-\x7e]+$/.test(secret))throw cdnError('请填写有效凭据；空字符串不会删除已保存凭据');
    if(input.authMode==='token')return {authMode:'token',token:secret};
    if(typeof input.email!=='string'||input.email.length>254||!/^\S+@\S+\.\S+$/.test(input.email)||/[^\x21-\x7e]/.test(input.email))throw cdnError('Global API Key 需要有效账户邮箱');
    return {authMode:'globalKey',globalKey:secret,email:input.email};
}
export function validatePurge(input,config) {
    object(input,['paths']);
    if(!Array.isArray(input.paths)||input.paths.length<1||input.paths.length>30)throw cdnError('每次请选择 1–30 个已授权路径');
    const paths=[...new Set(input.paths.map(validatePublicPath))];
    if(paths.some(value=>!config.publicPaths.includes(value)))throw cdnError('只能清除已保存的公共资源路径');
    return paths;
}
