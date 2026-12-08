import { mountDebugRoutes } from './debug-logs.js';
import { acquireUpdateLock, hasRuntimeUpdateLease } from './update-lock.js';
import { ensureUpdateDirectory } from './update-common.js';
import { prepareStartup } from './prepare-startup.js';
import { createConsentService, deploymentAccepted, deploymentPrepared, nativeConfig, pairedDeploymentReceipt } from './consent.js';
import { installChatRenderPatch, removeChatRenderPatch, chatRenderPatchStatus, normalizeChatRenderPatch, CHAT_RENDER_PATCH_FILES } from './chat-render-patch.js';
import { createHelperResourceService } from './helper-resource.js';
import { installHelperResourcePatch, helperResourcePatchStatus, HELPER_RESOURCE_PATCH_FILES } from './helper-resource-patch.js';
import { installMarkdownSpanPatch, markdownSpanPatchStatus, MARKDOWN_SPAN_PATCH_FILES } from './markdown-span-patch.js';
import { installChatDepthPatch, chatDepthPatchStatus, CHAT_DEPTH_PATCH_FILES } from './chat-depth-patch.js';
import { installActiveApiStatusPatch, activeApiStatusPatchStatus, ACTIVE_API_STATUS_PATCH_FILES } from './active-api-status-patch.js';
import { createCompressionService } from './compression.js';
import { createCdnService, mountCdnRoutes } from './cdn.js';
import { installCdnPatch, CDN_PATCH_FILES } from './cdn-patch.js';
import { installCompressionPatch, COMPRESSION_PATCH_FILES } from './compression-patch.js';
import { installUploadCompressionPatch, uploadCompressionStatus } from './upload-compression-patch.js';
import { installUploadClientPatch, uploadClientPatchStatus, UPLOAD_CLIENT_CODEC_ASSETS } from './upload-client-patch.js';
import { onboardingUpload, validateUploadPolicy } from './upload-policy.js';
import { normalizeUploadPolicy } from '../shared/upload-compression.js';
import { createStaticAssetService, staticAssetCapability } from './static-assets.js';
import { createAssetWorkerSource } from './asset-worker-source.js';
import { loadPrivateDataAdapter, privateDataScope, createPrivateDataService, mountPrivateDataRoutes } from './private-data.js';
import { installPrivateDataPatch, privateDataPatchStatus } from './private-data-patch.js';
import { STARTUP_PARALLEL_PATCH_FILES, installStartupParallelPatch, startupParallelPatchStatus } from './startup-parallel-patch.js';
import { createUpdateService, mountUpdateRoutes, mountRecoveryUpdateRoutes } from './updates.js';
import { installMacroTextPatch, retireLegacyMacroTextPatch, macroTextPatchStatus, MACRO_TEXT_PATCH_FILES } from './macro-text-patch.js';
import { settingsSavePatchStatus } from './settings-save-patch.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_CACHE_FEATURES, FEATURES, defaultProviders } from '../shared/features.js';
import { PATCH, installPatch, installQuickReplyPatch, removePatch, atomicWrite, incompatibleCapability } from './patch.js';
import { QR_PATCHED, quickReplyAdapter, readQuickReplies } from './quick-replies.js';
import { installStartupPatches, loadStartupAdapters, startupCapabilities, settingsStartupCapability, QR_STREAM_PATCHED, CHARACTER_FRESH_EXPORT } from './startup-patch.js';
import { characterFrames, quickReplyFrames, writeFrames, FRAME_CONTENT_TYPE } from './startup.js';
import { readWorldNames, installWorldNamesPatch, worldNamesPatchStatus } from './world-names.js';
import { settingsFrames } from './settings-reader.js';
import { loadCharacterSearchAdapter, createCharacterSearchCoordinator } from './character-search.js';
import { installCharacterBehaviorPatches, characterBehaviorPatchStatus } from './character-behavior-patch.js';
import { characterSummaryRevision } from './character-summary-revision.js';
import { CapabilityCache } from './capability-cache.js';
import { CharacterCatalog } from './character-catalog.js';
import { createCharacterSummaryWorker } from './character-summary-worker.js';
import { installCharacterBackgroundPatch, characterBackgroundPatchStatus, CHARACTER_BACKGROUND_FILES } from './character-background-patch.js';
import { installCharacterPngPatch, characterPngPatchStatus, characterPngCapability, createCharacterPngRegistry } from './character-png-patch.js';
import { loadEntityProjectionAdapter } from './entity-projection.js';
import { installPresetCatalogPatches, presetCatalogPatchStatus, PRESET_CATALOG_PATCH_FILES } from './preset-catalog-patch.js';
import { installQuickReplyCatalogPatch, quickReplyCatalogPatchStatus, QUICK_REPLY_PATCH_FILES } from './quick-reply-catalog-patch.js';
import { EntityCatalogRegistry, ENTITY_COLLECTIONS } from './entity-catalog.js';
import { installCharacterCatalogPatch, characterCatalogPatchStatus } from './character-catalog-patch.js';
import { installChatIndexPatch, chatIndexCapability, createChatIndexRegistry } from './chat-index-patch.js';
import { ModuleAnalysis, safeFile, verifiedSourceFiles, extensionEntries, buildGraph, buildStyleGraph } from './graph.js';
import { installStartupReadAheadPatch, startupReadAheadPatchStatus, STARTUP_READ_AHEAD_PATCH_FILES } from './startup-read-ahead-patch.js';
import { installBackgroundGalleryPatch, backgroundGalleryPatchStatus, BACKGROUND_GALLERY_PATCH_FILES } from './background-gallery-patch.js';
import { installCharacterWorkerPatch, characterWorkerPatchStatus, characterWorkerCapability, createCharacterReadRegistry, CHARACTER_WORKER_FILES } from './character-worker-patch.js';
import { createHeavyTaskScheduler } from './heavy-task-scheduler.js';
import { createOnboarding } from './onboarding.js';

