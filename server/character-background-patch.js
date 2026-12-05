import { normalizeChatRenderPatch } from './chat-render-patch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';
const MARKER = 'TavernSprint background characters';
const RECORD = '.tavern-sprint-character-background-patch.json';
const HELPER = '/api/plugins/tavern-sprint/assets/frontend/character-background.js';
const CORE = 'public/script.js', GROUPS = 'public/scripts/group-chats.js';
function record(file, name, original, replacement) { return { file, original, replacement: `// ${MARKER} ${name} begin\n${replacement}\n// ${MARKER} ${name} end` }; }
function transactionRecord(file, name, header, preflight = '') {
    const internal = `tavernSprint_${name.replaceAll('-', '_')}`;
    const exported = header.startsWith('export ');
    const functionName = header.match(/function (\w+)/)[1];
    return record(file, `transaction-${name}`, header, `${exported ? 'export ' : ''}async function ${functionName}(...args) {
    const background = globalThis.__tavernSprintCharacterBackground;
    ${preflight}
    return background && !background.complete ? background.transaction(() => ${internal}(...args)) : ${internal}(...args);
}
${header.replace('export ', '').replace(functionName, internal)}`);
}
const groupPreflight = `if (background && !background.complete) {
        const group = groups.find(item => item.id === args[0]);
        if (group?.chat_id === undefined) await background.ready;
        else if (group) await background.ensure(group.members);
    }`;
