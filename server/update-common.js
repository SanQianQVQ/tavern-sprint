import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

export const UPDATE_ORIGIN = 'https://github.com/SanQianQVQ/tavern-sprint.git';
export const PAIR_PENDING = 'pending-pair.json';
export const PAIR_STATE = 'pair-state.json';
export const PAIR_JOURNAL = 'pair-transaction.json';
export const ZIP_MANIFEST = 'install-manifest.json';
export const ZIP_PAIR_VERSION = 2;
export const ZIP_DIGEST = /^[a-f0-9]{64}$/;
export const ZIP_MIXED = '不支持 Git 和 ZIP 混装或自动转换；请先按原安装方式将两端装为同一发布';
export const ZIP_UNSUPPORTED = '当前启动器不支持 ZIP 成对更新；请停服后运行 prepare-startup，再重启酒馆';
const officialOrigin=url=>/^https:\/\/github\.com\/sanqianqvq\/tavern-sprint(?:\.git)?\/?$/i.test(url);
export const runCommand = promisify(execFile);
export const updateDirectory = root => path.join(root,'.tavern-sprint-updates');
export const updateError = (message,status=409) => Object.assign(new Error(message),{status});
const npmUnavailable = () => Object.assign(updateError('未找到 npm，请管理员在运行酒馆的环境中安装包含 npm 的 Node.js，并确认启动进程的 PATH 包含 npm；重启酒馆后再准备服务器更新',503),{code:'NPM_UNAVAILABLE'});
export function explainUpdateError(error) {
    if(error.code!=='ENOENT'||!String(error.syscall||'').startsWith('spawn '))return error;
    const command=path.basename(error.path||'').toLowerCase();
    if(command==='git'||command==='git.exe')return Object.assign(updateError('未找到 Git，请管理员在运行酒馆的环境中安装 Git，并确认启动进程的 PATH 包含 Git；重启酒馆后再试',503),{code:'GIT_UNAVAILABLE'});
    if(command==='npm'||command==='npm.cmd')return npmUnavailable();
    return error;
}
export async function readJson(file,fallback) {
    try {return JSON.parse(await fs.readFile(file,'utf8'));}
    catch(error) {if(error.code==='ENOENT')return fallback;throw error;}
}
export async function writeJson(file,value) {
    const temporary=`${file}.${randomUUID()}.tmp`;
    try {await fs.writeFile(temporary,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});await fs.rename(temporary,file);}
    finally {await fs.rm(temporary,{force:true});}
}
export async function ensureUpdateDirectory(root) {
    const directory=updateDirectory(root);
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const stat=await fs.lstat(directory);
    if(!stat.isDirectory() || stat.isSymbolicLink())throw updateError('更新目录必须是普通目录');
    return directory;
}
export function commandOptions(cwd,signal) {
    return {cwd,signal,timeout:120_000,maxBuffer:4*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1'}};
}

// cmd.exe reports a missing .cmd as a shell exit, not a spawn ENOENT. Resolve
// its explicit filename first; do not guess from localized shell output.
export async function installStagedDependencies(options,runner=runCommand,platform=process.platform) {
    if(platform==='win32') {
        const env=options.env||process.env;
        const pathKey=Object.keys(env).sort().find(key=>key.toLowerCase()==='path');
        const directories=[options.cwd,...String(env[pathKey]||'').split(';').map(entry=>entry.replace(/^"(.*)"$/,'$1'))];
        let found=false;
        for(const directory of directories.filter(Boolean)) {
            try {
                if((await fs.stat(path.resolve(options.cwd,directory,'npm.cmd'))).isFile()){found=true;break;}
            }catch(error){if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;}
        }
        if(!found)throw npmUnavailable();
    }
    return runner(platform==='win32'?'npm.cmd':'npm',['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{...options,timeout:10*60*1000,shell:platform==='win32'});
}

// Ask Git itself: local, included, global and environment config can all rewrite URLs.
// The resolver and transport use the same working directory and process environment.
export async function runOfficialGit(args,options,runner=runCommand) {
    const resolved=(await runner('git',['ls-remote','--get-url',UPDATE_ORIGIN],options)).stdout.trim();
    if(!officialOrigin(resolved))throw updateError('Git 将官方更新地址重写为其他传输地址，请先移除此更新相关的 URL 重写');
    return runner('git',args,options);
}

export async function gitRootEntry(root) {
    try { return await fs.lstat(path.join(root, '.git')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function inspectRepository(pluginRoot,runner=runCommand,signal,{requireClean=true,detectZip=false}={}) {
    if (detectZip) {
        // The update service passed a canonical root whose package.json it already read.
        if (!await gitRootEntry(pluginRoot)) return null;
    } else {
        const stat=await fs.lstat(pluginRoot);
        if(!stat.isDirectory()||stat.isSymbolicLink())throw updateError('插件必须安装在普通目录，不能直接更新符号链接');
    }
    const options=commandOptions(pluginRoot,signal);
    const git=async args=>(await runner('git',args,options)).stdout.trim();
    let top;
    try {top=await git(['rev-parse','--show-toplevel']);}
    catch(error) {
        const explained=explainUpdateError(error);
        if(explained!==error||error.name==='AbortError')throw explained;
        throw Object.assign(updateError('无法读取此插件的 Git 安装信息，请确认目录权限，或按官方说明将该组件重新安装为独立 Git 仓库'),{code:'GIT_REPOSITORY_UNAVAILABLE'});
    }
    if(await fs.realpath(top)!==await fs.realpath(pluginRoot))throw updateError('插件需要独立的 Git 安装目录');
    const remote=await git(['remote','get-url','origin']);
    if(!officialOrigin(remote))throw updateError('仅支持官方 TavernSprint 仓库的 HTTPS origin');
    const branch=await git(['symbolic-ref','--quiet','--short','HEAD']);
    const upstream=await git(['config','--get',`branch.${branch}.merge`]).catch(()=> '');
    if(branch!=='main' && upstream!=='refs/heads/main')throw updateError('更新仅支持官方 main 分支');
    const dirty=await git(['status','--porcelain','--untracked-files=normal']);
    if(dirty&&requireClean)throw updateError('插件目录有未提交修改，请先备份并处理本地修改');
    return {commit:await git(['rev-parse','HEAD']),branch,dirty:Boolean(dirty)};
}
export async function updateFiles(pluginRoot) {
    const files=await readJson(path.join(pluginRoot,'server/update-files.json'));
    if(!Array.isArray(files)||!files.length)throw updateError('此版本没有可恢复的更新文件清单，请手动更新');
    return files.map(file=>{
        if(typeof file!=='string'||path.posix.normalize(file)!==file||file.includes('\\')||file.startsWith('/')||file.split('/').includes('..')||!(file==='server.js'||file.startsWith('public/')||file.startsWith('src/')||/^\.tavern-sprint-[\w-]+\.json$/.test(file)))throw updateError('更新文件清单含无效路径');
        return file;
    });
}

export async function writeText(file,value,mode=0o600) {
    const temporary=`${file}.${randomUUID()}.tmp`;
    try {await fs.writeFile(temporary,value,{flag:'wx',mode});await fs.rename(temporary,file);}
    finally {await fs.rm(temporary,{force:true});}
}
// The bootstrap can use runner-previous if a process stops between these renames.
export async function replaceRunner(directory,built) {
    const current=path.join(directory,'runner'),previous=path.join(directory,'runner-previous');
    try {
        await fs.access(current);
        await fs.rm(previous,{recursive:true,force:true});
        await fs.rename(current,previous);
    }catch(error){if(error.code!=='ENOENT')throw error;}
    await fs.rename(built,current);
}