export { installPatch, removePatch };
export const info = {id:'tavern-sprint', name:'TavernSprint', description:'酒馆性能优化'};
let activeService;
let activeUpdates;
let updateInitialization;
let ownedRuntimeLease;
const PLUGIN_VERSION = '0.1.31';
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetNames = ['frontend/i18n.js', ...['en','zh-CN','zh-TW','hi','es','ar','fr','bn','pt','id','ur','ru'].map(locale => `frontend/locales/${locale}.json`), 'frontend/workbench.js','frontend/cache-panel.js','frontend/cdn-panel.js','frontend/diagnostics.js','frontend/cache-manager.js','frontend/cache-policy.js','frontend/mvu-preload.js','shared/cdn.js','frontend/cache-capabilities.js','frontend/asset-cache.js','frontend/resource-provenance.js','frontend/private-data.js','frontend/private-store.js','frontend/early.js','frontend/avatar-hints.js','frontend/startup-parallel.js','frontend/runtime.js','frontend/transport.js','frontend/config.js','frontend/startup.js','frontend/character-catalog.js','frontend/character-background.js','frontend/character-search.js','frontend/entity-catalog.js','frontend/preset-catalog.js','frontend/quick-reply-catalog.js','frontend/baibai-sortable-cleanup.js','shared/features.js'];
function badRequest(message) { return Object.assign(new Error(message), {status:400}); }
assetNames.push('shared/debug-data.js', 'frontend/debug-log.js', 'frontend/debug-context.js', 'frontend/debug-export.js', 'frontend/debug-panel.js', 'frontend/vendor/fflate.js', 'frontend/index.js', 'frontend/consent-entry.js', 'frontend/consent-bootstrap.js', 'frontend/consent.js', 'frontend/consent-ui.js', 'shared/terms.js', 'frontend/chat-render-scheduler.js', 'frontend/chat-render-status.js', 'frontend/chat-progress-preference.js', 'frontend/chat-render-status.css', 'frontend/mvu-observation.js', 'frontend/active-api-status.js', 'frontend/startup-read-ahead.js', 'frontend/background-gallery.js', 'frontend/extension-init-tasks.js');
assetNames.push('frontend/onboarding.js', 'frontend/onboarding-choices.js', 'frontend/onboarding-ui.js');
assetNames.push('frontend/transfer-panel.js','frontend/companion-upload.js','shared/upload-compression.js',
    'frontend/upload-compression.js','frontend/upload-compression-worker.js', ...UPLOAD_CLIENT_CODEC_ASSETS);
