import fs from 'node:fs/promises';
import path from 'node:path';
import {safeFile} from './graph.js';

const PRESETS = [
    ['novelAI_Settings', 'novelai_settings', 'novelai_setting_names'],
    ['openAI_Settings', 'openai_settings', 'openai_setting_names'],
    ['textGen_Settings', 'textgenerationwebui_presets', 'textgenerationwebui_preset_names'],
    ['koboldAI_Settings', 'koboldai_settings', 'koboldai_setting_names'],
];
const COLLECTIONS = [
    ['themes', 'themes'], ['movingUI', 'movingUIPresets'],
    ['instruct', 'instruct'], ['context', 'context'],
    ['sysprompt', 'sysprompt'], ['reasoning', 'reasoning'],
];

/**
 * The private core contract contains every native settings field except QR sets.
 * Each complete preset remains a JSON string; only its server-side read is lazy.
 * QR sets are first read by their own direct consumer, not this core request.
 */
export async function* settingsFrames(user, flags, {io = fs, omitPresetCollections = false} = {}) {
    const directories = user.directories;
    yield {type:'start', protocol:1, kind:'settings', shape:'object'};
    const settingsFile = await safeFile(directories.root, 'settings.json');
    if (!settingsFile) throw new Error('Settings file is unavailable');
    yield {type:'field', key:'settings', value:await io.readFile(settingsFile, 'utf8')};
    let fields = 1, items = 0;
    const arrays = Object.create(null);

    for (const [directoryKey, contentsKey, namesKey] of omitPresetCollections ? [] : PRESETS) {
        const directory = directories[directoryKey];
        const names = (await io.readdir(directory)).sort((a,b) => a.localeCompare(b))
            .filter(name => path.parse(name).ext === '.json');
        yield {type:'array', key:contentsKey, length:null};
        yield {type:'array', key:namesKey, length:null};
        fields += 2;
        let index = 0;
        for (const name of names) {
            let content;
            try {
                const file = await safeFile(directory, name);
                if (!file) continue;
                content = await io.readFile(file, 'utf8');
                JSON.parse(content); // Native model presets validate JSON but return its original string.
            } catch { continue; }
            yield {type:'item', key:contentsKey, index, value:content};
            yield {type:'item', key:namesKey, index, value:name.replace(/\.[^/.]+$/, '')};
            index++;
            items += 2;
        }
        arrays[contentsKey] = arrays[namesKey] = index;
    }

    const worlds = (await io.readdir(directories.worlds))
        .filter(name => path.extname(name).toLowerCase() === '.json')
        .sort((a,b) => a.localeCompare(b));
    yield {type:'array', key:'world_names', length:worlds.length};
    fields++;
    for (let index = 0; index < worlds.length; index++) {
        yield {type:'item', key:'world_names', index, value:path.parse(worlds[index]).name};
        items++;
    }
    arrays.world_names = worlds.length;

    for (const [directoryKey, key] of COLLECTIONS) {
        if (omitPresetCollections && directoryKey !== 'themes' && directoryKey !== 'movingUI') continue;
        const directory = directories[directoryKey];
        const names = (await io.readdir(directory)).filter(name => path.parse(name).ext === '.json').sort();
        yield {type:'array', key, length:null};
        fields++;
        let index = 0;
        for (const name of names) {
            let value;
            try {
                const file = await safeFile(directory, name);
                if (!file) continue;
                value = JSON.parse(await io.readFile(file, 'utf8'));
            } catch { continue; }
            yield {type:'item', key, index:index++, value};
            items++;
        }
        arrays[key] = index;
    }
    for (const key of ['enable_extensions', 'enable_extensions_auto_update', 'enable_accounts', 'request_compression']) {
        yield {type:'field', key, value:flags[key]};
        fields++;
    }
    yield {type:'end', fields, items, arrays};
}
