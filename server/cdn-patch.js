import fs from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite,patchFailure} from './patch.js';
import {raisedUploadParsersBefore} from './upload-compression-patch.js';
export const CDN_PATCH_FILES=['src/server-main.js'];
export const CDN_PATCH_RECORD='.tavern-sprint-cdn-patch.json';
const original="app.use(express.static(path.join(serverDirectory, 'public'), {}));";
const marker='TavernSprint CDN public files';
const legacyReplacement=`// ${marker} begin
const tavernSprintCdn = { version: 1, root: serverDirectory, handle: null };
globalThis.__tavernSprintCdn = tavernSprintCdn;
app.use(express.static(path.join(serverDirectory, 'public'), {
    setHeaders(res, file, stat) { tavernSprintCdn.handle?.(res.req, res, file, stat); },
}));
// ${marker} end`;
const replacement=`// ${marker} begin
const tavernSprintCdn = { version: 2, root: serverDirectory, handle: null };
globalThis.__tavernSprintCdn = tavernSprintCdn;
// Body-parser errors skip normal authentication and plugin routes. Never forward
// their raw message/body to Express's default error renderer or stderr logger.
app.use((error, req, res, next) => {
    const pathname = (req.originalUrl || req.url || '').split('?')[0].toLowerCase();
    const route = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const prefix = '/api/plugins/tavern-sprint/cdn';
    if (!['', '/config', '/credentials', '/credentials/delete', '/verify', '/purge'].some(suffix => route === prefix + suffix)) return next(error);
    if (res.headersSent) { res.destroy(); return; }
    res.set('Cache-Control', 'private, no-store');
    res.set('CDN-Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.status(400).json({ error: 'CDN 请求正文无效', code: 'CDN_INVALID_BODY' });
});
app.use(express.static(path.join(serverDirectory, 'public'), {
    setHeaders(res, file, stat) { tavernSprintCdn.handle?.(res.req, res, file, stat); },
}));
// ${marker} end`;
export function normalizeCdnPatch(source) {
    if(!source.includes(marker))return source;
    const installed=[replacement,legacyReplacement].find(value=>source.split(value).length===2);
    if(!installed||source.split(`// ${marker} begin`).length!==2)throw new Error('CDN 静态文件入口已被修改');
    return source.replace(installed,original);
}
async function read(root) {
    const file=path.join(root,CDN_PATCH_FILES[0]),stat=await fs.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink())throw new Error('CDN 静态文件入口不是普通文件');
    const source=await fs.readFile(file,'utf8');return {file,stat,source,normalized:normalizeCdnPatch(source)};
}
async function compatible(source) {
    const userCss='app.use(userCssMiddleware);';
    if(source.split(original).length!==2||!source.includes("import { serverDirectory } from './server-directory.js';")
        ||!source.includes(`${userCss}\n${original}`))return false;
    const form=source.indexOf("app.use(bodyParser.urlencoded({ extended: true, limit: '500mb' }));");
    if(form>=0&&form<source.indexOf(original))return true;
    return raisedUploadParsersBefore(source,userCss,original);
}
export async function cdnPatchStatus(root) {
    try {const {source,normalized}=await read(root);const supported=source.includes(replacement)&&await compatible(normalized);return {supported,reason:supported?'':'CDN 公共文件入口尚未安装或结构不兼容'};}
    catch(error){return {supported:false,reason:`无法检查 CDN 公共文件入口 (${error.code||error.message})`};}
}
export async function installCdnPatch(root) {
    try {
        const {file,stat,source,normalized}=await read(root);
        if(!await compatible(normalized))return {supported:false,reason:'CDN 公共文件入口结构不兼容'};
        if(source.includes(replacement))return {supported:true,reason:''};
        await atomicWrite(path.join(root,CDN_PATCH_RECORD),JSON.stringify({version:2,file:CDN_PATCH_FILES[0],original,replacement},null,2));
        await atomicWrite(file,normalized.replace(original,replacement),stat.mode);return {supported:true,reason:''};
    } catch(error){return {supported:false,...patchFailure(error),reason:`无法安装 CDN 公共文件入口 (${error.code||error.message})`};}
}
export async function removeCdnPatch(root) {
    try {const {file,stat,source,normalized}=await read(root);if(source!==normalized)await atomicWrite(file,normalized,stat.mode);}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await fs.rm(path.join(root,CDN_PATCH_RECORD),{force:true});
}
