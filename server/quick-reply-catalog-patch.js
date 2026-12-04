import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const BASE='public/scripts/extensions/quick-reply/';
const MARKER='TavernSprint quick replies';
const RECORD='.tavern-sprint-quick-reply-catalog-patch.json';
const GLOBAL='globalThis.__tavernSprintQuickReplies';
const HELPER='/api/plugins/tavern-sprint/assets/frontend/quick-reply-catalog.js';
const records=[];
function add(file,name,original,replacement,count=1){records.push({file:BASE+file,name,original,replacement:`/* ${MARKER}: ${name} */${replacement}`,count});}
// Observe readiness before network/UI awaits: native replay has an emit-in-progress gap.
const LIFECYCLE='globalThis.__tavernSprintQuickReplyLifecycle';
add('index.js','ready-start','export async function init() {',`
let tavernSprintQrInitialized = false;
let tavernSprintQrAppReady = false;
let tavernSprintQrClosed = false;
let tavernSprintQrFinalization;
let tavernSprintQrResolveReady;
const tavernSprintQrReady = new Promise(resolve => { tavernSprintQrResolveReady = resolve; });
function tavernSprintQrCheck() {
    if (tavernSprintQrClosed) throw new DOMException('Quick Replies closed; refresh before continuing', 'AbortError');
    ${GLOBAL}?.check();
}
function tavernSprintQrDispose() {
    if (tavernSprintQrClosed) return;
    tavernSprintQrClosed = true;
    tavernSprintQrResolveReady(false);
    isReady = false;
    executeQueue.length = 0;
    ${GLOBAL}?.dispose();
    eventSource.removeListener(event_types.APP_READY, tavernSprintQrOnReady);
    globalThis.removeEventListener('pagehide', tavernSprintQrDispose);
}
function tavernSprintQrFinalize() {
    // A reentrant APP_READY from a startup script must not await its own finalization.
    if (tavernSprintQrClosed || !tavernSprintQrInitialized || !tavernSprintQrAppReady || tavernSprintQrFinalization) return;
    tavernSprintQrFinalization = Promise.resolve().then(() => {
        tavernSprintQrCheck();
        return finalizeInit();
    }).then(() => { tavernSprintQrResolveReady(true); });
    return tavernSprintQrFinalization;
}
function tavernSprintQrOnReady() {
    tavernSprintQrAppReady = true;
    // Native late replay does not await/catch the listener's Promise.
    return tavernSprintQrFinalize()?.catch(error => {
        tavernSprintQrDispose();
        if (error.name !== 'AbortError') console.error('Quick Reply startup failed', error);
    });
}
export async function init() {
    ${LIFECYCLE} = {
        check: tavernSprintQrCheck,
        whenReady: () => tavernSprintQrReady,
        dispose: tavernSprintQrDispose,
        snapshot: () => ({ initialized: tavernSprintQrInitialized, ready: isReady, closed: tavernSprintQrClosed }),
    };
    globalThis.addEventListener('pagehide', tavernSprintQrDispose);
    eventSource.on(event_types.APP_READY, tavernSprintQrOnReady);
    try {`);
add('index.js','ready-settings','    await loadSettings();',`    tavernSprintQrCheck();
    await loadSettings();
    tavernSprintQrCheck();`);
add('index.js','ready-render',"    document.querySelector('#qr_container').append(await manager.render());",`    const renderedSettings = await manager.render();
    tavernSprintQrCheck();
    document.querySelector('#qr_container').append(renderedSettings);`);
add('index.js','ready-listener','    eventSource.on(event_types.APP_READY, async () => await finalizeInit());','    // APP_READY is observed before initialization awaits.');
add('index.js','ready-complete','    globalThis.quickReplyApi = quickReplyApi;\n}',`    tavernSprintQrCheck();
    globalThis.quickReplyApi = quickReplyApi;
    tavernSprintQrInitialized = true;
    await tavernSprintQrFinalize();
    } catch (error) {
        tavernSprintQrDispose();
        throw error;
    }
}`);
add('index.js','ready-enqueue','const executeIfReadyElseQueue = async (functionToCall, args) => {',`const executeIfReadyElseQueue = async (functionToCall, args) => {
    if (tavernSprintQrClosed) return;`);
