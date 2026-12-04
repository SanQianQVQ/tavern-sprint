#!/usr/bin/env node
import { installActiveApiStatusPatch } from '../server/active-api-status-patch.js';
import path from 'node:path';
import { installCompressionPatch } from '../server/compression-patch.js';
import { installCdnPatch } from '../server/cdn-patch.js';
import { installPrivateDataPatch } from '../server/private-data-patch.js';
import { installStartupParallelPatch } from '../server/startup-parallel-patch.js';
import { installUpdatePatches } from '../server/update-patch.js';
import { installMacroTextPatch } from '../server/macro-text-patch.js';
import { installStartupPatches } from '../server/startup-patch.js';
import { installChatIndexPatch } from '../server/chat-index-patch.js';
import { installCharacterCatalogPatch } from '../server/character-catalog-patch.js';
import { installCharacterBackgroundPatch } from '../server/character-background-patch.js';
import { installCharacterPngPatch } from '../server/character-png-patch.js';
import { installWorldNamesPatch } from '../server/world-names.js';
import { installCharacterBehaviorPatches } from '../server/character-behavior-patch.js';
import { installPresetCatalogPatches } from '../server/preset-catalog-patch.js';
import { installQuickReplyCatalogPatch } from '../server/quick-reply-catalog-patch.js';
import { installStartupReadAheadPatch } from '../server/startup-read-ahead-patch.js';
import { installBackgroundGalleryPatch } from '../server/background-gallery-patch.js';
import { installCharacterWorkerPatch } from '../server/character-worker-patch.js';
const root=process.argv[2];
if(!root) {
    console.error('Usage: node tools/prepare-startup.js /absolute/path/to/SillyTavern\nStop SillyTavern before preparing source adapters, then start it normally with the TavernSprint server plugin enabled.');
    process.exitCode=1;
} else {
    const outcomes=await installStartupPatches(path.resolve(root));
    outcomes.compression=await installCompressionPatch(path.resolve(root));
    outcomes.cdn=await installCdnPatch(path.resolve(root));
    outcomes.privateData=await installPrivateDataPatch(path.resolve(root));
    outcomes.macroText=await installMacroTextPatch(path.resolve(root));
    outcomes.characterCatalog=await installCharacterCatalogPatch(path.resolve(root));
    outcomes.characterBehavior=await installCharacterBehaviorPatches(path.resolve(root));
    outcomes.chatIndex=await installChatIndexPatch(path.resolve(root));
    outcomes.worldNames=await installWorldNamesPatch(path.resolve(root));
    outcomes.presetLazy=await installPresetCatalogPatches(path.resolve(root));
    outcomes.quickReplyLazy=await installQuickReplyCatalogPatch(path.resolve(root));
    outcomes.startupParallel=await installStartupParallelPatch(path.resolve(root));
    outcomes.characterBackground=await installCharacterBackgroundPatch(path.resolve(root));
    outcomes.characterPng=await installCharacterPngPatch(path.resolve(root));
    outcomes.startupReadAhead=await installStartupReadAheadPatch(path.resolve(root));
    outcomes.backgroundGalleryLazy=await installBackgroundGalleryPatch(path.resolve(root));
    outcomes.activeApiStatus=await installActiveApiStatusPatch(path.resolve(root));
    outcomes.characterWorker=await installCharacterWorkerPatch(path.resolve(root));
    outcomes.updates=await installUpdatePatches(path.resolve(root));
    console.log(JSON.stringify(outcomes,null,2));
    if(!outcomes.updates.supported || Object.values(outcomes).some(value=>value.failureKind==='error'))process.exitCode=1;
}
