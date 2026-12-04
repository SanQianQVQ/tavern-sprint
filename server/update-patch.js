import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { checkUpdateLockSupport } from './update-lock.js';
import { prepareLockDependencies } from './update-lock-bundle.js';
import { BOOTSTRAP_MARKER } from './update-bootstrap.js';
import { readJson,writeJson,ensureUpdateDirectory,writeText,replaceRunner } from './update-common.js';

const packageRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const RECORD='.tavern-sprint-update-patch.json';
const START="    await import('./src/server-main.js');";
const LOADER='            const pluginRepo = git(pluginPath);';
function replacements(root,pluginRoot) {
    const relative=path.relative(root,pluginRoot).split(path.sep).join('/');
    if(!relative.startsWith('plugins/')||relative.split('/').length!==2)throw new Error('服务器插件必须位于酒馆 plugins 的直接子目录');
    return [
        {file:'server.js',original:START,replacement:`    // TavernSprint update startup begin\n    await (await import(${JSON.stringify('./.tavern-sprint-updates/bootstrap.mjs')})).beforeServerStart(${JSON.stringify(relative)});\n    // TavernSprint update startup end\n${START}`},
        {file:'src/plugin-loader.js',original:LOADER,replacement:`            // TavernSprint managed update begin\n            if (path.resolve(pluginPath) === path.resolve(${JSON.stringify(relative)})) continue;\n            // TavernSprint managed update end\n${LOADER}`},
    ];
}
export async function updatePatchStatus(root,{pluginRoot=packageRoot}={}) {
    try {
        root=await fs.realpath(root);pluginRoot=await fs.realpath(pluginRoot);
        const records=replacements(root,pluginRoot);
        for(const record of records)if(!(await fs.readFile(path.join(root,record.file),'utf8')).includes(record.replacement))return {supported:false,reason:'更新启动适配尚未安装；请停服后运行 prepare-startup，再启动酒馆'};
        const bootstrap=await fs.readFile(path.join(root,'.tavern-sprint-updates/bootstrap.mjs'),'utf8');
        if(!bootstrap.includes(BOOTSTRAP_MARKER))return {supported:false,reason:'更新启动锁仍为旧版；请停服后运行 prepare-startup，再启动酒馆'};
        return {supported:true,reason:''};
    } catch(error) {return {supported:false,reason:`无法检查更新启动适配 (${error.code||error.message})`};}
}
export async function installUpdatePatches(root,{pluginRoot=packageRoot}={}) {
    try {
        root=await fs.realpath(root);pluginRoot=await fs.realpath(pluginRoot);
        const records=replacements(root,pluginRoot);
        const entries=[];
        for(const record of records) {
            const file=path.join(root,record.file),stat=await fs.lstat(file);
            if(!stat.isFile())throw new Error(`${record.file} 不是普通文件`);
            const source=await fs.readFile(file,'utf8');
            if(source.includes(record.replacement))continue;
            if(source.includes('TavernSprint update startup')||source.includes('TavernSprint managed update')||source.split(record.original).length!==2)throw new Error(`${record.file} 启动结构不兼容`);
            entries.push({file,source,mode:stat.mode,record});
        }
        const directory=await ensureUpdateDirectory(root);
        checkUpdateLockSupport(root);
        const lockBundle=await prepareLockDependencies(directory);
        const built=path.join(directory,`runner-build-${randomUUID()}`);
        await fs.mkdir(path.join(built,'server'),{recursive:true});
        for(const name of ['update-common.js','update-transaction.js'])await fs.copyFile(path.join(packageRoot,'server',name),path.join(built,'server',name));
        const lockSource=await fs.readFile(path.join(packageRoot,'server/update-lock.js'),'utf8');
        await fs.writeFile(path.join(built,'server/update-lock.js'),lockBundle ? lockSource.replace("'fs-ext-extra-prebuilt'",JSON.stringify(`../../${lockBundle}/node_modules/fs-ext-extra-prebuilt/dist/fs-ext.js`)) : lockSource);
        const apply=await fs.readFile(path.join(packageRoot,'tools/apply-update.js'),'utf8');
        await fs.writeFile(path.join(built,'apply-update.js'),apply);
        await writeJson(path.join(built,'package.json'),{type:'module'});
        await replaceRunner(directory,built);
        await writeText(path.join(directory,'bootstrap.mjs'),await fs.readFile(path.join(packageRoot,'server/update-bootstrap.js')));
        await writeJson(path.join(root,RECORD),{version:1,records});
        for(const entry of entries)await writeText(entry.file,entry.source.replace(entry.record.original,entry.record.replacement),entry.mode);
        return {supported:true,reason:''};
    } catch(error) {return {supported:false,reason:`无法安装更新启动适配 (${error.code||error.message})`};}
}
export async function removeUpdatePatches(root) {
    const saved=await readJson(path.join(root,RECORD),null);
    if(!saved)return;
    for(const record of saved.records) {
        if(!['server.js','src/plugin-loader.js'].includes(record.file))throw new Error('Invalid update patch record');
        const file=path.join(root,record.file),source=await fs.readFile(file,'utf8');
        if(source.includes(record.replacement))await writeText(file,source.replace(record.replacement,record.original),(await fs.stat(file)).mode);
        else if(source.includes('TavernSprint update startup')||source.includes('TavernSprint managed update'))throw new Error(`Modified update patch in ${record.file}; inspect before uninstalling`);
    }
    await fs.rm(path.join(root,RECORD),{force:true});
}
