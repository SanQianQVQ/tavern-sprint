import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const RECORD = '.tavern-sprint-macro-text-patch.json';
const MARKER = 'TavernSprint macro text';
const legacyPatches = [
    {
        file: 'public/scripts/macros/engine/MacroLexer.js',
        original: String.raw`    Plaintext: createToken({ name: 'Plaintext', pattern: /(?:[^{]|\{(?!\{))+/u, line_breaks: true }),`,
        replacement: `    // ${MARKER} plaintext begin
    Plaintext: createToken({
        name: 'Plaintext',
        pattern: (text, offset) => {
            const nextMacro = text.indexOf('{{', offset);
            const end = nextMacro === -1 ? text.length : nextMacro;
            return end === offset ? null : [text.slice(offset, end)];
        },
        line_breaks: true,
    }),
    // ${MARKER} plaintext end`,
    },
    {
        file: 'public/scripts/macros/engine/MacroEngine.js',
        original: String.raw`        this.addPostProcessor(
            text => text.replace(/(?:\r?\n)*{{trim}}(?:\r?\n)*/gi, ''),
            { priority: 20, source: 'core:legacy-trim' },
        );`,
        replacement: `        // ${MARKER} legacy trim begin
        this.addPostProcessor(
            text => {
                const marker = /{{trim}}/gi;
                const parts = [];
                let consumed = 0;
                let match;
                while ((match = marker.exec(text)) !== null) {
                    let start = match.index;
                    while (start > consumed && text.charCodeAt(start - 1) === 10) {
                        start--;
                        if (start > consumed && text.charCodeAt(start - 1) === 13) start--;
                    }
                    let end = marker.lastIndex;
                    while (end < text.length) {
                        if (text.charCodeAt(end) === 10) end++;
                        else if (text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10) end += 2;
                        else break;
                    }
                    parts.push(text.slice(consumed, start));
                    consumed = end;
                    marker.lastIndex = end;
                }
                if (!parts.length) return text;
                parts.push(text.slice(consumed));
                return parts.join('');
            },
            { priority: 20, source: 'core:legacy-trim' },
        );
        // ${MARKER} legacy trim end`,
    },
];
const patches = legacyPatches.map(patch => ({
    ...patch,
    legacyReplacement:patch.replacement,
    replacement:patch.file.endsWith('MacroLexer.js')
        ? patch.replacement.replace('            const nextMacro', String.raw`            if (globalThis.__tavernSprintConsentAccepted !== true) {
                const native = /(?:[^{]|\{(?!\{))+/uy;
                native.lastIndex = offset;
                return native.exec(text);
            }
            const nextMacro`)
        : patch.replacement.replace('                const marker', String.raw`                if (globalThis.__tavernSprintConsentAccepted !== true) return text.replace(/(?:\r?\n)*{{trim}}(?:\r?\n)*/gi, '');
                const marker`),
}));
export const MACRO_TEXT_PATCH_FILES = patches.map(patch => patch.file);

function strip(source, patch) {
    if (!source.includes(MARKER)) return source;
    const installed = [patch.replacement, patch.legacyReplacement].find(value => source.split(value).length === 2);
    if (!installed) throw new Error('Macro text patch was modified; inspect it before removing');
    const normalized = source.replace(installed, patch.original);
    if (normalized.includes(MARKER)) throw new Error('Macro text patch was modified; inspect it before removing');
    return normalized;
}
async function readConsumer(root, patch) {
    const file = path.join(root, patch.file), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error(`${patch.file} 不是普通文件`);
    const source = await fs.readFile(file, 'utf8');
    return { patch, file, stat, source, normalized: strip(source, patch) };
}
function compatible(consumer) {
    return consumer.normalized.split(consumer.patch.original).length === 2;
}

export async function macroTextPatchStatus(root) {
    try {
        const consumers = await Promise.all(patches.map(patch => readConsumer(root, patch)));
        const supported = consumers.every(consumer => consumer.source.includes(consumer.patch.replacement) && compatible(consumer));
        return { supported, reason: supported ? '' : '大文本宏修复尚未完整安装，或宏源码结构不兼容' };
    } catch (error) { return { supported: false, reason: `无法检查大文本宏修复 (${error.code || error.message})` }; }
}

export async function installMacroTextPatch(root) {
    try {
        // Validate both sources before touching either: one optimized stage is not full support.
        const consumers = await Promise.all(patches.map(patch => readConsumer(root, patch)));
        if (!consumers.every(compatible)) return { supported: false, reason: '大文本宏源码结构不兼容，未安装修复' };
        if (consumers.every(consumer => consumer.source.includes(consumer.patch.replacement))) return { supported: true, reason: '' };
        const record = { version: 2, files: patches, status: 'prepared' };
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        for (const { patch, file, stat, source, normalized } of consumers) {
            if (!source.includes(patch.replacement)) await atomicWrite(file, normalized.replace(patch.original, patch.replacement), stat.mode);
        }
        record.status = 'installed';
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: `无法安装大文本宏修复 (${error.code || error.message})` }; }
}

/** Retire pre-consent adapters without installing any replacement optimization. */
export async function retireLegacyMacroTextPatch(root) {
    const consumers = await Promise.all(patches.map(async patch => {
        try { return await readConsumer(root, patch); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    }));
    const existing = consumers.filter(Boolean);
    const legacy = existing.filter(consumer => consumer.source.includes(consumer.patch.legacyReplacement));
    for (const {file, stat, normalized} of legacy) await atomicWrite(file, normalized, stat.mode);
    if (legacy.length && existing.every(consumer => legacy.includes(consumer) || consumer.source === consumer.normalized)) {
        await fs.rm(path.join(root, RECORD), {force:true});
    }
}

export async function removeMacroTextPatch(root) {
    // Inspect every existing fragment before restoring any file; never overwrite third-party edits.
    const consumers = await Promise.all(patches.map(async patch => {
        try { return await readConsumer(root, patch); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    }));
    for (const consumer of consumers.filter(Boolean)) {
        const { file, stat, source, normalized } = consumer;
        if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
