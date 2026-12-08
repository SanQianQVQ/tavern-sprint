import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, incompatibleCapability, patchFailure } from './patch.js';
import { verifiedSourceFiles } from './graph.js';

const RECORD = '.tavern-sprint-startup-parallel-patch.json';
const MARKER = 'TavernSprint startup parallel';
const HELPER = '/api/plugins/tavern-sprint/assets/frontend/startup-parallel.js';
const cache = 'const TEMPLATE_CACHE = new Map();';
const render = `export async function renderTemplateAsync(templateId, templateData = {}, sanitize = true, localize = true, fullPath = false) {
    async function fetchTemplateAsync(pathToTemplate) {
        let template = TEMPLATE_CACHE.get(pathToTemplate);
        if (!template) {
            const templateContent = await getUrlAsync(pathToTemplate);
            template = Handlebars.compile(templateContent);
            TEMPLATE_CACHE.set(pathToTemplate, template);
        }
        return template;
    }`;
function consumerImport(original) {
    return { original, replacement: original.replace('renderTemplateAsync }', 'renderTemplateAsync, prepareStartupTemplates }') + ` // ${MARKER}` };
}
function begin(original, ids) {
    return { original, replacement: `${original}\n    // ${MARKER} source reads only\n    const tavernSprintSources = await prepareStartupTemplates(${JSON.stringify(ids)});\n    try {` };
}
function end(original) {
    return { original, replacement: original.replace('\n}', `\n    } finally { tavernSprintSources?.dispose(); } // ${MARKER}\n}`) };
}
const patches = [
    { file: 'public/scripts/templates.js', records: [
        { original: cache, replacement: `${cache}
// ${MARKER} source adapter begin
let tavernSprintTemplates;
export async function prepareStartupTemplates(ids) {
    // Early preload is optional. Without its plan, keep the native zero-extra-request path.
    const pendingPlan = globalThis.__tavernSprintPlan;
    if (!pendingPlan) return null;
    let plan;
    try { plan = await pendingPlan; } catch { return null; }
    if (plan?.providers?.startupParallel !== 'tavern' || plan?.capabilities?.startupParallel?.supported !== true) return null;
    try { tavernSprintTemplates ??= await import('${HELPER}'); }
    catch (error) {
        console.warn('[TavernSprint] Startup template helper unavailable; using native template loading', error);
        return null;
    }
    return tavernSprintTemplates.prepareStartupTemplates(ids.filter(id => !TEMPLATE_CACHE.has(\`/scripts/templates/\${id}.html\`)), { planPromise: plan });
}
// ${MARKER} source adapter end` },
        { original: render, replacement: render.replace('await getUrlAsync(pathToTemplate)', `await (tavernSprintTemplates?.takeStartupTemplateSource(pathToTemplate) ?? getUrlAsync(pathToTemplate)) /* ${MARKER} */`) },
    ] },
    { file: 'public/scripts/system-messages.js', records: [
        consumerImport("import { renderTemplateAsync } from './templates.js';"),
        begin('export async function initSystemMessages() {', ['help', 'hotkeys', 'formatting', 'welcome', 'welcomePrompt', 'assistantNote']),
        end('    SAFETY_CHAT.splice(0, SAFETY_CHAT.length, safetyMessage);\n}'),
    ], ids: ['help', 'hotkeys', 'formatting', 'welcome', 'welcomePrompt', 'assistantNote'], from: 'export async function initSystemMessages() {', to: '    SAFETY_CHAT.splice(0, SAFETY_CHAT.length, safetyMessage);\n}' },
    { file: 'public/scripts/extensions.js', records: [
        consumerImport("import { renderTemplate, renderTemplateAsync } from './templates.js';"),
        begin('async function addExtensionsButtonAndMenu() {', ['wandButton', 'wandMenu']),
        end('    });\n}\n\nfunction notifyUpdatesInputHandler() {'),
    ], ids: ['wandButton', 'wandMenu'], from: 'async function addExtensionsButtonAndMenu() {', to: '\nfunction notifyUpdatesInputHandler() {' },
];
export const STARTUP_PARALLEL_PATCH_FILES = patches.map(patch => patch.file);

async function readConsumer(root, patch) {
    const file = path.join(root, patch.file), stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error(`${patch.file} 不是普通文件`);
    const source = await fs.readFile(file, 'utf8');
    let normalized = source;
    if (source.includes(MARKER)) {
        for (const record of patch.records) {
            if (normalized.split(record.replacement).length !== 2) throw new Error('Startup parallel patch was modified; inspect it before removing');
            normalized = normalized.replace(record.replacement, record.original);
        }
        if (normalized.includes(MARKER)) throw new Error('Startup parallel patch was modified; inspect it before removing');
    }
    return { patch, file, stat, source, normalized };
}
function compatible({ patch, normalized }) {
    if (!patch.records.every(record => normalized.split(record.original).length === 2)) return false;
    if (!patch.ids) return true;
    const section = normalized.slice(normalized.indexOf(patch.from), normalized.indexOf(patch.to) + patch.to.length);
    const ids = [...section.matchAll(/await renderTemplateAsync\('([^']+)'/g)].map(match => match[1]);
    return JSON.stringify(ids) === JSON.stringify(patch.ids);
}
export async function startupParallelPatchStatus(root) {
    try {
        const consumers = await Promise.all(patches.map(patch => readConsumer(root, patch)));
        const nativeCompatible=consumers.every(compatible);
        if (!nativeCompatible && consumers.every(({normalized})=>normalized.trim())
            && await verifiedSourceFiles(root,...STARTUP_PARALLEL_PATCH_FILES)) return incompatibleCapability('启动模板源码结构不兼容，未安装并行预取');
        const supported = nativeCompatible && consumers.every(consumer => consumer.source !== consumer.normalized);
        return { supported, reason: supported ? '' : '启动模板预取适配尚未完整安装，或源码结构不兼容' };
    } catch (error) { return { supported: false, reason: `无法检查启动模板预取 (${error.code || error.message})` }; }
}
export async function installStartupParallelPatch(root) {
    try {
        const consumers = await Promise.all(patches.map(patch => readConsumer(root, patch)));
        if (!consumers.every(compatible)) return { supported: false, reason: '启动模板源码结构不兼容，未安装并行预取' };
        if (consumers.every(consumer => consumer.source !== consumer.normalized)) return { supported: true, reason: '' };
        const record = { version: 1, files: patches, status: 'prepared' };
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        for (const { patch, file, stat, source, normalized } of consumers) {
            if (source !== normalized) continue;
            let updated = normalized;
            for (const change of patch.records) updated = updated.replace(change.original, change.replacement);
            await atomicWrite(file, updated, stat.mode);
        }
        record.status = 'installed';
        await atomicWrite(path.join(root, RECORD), JSON.stringify(record, null, 2));
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: `无法安装启动模板预取 (${error.code || error.message})` }; }
}
export async function removeStartupParallelPatch(root) {
    const consumers = await Promise.all(patches.map(async patch => {
        try { return await readConsumer(root, patch); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    }));
    for (const { file, stat, source, normalized } of consumers.filter(Boolean)) {
        if (source !== normalized) await atomicWrite(file, normalized, stat.mode);
    }
    await fs.rm(path.join(root, RECORD), { force: true });
}
