import { createExperimentalSourcePatch } from './experimental-source-patch.js';
const marker = 'TavernSprint helper resource';
const publicOriginal = 'app.use(userCssMiddleware);';
const publicReplacement = `// ${marker}: native public file resolution remains ahead of user extensions.
const tavernSprintHelperResourceHook = { version: 1, root: serverDirectory };
globalThis.__tavernSprintHelperResourceHook = tavernSprintHelperResourceHook;
app.use((req, res, next) => {
    const service = globalThis.__tavernSprintHelperResource;
    if (service) return service.public(req, res, next);
    next();
});
${publicOriginal}`;
const privateRecords = [['localPath','directory','existsLocal'],['globalPath','PUBLIC_DIRECTORIES.globalExtensions','existsGlobal']].map(([file,directory,exists]) => {
    const original = `            if (${exists}) {
                return res.sendFile(filePath, { root: ${directory} });
            }`;
    const replacement = `            if (${exists}) {
                // ${marker}: the extension guard and native file selection have already run.
                if (await globalThis.__tavernSprintHelperResource?.send(req, res, ${file})) return;
                return res.sendFile(filePath, { root: ${directory} });
            }`;
    return { original, replacement };
});
const privateMarkerOriginal = "function createExtensionsRouteHandler(directoryFn) {";
const privateMarkerReplacement = `// ${marker}: detect the handler actually loaded by this process.
globalThis.__tavernSprintHelperPrivateHook = { version: 1 };
${privateMarkerOriginal}`;
const patches = [
    { file:'src/server-main.js', records:[{original:publicOriginal,replacement:publicReplacement}] },
    { file:'src/users.js', records:[{original:privateMarkerOriginal,replacement:privateMarkerReplacement},...privateRecords] },
];
const adapter = createExperimentalSourcePatch({ marker,record:'.tavern-sprint-helper-resource-patch.json',label:'酒馆助手事件资源',patches });
export const HELPER_RESOURCE_PATCH_FILES = patches.map(patch=>patch.file);
export const installHelperResourcePatch = adapter.install;
export const helperResourcePatchStatus = adapter.status;
export const removeHelperResourcePatch = adapter.remove;
export function normalizeHelperResourcePatch(source) {
    if (!source.includes(marker)) return source;
    for (const patch of patches) for (const change of patch.records) {
        if (!source.includes(change.replacement)) continue;
        if (source.split(change.replacement).length !== 2) throw Error('Helper resource hook was modified');
        source = source.replace(change.replacement,change.original);
    }
    if (source.includes(marker)) throw Error('Helper resource hook was modified');
    return source;
}
