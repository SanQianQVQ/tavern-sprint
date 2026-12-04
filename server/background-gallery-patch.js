import { createExperimentalSourcePatch } from './experimental-source-patch.js';
const marker = 'TavernSprint deferred background gallery';
const helper = '/api/plugins/tavern-sprint/assets/frontend/background-gallery.js';
const state = 'const selectedSystemBackgroundFiles = new Set();';
const start = 'export async function getBackgrounds() {';
const render = 'function renderSystemBackgrounds(backgrounds) {';
const auto = 'async function autoBackgroundCommand() {';
const patches = [{ file: 'public/scripts/backgrounds.js', records: [
    { original: state, replacement: `${state}\nlet tavernSprintGallery; // ${marker}` },
    { original: start, replacement: `${start}
    // ${marker}: native data and metadata reads remain in their original order.
    if (!tavernSprintGallery && globalThis.__tavernSprintPlan) {
        const plan = await globalThis.__tavernSprintPlan.catch(() => null);
        if (plan?.providers?.backgroundGalleryLazy === 'tavern' && plan?.capabilities?.backgroundGalleryLazy?.supported === true) {
            const helper = await import('${helper}');
            tavernSprintGallery = await helper.prepareBackgroundGallery();
        }
    }` },
    { original: render, replacement: `${render}
    // ${marker}: preserve the latest filtered list until the first actual use.
    if (tavernSprintGallery?.defer(() => {
        renderSystemBackgrounds(backgrounds);
        highlightSelectedBackground();
        onBackgroundFilterInput();
    })) return;` },
    { original: auto, replacement: `${auto}\n    tavernSprintGallery?.flush(); // ${marker}: /autobg reads and clicks native thumbnails.` },
] }];
const adapter = createExperimentalSourcePatch({ marker, record: '.tavern-sprint-background-gallery-patch.json', label: '背景图库按需初始化', patches });
export const BACKGROUND_GALLERY_PATCH_FILES = patches.map(patch => patch.file);
export const installBackgroundGalleryPatch = adapter.install;
export const backgroundGalleryPatchStatus = adapter.status;
export const removeBackgroundGalleryPatch = adapter.remove;