export const characterBackgroundRecords = [
    transactionRecord(CORE, 'select', 'export async function selectCharacterById(id, { switchMenu = true } = {}) {'),
    transactionRecord(CORE, 'chat', 'export async function getChat() {'),
    transactionRecord(CORE, 'open-chat', 'export async function openCharacterChat(file_name) {'),
    transactionRecord(CORE, 'rename-chat', 'export async function renameGroupOrCharacterChat({ characterId, groupId, oldFileName, newFileName, loader: showLoader }) {'),
    transactionRecord(CORE, 'delete-chat', 'export async function deleteCharacterChatByName(characterId, fileName) {'),
    record(CORE, 'generation-hydrate', '    // Prevent generation from shallow characters\n    await unshallowCharacter(this_chid);', `    // Prevent generation from shallow characters
    const tavernSprintGenerationBackground = globalThis.__tavernSprintCharacterBackground;
    if (tavernSprintGenerationBackground && !tavernSprintGenerationBackground.complete) {
        await tavernSprintGenerationBackground.transaction(() => unshallowCharacter(this_chid));
    } else {
        await unshallowCharacter(this_chid);
    }`),
    record(CORE, 'generation-body', '    // Occurs only if the generation is not aborted due to slash commands execution', `    const tavernSprintGenerateBody = async () => {
    // Occurs only if the generation is not aborted due to slash commands execution`),
    record(CORE, 'generation-finish', '}\n//MARK: Generate() ends', `    };
    return tavernSprintGenerationBackground && !tavernSprintGenerationBackground.complete
        ? tavernSprintGenerationBackground.transaction(tavernSprintGenerateBody)
        : tavernSprintGenerateBody();
}
//MARK: Generate() ends`),
    transactionRecord(GROUPS, 'group-chat', 'export async function getGroupChat(groupId, reload = false) {', groupPreflight),
    transactionRecord(GROUPS, 'group-switch', 'export async function openGroupChat(groupId, chatId) {', groupPreflight),
    transactionRecord(GROUPS, 'peek', 'async function openCharacterDefinition(characterSelect) {'),
    record(CORE, 'prepare', '    await getSettings(initLoaderHandle);', `    const tavernSprintBackgroundModule = await import('${HELPER}').catch(async error => {
        const probe = await fetch('${HELPER}', { cache: 'no-store' });
        if (probe.status === 404 || probe.status === 503) return null;
        throw error;
    });
    await tavernSprintBackgroundModule?.prepareCharacterBackground();
    await getSettings(initLoaderHandle);`),
    record(CORE, 'ready', '    await eventSource.emit(event_types.APP_INITIALIZED);', `    await globalThis.__tavernSprintCharacterBackground?.finishStartup(initLoaderHandle);
    await eventSource.emit(event_types.APP_INITIALIZED);`),
    record(CORE, 'extensions-event', '            await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED);', `            if (!globalThis.__tavernSprintCharacterBackground?.extensionsDeferred) await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED);`),
    record(CORE, 'native-replacement', '            characters[indexOf] = getData;', `            characters[indexOf] = getData;
            globalThis.__tavernSprintCharacterBackground?.characterReplaced?.(indexOf, getData.avatar);`),
    record(CORE, 'refresh', 'export async function getCharacters() {', `export async function getCharacters() {
    const tavernSprintBackground = globalThis.__tavernSprintCharacterBackground;
    if (tavernSprintBackground?.attached && !tavernSprintBackground.complete) await tavernSprintBackground.ready;`),
    record(CORE, 'reader', '    const tavernSprintCatalog = tavernSprintCatalogModule ? await tavernSprintCatalogModule.readCharacterCatalog(tavernSprintRequest) : null;', `    const tavernSprintCatalog = tavernSprintCatalogModule ? await tavernSprintCatalogModule.readCharacterCatalog(tavernSprintRequest, { background: { currentAvatar: active_character } }) : null;`),
    record(CORE, 'attach', '        if (previousAvatar) {', `        if (tavernSprintCatalog?.background) {
            const background = tavernSprintCatalog.background;
            const normalize = character => {
                character.name = DOMPurify.sanitize(character.name);
                character.chat = String(character.chat || (character.name + ' - ' + humanizedDateTime()));
                return character;
            };
            await background.attach({
                characters, normalize,
                open: avatar => selectCharacterById(characters.findIndex(character => character.avatar === avatar)),
                render: async complete => { if (complete) await getGroups(); await printCharacters(true); },
                commitComplete: async ids => {
                    while (background.transactions || is_send_press || is_group_generating || isChatSaving) {
                        background.controller.signal.throwIfAborted();
                        await delay(100);
                    }
                    background.controller.signal.throwIfAborted();
                    const activeAvatar = this_chid !== undefined ? characters[this_chid]?.avatar : null;
                    const fresh = new Set(ids);
                    if (activeAvatar && !fresh.has(activeAvatar)) throw new Error('当前角色已移除，请保存聊天后刷新页面');
                    const merged = characters.filter(character => fresh.has(character.avatar));
                    if (merged.length !== fresh.size) throw new Error('最终角色目录尚未完整准备');
                    characters.splice(0, characters.length, ...merged);
                    if (activeAvatar) setCharacterId(characters.findIndex(character => character.avatar === activeAvatar));
                },
            });
        }
        if (previousAvatar) {`),
    record('public/scripts/extensions.js', 'defer-extensions', '    // Activate offline extensions', `    const tavernSprintBackground = globalThis.__tavernSprintCharacterBackground;
    if (tavernSprintBackground && !tavernSprintBackground.complete) {
        tavernSprintBackground.controller.signal.throwIfAborted();
        tavernSprintBackground.extensionsDeferred = true;
        tavernSprintBackground.deferred.push(async () => {
            await loadExtensionSettings(settings, versionChanged, enableAutoUpdate);
            await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED);
        });
        return;
    }
    // Activate offline extensions`),
    record(GROUPS, 'validate-members', '    // Validate that all members exist as characters', `    const tavernSprintBackground = globalThis.__tavernSprintCharacterBackground;
    if (tavernSprintBackground && !tavernSprintBackground.complete) await tavernSprintBackground.ensure(group.members);
    // Validate that all members exist as characters`),
    record(GROUPS, 'legacy-members', '            if (group.chat_id == undefined) {', `            if (group.chat_id == undefined) {
                if (globalThis.__tavernSprintCharacterBackground && !globalThis.__tavernSprintCharacterBackground.complete) continue;`),
    transactionRecord(GROUPS, 'open-group', 'export async function openGroupById(groupId) {', groupPreflight),
    record('public/scripts/RossAscends-mods.js', 'autoload', '        RA_autoloadchat();', `        const tavernSprintAutoload = RA_autoloadchat();
        if (globalThis.__tavernSprintCharacterBackground) globalThis.__tavernSprintCharacterBackground.autoload = tavernSprintAutoload;`),
];
export const CHARACTER_BACKGROUND_FILES = [...new Set(characterBackgroundRecords.map(item => item.file))];
export function stripCharacterBackgroundConsumer(source, file) {
    source = normalizeChatRenderPatch(source, file);
    for (const item of characterBackgroundRecords.filter(item => item.file === file)) {
        if (source.split(item.replacement).length > 2) throw new Error(`Modified background character patch in ${file}`);
        source = source.replace(item.replacement, item.original);
    }
    if (source.includes(MARKER)) throw new Error(`Modified background character patch in ${file}`);
    return source;
}
async function inspect(root) {
    const result = [];
    for (const file of CHARACTER_BACKGROUND_FILES) {
        const target = path.join(root, file), stat = await fs.lstat(target);
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = normalizeChatRenderPatch(await fs.readFile(target, 'utf8'), file), normalized = stripCharacterBackgroundConsumer(source, file);
        let patched = normalized;
        for (const item of characterBackgroundRecords.filter(item => item.file === file)) {
            if (patched.split(item.original).length !== 2) throw new Error(`${file}: unsupported background character consumer`);
            patched = patched.replace(item.original, item.replacement);
        }
        result.push({ target, stat, source, patched });
    }
    return result;
}
export async function installCharacterBackgroundPatch(root) {
    try {
        const targets = await inspect(root);
        await atomicWrite(path.join(root, RECORD), JSON.stringify({ version: 1, records: characterBackgroundRecords }, null, 2));
        for (const target of targets) if (target.source !== target.patched) await atomicWrite(target.target, target.patched, target.stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}
export async function characterBackgroundPatchStatus(root) {
    try { const targets = await inspect(root); const supported = targets.every(target => target.source === target.patched); return { supported, reason: supported ? '' : '两阶段角色、群成员及扩展消费者尚未完整适配' }; }
    catch (error) { return { supported: false, reason: error.code || error.message }; }
}
export async function removeCharacterBackgroundPatch(root) {
    for (const file of CHARACTER_BACKGROUND_FILES) {
        const target = path.join(root, file);
        let stat; try { stat = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = await fs.readFile(target, 'utf8'), normalized = stripCharacterBackgroundConsumer(source, file);
        if (source !== normalized) await atomicWrite(target, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
