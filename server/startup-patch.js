import { installSettingsSavePatch, removeSettingsSavePatch } from './settings-save-patch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWrite, incompatibleCapability, patchFailure } from './patch.js';
import { QR_FILE, QR_ORIGINAL, QR_PATCHED, QR_PREVIOUS } from './quick-replies.js';
import { settingsSourceCompatible, SETTINGS_FLAGS_EXPORT, validSettingsFlags } from './settings-source.js';
import { stripCharacterCatalogConsumer, removeCharacterCatalogPatch } from './character-catalog-patch.js';
import { verifiedSourceFiles } from './graph.js';

const HELPER='/api/plugins/tavern-sprint/assets/frontend/startup.js';
function consumerRead(kind,native,cache=false) {
    return `    // TavernSprint startup read: ${kind}
    const tavernSprintModule = await import('${HELPER}').catch(async error => {
        const probe = await fetch('${HELPER}', { cache: 'no-store' });
        if (probe.status === 404 || probe.status === 503) return null;
        throw error;
    });
    const tavernSprintRequest = {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),${cache ? "\n        cache: 'no-cache'," : ''}
    };
    const tavernSprintResult = tavernSprintModule ? await tavernSprintModule.readStartup('${kind}', tavernSprintRequest) : null;
    const response = tavernSprintResult ? tavernSprintResult.response : await fetch('${native}', tavernSprintRequest);`;
}
export const SETTINGS_ORIGINAL=`export async function getSettings(initLoaderHandle = null) {
    const response = await fetch('/api/settings/get', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
        cache: 'no-cache',
    });`;
export const SETTINGS_PATCHED=`export async function getSettings(initLoaderHandle = null) {\n${consumerRead('settings','/api/settings/get',true)}`;
export const CHARACTERS_ORIGINAL=`export async function getCharacters() {
    const response = await fetch('/api/characters/all', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
    });`;
export const CHARACTERS_PATCHED=`export async function getCharacters() {\n${consumerRead('characters','/api/characters/all')}`;
export const QR_STREAM_PATCHED=`const loadSets = async () => {\n${consumerRead('quick-replies','/api/settings/get')}

    if (response.ok) {
        const setList = (tavernSprintResult ? tavernSprintResult.data : await response.json()).quickReplyPresets ?? [];`;
