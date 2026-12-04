import { createExperimentalSourcePatch } from './experimental-source-patch.js';

const marker = 'TavernSprint chat depth';
const original = `        const usableMessages = chat.map((x, index) => ({ message: x, index: index })).filter(x => !x.message.is_system);
        const indexOf = usableMessages.findIndex(x => x.index === Number(messageId));
        const depth = messageId >= 0 && indexOf !== -1 ? (usableMessages.length - indexOf - 1) : undefined;`;
const replacement = `        // ${marker}: count only the suffix; extension hooks still run below, synchronously.
        let depth;
        if (globalThis.__tavernSprintChatDepth === true && typeof messageId === 'number') {
            if (Number.isInteger(messageId) && messageId >= 0 && messageId < chat.length && messageId in chat && !chat[messageId].is_system) {
                depth = 0;
                for (let i = messageId + 1; i < chat.length; i++) {
                    if (i in chat && !chat[i].is_system) depth++;
                }
            }
        } else {
            const usableMessages = chat.map((x, index) => ({ message: x, index: index })).filter(x => !x.message.is_system);
            const indexOf = usableMessages.findIndex(x => x.index === Number(messageId));
            depth = messageId >= 0 && indexOf !== -1 ? (usableMessages.length - indexOf - 1) : undefined;
        }`;
const patches = [{ file: 'public/script.js', records: [{ original, replacement }] }];
const adapter = createExperimentalSourcePatch({ marker, record: '.tavern-sprint-chat-depth-patch.json', label: '聊天格式化计算优化', patches });
export const CHAT_DEPTH_PATCH_FILES = patches.map(patch => patch.file);
export const installChatDepthPatch = adapter.install;
export const chatDepthPatchStatus = adapter.status;
export const removeChatDepthPatch = adapter.remove;
