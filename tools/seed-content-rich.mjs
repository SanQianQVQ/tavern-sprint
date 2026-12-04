import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzip, brotliCompress, constants } from 'node:zlib';
import { constants as bufferConstants } from 'node:buffer';

const compressGzip = promisify(gzip);
const compressBrotli = promisify(brotliCompress);
const KiB = 1024, MiB = 1024 * KiB;
const COUNTS = { character: 1000, chat: 5000, world: 200, preset: 200, quickReply: 100, extension: 60 };
const STYLES = ['narrative', 'mixed', 'technical'];
const SEED = 20261202;
function random(seed) {
    let state = seed >>> 0 || 1;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}

/** Sizes refer to generated semantic text, not PNG/base64/JSON container overhead. */
export function createRichPlan() {
    const plan = [];
    for (const [kind, count] of Object.entries(COUNTS)) {
        const sizes = [];
        for (const [bucket, share, minimum, maximum] of [['small', .1, 500 * KiB, 768 * KiB - 1], ['medium', .7, 768 * KiB, 2 * MiB - 1], ['large', .2, 2 * MiB, 8 * MiB]]) {
            const length = count * share;
            for (let i = 0; i < length; i++) sizes.push({ bucket, targetContentBytes: Math.round(minimum + (maximum - minimum) * i / (length - 1)) });
        }
        const next = random(SEED + Object.keys(COUNTS).indexOf(kind));
        for (let i = sizes.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [sizes[i], sizes[j]] = [sizes[j], sizes[i]]; }
        sizes.forEach((size, index) => plan.push({ kind, index, group: 'main', ...size, entropyStyle: STYLES[index % STYLES.length], seed: SEED }));
        [50, 256, 499].forEach((size, index) => plan.push({ kind, index: count + index, group: 'boundary', bucket: 'boundary', targetContentBytes: size * KiB, entropyStyle: STYLES[index], seed: SEED }));
    }
    plan.push({ kind: 'chat', index: 0, group: 'long', bucket: 'large', targetContentBytes: 8 * MiB, entropyStyle: 'mixed', seed: SEED });
    return plan;
}

const vocabulary = {
    nouns: 'archive harbor observatory orchard workshop council bridge reservoir market library tribunal station meadow canal forge clinic caravan valley lighthouse academy garden tower harbor guild trail canyon outpost quay citadel estuary ridge plateau chamber courtyard vineyard sanctuary warehouse frontier laboratory harbor ferry granary depot gallery district province'.split(' '),
    modifiers: 'amber northern quiet hidden coastal ancient western copper winter eastern narrow silver distant public private central sheltered alpine lowland restored disputed flooded provisional dry fertile rocky lunar regional inland verdant ceremonial practical seasonal mobile communal'.split(' '),
    actions: 'mapped repaired surveyed translated negotiated recorded transported sheltered exchanged inspected restored catalogued measured reconciled cultivated defended allocated revised compared verified scheduled organized maintained tested traced interpreted adapted documented redirected salvaged regulated'.split(' '),
    objects: 'permits ledgers instruments provisions remedies routes maps contracts seeds records schedules reports signals samples boundaries agreements measurements diagrams reserves warnings procedures symbols inventories designs instructions shipments petitions testimonies materials manifests'.split(' '),
    values: 'accuracy hospitality restraint curiosity accountability patience reciprocity independence continuity fairness prudence transparency reliability compassion adaptability diligence courage coherence moderation consent'.split(' '),
    syllables: 'al bel cor dar el fen gal hal ir jun kal lor mer nor or pel quin ren sil tor ul val wen xar yor zel'.split(' '),
};

