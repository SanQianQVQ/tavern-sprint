import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWrite, patchFailure } from './patch.js';
import { ChatLineIndex } from './chat-index.js';
import { requireTrustedCacheRoot, userIndexStorage } from './index-storage.js';

const FILE = 'src/endpoints/chats.js';
const HOOK = Symbol.for('tavern-sprint.chat-line-index');
const SIGNATURE = 'export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {';
const EXPORT = '\n// TavernSprint chat index capability\nexport const tavernSprintChatIndexVersion = 1;\n';
export const CHAT_ANCHOR = `    if (stats.size === 0) {
        return chatData;
    }`;
// Keep the native parser, preview fields and malformed-tail semantics. Only the
// source of first/last lines and the line count changes when no matcher is used.
export const CHAT_PATCH = `${CHAT_ANCHOR}

    // TavernSprint chat line index begin
    if (!hasMatcher) {
        let indexed;
        try {
            indexed = await globalThis[Symbol.for('tavern-sprint.chat-line-index')]?.(pathToFile);
        } catch (error) {
            if (error.code === 'ENOENT') return chatVanished();
            throw error;
        }
        if (indexed) {
            const { firstLine, lastLine, itemCounter } = indexed;
            if (withMetadata && itemCounter > 0) {
                const firstData = tryParse(firstLine);
                if (firstData && _.isObjectLike(firstData.chat_metadata)) chatData.chat_metadata = firstData.chat_metadata;
            }
            if (lastLine) {
                const lastData = tryParse(lastLine);
                if (lastData && (lastData.name || lastData.character_name || lastData.chat_metadata)) {
                    chatData.chat_items = itemCounter - 1;
                    chatData.mes = lastData.mes || '[The message is empty]';
                    chatData.last_mes = lastData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
                    chatData.match = true;
                } else {
                    chatData.chat_items = Math.max(itemCounter - 2, 0);
                    chatData.mes = '[The message is empty]';
                    chatData.match = true;
                }
            }
            return chatData;
        }
    }
    // TavernSprint chat line index end`;

export async function installChatIndexPatch(root) {
    try {
        const file = path.join(root, FILE);
        const stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error('聊天源码不是普通文件');
        const source = await fs.readFile(file, 'utf8');
        if (source.includes(CHAT_PATCH) && source.includes(EXPORT)) return { supported: true, reason: '' };
        if (source.includes('TavernSprint chat line index') || !source.includes(SIGNATURE)
            || source.split(CHAT_ANCHOR).length !== 2) throw new Error('聊天预览读取结构未适配');
        await atomicWrite(file, source.replace(CHAT_ANCHOR, CHAT_PATCH) + EXPORT, stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}

export async function chatIndexCapability(root, installed) {
    if (!installed.supported) return installed;
    const module = await import(pathToFileURL(path.join(root, FILE)).href);
    if (module.tavernSprintChatIndexVersion !== 1) return {
        supported: false, requiresRestart: true, reason: '聊天索引适配已安装；需要重启酒馆以加载服务器模块',
    };
    return { supported: true, reason: '' };
}

export async function removeChatIndexPatch(root) {
    const file = path.join(root, FILE);
    let stat;
    try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isFile()) throw new Error('聊天源码不是普通文件');
    const source = await fs.readFile(file, 'utf8');
    if (source.includes('TavernSprint chat line index') && !source.includes(CHAT_PATCH)) throw new Error('聊天索引补丁已被修改；请先检查差异');
    const result = source.replace(CHAT_PATCH, CHAT_ANCHOR).replace(EXPORT, '');
    if (result !== source) await atomicWrite(file, result, stat.mode);
}

export function createChatIndexRegistry({cacheRoot} = {}) {
    cacheRoot = requireTrustedCacheRoot(cacheRoot);
    const users = new Map();
    const read = async file => {
        file = path.resolve(file);
        for (const user of users.values()) {
            if (!user.enabled || !user.directories.some(directory => file.startsWith(directory + path.sep))) continue;
            try { return await user.index.read(file); }
            catch (error) {
                // Persistent saves racing all bounded attempts use the original
                // native scanner, rather than disappearing from allSettled lists.
                if (error.code === 'EAGAIN') return null;
                throw error;
            }
        }
        return null;
    };
    let previous;
    return {
        read,
        configure(user, enabled) {
            const root = path.resolve(user.directories.root);
            if (!enabled) {
                const state = users.get(root);
                if (state) state.enabled = false;
                return;
            }
            const directories = [user.directories.chats, user.directories.groupChats].filter(Boolean).map(directory => path.resolve(directory));
            const storage = userIndexStorage(cacheRoot, root);
            const state = users.get(root) || { index: new ChatLineIndex(storage.directory, { boundary: storage.root }) };
            users.set(root, { ...state, directories, enabled });
        },
        attach() {
            if (globalThis[HOOK] === read) return;
            previous = globalThis[HOOK];
            if (previous !== undefined) throw new Error('Another chat index instance is active');
            globalThis[HOOK] = read;
        },
        dispose() {
            if (globalThis[HOOK] === read) {
                if (previous === undefined) delete globalThis[HOOK];
                else globalThis[HOOK] = previous;
            }
            users.clear();
        },
    };
}
