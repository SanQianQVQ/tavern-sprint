import fs from 'node:fs';
import { createExperimentalSourcePatch } from './experimental-source-patch.js';

// Coherent SillyTavern 1.19.1 consumers: all edits are exact, reversible and checked together.
const native = JSON.parse(fs.readFileSync(new URL('./active-api-status-native.json', import.meta.url), 'utf8'));
const marker = 'TavernSprint active API status';
const check = 'if (tavernSprintCheck && !tavernSprintCheck.current()) return;';
const helper = '/api/plugins/tavern-sprint/assets/frontend/active-api-status.js';
const loader = `// ${marker}
async function tavernSprintBeginStatus(expectedApi, read) {
    const planPromise = globalThis.__tavernSprintPlan;
    if (!planPromise) return null;
    const snapshot = read();
    const signal = abortStatusCheck.signal;
    const state = globalThis[Symbol.for('TavernSprint.activeApiStatus')] ??= {};
    const owner = {};
    if (snapshot[0] === expectedApi) {
        state.owner = owner;
        if (state.loading) state.loading.owner = owner;
    }
    const plan = await planPromise.catch(() => null);
    if (plan?.providers?.activeApiStatus !== 'tavern' || plan?.capabilities?.activeApiStatus?.supported !== true) return null;
    if (snapshot[0] !== expectedApi || signal.aborted || state.owner !== owner) {
        state.loading?.release(owner);
        return false;
    }
    try {
        const helper = await import('${helper}');
        const token = helper.beginStatusCheck({ read, snapshot, signal, state, owner });
        if (token === false) state.loading?.release(owner);
        return token;
    } catch (error) {
        state.loading?.release(owner);
        throw error;
    }
}

`;
const contexts = {
    'openai.js': ["openai", "tavernSprintChatStatusContext()"],
    'textgen-settings.js': ["textgenerationwebui", "[main_api, textgenerationwebui_settings.type, getTextGenServer(), textgenerationwebui_settings.bypass_status_check]"],
    'kai-settings.js': ["kobold", "[main_api, kai_settings.api_server]"],
    'nai-settings.js': ["novel", "[main_api]"],
    'horde.js': ["koboldhorde", "[main_api]"],
};
const chatContext = `function tavernSprintChatStatusContext() {
    const source = oai_settings.chat_completion_source;
    const proxySources = [chat_completion_sources.CLAUDE, chat_completion_sources.OPENAI, chat_completion_sources.MISTRALAI, chat_completion_sources.MAKERSUITE, chat_completion_sources.VERTEXAI, chat_completion_sources.DEEPSEEK, chat_completion_sources.XAI, chat_completion_sources.ZAI, chat_completion_sources.MOONSHOT];
    const fields = {
        [chat_completion_sources.CUSTOM]: ['custom_url', 'custom_include_headers'],
        [chat_completion_sources.AZURE_OPENAI]: ['azure_base_url', 'azure_deployment_name', 'azure_api_version'],
        [chat_completion_sources.SILICONFLOW]: ['siliconflow_endpoint'],
        [chat_completion_sources.MINIMAX]: ['minimax_endpoint'],
        [chat_completion_sources.WORKERS_AI]: ['workers_ai_account_id'],
        [chat_completion_sources.POLLINATIONS]: ['pollinations_endpoint'],
        [chat_completion_sources.VERTEXAI]: ['vertexai_auth_mode'],
        [chat_completion_sources.OPENAI]: ['bypass_status_check'],
    };
    return [main_api, source,
        ...(proxySources.includes(source) ? [oai_settings.reverse_proxy, oai_settings.proxy_password] : []),
        ...(fields[source] ?? []).map(key => oai_settings[key]),
    ];
}

`;

function fenceAwaits(source) {
    return source
        .replace(/signal: abortStatusCheck.signal/g, 'signal: tavernSprintCheck?.signal ?? abortStatusCheck.signal')
        .replace(/(await fetch\([\s\S]*?\n\s*\}\);)/g, `$1\n        ${check}`)
        .replace(/(await (?:response|result)\.json\(\);)/g, `$1\n        ${check}`)
        .replace(/(await (?:writeSecret|deriveTemplatesFromChatTemplate|loadNovelSubscriptionData|checkHordeStatus)\([^\n]*\);)/g, `$1\n        ${check}`)
        .replace(/(} catch(?: \([^)]*\))? {)/g, `$1\n        ${check}`);
}
function wrap(original, name) {
    const [expected, context] = contexts[name];
    let source = fenceAwaits(original)
        .replaceAll('startStatusLoading();', 'startStatusLoading();\n        tavernSprintCheck?.claimLoading(stopStatusLoading);')
        .replaceAll('return resultCheckStatus();', 'tavernSprintCheck?.completeLoading();\n        return resultCheckStatus();');
    if (name === 'openai.js' && original.startsWith('async function getStatusOpen')) {
        source = source.replace('await validateReverseProxy();', `await validateReverseProxy(tavernSprintCheck);\n        ${check}`);
        source = source.replace('    if (oai_settings.reverse_proxy && validateProxySources', `    if (tavernSprintCheck && !validateProxySources.includes(oai_settings.chat_completion_source)) {\n        delete data.reverse_proxy;\n        delete data.proxy_password;\n    }\n    if (oai_settings.reverse_proxy && validateProxySources`);
    }
    if (name === 'textgen-settings.js') source = source.replace("await fetch('/api/backends/text-completions/props', {", "await fetch('/api/backends/text-completions/props', {\n                ...(tavernSprintCheck ? { signal: tavernSprintCheck.signal } : {}),");
    if (name === 'nai-settings.js') source = source.replace('await loadNovelSubscriptionData()', 'await loadNovelSubscriptionData(tavernSprintCheck)');
    if (name === 'horde.js') source = source.replace('await checkHordeStatus()', 'await checkHordeStatus(tavernSprintCheck)');
    // The Kobold handler was synchronous; its native body remains synchronous after the gate.
    source = source.replace(".on('click', function (e)", ".on('click', async function (e)");
    const start = source.indexOf('{') + 1, end = source.lastIndexOf('}');
    return source.slice(0, start) + `\n    // ${marker}\n    const tavernSprintCheck = globalThis.__tavernSprintPlan ? await tavernSprintBeginStatus('${expected}', () => ${context}) : null;\n    if (tavernSprintCheck === false) return;\n    try {` + source.slice(start, end) + `\n    } catch (error) {\n        ${check}\n        throw error;\n    } finally { tavernSprintCheck?.finish(); }\n` + source.slice(end);
}
function textgenTypeChange(original) {
    // Editing an inactive backend is configuration work, not a connection switch.
    // This handler must stay synchronous even while the early plan is pending.
    return original.replace('        showSamplerControls(type);', `        showSamplerControls(type);
        // ${marker}: inactive text-generation settings do not reset the active connection.
        if (main_api !== 'textgenerationwebui' && globalThis.__tavernSprintActiveApiStatus === true) {
            BIAS_CACHE.delete(BIAS_KEY);
            saveSettingsDebounced();
            return;
        }`);
}

