import { createExperimentalSourcePatch } from './experimental-source-patch.js';

const marker = 'TavernSprint startup read ahead';
const helper = '/api/plugins/tavern-sprint/assets/frontend/startup-read-ahead.js';
const begin = '    const initLoaderOverlay = loader.createOverlay();';
const version = "        const response = await fetch('/version');";
const secret = `        const response = await fetch('/api/secrets/read', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
        });`;
const locale = "    langs = await fetch('/locales/lang.json').then(response => response.json());";
const patches = [
    { file: 'public/script.js', records: [
        { original: begin, replacement: `    // ${marker}: responses only, after CSRF
    const tavernSprintReadPlan = globalThis.__tavernSprintPlan;
    if (tavernSprintReadPlan) {
        const plan = await tavernSprintReadPlan.catch(() => null);
        if (plan?.providers?.startupReadAhead === 'tavern' && plan?.capabilities?.startupReadAhead?.supported === true) {
            const helper = await import('${helper}');
            globalThis.__tavernSprintStartupReads = await helper.prepareStartupReadAhead(getRequestHeaders);
        }
    }
${begin}` },
        { original: version, replacement: version.replace("fetch('/version')", "(globalThis.__tavernSprintStartupReads?.take('/version') ?? fetch('/version'))") + ` // ${marker}` },
    ] },
    { file: 'public/scripts/secrets.js', records: [
        { original: secret, replacement: secret.replace("await fetch('/api/secrets/read', {", "await (globalThis.__tavernSprintStartupReads?.take('/api/secrets/read') ?? fetch('/api/secrets/read', {").replace('        });', `        })); // ${marker}`) },
    ] },
    { file: 'public/scripts/i18n.js', records: [
        { original: locale, replacement: locale.replace("fetch('/locales/lang.json')", "(globalThis.__tavernSprintStartupReads?.take('/locales/lang.json') ?? fetch('/locales/lang.json'))") + ` // ${marker}` },
    ] },
];
const adapter = createExperimentalSourcePatch({ marker, record: '.tavern-sprint-startup-read-ahead-patch.json', label: '启动读取预取', patches });
export const STARTUP_READ_AHEAD_PATCH_FILES = patches.map(patch => patch.file);
export const installStartupReadAheadPatch = adapter.install;
export const startupReadAheadPatchStatus = adapter.status;
export const removeStartupReadAheadPatch = adapter.remove;
