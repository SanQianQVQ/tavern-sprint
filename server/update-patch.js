import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { checkUpdateLockSupport } from './update-lock.js';
import { prepareLockDependencies } from './update-lock-bundle.js';
import { BOOTSTRAP_MARKER, PAIRED_BOOTSTRAP_MARKER } from './update-bootstrap.js';
import { readJson,writeJson,ensureUpdateDirectory,writeText,replaceRunner,ZIP_UNSUPPORTED } from './update-common.js';
import { mainHasPairedStartup, pairedStartupRecords, pairRunnerOutput } from './update-pair-transaction.js';

const packageRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const RECORD='.tavern-sprint-update-patch.json';
const START="    await import('./src/server-main.js');";
const LOADER='            const pluginRepo = git(pluginPath);';
const PAIR_UNSUPPORTED='酒馆尚未安装配对启动适配；请停服后运行 prepare-startup 后再检查';
function replacements(root,pluginRoot) {
    const relative=path.relative(root,pluginRoot).split(path.sep).join('/');
    if(!relative.startsWith('plugins/')||relative.split('/').length!==2)throw new Error('服务器插件必须位于酒馆 plugins 的直接子目录');
    const invoke=`(await import(${JSON.stringify('./.tavern-sprint-updates/bootstrap.mjs')})).beforeServerStart(${JSON.stringify(relative)})`;
    return [
        {file:'server.js',original:START,
            previous:`    // TavernSprint update startup begin\n    await ${invoke};\n    // TavernSprint update startup end\n${START}`,
            replacement:`    // TavernSprint update startup begin
    const tavernSprintBoot = await ${invoke};
    try {
    ${START}
    } catch (error) {
        if (tavernSprintBoot) await tavernSprintBoot.fail(error);
        throw error;
    }
    // TavernSprint update startup end`},
        {file:'src/plugin-loader.js',original:LOADER,replacement:`            // TavernSprint managed update begin\n            if (path.resolve(pluginPath) === path.resolve(${JSON.stringify(relative)})) continue;\n            // TavernSprint managed update end\n${LOADER}`},
    ];
}
export async function updatePatchStatus(root,{pluginRoot=packageRoot,zip=false}={}) {
    try {
        root=await fs.realpath(root);pluginRoot=await fs.realpath(pluginRoot);
        const records=replacements(root,pluginRoot);
        let pairedEntry=true;
        for(const record of records) {
            const source=await fs.readFile(path.join(root,record.file),'utf8');
            if(source.includes(record.replacement))continue;
            if(record.previous&&source.includes(record.previous))pairedEntry=false;
            else return {supported:false,reason:'更新启动适配尚未安装；请停服后运行 prepare-startup，再启动酒馆'};
        }
        const bootstrap=await fs.readFile(path.join(root,'.tavern-sprint-updates/bootstrap.mjs'),'utf8');
        if(!bootstrap.includes(BOOTSTRAP_MARKER))return {supported:false,reason:'更新启动锁仍为旧版；请停服后运行 prepare-startup，再启动酒馆'};
        const pairedSupported=pairedEntry&&bootstrap.includes(PAIRED_BOOTSTRAP_MARKER)&&await mainHasPairedStartup(root);
        if (zip && pairedSupported) {
            const directory = path.join(root, '.tavern-sprint-updates');
            const checked = file => fs.lstat(file).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            const active = path.join(directory, 'runner');
            const normal = await checked(active);
            const runner = normal ? active : path.join(directory, 'runner-previous');
            const installed = normal ?? await checked(runner);
            const zipSupported = installed?.isDirectory() === true
                && (await checked(path.join(runner, 'server/update-zip-identity.js')))?.isFile() === true;
            return {supported:true,reason:'',pairedSupported,pairedReason:'',zipSupported,zipReason:zipSupported?'':ZIP_UNSUPPORTED};
        }
        return {supported:true,reason:'',pairedSupported,pairedReason:pairedSupported?'':PAIR_UNSUPPORTED};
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
            const previous=record.previous&&source.includes(record.previous)?record.previous:record.original;
            if((previous===record.original&&(source.includes('TavernSprint update startup')||source.includes('TavernSprint managed update')))||source.split(previous).length!==2)throw new Error(`${record.file} 启动结构不兼容`);
            entries.push({file,source:source.replace(previous,record.replacement),mode:stat.mode});
        }
        const main=await preparePairedMain(root);
        if(main) {
            records.push(...main.records);
            if(main.next!==main.source)entries.push({file:main.file,source:main.next,mode:main.mode});
        }
        const directory=await ensureUpdateDirectory(root);
        checkUpdateLockSupport(root);
        const lockBundle=await prepareLockDependencies(directory);
        const built=path.join(directory,`runner-build-${randomUUID()}`);
        await fs.mkdir(path.join(built,'server'),{recursive:true});
        for(const name of ['update-common.js','update-transaction.js','update-pair-transaction.js','update-pair-tool.js','update-releases.js','update-zip-identity.js'])await fs.copyFile(path.join(packageRoot,'server',name),path.join(built,'server',name));
        const lockSource=await fs.readFile(path.join(packageRoot,'server/update-lock.js'),'utf8');
        await fs.writeFile(path.join(built,'server/update-lock.js'),lockBundle ? lockSource.replace("'fs-ext-extra-prebuilt'",JSON.stringify(`../../${lockBundle}/node_modules/fs-ext-extra-prebuilt/dist/fs-ext.js`)) : lockSource);
        const apply=await fs.readFile(path.join(packageRoot,'tools/apply-update.js'),'utf8');
        await fs.writeFile(path.join(built,'apply-update.js'),apply);
        await writeJson(path.join(built,'package.json'),{type:'module'});
        const bootstrap=await fs.readFile(path.join(packageRoot,'server/update-bootstrap.js'));
        if(process.env.TAVERN_SPRINT_PAIR_BOOT_ID) {
            const {nextRunner,nextBootstrap}=pairRunnerOutput(directory,process.env.TAVERN_SPRINT_PAIR_BOOT_ID);
            await fs.rename(built,nextRunner);
            await writeText(nextBootstrap,bootstrap);
        } else {
            await replaceRunner(directory,built);
            await writeText(path.join(directory,'bootstrap.mjs'),bootstrap);
        }
        await writeJson(path.join(root,RECORD),{version:1,records});
        for(const entry of entries)await writeText(entry.file,entry.source,entry.mode);
        return {supported:true,reason:'',pairedSupported:Boolean(main),pairedReason:main?'':PAIR_UNSUPPORTED};
    } catch(error) {return {supported:false,reason:`无法安装更新启动适配 (${error.code||error.message})`};}
}
async function preparePairedMain(root) {
    const name='src/server-main.js',file=path.join(root,name);
    const stat=await fs.lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if(!stat?.isFile())return null;
    const source=await fs.readFile(file,'utf8'),newline=source.includes('\r\n')?'\r\n':'\n';
    const records=pairedStartupRecords.map(record=>({file:name, original:record.original,
        replacement:record.replacement.replaceAll('\n',newline)}));
    let next=source;
    for(const {original,replacement} of records) {
        if(next.includes(replacement))continue;
        if(next.split(original).length!==2)return null;
        next=next.replace(original,replacement);
    }
    if(next.split('TavernSprint paired startup').length!==records.length+1)return null;
    return {file,source,next,records,mode:stat.mode};
}
export async function removeUpdatePatches(root) {
    const saved=await readJson(path.join(root,RECORD),null);
    if(!saved)return;
    for(const record of saved.records) {
        if(!['server.js','src/plugin-loader.js','src/server-main.js'].includes(record.file))throw new Error('Invalid update patch record');
        const file=path.join(root,record.file),source=await fs.readFile(file,'utf8');
        if(source.includes(record.replacement))await writeText(file,source.replace(record.replacement,record.original),(await fs.stat(file)).mode);
        else if(source.includes('TavernSprint update startup')||source.includes('TavernSprint managed update')||source.includes('TavernSprint paired startup'))throw new Error(`Modified update patch in ${record.file}; inspect before uninstalling`);
    }
    await fs.rm(path.join(root,RECORD),{force:true});
}
