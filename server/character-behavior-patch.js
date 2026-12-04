import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const MARKER = 'TavernSprint character behavior';
const RECORD = '.tavern-sprint-character-behavior-patch.json';
const legacyPrepare = filter => `    if (globalThis.__tavernSprintCharacterSearch && !await globalThis.__tavernSprintCharacterSearch.prepare(${filter}, characters, power_user.fuzzy_search, getRequestHeaders())) return;`;
function prepare(filter) {
    return `    if (globalThis.__tavernSprintCharacterSearch && power_user.fuzzy_search && ${filter}.getFilterData('search')) {
        if (!await globalThis.__tavernSprintCharacterSearch.prepare(${filter}, characters, true, getRequestHeaders())) return;
    } else {
        globalThis.__tavernSprintCharacterSearch?.cancel(${filter});
    }`;
}
function record(file, name, original, replacement) {
    return { file, original, replacement: `${replacement}\n    // ${MARKER} ${name} end` };
}
function groupRenderer(name, filter, label, handleFailure = true) {
    return record('public/scripts/group-chats.js', label, `function ${name}() {`,
        `function ${name}() {
    // ${MARKER} ${label} begin
    const search = globalThis.__tavernSprintCharacterSearch;
    if (search && power_user.fuzzy_search && ${filter}.getFilterData('search')) {
        return search.prepare(${filter}, characters, true, getRequestHeaders()).then(ready => {
            if (ready) return tavernSprint_${name}();
            return false;
        }${handleFailure ? ', () => false' : ''});
    }
    search?.cancel(${filter});
    return tavernSprint_${name}();
}
function tavernSprint_${name}() {`);
}
const legacyGroups = [
    groupRenderer('printGroupCandidates', 'groupCandidatesFilter', 'candidates', false),
    groupRenderer('printGroupMembers', 'groupMembersFilter', 'members', false),
    record('public/script.js', 'list', 'export async function printCharacters(fullRefresh = false) {',
        `export async function printCharacters(fullRefresh = false) {\n    // ${MARKER} list begin\n${legacyPrepare('entitiesFilter')}`),
    record('public/script.js', 'import-position', '    importFlashTimeout = setTimeout(function () {',
        `    importFlashTimeout = setTimeout(async function () {\n    // ${MARKER} import-position begin\n${legacyPrepare('entitiesFilter')}`),
    record('public/scripts/group-chats.js', 'candidates', 'function printGroupCandidates() {',
        `async function printGroupCandidates() {\n    // ${MARKER} candidates begin\n${legacyPrepare('groupCandidatesFilter')}`),
    record('public/scripts/group-chats.js', 'members', 'function printGroupMembers() {',
        `async function printGroupMembers() {\n    // ${MARKER} members begin\n${legacyPrepare('groupMembersFilter')}`),
];
const records = [
    record('public/script.js', 'list', 'export async function printCharacters(fullRefresh = false) {',
        `export async function printCharacters(fullRefresh = false) {\n    // ${MARKER} list begin\n${prepare('entitiesFilter')}`),
    record('public/script.js', 'list-ready', '    const entities = getEntitiesList({ doFilter: true });',
        `    // ${MARKER} list-ready begin\n    if (globalThis.__tavernSprintCharacterSearch && !globalThis.__tavernSprintCharacterSearch.isCurrent(entitiesFilter, characters, power_user.fuzzy_search)) return;\n    const entities = getEntitiesList({ doFilter: true });`),
    record('public/script.js', 'import-position', '    importFlashTimeout = setTimeout(function () {',
        `    importFlashTimeout = setTimeout(async function () {\n    // ${MARKER} import-position begin\n${prepare('entitiesFilter')}`),
    groupRenderer('printGroupCandidates', 'groupCandidatesFilter', 'candidates'),
    groupRenderer('printGroupMembers', 'groupMembersFilter', 'members'),
    record('public/scripts/group-chats.js', 'generation-drafted', `            if (power_user.show_group_chat_queue) {
                printGroupMembers();
            }`, `            if (power_user.show_group_chat_queue) {
                // ${MARKER} generation-drafted begin
                const rendering = printGroupMembers();
                if (rendering) await rendering;
            }`),
    record('public/scripts/group-chats.js', 'generation-finished', `            groupChatQueueOrder = new Map();
            printGroupMembers();`, `            groupChatQueueOrder = new Map();
            // ${MARKER} generation-finished begin
            const rendering = printGroupMembers();
            if (rendering) await rendering;`),
    record('public/scripts/group-chats.js', 'modify-members', `    printGroupCandidates();
    printGroupMembers();

    // Refresh the tag filters for both lists to reflect any new tags`, `    // ${MARKER} modify-members begin
    const candidateRendering = printGroupCandidates();
    const memberRendering = printGroupMembers();
    if (candidateRendering || memberRendering) await Promise.all([candidateRendering, memberRendering]);

    // Refresh the tag filters for both lists to reflect any new tags`),
    record('public/scripts/group-chats.js', 'reorder-members', `    printGroupMembers();

    // Existing groups need to modify members list`, `    // ${MARKER} reorder-members begin
    const rendering = printGroupMembers();
    if (rendering) await rendering;

    // Existing groups need to modify members list`),
    record('public/scripts/power-user.js', 'fuzzy', 'export function fuzzySearchCharacters(searchValue, fuzzySearchCaches = null) {',
        `export function fuzzySearchCharacters(searchValue, fuzzySearchCaches = null) {\n    // ${MARKER} fuzzy begin\n    const tavernSprintMatches = globalThis.__tavernSprintCharacterSearch?.results(searchValue, characters, fuzzySearchCaches);\n    if (tavernSprintMatches !== undefined && tavernSprintMatches !== null) return tavernSprintMatches;`),
    record('public/scripts/slash-commands.js', 'char-get', '    // If a specific field is requested\n    if (args.field) {',
        `    // ${MARKER} char-get begin
    if (globalThis.__tavernSprintCharacterSearch && character.shallow) {
        const avatar = character.avatar;
        const { unshallowCharacter } = await import('../script.js');
        await unshallowCharacter(characters.findIndex(item => item.avatar === avatar));
        character = characters.find(item => item.avatar === avatar);
        if (!character || character.shallow) throw new Error('角色正文加载失败，请重试');
    }
    // If a specific field is requested
    if (args.field) {`),
    record('public/scripts/personas.js', 'persona', '    const name = characters[characterId]?.name;\n    let description = characters[characterId]?.description;',
        `    // ${MARKER} persona begin
    if (globalThis.__tavernSprintCharacterSearch && characters[characterId]?.shallow) {
        const { unshallowCharacter } = await import('../script.js');
        await unshallowCharacter(characterId);
        characterId = characters.findIndex(item => item.avatar === avatarUrl);
        if (characterId < 0 || characters[characterId].shallow) throw new Error('角色正文加载失败，请重试');
    }
    const name = characters[characterId]?.name;
    let description = characters[characterId]?.description;`),
];
const files = [...new Set(records.map(item => item.file))];
const signatures = {
    'public/scripts/slash-commands.js': 'async function getCharacterDataCallback(args) {',
    'public/scripts/personas.js': 'export async function convertCharacterToPersona(characterId = null) {',
};
export function stripCharacterBehaviorConsumer(source, file) {
    for (const item of [...records, ...legacyGroups].filter(item => item.file === file)) {
        if (source.split(item.replacement).length > 2) throw new Error(`Modified character behavior patch in ${file}`);
        source = source.replace(item.replacement, item.original);
    }
    if (source.includes(MARKER)) throw new Error(`Modified character behavior patch in ${file}`);
    return source;
}
async function inspect(root) {
    const result = [];
    for (const file of files) {
        const target = path.join(root, file), stat = await fs.lstat(target);
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = await fs.readFile(target, 'utf8'), normalized = stripCharacterBehaviorConsumer(source, file);
        if (signatures[file] && !normalized.includes(signatures[file])) throw new Error(`${file} native character consumer is incompatible`);
        let patched = normalized;
        for (const item of records.filter(item => item.file === file)) {
            if (patched.split(item.original).length !== 2) throw new Error(`${file} native character consumer is incompatible`);
            patched = patched.replace(item.original, item.replacement);
        }
        result.push({ file, target, stat, source, patched });
    }
    return result;
}
export async function installCharacterBehaviorPatches(root) {
    try {
        const targets = await inspect(root);
        await atomicWrite(path.join(root, RECORD), JSON.stringify({ version: 1, records }, null, 2));
        for (const target of targets) if (target.patched !== target.source) await atomicWrite(target.target, target.patched, target.stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}
export async function characterBehaviorPatchStatus(root) {
    try {
        const targets = await inspect(root), supported = targets.every(target => target.source === target.patched);
        return { supported, reason: supported ? '' : '角色按需搜索、命令或角色转 Persona 消费者尚未完整适配' };
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}
export async function removeCharacterBehaviorPatches(root) {
    for (const file of files) {
        const target = path.join(root, file);
        let stat; try { stat = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = await fs.readFile(target, 'utf8'), normalized = stripCharacterBehaviorConsumer(source, file);
        if (source !== normalized) await atomicWrite(target, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