add('index.js','ready-after-startup','    await autoExec.handleStartup();',`    tavernSprintQrCheck();
    await autoExec.handleStartup();
    tavernSprintQrCheck();`);
add('index.js','ready-queue','        await func();',`        tavernSprintQrCheck();
        await func();
        tavernSprintQrCheck();`);
add('src/AutoExecuteHandler.js','ready-autoexecute','await qr.execute({ isAutoExecute: true });',`${LIFECYCLE}?.check();
                await qr.execute({ isAutoExecute: true });`);
add('index.js','load','    await loadSets();',`
    const catalog = await import('${HELPER}').catch(async error => {
        const probe = await fetch('${HELPER}', { cache: 'no-store' });
        if (probe.status === 404 || probe.status === 503) return null;
        throw error;
    });
    if (!catalog || !await catalog.loadQuickReplyCatalog({ QuickReplySet, QuickReply, QuickReplyApi, SettingsUi, SlashCommandHandler, getRequestHeaders })) await loadSets();`);
add('src/QuickReply.js','button-title','root.title = this.title || this.message;',`root.title = ${GLOBAL} ? ${GLOBAL}.preview(this) : this.title || this.message;`);
add('src/QuickReply.js','update-title','this.dom.title = this.title || this.message;',`this.dom.title = ${GLOBAL} ? ${GLOBAL}.preview(this) : this.title || this.message;`);
const context=`const menu = new ContextMenu(this);
                        menu.show(evt);`;
add('src/QuickReply.js','context',context,`if (${GLOBAL}) {
                            ${GLOBAL}.openContext(this, () => {
                                const menu = new ContextMenu(this);
                                menu.show(evt);
                                return menu;
                            }).catch(() => {});
                        } else {
                            ${context}
                        }`,2);
add('src/QuickReplySet.js','transfer','                qrs.addQuickReply(qr.toJSON());',`                if (${GLOBAL}) await ${GLOBAL}.withSet(qrs, async () => { qrs.addQuickReply(qr.toJSON()); await qrs.save(); });
                else qrs.addQuickReply(qr.toJSON());`);
add('src/QuickReplySet.js','delete-failure',"            warn(`Failed to delete Quick Reply Set: ${this.name}`);",`            if (${GLOBAL}) throw new Error(\`快速回复删除失败 (\${response.status})\`);
            warn(\`Failed to delete Quick Reply Set: \${this.name}\`);`);
// The picker emits change during connection and every programmatic color assignment.
add('src/ui/SettingsUi.js','color-initial',"this.color.color = this.currentQrSet?.color ?? 'transparent';",`if (${GLOBAL}) ${GLOBAL}.syncColor(this, this.currentQrSet?.color ?? 'transparent');
        else this.color.color = this.currentQrSet?.color ?? 'transparent';`);
add('src/ui/SettingsUi.js','color-selection',"this.color.color = this.currentQrSet.color ?? 'transparent';",`if (${GLOBAL}) ${GLOBAL}.syncColor(this, this.currentQrSet.color ?? 'transparent');
        else this.color.color = this.currentQrSet.color ?? 'transparent';`);
add('src/ui/SettingsUi.js','color-change',"this.color.addEventListener('change', (evt) => {",`this.color.addEventListener('change', (evt) => {
            if (${GLOBAL}) { ${GLOBAL}.changeColor(this, evt.detail?.rgb); return; }`);
add('src/ui/SettingsUi.js','color-clear',"this.dom.querySelector('#qr--colorClear').addEventListener('click', (evt) => {",`this.dom.querySelector('#qr--colorClear').addEventListener('click', (evt) => {
            if (${GLOBAL}) { ${GLOBAL}.clearColor(this); return; }`);
