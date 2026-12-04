import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';
export const COMPRESSION_PATCH_FILES = ['src/server-main.js'];
export const COMPRESSION_PATCH_RECORD = '.tavern-sprint-compression-patch.json';
const original = 'app.use(compression());';
const binding = "import { serverDirectory } from './server-directory.js';";
const marker = 'TavernSprint compression';
const replacement = `// ${marker} begin
const tavernSprintCompression = { version: 1, root: serverDirectory, native: compression(), handle: null };
globalThis.__tavernSprintCompression = tavernSprintCompression;
app.use((req, res, next) => (tavernSprintCompression.handle || tavernSprintCompression.native)(req, res, next));
// ${marker} end`;
async function read(root) {
    const file=path.join(root,COMPRESSION_PATCH_FILES[0]),stat=await fs.lstat(file);
    if(!stat.isFile())throw new Error('压缩入口不是普通文件');
    const source=await fs.readFile(file,'utf8');
    if(source.includes(marker)&&source.split(replacement).length!==2)throw new Error('压缩适配已被修改，请检查源码');
    const normalized=source.replace(replacement,original);
    return {file,stat,source,normalized};
}
export async function compressionPatchStatus(root) {
    try {
        const {source,normalized}=await read(root);
        const supported=source!==normalized&&normalized.split(original).length===2&&normalized.includes(binding);
        return {supported,reason:supported?'':'全局压缩入口尚未安装，或原有压缩配置已被其他插件修改'};
    }catch(error){return {supported:false,reason:`无法检查全局压缩入口 (${error.code||error.message})`};}
}
export async function installCompressionPatch(root) {
    try {
        const {file,stat,source,normalized}=await read(root);
        if(normalized.split(original).length!==2||!normalized.includes(binding))return {supported:false,reason:'全局压缩入口结构不兼容；请检查其他压缩插件或自定义配置'};
        if(source!==normalized)return {supported:true,reason:''};
        await atomicWrite(path.join(root,COMPRESSION_PATCH_RECORD),JSON.stringify({version:1,file:COMPRESSION_PATCH_FILES[0],original,replacement},null,2));
        await atomicWrite(file,normalized.replace(original,replacement),stat.mode);
        return {supported:true,reason:''};
    }catch(error){return {supported:false,...patchFailure(error),reason:`无法安装全局压缩入口 (${error.code||error.message})`};}
}
export async function removeCompressionPatch(root) {
    try {const {file,stat,source,normalized}=await read(root);if(source!==normalized)await atomicWrite(file,normalized,stat.mode);}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await fs.rm(path.join(root,COMPRESSION_PATCH_RECORD),{force:true});
}