/** Procedural prose with varied vocabulary, facts, dialogue and technical records; no repeated padding block. */
export function createSemanticText(minimumBytes, { kind, entity, part = 0, seed = SEED, entropyStyle = 'mixed' }) {
    const next = random((seed ^ Math.imul(entity + 1, 2654435761) ^ Math.imul(part + 1, 2246822519) ^ Math.imul(Object.keys(COUNTS).indexOf(kind) + 1, 3266489917)) >>> 0);
    const pick = key => vocabulary[key][Math.floor(next() * vocabulary[key].length)];
    const name = () => { const value = pick('syllables') + pick('syllables') + pick('syllables'); return value[0].toUpperCase() + value.slice(1); };
    const lines = [];
    let bytes = 0, section = 0;
    while (bytes < minimumBytes) {
        const actor = name(), other = name(), place = `${pick('modifiers')} ${pick('nouns')}`;
        const object = pick('objects'), action = pick('actions'), value = pick('values');
        const day = 1 + Math.floor(next() * 28), month = 1 + Math.floor(next() * 12), amount = 2 + Math.floor(next() * 990);
        const reference = `${entity}-${part}-${section}-${Math.floor(next() * 0xffffffff).toString(36)}`;
        const pattern = entropyStyle === 'technical' ? 4 + Math.floor(next() * 4) : entropyStyle === 'narrative' ? Math.floor(next() * 4) : Math.floor(next() * 8);
        let sentence;
        switch (pattern) {
            case 0: sentence = `${actor} ${action} the ${object} at the ${place} after ${other} raised a question about ${value}. The meeting on ${month}/${day} recorded ${amount} affected households; witness reference ${reference} remains attached to the local account.`; break;
            case 1: sentence = `At the ${place}, ${actor} told ${other}, "I would preserve ${value} before revising these ${object}." Their next task was to compare ${amount} observations with the records from ${month}/${day}, keeping disagreement visible under case ${reference}.`; break;
            case 2: sentence = `The account of ${actor} links the ${place} to a disputed collection of ${object}. ${other} ${action} the first ${amount} items on ${month}/${day}; later testimony explains why ${value} became the guiding rule in record ${reference}.`; break;
            case 3: sentence = `A practical lesson from the ${place}: ${actor} and ${other} ${action} the ${object} together rather than accepting a single report. Their ${amount} examples from ${month}/${day} distinguish verified observations from proposals, using ledger ${reference} and the principle of ${value}.`; break;
            case 4: sentence = `Procedure ${reference}: inspect ${amount} ${object} at the ${place}; assign ${actor} as reviewer and ${other} as witness. Record the ${month}/${day} comparison before changes, explain the ${value} constraint, and retain both accepted and rejected observations.`; break;
            case 5: sentence = `Observation ${reference} documents that ${actor} ${action} ${amount} ${object}. Location: ${place}. Review date: ${month}/${day}. Reviewer: ${other}. Acceptance criterion: demonstrate ${value}; unresolved differences must remain explicit rather than overwritten.`; break;
            case 6: sentence = `When a scene references the ${place}, preserve these facts: ${actor} ${action} the ${object}; ${other} checked ${amount} records on ${month}/${day}; the unresolved choice concerns ${value}. Do not invent the result of case ${reference}; distinguish dialogue, observation and inference.`; break;
            case 7: sentence = `Catalogue ${reference} identifies ${amount} ${object} associated with the ${place}. ${actor} prepared the ${month}/${day} revision and ${other} tested its assumptions. Cross-reference the preceding section, state how ${value} applies, and describe what evidence could change the decision.`; break;
        }
        const line = `${kind} ${entity}, section ${part}.${section}: ${sentence}\n`;
        lines.push(line); bytes += Buffer.byteLength(line); section++;
    }
    // Generated vocabulary is ASCII, so clipping the last procedural record preserves exact UTF-8 byte budgets.
    return lines.join('').slice(0, minimumBytes);
}

function characterName(index) { return `Sprint Character ${String(index).padStart(3, '0')}`; }
function textParts(item, count) {
    const base = Math.floor(item.targetContentBytes / count), remainder = item.targetContentBytes % count;
    return Array.from({ length: count }, (_, part) => createSemanticText(base + (part < remainder ? 1 : 0), { kind: item.kind, entity: item.index, part, seed: item.seed, entropyStyle: item.entropyStyle }));
}