// Synchronous completion providers advertise metadata until a real body consumer runs.
add('src/SlashCommandHandler.js','enum-qr','qr.title || qr.message',`(${GLOBAL} ? ${GLOBAL}.preview(qr) : qr.title || qr.message)`,2);
add('src/SlashCommandHandler.js','enum-executable','x.qr.title || x.qr.message',`(${GLOBAL} ? ${GLOBAL}.preview(x.qr) : x.qr.title || x.qr.message)`,3);
for(const [method,args] of [['createQuickReply','args, message'],['updateQuickReply','args, message'],['deleteQuickReply','args, name'],['createContextItem','args, name'],['deleteContextItem','args, name'],['clearContextMenu','args, label']]) {
    add('src/SlashCommandHandler.js',`command-${method}`,`                this.${method}(${args});
                return '';`,`                const pending = this.${method}(${args});
                return pending && typeof pending.then === 'function' ? pending.then(() => '') : '';`);
}
// /import reads qr.message before execute(). Keep the original callback synchronous in full mode.
add('src/SlashCommandHandler.js','import-start',`            callback: (args, value) => {
                if (!args.from) throw new Error('/import requires from= to be set.');`,`            callback: (args, value) => {
                const nativeImport = (args, value) => {
                if (!args.from) throw new Error('/import requires from= to be set.');`);
add('src/SlashCommandHandler.js','import-end',`                return '';
            },
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({ name: 'from',`,`                return '';
                };
                if (!${GLOBAL}) return nativeImport(args, value);
                const qr = [...this.api.listGlobalSets(), ...this.api.listChatSets()]
                    .flatMap(name => this.api.getSetByName(name)?.qrList ?? []).find(qr => qr.label == args.from)
                    ?? (() => { const [set, ...label] = String(args.from).split('.'); return this.api.getQrByLabel(set, label.join('.')); })();
                return ${GLOBAL}.withQr(qr, () => nativeImport(args, value));
            },
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({ name: 'from',`);

