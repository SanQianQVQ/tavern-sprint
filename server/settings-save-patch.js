import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const FILE = 'public/script.js';
const RECORD = '.tavern-sprint-settings-save-patch.json';
const MARKER = 'TavernSprint confirmed settings save';
const SIGNATURE = 'export async function saveSettings(loopCounter = 0) {';
const PRIVATE = 'async function tavernSprintSaveSettings(loopCounter = 0, tavernSprintConfirmation = null) {';
const WRAPPERS = `
// ${MARKER}
export async function saveSettings(loopCounter = 0) {
    return tavernSprintSaveSettings(loopCounter);
}
export async function tavernSprintSaveSettingsConfirmed(signal) {
    return tavernSprintSaveSettings(0, { signal });
}
`;
const records = [
    [SIGNATURE, PRIVATE + '\n    tavernSprintConfirmation?.signal?.throwIfAborted();'],
    ["    if (!settingsReady) {", "    if (!settingsReady) {\n        if (tavernSprintConfirmation) throw new Error('酒馆设置尚未加载完成，请稍后重试保存');"],
    ['    if (TempResponseLength.isCustomized()) {', "    if (TempResponseLength.isCustomized()) {\n        if (tavernSprintConfirmation) throw new Error('临时生成长度仍在使用中，请等待当前操作结束后重试保存');"],
    ["        const result = await fetch('/api/settings/save', saveSettingsRequest);", "        tavernSprintConfirmation?.signal?.throwIfAborted();\n        if (tavernSprintConfirmation) saveSettingsRequest.signal = tavernSprintConfirmation.signal;\n        const result = await fetch('/api/settings/save', saveSettingsRequest);\n        tavernSprintConfirmation?.signal?.throwIfAborted();"],
    ['        settings = payload;', `        if (tavernSprintConfirmation) {
            if (result.headers.has('x-baibaoku-frontend-save-cache')) throw new Error('本次设置响应来自柏宝库前端缓存，尚未确认新的服务器保存，请重试');
            const saved = await result.clone().json().catch(() => null);
            tavernSprintConfirmation.signal?.throwIfAborted();
            if (saved?.result !== 'ok') throw new Error('酒馆未确认本次设置保存成功，请检查服务器存储或连接后重试');
        }
        settings = payload;`],
    ['        await eventSource.emit(event_types.SETTINGS_UPDATED);', '        await eventSource.emit(event_types.SETTINGS_UPDATED);\n        tavernSprintConfirmation?.signal?.throwIfAborted();'],
    ["    } catch (error) {\n        console.error('Error saving settings:', error);", "    } catch (error) {\n        if (tavernSprintConfirmation) throw error;\n        console.error('Error saving settings:', error);"],
];
function nativeFunction(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0 || source.indexOf(signature, start + signature.length) !== -1) throw new Error('保存函数结构不兼容');
    const end = source.indexOf('\n}', start);
    if (end < 0) throw new Error('保存函数边界不兼容');
    return source.slice(start, end + 2);
}
function originalFunction(source) {
    let body = nativeFunction(source, PRIVATE);
    for (const [original, replacement] of records) {
        if (body.split(replacement).length !== 2) throw new Error('Modified confirmed settings save patch; inspect before uninstalling');
        body = body.replace(replacement, original);
    }
    if (source.split(WRAPPERS).length !== 2 || body.includes('tavernSprintConfirmation')) throw new Error('Modified confirmed settings save patch; inspect before uninstalling');
    return body;
}
export async function settingsSavePatchStatus(root) {
    try {
        const source = await fs.readFile(path.join(root, FILE), 'utf8');
        originalFunction(source);
        return { supported: true, reason: '' };
    } catch (error) {
        return { supported: false, reason: `酒馆保存确认接口未安装或不兼容；请重启服务器安装后刷新页面 (${error.code || error.message})` };
    }
}
export async function installSettingsSavePatch(root) {
    try {
        const file = path.join(root, FILE), stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error('保存补丁目标不是普通文件');
        const source = await fs.readFile(file, 'utf8');
        if (source.includes(MARKER) || source.includes(PRIVATE)) {
            originalFunction(source);
            return { supported: true, reason: '' };
        }
        const original = nativeFunction(source, SIGNATURE);
        // The adapter only augments the native full-payload writer, never a guessed settings snapshot.
        if (!original.includes('extension_settings: extension_settings,') || !original.includes('body: JSON.stringify(payload),')
            || !original.includes('const saveSettingsRequest = await compressRequest({') || !original.includes('if (!result.ok)')
            || !original.includes('settings = payload;')) throw new Error('原生完整设置保存结构不兼容');
        let replacement = original;
        for (const [before, after] of records) {
            if (replacement.split(before).length !== 2) throw new Error('原生保存完成或重试结构不兼容');
            replacement = replacement.replace(before, after);
        }
        const record = { version: 1, file: FILE, original, replacement, wrappers: WRAPPERS, status: 'prepared' };
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        await atomicWrite(file, source.replace(original, replacement + WRAPPERS), stat.mode);
        record.status = 'installed';
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        return { supported: true, reason: '' };
    } catch (error) {
        return { supported: false, ...patchFailure(error), reason: `无法安装酒馆保存确认接口 (${error.code || error.message})` };
    }
}
export async function removeSettingsSavePatch(root) {
    const file = path.join(root, FILE);
    let source;
    try { source = await fs.readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (source.includes(MARKER) || source.includes(PRIVATE)) {
        const original = originalFunction(source);
        const stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error('保存补丁目标不是普通文件');
        await atomicWrite(file, source.replace(nativeFunction(source, PRIVATE), original).replace(WRAPPERS, ''), stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
