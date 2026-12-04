import assert from 'node:assert/strict';
import test from 'node:test';
import { isPublicFile } from '../tools/check-public-files.mjs';

test('public repository includes product, maintained tests and user documentation', () => {
    for (const file of ['README.md', '.github/workflows/test.yml', 'frontend/index.js', 'server/index.js', 'shared/features.js', 'docs/maintenance.md', 'tests/ui.test.js', 'tests/fixtures/preset-full-modules.json.gz', 'tests/fixtures/toolcool-color-picker.LICENSE', 'tools/check-public-files.mjs']) {
        assert.equal(isPublicFile(file), true, file);
    }
});

test('internal plans, AI state and generated diagnostics cannot be published', () => {
    for (const file of ['docs/superpowers/plans/task.md', 'docs/reviews.md', 'docs/benchmark-data/results.json', 'docs/compression-results.json', '.superpowers/state.json', 'AGENTS.md', '.codex/config.json', 'work/result.json', 'docs/new-unreviewed-document.md', 'tests/AGENTS.md', 'tests/work/output.json', 'server/.agents/state.json', 'trace.har', 'dump.heapsnapshot']) {
        assert.equal(isPublicFile(file), false, file);
    }
});