// Check account lifetime after every native editor/import await before it can mutate QR data.
add("src/ui/SettingsUi.js", "lifetime-0", "const response = await fetch('/scripts/extensions/quick-reply/html/settings.html', { cache: 'no-store' });", "const response = await fetch('/scripts/extensions/quick-reply/html/settings.html', { cache: 'no-store' });" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-1", "this.template = document.createRange().createContextualFragment(await response.text()).querySelector('#qr--settings');", "this.template = document.createRange().createContextualFragment(await response.text()).querySelector('#qr--settings');" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-2", "await this.importQrSet(importFile.files);", "await this.importQrSet(importFile.files);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-3", "const text = await navigator.clipboard.readText();", "const text = await navigator.clipboard.readText();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-4", "const text = await file.text();", "const text = await file.text();" + `\n                ${GLOBAL}?.check();`, 2);
add("src/ui/SettingsUi.js", "lifetime-5", "const confirmed = await Popup.show.confirm('Delete Quick Reply Set', `Are you sure you want to delete the Quick Reply Set \"${this.currentQrSet.name}\"?<br>This cannot be undone.`);", "const confirmed = await Popup.show.confirm('Delete Quick Reply Set', `Are you sure you want to delete the Quick Reply Set \"${this.currentQrSet.name}\"?<br>This cannot be undone.`);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-6", "await this.doDeleteQrSet(this.currentQrSet);", "await this.doDeleteQrSet(this.currentQrSet);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-7", "await qrs.delete();", "await qrs.delete();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-8", "const newName = await Popup.show.input('Rename Quick Reply Set', 'Enter a new name:', this.currentQrSet.name);", "const newName = await Popup.show.input('Rename Quick Reply Set', 'Enter a new name:', this.currentQrSet.name);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-9", "await this.currentQrSet.save();", "await this.currentQrSet.save();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-10", "const name = await Popup.show.input('Create a new Quick Reply Set', 'Enter a name for the new Quick Reply Set:');", "const name = await Popup.show.input('Create a new Quick Reply Set', 'Enter a name for the new Quick Reply Set:');" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-11", "const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named \"${name}\" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);", "const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named \"${name}\" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-12", "await this.doDeleteQrSet(oldQrs);", "await this.doDeleteQrSet(oldQrs);" + `\n                ${GLOBAL}?.check();`, 2);
add("src/ui/SettingsUi.js", "lifetime-13", "await this.importSingleQrSet(files.item(i));", "await this.importSingleQrSet(files.item(i));" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-14", "const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named \"${props.name}\" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);", "const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named \"${props.name}\" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/ui/SettingsUi.js", "lifetime-15", "await qrs.save();", "await qrs.save();" + `\n                ${GLOBAL}?.check();`, 2);
add("src/ui/SettingsUi.js", "lifetime-16", "const newName = await Popup.show.input('Duplicate Quick Reply Set', 'Enter a name for the new Quick Reply Set:', `${this.currentQrSet.name} (Copy)`);", "const newName = await Popup.show.input('Duplicate Quick Reply Set', 'Enter a name for the new Quick Reply Set:', `${this.currentQrSet.name} (Copy)`);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-0", "const text = await navigator.clipboard.readText();", "const text = await navigator.clipboard.readText();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-1", "const text = await file.text();", "const text = await file.text();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-2", "let value = await showFontAwesomePicker();", "let value = await showFontAwesomePicker();" + `\n                ${GLOBAL}?.check();`, 2);
add("src/QuickReply.js", "lifetime-3", "await navigator.clipboard.writeText(JSON.stringify(this));", "await navigator.clipboard.writeText(JSON.stringify(this));" + `\n                ${GLOBAL}?.check();`, 2);
add("src/QuickReply.js", "lifetime-4", "await delay(3010);", "await delay(3010);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-5", "const response = await fetch('/scripts/extensions/quick-reply/html/qrEditor.html', { cache: 'no-store' });", "const response = await fetch('/scripts/extensions/quick-reply/html/qrEditor.html', { cache: 'no-store' });" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-6", "this.template = document.createRange().createContextualFragment(await response.text()).querySelector('#qr--modalEditor');", "this.template = document.createRange().createContextualFragment(await response.text()).querySelector('#qr--modalEditor');" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-7", "await this.executeFromEditor();", "await this.executeFromEditor();" + `\n                ${GLOBAL}?.check();`, 2);
add("src/QuickReply.js", "lifetime-8", "const ac = await setSlashCommandAutoComplete(message, true);", "const ac = await setSlashCommandAutoComplete(message, true);" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-9", "await popupResult;", "await popupResult;" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-10", "const isStepping = await this.debugController.awaitContinue();", "const isStepping = await this.debugController.awaitContinue();" + `\n                ${GLOBAL}?.check();`, 1);
add("src/QuickReply.js", "lifetime-11", "const result = await this.onDebug(this);", "const result = await this.onDebug(this);" + `\n                ${GLOBAL}?.check();`, 1);
add('src/QuickReplySet.js','transfer-lifetime','            await prom;',`            await prom;\n            ${GLOBAL}?.check();`);
add('src/QuickReplySet.js','delete-lifetime',"        if (response.ok) {\n            this.unrender();",`        ${GLOBAL}?.check();\n        if (response.ok) {\n            this.unrender();`);
add('src/QuickReply.js','confirm-lifetime','                                if (result != POPUP_RESULT.AFFIRMATIVE) {',`                                ${GLOBAL}?.check();\n                                if (result != POPUP_RESULT.AFFIRMATIVE) {`);