/** A supplied plan is used for a six-entity preflight; the public CLI always uses the complete plan. */
export async function seedContentRichSandbox({ sillytavern, dataRoot, plan = createRichPlan(), onProgress = () => {} }) {
    if (!sillytavern || !dataRoot) throw new Error('Provide --sillytavern and --data-root.');
    const destination = path.resolve(dataRoot);
    try { await fs.access(destination); throw new Error(`Data root already exists; refusing to overwrite: ${destination}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const upstream = path.resolve(sillytavern), content = path.join(upstream, 'default/content');
    const { write, read } = await import(pathToFileURL(path.join(upstream, 'src/character-card-parser.js')));
    const png = await fs.readFile(path.join(content, 'default_Seraphina.png'));
    const cardTemplate = JSON.parse(read(png));
    const settings = JSON.parse(await fs.readFile(path.join(content, 'settings.json'), 'utf8'));
    const worldEntry = Object.values(JSON.parse(await fs.readFile(path.join(content, 'Eldoria.json'), 'utf8')).entries)[0];
    const presetTemplate = JSON.parse(await fs.readFile(path.join(content, 'presets/openai/Default.json'), 'utf8'));
    await fs.mkdir(destination);
    const root = path.join(destination, 'default-user');
    for (const directory of ['characters', 'chats', 'worlds', 'OpenAI Settings', 'QuickReplies', 'extensions', 'User Avatars']) await fs.mkdir(path.join(root, directory), { recursive: true });
    const rows = [], compressionSamples = [], sampled = new Set();
    await fs.writeFile(path.join(destination, 'content-rich-plan.json'), JSON.stringify({ seed: SEED, units: 'bytes of generated semantic text', plan }, null, 2));
    for (const item of plan) {
        const files = [], texts = [], responseEstimates = {};
        const save = async (relative, body) => {
            const file = path.join(root, relative);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, body);
            files.push({ path: relative, bytes: (await fs.stat(file)).size });
        };
        let locator;
        if (item.kind === 'character') {
            const name = characterName(item.index), description = textParts(item, 1)[0]; texts.push(description);
            const card = structuredClone(cardTemplate);
            Object.assign(card, { name, chat: 'Sprint Chat 000', description, first_mes: `Synthetic content-rich greeting ${item.index}.` });
            Object.assign(card.data, { name, description, first_mes: `Synthetic content-rich greeting ${item.index}.`, character_book: undefined });
            card.data.extensions.world = '';
            locator = name + '.png';
            const cardSource = JSON.stringify({ ...card, spec: 'chara_card_v3', spec_version: '3.0' });
            // processCharacter keeps both expanded card fields and the original JSON text.
            // Zero-valued statistics make this a lower bound, without assembling the whole response.
            responseEstimates.charactersAllItemUtf16UnitsLowerBound = JSON.stringify({ ...card, json_data: cardSource, avatar: locator, date_added: 0, create_date: card.create_date || '2026-01-01T00:00:00.000Z', chat_size: 0, date_last_chat: 0, data_size: 0 }).length;
            await save('characters/' + locator, write(png, JSON.stringify(card)));
        } else if (item.kind === 'chat') {
            const isLong = item.group === 'long';
            const character = isLong ? 0 : item.group === 'boundary' ? 0 : Math.floor(item.index / 5);
            const name = characterName(character), count = isLong ? 2000 : 100;
            const chunks = textParts(item, count);
            const messages = [{ user_name: 'Sprint User', character_name: name, chat_metadata: { note_prompt: 'Content-rich synthetic benchmark only' } }];
            chunks.forEach((text, index) => {
                const marker = `Synthetic message ${index} for character ${character}. Marker SPRINT_${character}_${index}.\n\n`;
                const mes = marker + text.slice(0, text.length - marker.length);
                texts.push(mes); messages.push({ name: index % 2 ? name : 'Sprint User', is_user: !(index % 2), send_date: '2026-01-01T00:00:00.000Z', mes, extra: {} });
            });
            const filename = isLong ? 'Sprint Long Chat' : item.group === 'boundary' ? `Sprint Boundary Chat ${item.index}` : `Sprint Chat ${String(item.index % 5).padStart(3, '0')}`;
            locator = { character: name, file: filename };
            const serialized = messages.map(message => JSON.stringify(message));
            responseEstimates.chatGetUtf16Units = 2 + serialized.reduce((sum, value) => sum + value.length, 0) + serialized.length - 1;
            await save(`chats/${name}/${filename}.jsonl`, serialized.join('\n') + '\n');
        } else if (item.kind === 'world') {
            const entries = {}, chunks = textParts(item, 500);
            chunks.forEach((text, index) => { texts.push(text); entries[index] = { ...worldEntry, uid: index, key: [`rich_world_${item.index}_${index}`], keysecondary: [], comment: `Synthetic region ${item.index}/${index}`, content: text, constant: false, disable: false }; });
            locator = `Sprint Rich World ${String(item.index).padStart(3, '0')}`;
            const body = JSON.stringify({ entries });
            responseEstimates.worldGetUtf16Units = body.length;
            await save(`worlds/${locator}.json`, body);
        } else if (item.kind === 'preset') {
            const preset = structuredClone(presetTemplate), prompt = textParts(item, 1)[0]; texts.push(prompt);
            preset.prompts.find(value => value.identifier === 'main').content = prompt;
            locator = `Sprint Rich Preset ${String(item.index).padStart(3, '0')}`;
            const body = JSON.stringify(preset);
            responseEstimates.settingsGetPresetStringUtf16Units = JSON.stringify(body).length + JSON.stringify(locator).length;
            await save(`OpenAI Settings/${locator}.json`, body);
        } else if (item.kind === 'quickReply') {
            const name = `Sprint Rich Replies ${String(item.index).padStart(3, '0')}`;
            const qrList = textParts(item, 20).map((message, index) => { texts.push(message); return { id: index + 1, label: `Synthetic reply ${index}`, message, showLabel: true, title: '', contextList: [], preventAutoExecute: true, isHidden: false, executeOnStartup: false, executeOnUser: false, executeOnAi: false, executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false, executeBeforeGeneration: false, automationId: '' }; });
            locator = name;
            const body = JSON.stringify({ version: 2, name, disableSend: true, placeBeforeInput: false, injectInput: false, color: 'rgba(0,0,0,0)', onlyBorderColor: false, qrList });
            responseEstimates.settingsGetQuickReplyObjectUtf16Units = body.length;
            await save(`QuickReplies/${name}.json`, body);
        } else if (item.kind === 'extension') {
            const name = `sprint-fixture-${String(item.index).padStart(2, '0')}`, directory = `extensions/${name}`;
            locator = name;
            await save(`${directory}/manifest.json`, JSON.stringify({ display_name: `Synthetic content-rich fixture ${item.index}`, loading_order: 100, requires: [], optional: [], js: 'index.js', author: 'TavernSprint benchmark', version: '1.0.0', auto_update: false }));
            const parts = textParts(item, 64), imports = [], names = [];
            for (let dependency = 0; dependency < 4; dependency++) {
                const records = parts.slice(dependency * 16, dependency * 16 + 16).map((instructions, index) => { texts.push(instructions); return { key: `${item.index}-${dependency}-${index}`, label: `Procedure ${item.index}/${dependency}/${index}`, instructions }; });
                const variable = `records${dependency}`; names.push(variable);
                imports.push(`import { records as ${variable} } from './dependency-${dependency}.js';`);
                await save(`${directory}/dependency-${dependency}.js`, `export const records = ${JSON.stringify(records)};\nexport function lookup(key) { return records.find(record => record.key === key); }\n`);
            }
            await save(`${directory}/index.js`, imports.join('\n') + `\nconst catalog = [${names.join(',')}].flat();\n(globalThis.__sprintSyntheticExtensions ??= []).push({name:${JSON.stringify(name)},records:catalog.length,contentBytes:catalog.reduce((sum,record)=>sum+new TextEncoder().encode(record.instructions).length,0),sample:catalog[${item.index % 64}].key});\n`);
        }
        const actualContentBytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
        const row = { ...item, locator, responseEstimates, actualContentBytes, actualFileBytes: files.reduce((sum, file) => sum + file.bytes, 0), files };
        rows.push(row);
        await fs.appendFile(path.join(destination, 'content-rich-inventory.jsonl'), JSON.stringify(row) + '\n');
        const sampleKey = `${item.kind}/${item.bucket}`;
        if (!sampled.has(sampleKey) && item.group !== 'long') {
            sampled.add(sampleKey);
            const body = Buffer.from(texts.join('\n'));
            const [gz, br] = await Promise.all([compressGzip(body, { level: 6 }), compressBrotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })]);
            compressionSamples.push({ kind: item.kind, index: item.index, bucket: item.bucket, entropyStyle: item.entropyStyle, scope: 'generated semantic text joined with newline; not PNG or JSON overhead', inputBytes: body.length, gzip6Bytes: gz.length, brotli4Bytes: br.length });
        }
        if (rows.length % 100 === 0 || rows.length === plan.length) onProgress({ entities: rows.length, total: plan.length, generatedContentBytes: rows.reduce((sum, row) => sum + row.actualContentBytes, 0) });
    }
    const avatar = await fs.readFile(path.join(content, 'user-default.png'));
    for (let i = 0; i < 80; i++) {
        const name = `sprint-persona-${String(i).padStart(3, '0')}.png`;
        await fs.writeFile(path.join(root, 'User Avatars', name), avatar);
        settings.power_user.personas[name] = `Sprint Persona ${i}`;
        settings.power_user.persona_descriptions[name] = { description: `Synthetic persona ${i}.`, position: 0, depth: 2, role: 0, lorebook: '' };
    }
    settings.power_user.default_persona = 'sprint-persona-000.png'; settings.user_avatar = 'sprint-persona-000.png';
    settings.extension_settings.autoConnect = false; settings.firstRun = false;
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(settings, null, 2));
    const inventory = { profile: 'content-rich', seed: SEED, unit: 'per entity generated semantic UTF-8 bytes; character description counted once despite PNG v2/v3 duplication', ranges: { small: [500 * KiB, 768 * KiB - 1], medium: [768 * KiB, 2 * MiB - 1], large: [2 * MiB, 8 * MiB] }, boundaryBytes: [50 * KiB, 256 * KiB, 499 * KiB], targetContentBytes: rows.reduce((sum, row) => sum + row.targetContentBytes, 0), actualContentBytes: rows.reduce((sum, row) => sum + row.actualContentBytes, 0), actualFileBytes: rows.reduce((sum, row) => sum + row.actualFileBytes, 0), modelPresetType: 'OpenAI Settings / main system prompt', personas: 80, externalLlm: false, entries: rows, compressionSamples };
    inventory.nativeResponseEstimates = {
        unit: 'UTF-16 code units, accumulated per item without allocating a combined response string',
        hostV8MaxStringLength: bufferConstants.MAX_STRING_LENGTH,
        charactersAllGeneratedItemsLowerBound: rows.reduce((sum, row) => sum + (row.responseEstimates.charactersAllItemUtf16UnitsLowerBound || 0), 0),
        settingsGetGeneratedItemsLowerBound: rows.reduce((sum, row) => sum + (row.responseEstimates.settingsGetPresetStringUtf16Units || 0) + (row.responseEstimates.settingsGetQuickReplyObjectUtf16Units || 0), 0),
        note: 'Excludes array delimiters, baseline settings/default presets and most live character statistics; these are conservative lower bounds, not live endpoint measurements.',
    };
    await fs.writeFile(path.join(destination, 'tavern-sprint-synthetic-fixture.json'), JSON.stringify(inventory, null, 2));
    return { dataRoot: destination, profile: inventory.profile, entities: rows.length, targetContentBytes: inventory.targetContentBytes, actualContentBytes: inventory.actualContentBytes, actualFileBytes: inventory.actualFileBytes, compressionSamples: compressionSamples.length };
}