function validateConfig(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !input.providers || typeof input.providers !== 'object' || Array.isArray(input.providers)) throw badRequest('providers must be an object');
    const result = defaultProviders();
    for (const [key, value] of Object.entries(input.providers)) {
        if (!Object.hasOwn(FEATURES,key)) throw badRequest('Unknown feature');
        if (!FEATURES[key].providers.includes(value)) throw badRequest('Unknown provider');
        result[key] = value;
    }
    return result;
}
function requireConfigurationScope(expected, actual) {
    if (expected !== undefined && expected !== actual) {
        throw Object.assign(new Error('Configuration account changed'),{status:409,code:'CONFIG_SCOPE_CHANGED'});
    }
}
function validateReenableProviders(input) {
    if (input === undefined) return undefined;
    if (!Array.isArray(input) || !input.every(name=>typeof name==='string' && Object.hasOwn(FEATURES,name))) {
        throw badRequest('reenableProviders must contain known feature names');
    }
    return new Set(input);
}
function resolveProviderChoices(previous, selected, capabilities, canPersist, reenableProviders) {
    let providers=selected, fallbackChanges, providerFallbacks=previous.providerFallbacks, temporaryFallback=false;
    const reasons={};
    for (const [key, capability] of Object.entries(capabilities)) {
        const recorded=typeof previous.providerFallbacks?.[key]==='string';
        const confirmed=capability.confirmedIncompatible===true && !capability.requiresRestart;
        const canReenable=canPersist && recorded && reenableProviders?.has(key) && capability.supported===true && !capability.requiresRestart;
        if (selected[key]==='tavern' && (!capability.supported || (recorded && !canReenable))) {
            if (providers===selected) providers={...selected};
            providers[key]='native';
            reasons[key]=recorded ? previous.providerFallbacks[key] : capability.reason;
            if (canPersist && (confirmed || recorded)) {
                (fallbackChanges ??= {})[key]='native';
                if (!recorded && (previous.providers[key] ?? FEATURES[key].default)==='tavern') {
                    if (providerFallbacks===previous.providerFallbacks) providerFallbacks={...providerFallbacks};
                    providerFallbacks[key]=capability.reason;
                }
            } else temporaryFallback=true;
        } else if (selected[key]==='tavern' && canReenable) {
            if (providerFallbacks===previous.providerFallbacks) providerFallbacks={...providerFallbacks};
            delete providerFallbacks[key];
        }
    }
    if (providerFallbacks!==previous.providerFallbacks && !Object.keys(providerFallbacks).length) providerFallbacks=undefined;
    const configuredProviders=fallbackChanges ? {...selected,...fallbackChanges} : selected;
    return {providers,configuredProviders,temporaryFallback,reasons,providerFallbacks,fallbackChanges};
}
async function readUserJson(user, name, fallback) {
    const file = await safeFile(user.directories.root, name);
    if (!file) {
        // A symlink outside the user root must not be treated as an absent config.
        try { await fs.lstat(path.join(user.directories.root,name)); }
        catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
        throw new Error('User data path is outside its directory');
    }
    return JSON.parse(await fs.readFile(file,'utf8'));
}
export async function createService(root, {dataRoot = globalThis.DATA_ROOT ?? path.join(root, 'data')} = {}) {
    root = path.resolve(root);
    if (!await deploymentAccepted(root)) throw Object.assign(new Error('Deployment consent required'), {code:'DEPLOYMENT_CONSENT_REQUIRED', status:403});
    const consent = createConsentService(root);
    const pairedBoot = globalThis[Symbol.for('TavernSprint.pairedBoot')];
    const providersWritable = () => !pairedBoot || pairedBoot.ready === true;
    const cacheRoot = path.resolve(dataRoot, '_cache', 'tavern-sprint');
    const caches = Object.fromEntries(['entities', 'characters', 'chat-lines'].map(name => [name, path.join(cacheRoot, name)]));
    const cacheIssues = {};
    const heavyTasks = createHeavyTaskScheduler();
    const heavyTaskUsers = new Set();
    const schedule = (task, options = {}) => options.directories?.root && heavyTaskUsers.has(path.resolve(options.directories.root))
        ? heavyTasks.run(task, options) : task();
    await Promise.all(Object.entries(caches).map(async ([name, directory]) => {
        try {
            await fs.mkdir(directory, {recursive:true, mode:0o700});
            const stat = await fs.lstat(directory);
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(new Error('Unsafe index cache'), {code:'UNSAFE_INDEX_CACHE'});
        } catch (error) {
            cacheIssues[name] = {supported:false, reason:`服务索引缓存不可用 (${error.code || error.name})；修复数据目录权限后重启酒馆`};
        }
    }));
    if ((await chatRenderPatchStatus(root)).supported) await removeChatRenderPatch(root);
    await installCompressionPatch(root);
    const compression = await createCompressionService(root,{dataRoot});
    await installUploadCompressionPatch(root);
    await installUploadClientPatch(root);
    const [uploadDecoder,uploadClient] = await Promise.all([uploadCompressionStatus(root),uploadClientPatchStatus(root)]);
    await installCdnPatch(root);
    const cdn = await createCdnService(root,{dataRoot});
    await installHelperResourcePatch(root);
    const staticRouting = await staticAssetCapability(root);
    let extensionsGuard;
    if (staticRouting.supported) {
        try { ({ extensionsEnabledFeatureGuard:extensionsGuard } = await import(pathToFileURL(path.join(root,'src/endpoints/extensions.js')).href)); }
        catch { /* This cache cannot read user-local extension files without their native guard. */ }
    }
    const userExtensionsEnabled = () => {
        if (typeof extensionsGuard !== 'function') return false;
        let enabled = false;
        extensionsGuard({}, { sendStatus() {} }, error => { if (!error) enabled = true; });
        return enabled;
    };
    const helperResources = await createHelperResourceService(root, { userExtensionsEnabled });
    const staticAssets = createStaticAssetService(root, { userExtensionsEnabled, helperResources });
    await installPrivateDataPatch(root);
    const privateAdapter = await loadPrivateDataAdapter(root);
    const installed = await installPatch(root);
    const qrInstalled = await installQuickReplyPatch(root);
    const startupInstalled = await installStartupPatches(root);
    await installStartupParallelPatch(root);
    const catalogInstalled = await installCharacterCatalogPatch(root);
    await installCharacterBehaviorPatches(root);
    await installWorldNamesPatch(root);
    await installMacroTextPatch(root);
    await installPresetCatalogPatches(root);
    await installQuickReplyCatalogPatch(root);
    await installCharacterPngPatch(root);
    await installCharacterWorkerPatch(root);
    const startupAdapters = await loadStartupAdapters(root);
    // Readers are module instances loaded at service startup. A later source edit
    // must not label their old projection with a new on-disk revision.
    const loadedProjection = await characterSummaryRevision(root).then(revision=>({revision}),error=>({error}));
    const entityProjection = await loadEntityProjectionAdapter(root);
    const chatInstalled = await installChatIndexPatch(root);
    const backgroundInstalled = await installCharacterBackgroundPatch(root);
    await installStartupReadAheadPatch(root);
    await installBackgroundGalleryPatch(root);
    await installActiveApiStatusPatch(root);
    await installChatDepthPatch(root);
    await installMarkdownSpanPatch(root);
    await installChatRenderPatch(root);
    let summaryWorker, summaryWorkerRevision, summaryWorkerReason = backgroundInstalled.reason;
    if (backgroundInstalled.supported) {
        try {
            if (loadedProjection.error) throw loadedProjection.error;
            summaryWorkerRevision = loadedProjection.revision;
            summaryWorker = await createCharacterSummaryWorker({root, schedule});
        } catch (error) {
            summaryWorkerReason = `后台解析工作线程不可用 (${error.code || error.name})`;
        }
    }
    const chatRegistry = createChatIndexRegistry({cacheRoot:caches['chat-lines']});
    const pngRegistry = createCharacterPngRegistry();
    const entityRegistry = new EntityCatalogRegistry({cacheRoot:caches.entities, qrSaveId:entityProjection.qrSaveId, projectionRevision:entityProjection.revision, schedule});
    const privateData = createPrivateDataService({worldId:privateAdapter.worldId,entityCatalog:(user,collection)=>entityRegistry.forUser(user,collection), schedule});
    const characterReads = createCharacterReadRegistry({readCharacter:async (user, id, options) => (await catalog(user)).readSerialized(id, options)});
    const catalogs = new Map();
    const searchCoordinator = createCharacterSearchCoordinator();
    let disposed = false;
    const unavailable = () => Object.assign(new Error('TavernSprint service is closed'), {status:503,code:'SERVICE_CLOSED'});
    async function catalog(user) {
        if (disposed) throw unavailable();
        const key = await fs.realpath(user.directories.root);
        if (disposed) throw unavailable();
        if (!catalogs.has(key)) {
            const pending = (async () => {
                if (loadedProjection.error) throw loadedProjection.error;
                const adapterRevision = loadedProjection.revision;
                if (disposed) throw unavailable();
                return new CharacterCatalog({directories:user.directories,cacheRoot:caches.characters,
                    readCharacter:startupAdapters.charactersModule?.tavernSprintReadCharacterFresh,
                    readSummary:summaryWorker && adapterRevision === summaryWorkerRevision ? summaryWorker.readSummary : undefined,
                    readFull:summaryWorker && adapterRevision === summaryWorkerRevision ? summaryWorker.readCharacter : undefined,
                    adapterRevision});
            })();
            catalogs.set(key,pending);
            pending.catch(() => { if (catalogs.get(key) === pending) catalogs.delete(key); });
        }
        return catalogs.get(key);
    }
    let searchAdapter={supported:false,reason:'角色搜索尚未适配'};
    const analysis = new ModuleAnalysis();
    const writes = new Map();
    async function evaluateStatus() {
        const [html, loader, pkg] = await Promise.all([
            fs.readFile(path.join(root,'public/index.html'),'utf8'),
            fs.readFile(path.join(root,'public/scripts/extensions.js'),'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }),
            fs.readFile(path.join(root,'package.json'),'utf8'),
        ]);
        const coreEntrypoint = html.includes(PATCH) && Boolean(await safeFile(path.join(root,'public'),'script.js'));
        const core = coreEntrypoint && html.includes('src="script.js"');
        const extensions = core && loader.includes('`/scripts/extensions/${name}/${manifest.js}`') && loader.includes('extension_settings.disabledExtensions.includes(name)');
        const qr = await quickReplyAdapter(root).catch(error => ({supported:false,consumer:'',reason:`无法检查 Quick Reply 读取接口 (${error.code || error.name})`}));
        const quickReplyRead = qr.supported && (qr.consumer.includes(QR_PATCHED) || qr.consumer.includes(QR_STREAM_PATCHED));
        const catalogConsumer = await characterCatalogPatchStatus(root);
        const freshReader = typeof startupAdapters.charactersModule?.tavernSprintReadCharacterFresh === 'function' && startupAdapters.charactersModule?.tavernSprintCharacterFreshVersion===2;
        const characterSource = await fs.readFile(path.join(root,'src/endpoints/characters.js'),'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
        const freshInstalled = characterSource.includes(CHARACTER_FRESH_EXPORT);
        const catalogRestart = catalogConsumer.supported && freshInstalled && !freshReader && !startupAdapters.charactersError;
        const catalogSource = await fs.readFile(path.join(root,'public/script.js'),'utf8');
        const coreMismatch=!core&&coreEntrypoint&&catalogSource.trim()&&await verifiedSourceFiles(root,'public/index.html','public/script.js');
        const extensionMismatch=!extensions&&core&&loader.trim()&&catalogSource.trim()
            && await verifiedSourceFiles(root,'public/index.html','public/script.js','public/scripts/extensions.js');
        let catalogCore;
        try { catalogCore = normalizeChatRenderPatch(catalogSource, 'public/script.js'); }
        catch { catalogCore = ''; } // A modified optional adapter cannot validate the single-card contract.
        const singleCard = ['export async function getOneCharacter(avatarUrl)', "fetch('/api/characters/get'", 'characters[indexOf] = getData;', 'export async function unshallowCharacter(characterId)', 'if (!character.shallow)', 'await getOneCharacter(avatar)'].every(anchor=>catalogCore.includes(anchor));
        const behavior=await characterBehaviorPatchStatus(root);
        searchAdapter=await loadCharacterSearchAdapter(root,{readCharacter:startupAdapters.charactersModule?.tavernSprintProcessCharacter,coordinator:searchCoordinator});
        if (!searchAdapter.supported) searchCoordinator.invalidate();
        const catalogSupported = catalogConsumer.supported && freshReader && singleCard && behavior.supported && searchAdapter.supported;
        const backgroundConsumer = await characterBackgroundPatchStatus(root);
        const pngCapability = await characterPngCapability(root,await characterPngPatchStatus(root)).catch(error=>({supported:false,reason:`角色 PNG 读取模块无法载入 (${error.code || error.name})`}));
        const workerChanged = Boolean(summaryWorker) && summaryWorkerRevision !== await characterSummaryRevision(root);
        const workerConsumer = characterWorkerCapability(await characterWorkerPatchStatus(root), startupAdapters.charactersModule);
        const workerCapability = cacheIssues.characters || (!workerConsumer.supported ? workerConsumer
            : !summaryWorker || workerChanged ? {supported:false, requiresRestart:workerChanged, reason:workerChanged ? '角色解析规则已变更；需要重启酒馆服务器' : summaryWorkerReason}
                : {supported:true, reason:''});
        const backgroundSupported = catalogSupported && backgroundConsumer.supported && pngCapability.supported && Boolean(summaryWorker) && !workerChanged;
        const catalogRequiresRestart = catalogRestart || Boolean(searchAdapter.requiresRestart) || Boolean(pngCapability.requiresRestart) || workerChanged;
        const catalogMismatch=!catalogRequiresRestart && catalogConsumer.supported && freshReader && !singleCard
            && catalogCore.trim() && await verifiedSourceFiles(root,'public/script.js','src/endpoints/characters.js');
        const backgroundReason = !backgroundConsumer.supported ? backgroundConsumer.reason
            : !pngCapability.supported ? pngCapability.reason
            : workerChanged ? '后台角色解析规则已变更；需要重启酒馆服务器'
                : !summaryWorker ? summaryWorkerReason : '';
        let catalogReason='';
        if(!catalogConsumer.supported)catalogReason=catalogConsumer.reason || catalogInstalled.reason;
        else if(!freshReader)catalogReason=catalogRestart?'角色索引适配已安装；需要重启酒馆服务器':startupAdapters.charactersError || '原生角色缓存读取结构不兼容，无法安装新鲜读取适配';
        else if(!singleCard)catalogReason='原生单角色读取或 unshallow 消费者结构不兼容';
        else if(!behavior.supported)catalogReason=behavior.reason;
        else if(!searchAdapter.supported)catalogReason=searchAdapter.reason;
        const chatCapability = await chatIndexCapability(root,chatInstalled).catch(error=>({supported:false,reason:`聊天索引模块无法载入 (${error.code || error.name})`}));
        const [presetConsumer, qrConsumer, settingsReader, projection] = await Promise.all([
            presetCatalogPatchStatus(root), quickReplyCatalogPatchStatus(root),
            settingsStartupCapability(root, startupAdapters, startupInstalled), loadEntityProjectionAdapter(root),
        ]);
        for (const file of projection.files) if (!capabilityCache.files.includes(file)) capabilityCache.files.push(file);
        const projectionStatus = !projection.supported ? projection : projection.revision !== entityProjection.revision
            ? {supported:false, requiresRestart:true, reason:'快速回复目录投影规则已变更；需要重启酒馆服务器'} : projection;
        const presetCapability = cacheIssues.entities || (!presetConsumer.supported ? presetConsumer : settingsReader);
        const qrCapability = cacheIssues.entities || (!qrConsumer.supported ? qrConsumer : projectionStatus);
        const staticMapping = await staticAssetCapability(root);
        const privatePatch = await privateDataPatchStatus(root);
        const worldCache = !privateAdapter.supported ? privateAdapter : privatePatch;
        return {version:PLUGIN_VERSION , baseline:JSON.parse(pkg).version, settingsSave:await settingsSavePatchStatus(root), macroText:await macroTextPatchStatus(root), characterPng:pngCapability, capabilities:{
            ...await startupCapabilities(root,startupAdapters,startupInstalled),
            startupParallel:await startupParallelPatchStatus(root),
            startupReadAhead:await startupReadAheadPatchStatus(root),
            backgroundGalleryLazy:await backgroundGalleryPatchStatus(root),
            helperHtml:core ? await helperResourcePatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            helperEvents:core ? await helperResourcePatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            chatRenderBatch:core ? await chatRenderPatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            markdownSpanScan:core ? await markdownSpanPatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            chatDepth:core ? await chatDepthPatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            activeApiStatus:core ? await activeApiStatusPatchStatus(root) : {supported:false, reason:'早期入口尚未安装'},
            characterWorker:workerCapability,
            heavyTaskBudget:{supported:true, reason:''},
            extensionInitTasks:{supported:core, reason:core ? '' : '早期入口尚未安装'},
            worldCache, presetCache:presetCapability,
            ...Object.fromEntries(ASSET_CACHE_FEATURES.map(name=>[name,{supported:core && staticMapping.supported,reason:!core?'早期入口尚未安装':staticMapping.reason}])),
            presetLazy:presetCapability,
            quickReplyLazy:{supported:qrCapability.supported, reason:qrCapability.reason, requiresRestart:Boolean(qrCapability.requiresRestart)},
            characterCatalog:cacheIssues.characters || {supported:catalogSupported,requiresRestart:catalogRequiresRestart,
                ...(catalogMismatch ? {confirmedIncompatible:true} : {}),
                background:backgroundSupported, backgroundReason,
                reason:catalogReason || (catalogSupported && !backgroundSupported ? `完整索引可用；后台启动不可用：${backgroundReason}` : '')},
            chatIndex:cacheIssues['chat-lines'] || chatCapability,
            worldNames:await worldNamesPatchStatus(root),
            quickReplyRead:{supported:quickReplyRead, reason:quickReplyRead ? '' : qr.reason || qrInstalled.reason || 'Quick Reply 读取接口或 consumer 补丁结构不兼容'},
            corePreload:coreMismatch ? incompatibleCapability('早期入口或 script.js 模块入口已变更')
                : {supported:core,reason:core?'':installed.reason||'早期入口或 script.js 模块入口已变更'},
            extensionPreload:extensionMismatch ? incompatibleCapability('扩展加载器结构不兼容')
                : {supported:extensions,reason:extensions?'':'早期入口或扩展加载器结构不兼容'},
        }};
    }
    const capabilityCache = new CapabilityCache([
        'public/index.html','public/script.js','public/scripts/extensions.js',
        'public/scripts/extensions/quick-reply/index.js','public/scripts/world-info.js',
        'src/endpoints/worldinfo.js',...COMPRESSION_PATCH_FILES,...CDN_PATCH_FILES,'src/endpoints/settings.js','src/endpoints/characters.js','src/endpoints/chats.js','package.json',
        'public/lib.js','public/scripts/power-user.js','public/scripts/group-chats.js',
        'public/scripts/slash-commands.js','public/scripts/personas.js','public/scripts/filters.js',
        'node_modules/fuse.js/package.json','src/character-card-parser.js','src/util.js','src/endpoints/worldinfo.js',
        'node_modules/lodash/package.json','node_modules/png-chunks-extract/package.json','node_modules/png-chunk-text/package.json',
        ...CHARACTER_BACKGROUND_FILES, ...PRESET_CATALOG_PATCH_FILES, ...QUICK_REPLY_PATCH_FILES, ...MACRO_TEXT_PATCH_FILES, ...STARTUP_PARALLEL_PATCH_FILES,
        ...STARTUP_READ_AHEAD_PATCH_FILES, ...BACKGROUND_GALLERY_PATCH_FILES, ...ACTIVE_API_STATUS_PATCH_FILES, ...CHAT_DEPTH_PATCH_FILES, ...MARKDOWN_SPAN_PATCH_FILES, ...CHAT_RENDER_PATCH_FILES, ...HELPER_RESOURCE_PATCH_FILES,
        ...CHARACTER_WORKER_FILES,
    ].map(file=>path.join(root,file)).concat(entityProjection.files,staticRouting.files,['character-summary-worker-thread.js','character-png-reader.js'].map(file=>path.join(packageRoot,'server',file))),evaluateStatus);
    capabilityCache.files = [...new Set(capabilityCache.files)];
    const status = () => capabilityCache.get();
    function serialize(user, action) {
        const key = path.resolve(user.directories.root);
        const task = (writes.get(key) || Promise.resolve()).catch(() => {}).then(action);
        writes.set(key,task);
        task.finally(() => { if (writes.get(key) === task) writes.delete(key); }).catch(() => {});
        return task;
    }
    const readProviderState = user => readUserJson(user,'tavern-sprint.json',{providers:defaultProviders()});
    async function writeProviderState(user,state) {
        if (!providersWritable()) throw Object.assign(new Error('Candidate startup not confirmed'),{status:503,code:'UPDATE_BOOT_PENDING'});
        await atomicWrite(path.join(user.directories.root,'tavern-sprint.json'),JSON.stringify(state,null,2));
    }
    function onboardingSelection(state,providers) {
        if (!state.providerFallbacks) return {...state,providers};
        // Onboarding already checks live capabilities and compares saved providers
        // before changing them. Keep history for choices it didn't re-enable.
        const remaining=Object.entries(state.providerFallbacks).filter(([name])=>providers[name]!=='tavern'||state.providers[name]==='tavern');
        return {...state,providers,providerFallbacks:remaining.length?Object.fromEntries(remaining):undefined};
    }
    async function writeProviders(user,providers) {
        const previous=await readProviderState(user);
        await writeProviderState(user,onboardingSelection(previous,providers));
    }
    async function readTransfers(user,state) {
        state ??= await readProviderState(user);
        return {
            uploadCompression:{
                ...uploadDecoder,clientSupported:uploadClient.supported === true,clientReason:uploadClient.reason,
                configured:state.uploadCompression !== undefined,policy:normalizeUploadPolicy(state.uploadCompression),
            },
            compression:compression.status(user),
        };
    }
    async function applyTransfers(user,providers,requested) {
        const previous = await readUserJson(user,'tavern-sprint.json',null);
        const state = previous ?? {providers};
        const current = await readTransfers(user,state);
        if (requested.download && !current.compression.isAdmin) throw Object.assign(new Error('全局压缩仅管理员可以修改'),{status:403});
        if (requested.download && !current.compression.configured && !current.compression.supported) {
            throw Object.assign(new Error('全局压缩尚不可用'),{status:409});
        }
        const next={...onboardingSelection(state,providers),
            uploadCompression:onboardingUpload(current.uploadCompression,requested) ?? state.uploadCompression};
        await writeProviderState(user,next);
        if (requested.download) {
            try { await compression.enableRecommended(user); }
            catch (error) {
                const file = path.join(user.directories.root,'tavern-sprint.json');
                try {
                    if (previous) await atomicWrite(file,JSON.stringify(previous,null,2));
                    else await fs.rm(file);
                } catch (rollback) {
                    throw Object.assign(new AggregateError([error,rollback],'Transfer configuration rollback failed'),{code:'ONBOARDING_PARTIAL'});
                }
                throw error;
            }
        }
        return readTransfers(user,next);
    }
    const saveUpload = (user,input) => serialize(user,async () => {
        await consent.requireAccepted(user);
        const policy = validateUploadPolicy(input);
        if (policy.mode !== 'native' && !uploadClient.supported) throw Object.assign(new Error('保存请求压缩暂不可用'),{status:409});
        const state = await readProviderState(user);
        await writeProviderState(user,{...state,providers:validateConfig(state),uploadCompression:policy});
        return (await readTransfers(user,{...state,uploadCompression:policy})).uploadCompression;
    });
    const onboarding = createOnboarding({root,consent,serialize,readUserJson,status,userExtensionsEnabled,writeProviders,readTransfers,applyTransfers,
        readProviders:async user => validateConfig(await readProviderState(user)),
    });
    async function configUnlocked(user, {requestedProviders, expectedScope, reenable, persistFallbacks = false} = {}) {
        const accepted = requestedProviders ? await consent.requireAccepted(user) : await consent.status(user);
        requireConfigurationScope(expectedScope,accepted.scope);
        if (!accepted.accepted) {
            chatRegistry.configure(user, false);
            characterReads.configure(user, false);
            if (user.directories.characters) pngRegistry.configure(user, false);
            heavyTaskUsers.delete(path.resolve(user.directories.root));
            return nativeConfig(accepted);
        }
        const previous = await readProviderState(user);
        const selected = requestedProviders ?? validateConfig(previous);
        const current = await status();
        const {capabilities} = current;
        const helperFeatures=['helperEvents','helperHtml'];
        const selectedHelpers=helperFeatures.filter(feature=>selected[feature]==='tavern'&&capabilities[feature].supported);
        const settings=selectedHelpers.length?await readUserJson(user,'settings.json',{}):null;
        const helperCapabilities=await helperResources.capabilities(user,{
            features:selectedHelpers,disabledExtensions:settings?.extension_settings?.disabledExtensions||[],
        });
        for(const feature of helperFeatures){
            if(capabilities[feature].supported)capabilities[feature]=helperCapabilities[feature];
        }
        const canPersist=(persistFallbacks || requestedProviders !== undefined) && providersWritable();
        let resolution=resolveProviderChoices(previous,selected,capabilities,canPersist,reenable);
        if (requestedProviders || (canPersist && (resolution.fallbackChanges || resolution.providerFallbacks!==previous.providerFallbacks))) {
            try {
                await writeProviderState(user,{...previous,providerFallbacks:resolution.providerFallbacks,
                    providers:requestedProviders?resolution.configuredProviders:{...previous.providers,...resolution.fallbackChanges}});
            } catch (error) {
                if (requestedProviders || (!error.patchWriteFailure && typeof error.errno!=='number')) throw error;
                console.warn('[TavernSprint] 无法保存不兼容优化的设置，当前按酒馆默认运行。');
                resolution=resolveProviderChoices(previous,selected,capabilities,false);
            }
        }
        const {providers,configuredProviders,temporaryFallback,reasons,providerFallbacks}=resolution;
        chatRegistry.configure(user,providers.chatIndex==='tavern' && capabilities.chatIndex.supported);
        const userRoot = path.resolve(user.directories.root);
        const realUserRoot = await fs.realpath(userRoot);
        for (const root of [userRoot, realUserRoot]) {
            if (providers.heavyTaskBudget === 'tavern') heavyTaskUsers.add(root); else heavyTaskUsers.delete(root);
        }
        characterReads.configure(user, providers.characterWorker === 'tavern' && capabilities.characterWorker.supported);
        if (user.directories.characters) pngRegistry.configure(user,current.characterPng.supported && ['characterCatalog','characterStreaming'].some(feature=>providers[feature]==='tavern' && capabilities[feature].supported));
        const result = {providers, reasons, ...current, consent:accepted, privateData:{scope:await privateDataScope(user)},
            ...await readTransfers(user,previous)};
        if (temporaryFallback) result.configuredProviders = configuredProviders;
        if (providerFallbacks) result.providerFallbacks = providerFallbacks;
        return result;
    }
    const getRuntimeConfig = (user,expectedScope) => serialize(user, () => configUnlocked(user,{expectedScope}));
    const getConfig = (user,expectedScope) => serialize(user, () => configUnlocked(user,{expectedScope,persistFallbacks:true}));
    const saveConfig = (user, input) => serialize(user, () => configUnlocked(user,{
        requestedProviders:validateConfig(input), expectedScope:input.expectedScope, reenable:validateReenableProviders(input.reenableProviders),
    }));
    async function plan(user, phase = 'all', expectedScope) {
        if (!['all', 'core', 'extensions'].includes(phase)) throw badRequest('Unknown preload phase');
        const current = await getConfig(user,expectedScope);
        const {providers} = current;
        const core = phase !== 'extensions' && providers.corePreload === 'tavern' && current.capabilities.corePreload.supported
            ? await buildGraph({root,user,entries:['/script.js'],allowed:new Set(),analysis}) : [];
        let extensions = [], styles = [];
        if (phase !== 'core' && current.capabilities.extensionPreload.supported && (providers.extensionPreload === 'tavern' || ['assetCache','silencePreload','littleWhiteBoxPreload','externalAssetCache'].some(name=>providers[name]==='tavern'))) {
            const settings = await readUserJson(user,'settings.json',{});
            const {entries,allowed,styles:entryStyles=[],managementEntries=[]} = await extensionEntries(root,user,settings,current.baseline);
            styles = await buildStyleGraph({root,user,entries:entryStyles,allowed,analysis});
            extensions = await buildGraph({root,user,entries:[...entries,...managementEntries],allowed,analysis,extensionOnly:true});
        }
        const coreSet = new Set(core);
        return {...current, core, styles, extensions:extensions.filter(url => !coreSet.has(url))};
    }
    async function dispose() {
        disposed = true;
        characterReads.dispose();
        const heavyCleanup = heavyTasks.dispose();
        staticAssets.dispose();
        helperResources.dispose();
        await privateData.dispose();
        await compression.dispose();
        await cdn.dispose();
        await searchCoordinator.dispose();
        await entityRegistry.dispose();
        const activeCatalogs = await Promise.all([...catalogs.values()].map(pending=>pending.catch(()=>null)));
        const catalogCleanup = activeCatalogs.filter(Boolean).map(value=>value.dispose());
        // Mark every catalog stopped before terminating its in-flight parser.
        // Do not wait for a stalled worker before reaching terminate().
        await Promise.all([...catalogCleanup, summaryWorker?.dispose()]);
        await heavyCleanup;
        heavyTaskUsers.clear();
        chatRegistry.dispose();pngRegistry.dispose();catalogs.clear();
    }
    const search=(catalog,input,options)=>{
        if(disposed || !searchAdapter.supported) return Promise.reject(unavailable());
        return searchAdapter.search(catalog,input,options);
    };
    return {status, getConfig, getRuntimeConfig, saveConfig, saveUpload, onboarding, plan, analysis, compression, cdn, staticAssets, helperResources, privateData, quickReplies:readQuickReplies, startupAdapters, catalog, chatRegistry, pngRegistry,
        characterReads, heavyTasks,
        entityCatalog:(user,collection)=>entityRegistry.forUser(user,collection), dispose, search};
}
export async function init(router) {
    const root = process.cwd();
    const consent = createConsentService(root);
    const pairedBoot = globalThis[Symbol.for('TavernSprint.pairedBoot')];
    const receipt = pairedBoot ? await pairedDeploymentReceipt(root) : undefined;
    const deployed = pairedBoot ? Boolean(receipt) : await deploymentAccepted(root);
    const prepared = pairedBoot ? receipt?.prepared === true : await deploymentPrepared(root);
    const startPreparedService = deployed && prepared;
    let service = null;
    let activation = {state:deployed ? 'failed' : 'awaiting-consent', requiresRestart:false};
    if (!startPreparedService) {
        try { await retireLegacyMacroTextPatch(root); }
        catch (error) {
            if (pairedBoot) throw error;
            activation.reason = error.message;
        }
    }
    let preparation;
    const consentStatus = async user => ({...await consent.status(user), activation:{...activation}});
    // ST mounts plugins after authentication and CSRF. Also require the authenticated
    // directory context here so no route can accidentally run with a shared user.
    router.use((req,res,next) => {
        res.set('Cache-Control','private, no-store');
        res.set('CDN-Cache-Control','no-store');
        res.set('X-Content-Type-Options','nosniff');
        if (!req.user?.directories?.root || !req.user?.directories?.extensions) return res.sendStatus(401);
        next();
    });
    mountDebugRoutes(router, {version:PLUGIN_VERSION,activation:()=>activation});
    const route = handler => async (req,res) => {
        try { await handler(req,res); }
        catch (error) { if(res.destroyed)return; if(res.headersSent) {res.destroy(error);return;} res.status(error.status || 500).json({error:error.status === 400 ? error.message : 'TavernSprint request failed', ...(error.code?{code:error.code}:{})}); }
    };
    const readAssetWorker = createAssetWorkerSource(path.join(packageRoot,'frontend/asset-worker.js'));
    router.get('/asset-worker.js',route(async(_req,res)=>{
        res.set('Service-Worker-Allowed','/');
        res.type('application/javascript').send(await readAssetWorker());
    }));
    router.get('/health',route(async (_req,res) => res.json({id:'tavern-sprint',version:PLUGIN_VERSION,ready:true})));
    router.get('/bootstrap.js',(_req,res) => res.type('application/javascript').send('import("/api/plugins/tavern-sprint/assets/frontend/early.js").catch(error => console.warn("TavernSprint early start failed", error));'));
    for (const asset of assetNames) router.get(`/assets/${asset}`,(_req,res) => res.sendFile(path.join(packageRoot,asset)));
    router.get('/consent', route(async (req,res) => res.json(await consentStatus(req.user))));
    // Native ST authentication and CSRF middleware run before this plugin router.
    router.post('/consent', route(async (req,res) => { await consent.accept(req.user, req.body); res.json(await consentStatus(req.user)); }));
    router.post('/consent/deployment', route(async (req,res) => {
        if (req.user.profile?.admin !== true) return res.status(403).json({code:'DEPLOYMENT_ADMIN_REQUIRED'});
        if (req.body?.version !== (await consent.status(req.user)).version) return res.status(409).json({code:'TERMS_VERSION_MISMATCH'});
        if (req.body?.accepted !== true) return res.status(400).json({code:'EXPLICIT_CONSENT_REQUIRED'});
        if (service) return res.json(await consentStatus(req.user));
        preparation ||= (async () => {
            await consent.acceptForDeployment(req.user, req.body);
            await prepareService();
        })();
        try { await preparation; } finally { preparation = null; }
        res.json(await consentStatus(req.user));
    }));
    const readConfiguration=read=>route(async(req,res)=>{
        const scope=req.headers?.['x-tavernsprint-config-scope'];
        const config=service?await read(req,scope):null;
        const current=await consentStatus(req.user);
        if (!config) requireConfigurationScope(scope,current.scope);
        res.json(config?{...config,consent:current}:nativeConfig(current));
    });
    router.get('/config',readConfiguration((req,scope)=>req.headers?.['x-tavernsprint-runtime-config']==='1'
        ? service.getRuntimeConfig(req.user,scope)
        : service.getConfig(req.user,scope)));
    for (const phase of ['all','core','extensions']) {
        router.get(phase==='all'?'/plan':`/plan/${phase}`,readConfiguration((req,scope)=>service.plan(req.user,phase,scope)));
    }
    router.get('/static-assets/plan', route(async (req,res) => {
        const current = await consentStatus(req.user);
        if (!current.accepted || !service) return res.json({version:1, namespace:current.scope, consent:current, enabled:false, external:false, characterResources:false, silencePreload:false, assets:[]});
        const config = await service.getRuntimeConfig(req.user);
        res.json({...await service.staticAssets.plan(req.user,config.providers), consent:current});
    }));
    // Legacy source adapters may call these reads before consent; preserve native reads.
    router.post('/world-names',route(async(req,res)=>{
        const config=service ? await service.getRuntimeConfig(req.user) : nativeConfig(await consentStatus(req.user));
        if(config.providers.worldNames!=='tavern' || !config.capabilities.worldNames.supported) return res.redirect(307,'/api/settings/get');
        return res.json(await readWorldNames(req.user));
    }));
    router.post('/quick-replies',route(async (req,res) => {
        const {providers} = service ? await service.getRuntimeConfig(req.user) : nativeConfig(await consentStatus(req.user));
        if (providers.quickReplyRead !== 'tavern') return res.redirect(307,'/api/settings/get');
        return res.json(await service.quickReplies(req.user));
    }));
    async function getUpdates() {
        if (activeUpdates) return activeUpdates;
        updateInitialization ||= createUpdateService(root,{runningBackendVersion:PLUGIN_VERSION}).then(updates=>{activeUpdates=updates;return updates;});
        try { return await updateInitialization; }
        finally { updateInitialization=null; }
    }
    // Recovery authorizes native administrators before constructing the updater.
    // It neither starts its automatic scheduler nor enables optimization services.
    mountRecoveryUpdateRoutes(router,getUpdates);
    router.use(async (req,res,next) => {
        try { await consent.requireAccepted(req.user); if (!service) return res.status(503).json({code:'DEPLOYMENT_RESTART_REQUIRED'}); next(); }
        catch (error) { res.status(error.status || 500).json({code:error.code || 'CONSENT_CHECK_FAILED'}); }
    });
    router.get('/onboarding',route(async(req,res)=>res.json(await service.onboarding.preview(req.user,req.query?.forApply === '1'))));
    router.post('/onboarding/claim',route(async(req,res)=>res.json(await service.onboarding.claim(req.user,req.body))));
    router.post('/onboarding/apply',route(async(req,res)=>res.json(await service.onboarding.apply(req.user,req.body))));
    if (startPreparedService) {
        try { await startService(); }
        catch (error) { activation = {state:'failed', requiresRestart:false, reason:error.code ? `${error.code}: ${error.message}` : error.message}; }
    }
    // A prior confirmation may have saved consent before preparation failed.
    // Recover only under a real lease registered by the current startup runner.
    else if (deployed && hasRuntimeUpdateLease(root)) await prepareService();
    async function prepareService() {
        try {
            await ensureUpdateDirectory(root);
            if (!hasRuntimeUpdateLease(root)) {
                ownedRuntimeLease = acquireUpdateLock(root);
                ownedRuntimeLease.record('runtime.json');
            }
            const outcomes = await prepareStartup(root);
            if (!outcomes.prepared) {
                const failures = Object.values(outcomes).filter(value => value && typeof value === 'object' && (value.failureKind === 'error' || value === outcomes.updates && !value.supported));
                activation = {state:'failed', requiresRestart:false, reason:failures.map(value => value.reason).filter(Boolean).join('; ') || 'DEPLOYMENT_PREPARATION_FAILED'};
                return;
            }
            await startService();
        } catch (error) {
            activation = {state:'failed', requiresRestart:false, reason:error.code ? `${error.code}: ${error.message}` : error.message};
        } finally {
            if (!service) { ownedRuntimeLease?.release(); ownedRuntimeLease = null; }
        }
    }
    async function startService() {
        // Normal startup retains the external bootstrap lease, including published
        // runners without the in-process registry. Live activation acquires above.
        let nextService, updates;
        try {
            nextService = await createService(root);
            nextService.chatRegistry.attach();
            nextService.pngRegistry.attach();
            nextService.characterReads.attach();
            updates = await getUpdates();
        } catch (error) {
            await nextService?.dispose();
            ownedRuntimeLease?.release(); ownedRuntimeLease = null;
            throw error;
        }
        service = nextService;
        activeService = service;
        activeUpdates = updates;
        mountUpdateRoutes(router, activeUpdates);
        mountCdnRoutes(router, service.cdn);
        activeUpdates.start();
        mountPrivateDataRoutes(router,{service:service.privateData,getConfig:service.getRuntimeConfig});
        router.get('/compression',route(async(req,res)=>res.json(service.compression.status(req.user))));
        router.post('/compression',route(async(req,res)=>res.json(await service.compression.save(req.user,req.body))));
        router.post('/upload-compression',route(async(req,res)=>res.json(await service.saveUpload(req.user,req.body))));
        router.get('/static-assets/read',route(async(req,res)=>{
            const config=await service.getRuntimeConfig(req.user),policy=service.compression.policy();
            const asset=await service.staticAssets.read(req.user,config.providers,req.query,{acceptEncoding:req.headers['accept-encoding'],
                compressionMode:policy.mode,gzipLevel:policy.gzipLevel,zstdLevel:policy.zstdLevel,range:req.headers.range});
            res.type(asset.type);res.vary('Accept-Encoding');
            if(asset.encoding)res.set('Content-Encoding',asset.encoding);
            res.set('Content-Length',String(asset.body.length));res.send(asset.body);
        }));
        router.get('/status',route(async (_req,res) => res.json(await service.status())));
        router.post('/config',route(async (req,res) => res.json({...await service.saveConfig(req.user,req.body), consent:await consentStatus(req.user)})));
        for(const kind of ['settings','characters','quick-replies']) router.post(`/startup/${kind}`,route(async(req,res)=>{
            const config=await service.getRuntimeConfig(req.user);
            const feature=kind==='characters'?'characterStreaming':'settingsStreaming';
            if(config.providers[feature]!=='tavern' || !config.capabilities[feature]?.supported || (kind==='quick-replies' && config.providers.quickReplyRead!=='tavern')) return res.redirect(307,kind==='characters'?'/api/characters/all':'/api/settings/get');
            res.type(FRAME_CONTENT_TYPE);
            if(kind==='settings')return writeFrames(res,settingsFrames(req.user,service.startupAdapters.settingsFlags));
            return writeFrames(res,kind==='characters'?characterFrames(req,service.startupAdapters.charactersModule):quickReplyFrames(req.user));
        }));
        router.post('/startup/settings-lazy',route(async(req,res)=>{
            const config = await service.getRuntimeConfig(req.user);
            if (config.providers.presetLazy !== 'tavern' || !config.capabilities.presetLazy.supported) return res.status(503).json({code:'PRESET_LAZY_DISABLED'});
            res.type(FRAME_CONTENT_TYPE);
            return writeFrames(res, settingsFrames(req.user, service.startupAdapters.settingsFlags, {omitPresetCollections:true}));
        }));
        for (const collection of Object.keys(ENTITY_COLLECTIONS)) {
            const feature = collection === 'quickreplies' ? 'quickReplyLazy' : 'presetLazy';
            const entityRoute = action => route(async(req,res)=>{
                const config = await service.getRuntimeConfig(req.user);
                if (config.providers[feature] !== 'tavern' || !config.capabilities[feature].supported) return res.status(503).json({code:'ENTITY_CATALOG_DISABLED'});
                return action(await service.entityCatalog(req.user, collection), req, res);
            });
            router.get(`/catalog/entities/${collection}/status`,entityRoute(async(catalog,_req,res)=>res.json(await catalog.status())));
            router.post(`/catalog/entities/${collection}/query`,entityRoute(async(catalog,req,res)=>{
                const result = await catalog.query(req.body);
                return res.status(result.status).json(result.body);
            }));
            router.post(`/catalog/entities/${collection}/get`,entityRoute(async(catalog,req,res)=>{
                const controller = new AbortController();
                const onClose = () => { if (!res.writableEnded) controller.abort(); };
                const onAbort = () => controller.abort();
                res.once('close', onClose);
                req.once?.('aborted', onAbort);
                try {
                    if (req.aborted || res.destroyed) controller.abort();
                    const payload = await catalog.get(req.body, {signal:controller.signal});
                    if (!res.destroyed) return res.json(payload);
                } finally { res.off('close', onClose); req.off?.('aborted', onAbort); }
            }));
        }
        const catalogRoute = (action, {background = false} = {}) => route(async(req,res)=>{
            const config=await service.getRuntimeConfig(req.user);
            if(config.providers.characterCatalog!=='tavern' || !config.capabilities.characterCatalog.supported
                || (background && config.capabilities.characterCatalog.background !== true)) return res.status(503).json({code:'CATALOG_DISABLED'});
            return action(await service.catalog(req.user),req,res,config);
        });
        router.get('/catalog/characters/status',catalogRoute(async(catalog,_req,res)=>res.json(await catalog.status())));
        router.post('/catalog/characters/bootstrap',catalogRoute(async(catalog,req,res)=>res.json(await catalog.bootstrap(req.body)),{background:true}));
        router.post('/catalog/characters/query',catalogRoute(async(catalog,req,res)=>{
            const result=await catalog.query(req.body);return res.status(result.status).json(result.body);
        }));
        router.post('/catalog/characters/search',catalogRoute(async(catalog,req,res)=>{
            const controller=new AbortController();
            const onClose=()=>{if(!res.writableEnded)controller.abort();};
            res.once('close',onClose);
            try{
                if(req.aborted || res.destroyed)controller.abort();
                const result=await service.search(catalog,req.body,{signal:controller.signal});
                if(!res.destroyed)return res.status(result.status).json(result.body);
            }finally{res.off('close',onClose);}
        }));
        router.post('/catalog/characters/get',catalogRoute(async(catalog,req,res,config)=>{
            if (config.providers.characterWorker !== 'tavern') return res.json(await catalog.get(req.body?.id));
            const controller = new AbortController();
            const onClose = () => { if (!res.writableEnded) controller.abort(); };
            res.once('close', onClose);
            try {
                if (req.aborted || res.destroyed) controller.abort();
                const body = await catalog.getSerialized(req.body?.id, {signal:controller.signal});
                if (!res.destroyed) return res.type('application/json').send(body);
            } finally { res.off('close', onClose); }
        }));
        activation = {state:'active', requiresRestart:false};
    }
    // In a fresh process the native routes are ready even when terms must still be accepted.
    if (pairedBoot && (activation.state === 'active' || activation.state === 'awaiting-consent')) pairedBoot.activate(import.meta.url);
}

export async function exit() { await updateInitialization?.catch(()=>{});updateInitialization=null;await activeUpdates?.dispose();activeUpdates=null;await activeService?.dispose();activeService=null;ownedRuntimeLease?.release();ownedRuntimeLease=null; }