// Runtime wrappers rely on these exact native entry points; partial native upgrades fail closed.
const required={
    '../../slash-commands/SlashCommandAbortController.js':['export class SlashCommandAbortController extends AbstractEventTarget {',"    abort(reason = 'No reason.', isQuiet = false) {",'        this.signal.aborted = true;'],
    'src/QuickReply.js':['    async execute(args = {}, isEditor = false, isRun = false, options = {}) {','    async showEditor() {','    toJSON() {'],
    'src/QuickReplySet.js':['    async performSave() {','    async executeWithOptions(qr, options = {}) {','    hookQuickReply(qr) {','    toJSON() {','    async delete() {'],
    'src/ui/SettingsUi.js':['    onQrSetChange() {','        this.currentQrSet = QuickReplySet.get(this.currentSet.value) ?? new QuickReplySet();','    exportQrSet() {','    async duplicateQrSet() {','    async renameQrSet() {','    async deleteQrSet() {'],
    'api/QuickReplyApi.js':['    createQuickReply(setName, label, {','    updateQuickReply(setName, label, {','    deleteQuickReply(setName, label) {','    createContextItem(setName, label, contextSetName, isChained = false) {','    deleteContextItem(setName, label, contextSetName) {','    clearContextMenu(setName, label) {','    async updateSet(name, {'],
    'src/AutoExecuteHandler.js':['    async performAutoExecute(/** @type {QuickReply[]} */qrList) {','await qr.execute({ isAutoExecute: true });'],
    'src/ui/ctx/ContextMenu.js':['        this.itemList = this.build(qr).children;','    hide() {'],
};
export const QUICK_REPLY_PATCH_FILES=Object.freeze([...new Set([...records.map(r=>r.file),...Object.keys(required).map(file=>BASE+file)])]);
const occurrences=(source,text)=>source.split(text).length-1;
export function stripQuickReplyCatalogConsumer(source,file) {
    for(const record of [...records].reverse().filter(r=>!file||r.file===file)) {
        const count=occurrences(source,record.replacement);
        if(count&&count!==record.count)throw new Error(`${record.file}: QR patch changed (${record.name})`);
        if(count)source=source.split(record.replacement).join(record.original);
    }
    if(source.includes(MARKER))throw new Error('QR patch changed; inspect before removal');
    return source;
}
export function patchQuickReplyCatalogConsumer(source, file) {
    source=stripQuickReplyCatalogConsumer(source,file);
    for(const record of records.filter(r=>r.file===file)) {
        if(occurrences(source,record.original)!==record.count)throw new Error(`${file}: consumer incompatible (${record.name})`);
        source=source.split(record.original).join(record.replacement);
    }
    return source;
}
async function read(root){const files=new Map();for(const file of QUICK_REPLY_PATCH_FILES){const target=path.join(root,file),stat=await fs.lstat(target);if(!stat.isFile())throw new Error(`${file}: not a regular file`);const source=await fs.readFile(target,'utf8');files.set(file,{target,stat,source,normalized:stripQuickReplyCatalogConsumer(source,file)});}return files;}
function validate(files){
    for(const record of records)if(occurrences(files.get(record.file).normalized,record.original)!==record.count)throw new Error(`${record.file}: consumer incompatible (${record.name})`);
    for(const [file,needles] of Object.entries(required))for(const needle of needles)if(!files.get(BASE+file).normalized.includes(needle))throw new Error(`${file}: consumer incompatible (${needle.trim()})`);
}
export async function quickReplyCatalogPatchStatus(root){try{const files=await read(root);validate(files);const supported=records.every(r=>occurrences(files.get(r.file).source,r.replacement)===r.count);return {supported,reason:supported?'':'快速回复按需消费者尚未安装'};}catch(error){return {supported:false,reason:error.message};}}
export async function installQuickReplyCatalogPatch(root){try{
    const files=await read(root);validate(files);
    await atomicWrite(path.join(root,RECORD),JSON.stringify({version:1,records},null,2));
    for(const [file,item] of files){let source=item.normalized;for(const record of records.filter(r=>r.file===file))source=source.split(record.original).join(record.replacement);if(source!==item.source)await atomicWrite(item.target,source,item.stat.mode);}
    return {supported:true,reason:''};
}catch(error){return {supported:false,...patchFailure(error),reason:error.message};}}
export async function removeQuickReplyCatalogPatch(root){for(const file of QUICK_REPLY_PATCH_FILES){const target=path.join(root,file);let source,stat;try{stat=await fs.lstat(target);if(!stat.isFile())throw new Error(`${file}: not a regular file`);source=await fs.readFile(target,'utf8');}catch(error){if(error.code==='ENOENT')continue;throw error;}const normalized=stripQuickReplyCatalogConsumer(source,file);if(source!==normalized)await atomicWrite(target,normalized,stat.mode);}await fs.rm(path.join(root,RECORD),{force:true});}
