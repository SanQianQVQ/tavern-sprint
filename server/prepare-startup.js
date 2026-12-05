import { installChatRenderPatch, removeChatRenderPatch, chatRenderPatchStatus } from './chat-render-patch.js';
import { installHelperResourcePatch } from './helper-resource-patch.js';
import { installMarkdownSpanPatch } from './markdown-span-patch.js';
import { installChatDepthPatch } from './chat-depth-patch.js';
import { installActiveApiStatusPatch } from './active-api-status-patch.js';
import path from 'node:path';
import { installCompressionPatch } from './compression-patch.js';
import { installCdnPatch } from './cdn-patch.js';
import { installPrivateDataPatch } from './private-data-patch.js';
import { installStartupParallelPatch } from './startup-parallel-patch.js';
import { installUpdatePatches } from './update-patch.js';
import { installMacroTextPatch, retireLegacyMacroTextPatch } from './macro-text-patch.js';
import { installStartupPatches } from './startup-patch.js';
import { installChatIndexPatch } from './chat-index-patch.js';
import { installCharacterCatalogPatch } from './character-catalog-patch.js';
import { installCharacterBackgroundPatch } from './character-background-patch.js';
import { installCharacterPngPatch } from './character-png-patch.js';
import { installWorldNamesPatch } from './world-names.js';
import { installCharacterBehaviorPatches } from './character-behavior-patch.js';
import { installPresetCatalogPatches } from './preset-catalog-patch.js';
import { installQuickReplyCatalogPatch } from './quick-reply-catalog-patch.js';
import { installStartupReadAheadPatch } from './startup-read-ahead-patch.js';
import { installBackgroundGalleryPatch } from './background-gallery-patch.js';
import { installCharacterWorkerPatch } from './character-worker-patch.js';
import { deploymentAccepted, markDeploymentPrepared } from './consent.js';

export async function prepareStartup(root) {
    root = path.resolve(root);
    if (!await deploymentAccepted(root)) {
        try { await retireLegacyMacroTextPatch(root); }
        catch (error) { return {consentRequired:true, prepared:false, reason:error.message}; }
        return {consentRequired:true, prepared:false};
    }
    if ((await chatRenderPatchStatus(root)).supported) await removeChatRenderPatch(root);
    const outcomes=await installStartupPatches(root);
    outcomes.compression=await installCompressionPatch(root);
    outcomes.cdn=await installCdnPatch(root);
    outcomes.privateData=await installPrivateDataPatch(root);
    outcomes.macroText=await installMacroTextPatch(root);
    outcomes.characterCatalog=await installCharacterCatalogPatch(root);
    outcomes.characterBehavior=await installCharacterBehaviorPatches(root);
    outcomes.chatIndex=await installChatIndexPatch(root);
    outcomes.worldNames=await installWorldNamesPatch(root);
    outcomes.presetLazy=await installPresetCatalogPatches(root);
    outcomes.quickReplyLazy=await installQuickReplyCatalogPatch(root);
    outcomes.startupParallel=await installStartupParallelPatch(root);
    outcomes.characterBackground=await installCharacterBackgroundPatch(root);
    outcomes.characterPng=await installCharacterPngPatch(root);
    outcomes.startupReadAhead=await installStartupReadAheadPatch(root);
    outcomes.backgroundGalleryLazy=await installBackgroundGalleryPatch(root);
    outcomes.activeApiStatus=await installActiveApiStatusPatch(root);
    outcomes.chatDepth=await installChatDepthPatch(root);
    outcomes.markdownSpanScan=await installMarkdownSpanPatch(root);
    outcomes.characterWorker=await installCharacterWorkerPatch(root);
    outcomes.updates=await installUpdatePatches(root);
    outcomes.helperEvents=await installHelperResourcePatch(root);
    outcomes.chatRenderBatch=await installChatRenderPatch(root);
    const prepared = outcomes.updates.supported && !Object.values(outcomes).some(value=>value.failureKind==='error');
    if (prepared) await markDeploymentPrepared(root);
    return {prepared, ...outcomes};
}
