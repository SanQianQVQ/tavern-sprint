import { normalizeChatRenderPatch } from './chat-render-patch.js';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

const MARKER = 'TavernSprint preset catalog';
const RECORD = '.tavern-sprint-preset-catalog-patch.json';
const records = JSON.parse(readFileSync(new URL('./preset-catalog-records.json', import.meta.url), 'utf8'));
export const PRESET_CATALOG_PATCH_FILES = Object.freeze([...new Set(records.map(item => item.file))]);
const files = PRESET_CATALOG_PATCH_FILES;
// Exact reversals of previously installed consumers, including the invalid synchronous await.
const legacyRecords = [{
    file: 'public/scripts/custom-request.js',
    original: 'instructPreset = instructPresetManager?.getCompletionPresetByName(instructPreset);',
    replacement: '/* TavernSprint preset catalog custom-20 begin */\ninstructPreset = await instructPresetManager?.getCompletionPresetByNameAsync(instructPreset);\n/* TavernSprint preset catalog custom-20 end */',
    count: 1,
},
{
    "file": "public/scripts/custom-request.js",
    "name": "construct-prompt-async",
    "original": "    static constructPrompt(prompt, instructPreset, instructSettings) {",
    "replacement": "/* TavernSprint preset catalog construct-prompt-async begin */\n    static async constructPromptAsync(prompt, instructPreset, instructSettings) {\n        if (typeof instructPreset === 'string') {\n            const manager = getPresetManager('instruct');\n            instructPreset = await manager?.getCompletionPresetByNameAsync(instructPreset);\n        }\n        return this.constructPrompt(prompt, instructPreset, instructSettings);\n    }\n\n    static constructPrompt(prompt, instructPreset, instructSettings) {\n/* TavernSprint preset catalog construct-prompt-async end */",
    "count": 1
},
{
    "file": "public/scripts/extensions/shared.js",
    "name": "connection-construct-prompt-async",
    "original": "    static constructPrompt(prompt, profileId, instructSettings = null) {",
    "replacement": "/* TavernSprint preset catalog connection-construct-prompt-async begin */\n    static async constructPromptAsync(prompt, profileId, instructSettings = null) {\n        const context = SillyTavern.getContext();\n        const profile = this.getProfile(profileId);\n        const selectedApiMap = this.validateProfile(profile);\n        if (selectedApiMap.selected === 'textgenerationwebui') {\n            if (!selectedApiMap.type) throw new Error(`API type ${selectedApiMap.selected} does not support text completions`);\n            return context.TextCompletionService.constructPromptAsync(prompt, profile.instruct, instructSettings);\n        }\n        return this.constructPrompt(prompt, profileId, instructSettings);\n    }\n\n    static constructPrompt(prompt, profileId, instructSettings = null) {\n/* TavernSprint preset catalog connection-construct-prompt-async end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "manager-async",
    "original": "    getCompletionPresetByName(name) {",
    "replacement": "/* TavernSprint preset catalog manager-async begin */\n    async getCompletionPresetByNameAsync(name) {\n        const catalog = globalThis.__tavernSprintPresetCatalog;\n        return catalog ? catalog.byName(this, name) : this.getCompletionPresetByName(name);\n    }\n\n    getCompletionPresetByName(name) {\n/* TavernSprint preset catalog manager-async end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "manager-wait",
    "original": "        $(this.select).val(value).trigger('change');\n        if (this.apiId === 'openai') {",
    "replacement": "/* TavernSprint preset catalog manager-wait begin */\n        $(this.select).val(value).trigger('change');\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait(this.apiId);\n        if (this.apiId === 'openai') {\n/* TavernSprint preset catalog manager-wait end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "extension-async",
    "original": "    readPresetExtensionField({ name, path }) {",
    "replacement": "/* TavernSprint preset catalog extension-async begin */\n    async readPresetExtensionFieldAsync({ name, path }) {\n        if (!globalThis.__tavernSprintPresetCatalog || !name || name === this.getSelectedPresetName()) return this.readPresetExtensionField({ name, path });\n        const preset = await this.getCompletionPresetByNameAsync(name);\n        if (!preset) return null;\n        const extensions = ensurePlainObject(preset.extensions || {});\n        return path ? lodash.get(extensions, path, null) : extensions;\n    }\n\n    readPresetExtensionField({ name, path }) {\n/* TavernSprint preset catalog extension-async end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "extension-write",
    "original": "        // Also update the preset by name\n        const preset = this.getCompletionPresetByName(presetName);",
    "replacement": "/* TavernSprint preset catalog extension-write begin */\n        // Also update the preset by name\n        const preset = await this.getCompletionPresetByNameAsync(presetName);\n/* TavernSprint preset catalog extension-write end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "export-openai",
    "original": "async function onExportPresetClick() {",
    "replacement": "/* TavernSprint preset catalog export-openai begin */\nasync function onExportPresetClick() {\n    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait('openai');\n    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.hydrate(openai_settings[openai_setting_names[oai_settings.preset_settings_openai]], openai_settings);\n/* TavernSprint preset catalog export-openai end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "save-openai",
    "original": "            Object.assign(openai_settings[value], presetBody);",
    "replacement": "/* TavernSprint preset catalog save-openai begin */\n            if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.hydrate(openai_settings[value], openai_settings);\n            Object.assign(openai_settings[value], presetBody);\n            globalThis.__tavernSprintPresetCatalog?.recordSaved({ apiId: 'openai', name: data.name, preset: presetBody });\n/* TavernSprint preset catalog save-openai end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "import-openai",
    "original": "\n        Object.assign(openai_settings[value], presetBody);",
    "replacement": "/* TavernSprint preset catalog import-openai begin */\n\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.hydrate(openai_settings[value], openai_settings);\n        Object.assign(openai_settings[value], presetBody);\n        globalThis.__tavernSprintPresetCatalog?.recordSaved({ apiId: 'openai', name: data.name, preset: presetBody });\n/* TavernSprint preset catalog import-openai end */",
    "count": 1
},
{
    "file": "public/scripts/sysprompt.js",
    "name": "migrate-sysprompt",
    "original": "        const prompt = String(power_user.instruct.system_prompt);\n        delete power_user.instruct.system_prompt;\n        power_user.sysprompt.enabled = power_user.instruct.enabled;\n        power_user.sysprompt.content = prompt;\n        power_user.sysprompt.post_history = '';\n\n        const existingPromptName = system_prompts.find(x => x.content === prompt)?.name;",
    "replacement": "/* TavernSprint preset catalog migrate-sysprompt begin */\n        const prompt = String(power_user.instruct.system_prompt);\n        const existingPromptName = globalThis.__tavernSprintPresetCatalog ? await globalThis.__tavernSprintPresetCatalog.findContent(system_prompts, prompt) : system_prompts.find(x => x.content === prompt)?.name;\n        delete power_user.instruct.system_prompt;\n        power_user.sysprompt.enabled = power_user.instruct.enabled;\n        power_user.sysprompt.content = prompt;\n        power_user.sysprompt.post_history = '';\n/* TavernSprint preset catalog migrate-sysprompt end */",
    "count": 1
},
{
    "file": "public/scripts/sysprompt.js",
    "name": "migrate-instruct-prompt",
    "original": "const existingName = system_prompts.find(x => x.content === template.system_prompt)?.name;",
    "replacement": "/* TavernSprint preset catalog migrate-instruct-prompt begin */\nconst existingName = globalThis.__tavernSprintPresetCatalog ? await globalThis.__tavernSprintPresetCatalog.findContent(system_prompts, template.system_prompt) : system_prompts.find(x => x.content === template.system_prompt)?.name;\n/* TavernSprint preset catalog migrate-instruct-prompt end */",
    "count": 1
},
{
    "file": "public/scripts/reasoning.js",
    "name": "migrate-reasoning",
    "original": "        const defaultTemplate = reasoning_templates.find(p => p.name === DEFAULT_REASONING_TEMPLATE);",
    "replacement": "/* TavernSprint preset catalog migrate-reasoning begin */\n        const declaration = reasoning_templates.find(p => p.name === DEFAULT_REASONING_TEMPLATE);\n        const defaultTemplate = globalThis.__tavernSprintPresetCatalog ? await globalThis.__tavernSprintPresetCatalog.read(declaration, reasoning_templates) : declaration;\n/* TavernSprint preset catalog migrate-reasoning end */",
    "count": 1
},
{
    "file": "public/scripts/reasoning.js",
    "name": "reasoning-async",
    "original": "export function getReasoningTemplateByName(name) {",
    "replacement": "/* TavernSprint preset catalog reasoning-async begin */\nexport async function getReasoningTemplateByNameAsync(name) {\n    const value = reasoning_templates.find(p => p.name === name);\n    if (!value) throw new Error(`Unknown reasoning template name: \"${name}\"`);\n    return globalThis.__tavernSprintPresetCatalog ? globalThis.__tavernSprintPresetCatalog.read(value, reasoning_templates) : value;\n}\n\nexport function getReasoningTemplateByName(name) {\n/* TavernSprint preset catalog reasoning-async end */",
    "count": 1
},
{
    "file": "public/script.js",
    "name": "generate-barrier",
    "original": "export async function Generate(type, { automatic_trigger, force_name2, quiet_prompt, quietToLoud, skipWIAN, force_chid, signal, quietImage, quietName, jsonSchema = null, depth = 0 } = {}, dryRun = false) {",
    "replacement": "/* TavernSprint preset catalog generate-barrier begin */\nexport async function Generate(type, { automatic_trigger, force_name2, quiet_prompt, quietToLoud, skipWIAN, force_chid, signal, quietImage, quietName, jsonSchema = null, depth = 0 } = {}, dryRun = false) {\n    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.barrier();\n/* TavernSprint preset catalog generate-barrier end */",
    "count": 1
},
{
    "file": "public/scripts/slash-commands/SlashCommandClosure.js",
    "name": "slash-barrier",
    "original": "                    this.scope.pipe = await executor.command.callback(args, value ?? '');",
    "replacement": "/* TavernSprint preset catalog slash-barrier begin */\n                    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.barrier();\n                    this.scope.pipe = await executor.command.callback(args, value ?? '');\n                    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.barrier();\n/* TavernSprint preset catalog slash-barrier end */",
    "count": 1
},
{
    "file": "public/scripts/textgen-settings.js",
    "name": "model-barrier",
    "original": "        const autoSelected = autoSelectInstructPreset(online_status);",
    "replacement": "/* TavernSprint preset catalog model-barrier begin */\n        const autoSelected = autoSelectInstructPreset(online_status);\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.barrier();\n/* TavernSprint preset catalog model-barrier end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "save-lifetime",
    "original": "    async savePreset(name, settings, { skipUpdate = false } = {}) {",
    "replacement": "/* TavernSprint preset catalog save-lifetime begin */\n    async savePreset(name, settings, { skipUpdate = false } = {}) {\n        const tavernSprintCatalog = globalThis.__tavernSprintPresetCatalog;\n        tavernSprintCatalog?.assertActive();\n/* TavernSprint preset catalog save-lifetime end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "update-wait",
    "original": "    async updatePreset(option = { skipUpdate: false }) {",
    "replacement": "/* TavernSprint preset catalog update-wait begin */\n    async updatePreset(option = { skipUpdate: false }) {\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait(this.apiId);\n/* TavernSprint preset catalog update-wait end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "save-as-wait",
    "original": "    async savePresetAs() {",
    "replacement": "/* TavernSprint preset catalog save-as-wait begin */\n    async savePresetAs() {\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait(this.apiId);\n/* TavernSprint preset catalog save-as-wait end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "delete-wait",
    "original": "    async deletePreset(name) {",
    "replacement": "/* TavernSprint preset catalog delete-wait begin */\n    async deletePreset(name) {\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait(this.apiId);\n/* TavernSprint preset catalog delete-wait end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "export-current-wait",
    "original": "    $(document).on('click', '[data-preset-manager-export]', async function () {",
    "replacement": "/* TavernSprint preset catalog export-current-wait begin */\n    $(document).on('click', '[data-preset-manager-export]', async function () {\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.barrier();\n/* TavernSprint preset catalog export-current-wait end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "openai-delete-confirm",
    "original": "    const nameToDelete = oai_settings.preset_settings_openai;",
    "replacement": "/* TavernSprint preset catalog openai-delete-confirm begin */\n    if (tavernSprintCatalog) await tavernSprintCatalog.wait('openai');\n    const nameToDelete = oai_settings.preset_settings_openai;\n/* TavernSprint preset catalog openai-delete-confirm end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "openai-new-wait",
    "original": "async function onNewPresetClick() {",
    "replacement": "/* TavernSprint preset catalog openai-new-wait begin */\nasync function onNewPresetClick() {\n    if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait('openai');\n/* TavernSprint preset catalog openai-new-wait end */",
    "count": 1
},
{
    "file": "public/scripts/openai.js",
    "name": "openai-update-wait",
    "original": "    $('#update_oai_preset').on('click', async function () {",
    "replacement": "/* TavernSprint preset catalog openai-update-wait begin */\n    $('#update_oai_preset').on('click', async function () {\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.wait('openai');\n/* TavernSprint preset catalog openai-update-wait end */",
    "count": 1
},
{
    "file": "public/script.js",
    "name": "effective-current-pin",
    "original": "        await loadPowerUserSettings(settings, data);",
    "replacement": "/* TavernSprint preset catalog effective-current-pin begin */\n        await loadPowerUserSettings(settings, data);\n        if (globalThis.__tavernSprintPresetCatalog) await globalThis.__tavernSprintPresetCatalog.pinCurrent(getPresetManager);\n/* TavernSprint preset catalog effective-current-pin end */",
    "count": 1
},
{
    "file": "public/scripts/preset-manager.js",
    "name": "extension-edit",
    "original": "    async writePresetExtensionField({ name, path, value }) {",
    "replacement": "/* TavernSprint preset catalog extension-edit begin */\n    async writePresetExtensionField(options) {\n        const catalog = globalThis.__tavernSprintPresetCatalog;\n        if (!catalog) return this.tavernSprintWritePresetExtensionField(options);\n        const name = options.name || this.getSelectedPresetName();\n        return catalog.edit(this, name, () => this.tavernSprintWritePresetExtensionField(options));\n    }\n\n    async tavernSprintWritePresetExtensionField({ name, path, value }) {\n/* TavernSprint preset catalog extension-edit end */",
    "count": 1
}
];

