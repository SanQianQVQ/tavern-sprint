import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const rootFiles = new Set([
    '.gitignore', 'LICENSE', 'NOTICE', 'README.md',
    'manifest.json', 'package.json', 'package-lock.json',
]);
const publicDocs = new Set([
    'baibai-sortable-cleanup.md', 'benchmarks.md', 'character-catalog.md',
    'cache-and-cdn.md', 'compatibility.md', 'compression.md', 'data-loading.md', 'entity-catalog.md',
    'macro-text.md', 'maintenance.md', 'preset-catalog.md',
    'quick-reply-catalog.md', 'settings-streaming.md', 'startup-memory.md',
    'world-names.md', 'cdn.md', 'startup-experiments.md', 'disclaimer.md',
]);
const uploadCodecAssets = new Set([
    'frontend/vendor/brotli-wasm/brotli_wasm_bg.wasm',
    'frontend/vendor/brotli-wasm/LICENSE',
    'frontend/vendor/brotli-wasm/LICENSE.rust-brotli',
    'frontend/vendor/zstd-wasm/zstd.wasm',
    'frontend/vendor/zstd-wasm/LICENSE.emscripten',
    'frontend/vendor/zstd-wasm/LICENSE.wrapper',
    'frontend/vendor/zstd-wasm/LICENSE.zstd',
]);

export function isPublicFile(file) {
    if (rootFiles.has(file) || uploadCodecAssets.has(file) || file === '.github/workflows/test.yml') return true;
    if (file.startsWith('docs/')) return publicDocs.has(file.slice(5));
    if (/(^|\/)(?:\.[^/]+|superpowers|plans|specs|work|AGENTS\.md|CLAUDE\.md)(\/|$)/i.test(file)) return false;
    if (/^(frontend|server|shared)\/[\w/-]+\.(js|css|json)$/.test(file)) return true;
    if (/^tools\/[\w-]+\.(js|mjs)$/.test(file)) return true;
    return /^tests\/[\w/.-]+\.(js|json|json\.gz|html|LICENSE)$/.test(file)
        || file === 'tests/fixtures/macros/README.md';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const files = execFileSync('git', ['ls-files', '--cached', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    const rejected = files.filter(file => !isPublicFile(file));
    if (rejected.length) {
        console.error(`Files outside the public repository scope:\n${rejected.join('\n')}`);
        process.exitCode = 1;
    } else {
        console.log(`Public repository check passed (${files.length} files).`);
    }
}
