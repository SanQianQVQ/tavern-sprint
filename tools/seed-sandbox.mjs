#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedContentRichSandbox } from './seed-content-rich.mjs';

export const FIXTURE_PROFILES = {
    small: { characters: 60, chatsPerCharacter: 1, messagesPerChat: 20, personas: 80, worldBooks: 16, entriesPerBook: 120, modelPresets: 0, quickReplyPresets: 0, syntheticExtensions: 0, longChatMessages: 0 },
    large: { characters: 1000, chatsPerCharacter: 5, messagesPerChat: 100, personas: 80, worldBooks: 200, entriesPerBook: 500, modelPresets: 200, quickReplyPresets: 100, syntheticExtensions: 60, longChatMessages: 2000 },
};

/** Creates only a NEW data root. Run before starting SillyTavern with that root. */
export async function seedSandbox({ sillytavern, dataRoot, profile = 'small' }) {
    if (profile === 'content-rich') return seedContentRichSandbox({ sillytavern, dataRoot, onProgress: value => console.log(JSON.stringify(value)) });
    if (!sillytavern || !dataRoot) throw new Error('Provide --sillytavern and --data-root. The data root must not exist.');
    const destination = path.resolve(dataRoot);
    try { await fs.access(destination); throw new Error(`Data root already exists; refusing to overwrite: ${destination}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const fixture = FIXTURE_PROFILES[profile];
    if (!fixture) throw new Error('--profile accepts small, large or content-rich.');
    const upstream = path.resolve(sillytavern);
    const content = path.join(upstream, 'default/content');
    const { write, read } = await import(pathToFileURL(path.join(upstream, 'src/character-card-parser.js')));
    const settings = JSON.parse(await fs.readFile(path.join(content, 'settings.json'), 'utf8'));
    const png = await fs.readFile(path.join(content, 'default_Seraphina.png'));
    const original = JSON.parse(read(png));
    const avatar = await fs.readFile(path.join(content, 'user-default.png'));
    const template = Object.values(JSON.parse(await fs.readFile(path.join(content, 'Eldoria.json'), 'utf8')).entries)[0];
    // mkdir without recursive is also the exclusive ownership check if two seeds race.
    await fs.mkdir(destination);
    const root = path.join(destination, 'default-user');
    for (const directory of ['characters', 'chats', 'User Avatars', 'worlds', 'TextGen Settings', 'QuickReplies', 'extensions']) await fs.mkdir(path.join(root, directory), { recursive: true });
    for (let i = 0; i < fixture.characters; i++) {
        const name = `Sprint Character ${String(i).padStart(3, '0')}`;
        const card = structuredClone(original);
        Object.assign(card, { name, chat: 'Sprint Chat 000', description: 'Synthetic benchmark character. No external LLM is used.' });
        Object.assign(card.data, { name, description: card.description, first_mes: `Synthetic greeting ${i}.`, character_book: undefined });
        card.data.extensions.world = '';
        await fs.writeFile(path.join(root, 'characters', `${name}.png`), write(png, JSON.stringify(card)));
        const chatDirectory = path.join(root, 'chats', name);
        await fs.mkdir(chatDirectory);
        const writeChat = async (filename, count) => {
            const messages = [{ user_name: 'Sprint User', character_name: name, chat_metadata: { note_prompt: 'Synthetic benchmark only' } }];
            for (let j = 0; j < count; j++) messages.push({ name: j % 2 ? name : 'Sprint User', is_user: !(j % 2), send_date: '2026-01-01T00:00:00.000Z', mes: profile === 'large' ? `Synthetic message ${j} for character ${i}. Marker SPRINT_${i}_${j}. **Stable rendered content.**\n\n` + 'Synthetic prose for scrolling and editing. '.repeat(4) : `Synthetic message ${j} for character ${i}.`, extra: {} });
            await fs.writeFile(path.join(chatDirectory, filename + '.jsonl'), messages.map(item => JSON.stringify(item)).join('\n') + '\n');
        };
        for (let chat = 0; chat < fixture.chatsPerCharacter; chat++) await writeChat(`Sprint Chat ${String(chat).padStart(3, '0')}`, fixture.messagesPerChat);
        if (i === 0 && fixture.longChatMessages) await writeChat('Sprint Long Chat', fixture.longChatMessages);
    }
    for (let i = 0; i < fixture.personas; i++) {
        const file = `sprint-persona-${String(i).padStart(3, '0')}.png`;
        await fs.writeFile(path.join(root, 'User Avatars', file), avatar);
        settings.power_user.personas[file] = `Sprint Persona ${i}`;
        settings.power_user.persona_descriptions[file] = { description: `Synthetic persona ${i}.`, position: 0, depth: 2, role: 0, lorebook: '' };
    }
    for (let i = 0; i < fixture.worldBooks; i++) {
        const entries = {};
        for (let j = 0; j < fixture.entriesPerBook; j++) entries[j] = { ...template, uid: j, key: [`sprint_${i}_${j}`], keysecondary: [], comment: `Synthetic entry ${j}`, content: `Synthetic world ${i}, entry ${j}. `.repeat(20), constant: false, disable: false };
        await fs.writeFile(path.join(root, 'worlds', `Sprint World ${String(i).padStart(2, '0')}.json`), JSON.stringify({ entries }));
    }
    if (fixture.modelPresets) {
        const preset = JSON.parse(await fs.readFile(path.join(content, 'presets/textgen/Default.json'), 'utf8'));
        for (let i = 0; i < fixture.modelPresets; i++) await fs.writeFile(path.join(root, 'TextGen Settings', `Sprint Preset ${String(i).padStart(3, '0')}.json`), JSON.stringify({ ...preset, name: `Sprint Preset ${i}` }));
    }
    for (let i = 0; i < fixture.quickReplyPresets; i++) {
        const name = `Sprint Quick Replies ${String(i).padStart(3, '0')}`;
        const qrList = Array.from({ length: 20 }, (_, j) => ({ id: j + 1, label: `Synthetic reply ${j}`, message: `Synthetic reply ${i}/${j}. ` + 'No auto execution. '.repeat(20), showLabel: true, title: '', contextList: [], preventAutoExecute: true, isHidden: false, executeOnStartup: false, executeOnUser: false, executeOnAi: false, executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false, executeBeforeGeneration: false, automationId: '' }));
        await fs.writeFile(path.join(root, 'QuickReplies', name + '.json'), JSON.stringify({ version: 2, name, disableSend: true, placeBeforeInput: false, injectInput: false, color: 'rgba(0,0,0,0)', onlyBorderColor: false, qrList }));
    }
    for (let i = 0; i < fixture.syntheticExtensions; i++) {
        const name = `sprint-fixture-${String(i).padStart(2, '0')}`;
        const directory = path.join(root, 'extensions', name);
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ display_name: `Synthetic loading fixture ${i}`, loading_order: 100, requires: [], optional: [], js: 'index.js', author: 'TavernSprint benchmark', version: '1.0.0', auto_update: false }));
        await fs.writeFile(path.join(directory, 'index.js'), `import { value } from './dependency-0.js';\n(globalThis.__sprintSyntheticExtensions ??= []).push({name:${JSON.stringify(name)},value});\n`);
        for (let j = 0; j < 4; j++) await fs.writeFile(path.join(directory, `dependency-${j}.js`), j === 3 ? `export const value = ${i};\n` : `import { value as next } from './dependency-${j + 1}.js';\nexport const value = next + 1;\n`);
    }
    settings.power_user.default_persona = 'sprint-persona-000.png';
    settings.user_avatar = 'sprint-persona-000.png';
    settings.extension_settings.autoConnect = false;
    settings.firstRun = false;
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
    const inventory = { profile, ...fixture, regularChats: fixture.characters * fixture.chatsPerCharacter, longChat: fixture.longChatMessages ? { character: 'Sprint Character 000', file: 'Sprint Long Chat' } : null, modulesPerSyntheticExtension: 5, externalLlm: false };
    await fs.writeFile(path.join(destination, 'tavern-sprint-synthetic-fixture.json'), JSON.stringify(inventory, null, 2) + '\n');
    return { dataRoot: destination, ...inventory };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const options = {};
    for (let i = 2; i < process.argv.length; i += 2) {
        const flag = process.argv[i];
        if (!['--sillytavern', '--data-root', '--profile'].includes(flag) || !process.argv[i + 1]) throw new Error('Usage: node tools/seed-sandbox.mjs --sillytavern /path/to/SillyTavern --data-root /path/to/NEW-benchmark-data');
        options[flag === '--sillytavern' ? 'sillytavern' : flag === '--profile' ? 'profile' : 'dataRoot'] = process.argv[i + 1];
    }
    seedSandbox(options).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