function proxy(original) {
    let source = original.replace('validateReverseProxy()', 'validateReverseProxy(tavernSprintCheck = null)');
    source = source.replace("const confirmation = skipConfirm || await Popup.show.confirm(t`Connecting To Proxy`, await renderTemplateAsync('proxyConnectionWarning', { proxyURL: DOMPurify.sanitize(oai_settings.reverse_proxy) }));", `let confirmation = skipConfirm;\n    if (!skipConfirm) {\n        const template = await renderTemplateAsync('proxyConnectionWarning', { proxyURL: DOMPurify.sanitize(oai_settings.reverse_proxy) });\n        ${check}\n        confirmation = await Popup.show.confirm(t\`Connecting To Proxy\`, template);\n        ${check}\n    }`);
    source = source.replaceAll('        resultCheckStatus();', '        tavernSprintCheck?.completeLoading();\n        resultCheckStatus();');
    return source.replace('{\n', `{\n    // ${marker}: generation callers keep the original proxy confirmation.\n`);
}
function shared(original) {
    let source = original.replace('Status()', 'Status(tavernSprintCheck = null)').replace('SubscriptionData()', 'SubscriptionData(tavernSprintCheck = null)');
    source = fenceAwaits(source);
    if (source.includes("fetch('/api/horde/status'")) source = source.replace("fetch('/api/horde/status', {", "fetch('/api/horde/status', {\n            ...(tavernSprintCheck ? { signal: tavernSprintCheck.signal } : {}),");
    return source.replace('{\n', `{\n    // ${marker}: optional context only for the LLM status consumer.\n`);
}
const patches = Object.entries(native).map(([file, originals]) => {
    const name = file.split('/').at(-1);
    const records = originals.map(original => ({ original, replacement: original.includes("$('#textgen_type').on('change'") ? textgenTypeChange(original)
        : original.startsWith('async function validateReverseProxy') ? proxy(original)
        : /export async function (loadNovelSubscriptionData|checkHordeStatus)/.test(original) ? shared(original) : wrap(original, name) }));
    if (name === 'textgen-settings.js') {
        // The preset adapter owns this line and may surround it with an async barrier.
        // Keep that complete owned region outside our records so either adapter can
        // install/remove first; fence our continuation after the region in both cases.
        const anchor = '        const autoSelected = autoSelectInstructPreset(online_status);';
        const first = records.shift();
        const original = first.original.split(anchor), replacement = first.replacement.split(anchor);
        if (original.length !== 2 || replacement.length !== 2) throw new Error('Text status preset boundary changed');
        records.unshift(
            { original: original[0], replacement: replacement[0] },
            { original: original[1], replacement: `\n        ${check}` + replacement[1] },
        );
    }
    records[0].replacement = loader + (name === 'openai.js' ? chatContext : '') + records[0].replacement;
    if (name !== 'horde.js') records.push({ original: '    resultCheckStatus,', replacement: `    resultCheckStatus,\n    stopStatusLoading, // ${marker}` });
    if (name === 'nai-settings.js') records.push({ original: 'import {\n    abortStatusCheck,', replacement: `import {\n    main_api, // ${marker}\n    abortStatusCheck,` });
    if (name === 'horde.js') records.push({ original: 'import {\n    amount_gen,', replacement: `import {\n    abortStatusCheck, // ${marker}\n    amount_gen,` });
    return { file, records };
});
const adapter = createExperimentalSourcePatch({ marker, record: '.tavern-sprint-active-api-status-patch.json', label: '仅检查当前 API', patches });
export const ACTIVE_API_STATUS_PATCH_FILES = patches.map(patch => patch.file);
export const installActiveApiStatusPatch = adapter.install;
export const activeApiStatusPatchStatus = adapter.status;
export const removeActiveApiStatusPatch = adapter.remove;