const SETTINGS_DATA="    const data = await response.json();\n    if (data.result != 'file not find' && data.settings) {";
const SETTINGS_DATA_PATCHED=SETTINGS_DATA.replace('await response.json()','tavernSprintResult ? tavernSprintResult.data : await response.json()');
const CHARACTERS_DATA='        const getData = await response.json();\n        for (let i = 0; i < getData.length; i++) {';
const CHARACTERS_DATA_PATCHED=CHARACTERS_DATA.replace('await response.json()','tavernSprintResult ? tavernSprintResult.data : await response.json()');
export const CHARACTER_EXPORT='\n// TavernSprint startup character adapter\nexport { processCharacter as tavernSprintProcessCharacter, useShallowCharacters as tavernSprintUseShallowCharacters };\n';
const CHARACTER_FRESH_EXPORT_PREVIOUS=`
// TavernSprint fresh character adapter
export async function tavernSprintReadCharacterFresh(item, directories, options) {
    const key = getCacheKey(path.join(directories.characters, item));
    memoryCache.delete(key);
    if (useDiskCache) await (await diskCache.instance()).removeItem(key);
    return processCharacter(item, directories, options);
}
`;
export const CHARACTER_FRESH_EXPORT=CHARACTER_FRESH_EXPORT_PREVIOUS.replace(
    'return processCharacter(item, directories, options);',
    'return processCharacter(item, directories, { ...options, throwOnReadError: true });',
)+'export const tavernSprintCharacterFreshVersion = 2;\n';
const PROCESS_SIGNATURE='const processCharacter = async (item, directories, { shallow }) => {';
const PROCESS_SIGNATURE_PATCHED='const processCharacter = async (item, directories, { shallow, throwOnReadError = false }) => {';
const PROCESS_CATCH='    } catch (err) {\n        console.error(`Could not process character: ${item}`);';
const PROCESS_CATCH_PATCHED='    } catch (err) {\n        // TavernSprint fresh read error propagation\n        if (throwOnReadError) throw err;\n        console.error(`Could not process character: ${item}`);';
const CORE='public/script.js', CHARACTERS='src/endpoints/characters.js', SETTINGS='src/endpoints/settings.js';
const records=[
    {file:CORE,original:SETTINGS_ORIGINAL,replacement:SETTINGS_PATCHED},
    {file:CORE,original:SETTINGS_DATA,replacement:SETTINGS_DATA_PATCHED},
    {file:CORE,original:CHARACTERS_ORIGINAL,replacement:CHARACTERS_PATCHED},
    {file:CORE,original:CHARACTERS_DATA,replacement:CHARACTERS_DATA_PATCHED},
    {file:QR_FILE,original:QR_ORIGINAL,replacement:QR_STREAM_PATCHED},
];
const matchesConsumer=(source,original,replacement)=>source.split(original).length===2 || source.split(replacement).length===2;
const normalizeQuickReplyConsumer=source=>source.replace(QR_PATCHED,QR_ORIGINAL).replace(QR_PREVIOUS,QR_ORIGINAL);
async function read(root,file) { try{return await fs.readFile(path.join(root,file),'utf8');}catch(error){if(error.code==='ENOENT')return '';throw error;} }
export async function installStartupPatches(root) {
    const outcomes={ settingsSave: await installSettingsSavePatch(root) };
    const tasks=[
        {key:'settingsConsumer',file:CORE,records:records.slice(0,2)},
        {key:'characterConsumer',file:CORE,records:records.slice(2,4)},
        {key:QR_FILE,file:QR_FILE,records:records.slice(4)},
        {key:CHARACTERS,file:CHARACTERS,records:[]},
        {key:SETTINGS,file:SETTINGS,records:[]},
    ];
    for(const task of tasks) {
        const {file,key}=task;
        try {
            if(file===QR_FILE && outcomes.settingsConsumer?.supported!==true) {outcomes[key]={supported:false,reason:'设置分帧消费者尚未适配'};continue;}
            const original=await read(root,file);
            const normalized=file===CORE?stripCharacterCatalogConsumer(original):original;let updated=normalized;
            if(!original) {outcomes[key]={supported:false,reason:`缺少 ${file}`};continue;}
            if(!(await fs.lstat(path.join(root,file))).isFile())throw new Error('补丁目标不是普通文件');
            if(file===SETTINGS) {
                if(!settingsSourceCompatible(original))throw new Error('原生 settings 逐项读取结构不兼容');
                if(!updated.includes(SETTINGS_FLAGS_EXPORT))updated+=SETTINGS_FLAGS_EXPORT;
            } else if(file===CHARACTERS) {
                const compatible=(original.includes(PROCESS_SIGNATURE)||original.includes(PROCESS_SIGNATURE_PATCHED))
                    && original.includes('const processingPromises = pngFiles.map(file => processCharacter(file, request.user.directories, { shallow: useShallowCharacters }));')
                    && original.includes('const data = (await Promise.all(processingPromises)).filter(c => c.name);');
                if(!compatible)throw new Error('角色读取适配结构不兼容');
                if(!updated.includes(CHARACTER_EXPORT))updated+=CHARACTER_EXPORT;
                const freshCompatible=['function getCacheKey(inputFile)', 'const memoryCache =', 'const useDiskCache =', 'class DiskCache', 'diskCache.instance()'].every(anchor=>original.includes(anchor));
                if(freshCompatible && (updated.includes(PROCESS_CATCH)||updated.includes(PROCESS_CATCH_PATCHED))){
                    updated=updated.replace(PROCESS_SIGNATURE,PROCESS_SIGNATURE_PATCHED).replace(PROCESS_CATCH,PROCESS_CATCH_PATCHED);
                    if(updated.includes(CHARACTER_FRESH_EXPORT_PREVIOUS))updated=updated.replace(CHARACTER_FRESH_EXPORT_PREVIOUS,CHARACTER_FRESH_EXPORT);
                    else if(!updated.includes(CHARACTER_FRESH_EXPORT))updated+=CHARACTER_FRESH_EXPORT;
                }
            } else {
                if(file===QR_FILE)updated=normalizeQuickReplyConsumer(updated);
                for(const record of task.records) {
                    if(updated.includes(record.replacement))continue;
                    if(updated.split(record.original).length!==2)throw new Error('直接读取消费者结构不兼容');
                    updated=updated.replace(record.original,record.replacement);
                }
            }
            if(updated!==normalized)await atomicWrite(path.join(root,file),updated,(await fs.stat(path.join(root,file))).mode);
            outcomes[key]={supported:true,reason:''};
        } catch(error) {outcomes[key]={supported:false,...patchFailure(error),reason:`${file}: ${error.code || error.message}`};}
    }
    await atomicWrite(path.join(root,'.tavern-sprint-startup-patch.json'),JSON.stringify({version:1,records,characterExport:CHARACTER_EXPORT,outcomes},null,2)).catch(error=>{outcomes.record={supported:false,...patchFailure(error),reason:error.code || error.message};});
    return outcomes;
}
export async function removeStartupPatches(root) {
    await removeSettingsSavePatch(root);
    await removeCharacterCatalogPatch(root);
    for(const file of [CORE,QR_FILE,CHARACTERS,SETTINGS]) {
        let source=await read(root,file); if(!source)continue;
        const original=source;
        if(file===SETTINGS)source=source.replace(SETTINGS_FLAGS_EXPORT,'');
        else if(file===CHARACTERS)source=source.replace(CHARACTER_EXPORT,'').replace(CHARACTER_FRESH_EXPORT,'').replace(CHARACTER_FRESH_EXPORT_PREVIOUS,'').replace(PROCESS_SIGNATURE_PATCHED,PROCESS_SIGNATURE).replace(PROCESS_CATCH_PATCHED,PROCESS_CATCH);
        else for(const record of records.filter(record=>record.file===file))source=source.replace(record.replacement,record.original);
        if(source.includes('TavernSprint startup read:') || source.includes('TavernSprint startup character adapter') || source.includes('TavernSprint fresh character adapter') || source.includes('TavernSprint settings reader configuration') || source.includes('TavernSprint fresh read error propagation'))throw new Error(`Modified startup patch in ${file}; inspect before uninstalling`);
        if(source!==original)await atomicWrite(path.join(root,file),source,(await fs.stat(path.join(root,file))).mode);
    }
    await fs.rm(path.join(root,'.tavern-sprint-startup-patch.json'),{force:true});
}
export async function loadStartupAdapters(root) {
    let settingsModule,charactersModule,settingsError,charactersError;
    try {settingsModule=await import(pathToFileURL(path.join(root,'src/endpoints/settings.js')).href);}
    catch(error){settingsError=error.code || error.message;}
    try {charactersModule=await import(pathToFileURL(path.join(root,CHARACTERS)).href);}
    catch(error){charactersError=error.code || error.message;}
    const characterReader=typeof charactersModule?.tavernSprintProcessCharacter==='function' && typeof charactersModule?.tavernSprintUseShallowCharacters==='boolean';
    return {settingsModule,settingsFlags:settingsModule?.tavernSprintSettingsFlags,charactersModule,characterReader,settingsError,charactersError};
}
/** The preset-only reader does not depend on the separate Quick Reply consumer. */
export async function settingsStartupCapability(root, adapters, outcomes) {
    const [core, source] = await Promise.all([read(root, CORE), read(root, SETTINGS)]);
    const supported = Boolean(validSettingsFlags(adapters.settingsFlags) && settingsSourceCompatible(source)
        && core.includes(SETTINGS_PATCHED) && core.includes(SETTINGS_DATA_PATCHED));
    const requiresRestart = source.includes(SETTINGS_FLAGS_EXPORT) && !validSettingsFlags(adapters.settingsFlags) && !adapters.settingsError;
    if (!supported && !requiresRestart && !adapters.settingsError && core.trim() && source.trim() && (!settingsSourceCompatible(source)
        || !matchesConsumer(core,SETTINGS_ORIGINAL,SETTINGS_PATCHED) || !matchesConsumer(core,SETTINGS_DATA,SETTINGS_DATA_PATCHED))
        && await verifiedSourceFiles(root,CORE,SETTINGS)) {
        return {...incompatibleCapability('原生设置读取消费者不兼容'),requiresRestart:false};
    }
    return {supported, requiresRestart, reason:supported ? '' : requiresRestart
        ? '设置按需读取适配已安装；需要重启酒馆服务器'
        : outcomes.settingsConsumer?.reason || outcomes[SETTINGS]?.reason || adapters.settingsError || '原生设置读取消费者不兼容'};
}
export async function startupCapabilities(root,adapters,outcomes) {
    const [rawCore,qr,characterSource,settingsSource]=await Promise.all([read(root,CORE),read(root,QR_FILE),read(root,CHARACTERS),read(root,SETTINGS)]);
    let core=rawCore, normalized=true;
    // A modified nested catalog fragment must not disable the independent settings reader.
    try {core=stripCharacterCatalogConsumer(rawCore);} catch { normalized=false; }
    const settingsReader=validSettingsFlags(adapters.settingsFlags) && settingsSourceCompatible(settingsSource);
    const settingsRestart=settingsSource.includes(SETTINGS_FLAGS_EXPORT) && !validSettingsFlags(adapters.settingsFlags) && !adapters.settingsError;
    const settingsSupported=Boolean(settingsReader && core.includes(SETTINGS_PATCHED) && core.includes(SETTINGS_DATA_PATCHED) && qr.includes(QR_STREAM_PATCHED));
    const charactersSupported=Boolean(adapters.characterReader && core.includes(CHARACTERS_PATCHED) && core.includes(CHARACTERS_DATA_PATCHED) && characterSource.includes(CHARACTER_EXPORT));
    const restart=characterSource.includes(CHARACTER_EXPORT) && !adapters.characterReader && !adapters.charactersError;
    const settingsMismatch=!settingsSupported && !settingsRestart && !adapters.settingsError && normalized && core.trim() && settingsSource.trim() && qr.trim()
        && (!settingsSourceCompatible(settingsSource) || !matchesConsumer(core,SETTINGS_ORIGINAL,SETTINGS_PATCHED)
            || !matchesConsumer(core,SETTINGS_DATA,SETTINGS_DATA_PATCHED) || !matchesConsumer(normalizeQuickReplyConsumer(qr),QR_ORIGINAL,QR_STREAM_PATCHED))
        && await verifiedSourceFiles(root,CORE,SETTINGS,QR_FILE);
    const characterMismatch=!charactersSupported && !restart && !adapters.charactersError && normalized && core.trim() && characterSource.trim()
        && (!matchesConsumer(core,CHARACTERS_ORIGINAL,CHARACTERS_PATCHED) || !matchesConsumer(core,CHARACTERS_DATA,CHARACTERS_DATA_PATCHED))
        && await verifiedSourceFiles(root,CORE,CHARACTERS);
    return {
        settingsStreaming:settingsMismatch?{...incompatibleCapability('原生 settings 逐项读取接口无法适配'),requiresRestart:false}
            : {supported:settingsSupported,requiresRestart:settingsRestart,reason:settingsSupported?'':settingsRestart?'逐项设置读取适配已安装；需要重启酒馆服务器':outcomes.settingsConsumer?.reason || outcomes[QR_FILE]?.reason || outcomes[SETTINGS]?.reason || adapters.settingsError || '原生 settings 逐项读取接口无法适配'},
        characterStreaming:characterMismatch?{...incompatibleCapability('角色分帧接口不兼容'),requiresRestart:false}
            : {supported:charactersSupported,requiresRestart:restart,reason:charactersSupported?'':restart?'角色分帧适配已安装；需要重启酒馆服务器后再开启':outcomes.characterConsumer?.reason || outcomes[CHARACTERS]?.reason || adapters.charactersError || '角色分帧接口不兼容'},
    };
}
