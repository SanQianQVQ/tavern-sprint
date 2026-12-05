import { getI18n } from './i18n.js';

const STORAGE_KEY = 'tavernSprint.chatProgressStyle';
export const CHAT_PROGRESS_EVENT = 'tavern-sprint:chat-progress-style';
export const CHAT_PROGRESS_STYLES = {
    inline: 'A · 输入框上方细进度条',
    toast: 'B · 酒馆原生提示',
    overlay: 'C · 聊天区加载占位（默认）',
    off: '关闭进度显示',
};
export function readChatProgressStyle(globals = globalThis) {
    try {
        const value = globals.localStorage?.getItem(STORAGE_KEY);
        if (Object.hasOwn(CHAT_PROGRESS_STYLES, value)) return value;
    } catch { /* The default does not require browser storage. */ }
    return 'overlay';
}

/** Display-only, browser-local preference; never submits optimization settings. */
export function installChatProgressPreference({ select, feedback, globals = globalThis, i18n = getI18n(globals) }) {
    select.replaceChildren();
    for (const [value, label] of Object.entries(CHAT_PROGRESS_STYLES)) {
        const option = select.ownerDocument.createElement('option');
        option.value = value; i18n.bindText(option, () => i18n.t(label)); select.append(option);
    }
    select.value = readChatProgressStyle(globals);
    function change() {
        const value = select.value;
        try { globals.localStorage.setItem(STORAGE_KEY, value); i18n.bindText(feedback, () => ''); }
        catch {
            feedback.dataset.tone = 'warning';
            i18n.bindText(feedback, () => i18n.t('进度样式未能保存；当前页面已应用。'));
        }
        globals.dispatchEvent(new globals.CustomEvent(CHAT_PROGRESS_EVENT, { detail: value }));
    }
    select.addEventListener('change', change);
    return { dispose() { select.removeEventListener('change', change); } };
}