export function stripPresetCatalogConsumer(source, file) {
    source = normalizeChatRenderPatch(source, file);
    for (const item of [...records, ...legacyRecords].reverse().filter(item => item.file === file)) {
        const count = source.split(item.replacement).length - 1;
        if (count && count !== item.count) throw new Error(`Modified preset consumer patch in ${file}: ${item.name}`);
        source = source.replaceAll(item.replacement, item.original);
    }
    if (source.includes(MARKER)) throw new Error(`Modified preset consumer patch in ${file}`);
    return source;
}
async function inspect(root) {
    const result = [];
    for (const file of files) {
        const target = path.join(root, file), stat = await fs.lstat(target);
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = normalizeChatRenderPatch(await fs.readFile(target, 'utf8'), file);
        let patched = stripPresetCatalogConsumer(source, file);
        for (const item of records.filter(item => item.file === file)) {
            if (patched.split(item.original).length - 1 !== item.count) throw new Error(`${file} native preset consumer is incompatible: ${item.name}`);
            patched = patched.replaceAll(item.original, item.replacement);
        }
        result.push({ target, source, patched, stat });
    }
    return result;
}
export async function installPresetCatalogPatches(root) {
    try {
        const targets = await inspect(root);
        await atomicWrite(path.join(root, RECORD), JSON.stringify({ version: 1, records }, null, 2));
        for (const target of targets) if (target.source !== target.patched) await atomicWrite(target.target, target.patched, target.stat.mode);
        return { supported: true, reason: '' };
    } catch (error) { return { supported: false, ...patchFailure(error), reason: error.code || error.message }; }
}
export async function presetCatalogPatchStatus(root) {
    try {
        const targets = await inspect(root), supported = targets.every(target => target.source === target.patched);
        return { supported, reason: supported ? '' : '原生预设按需消费者尚未完整安装' };
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}
export async function removePresetCatalogPatches(root) {
    // Inspect every target before the first write; never partially undo a modified consumer.
    const targets = [];
    for (const file of files) {
        const target = path.join(root, file);
        let stat; try { stat = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
        const source = await fs.readFile(target, 'utf8');
        targets.push({ target, stat, source, normalized: stripPresetCatalogConsumer(source, file) });
    }
    for (const target of targets) if (target.source !== target.normalized) await atomicWrite(target.target, target.normalized, target.stat.mode);
    await fs.rm(path.join(root, RECORD), { force: true });
}
