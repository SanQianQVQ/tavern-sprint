import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createExperimentalSourcePatch } from '../server/experimental-source-patch.js';

test('source adapters install and restore replacement metacharacters literally', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'literal-source-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const original = "original $& $' $` $$", replacement = "TavernSprint literal replacement $& $' $` $$";
    const prefix = 'before\n', suffix = '\nafter';
    await fs.writeFile(path.join(root, 'consumer.js'), prefix + original + suffix);
    const adapter = createExperimentalSourcePatch({ marker: 'TavernSprint literal', record: 'record.json', label: 'literal source', patches: [{ file: 'consumer.js', records: [{ original, replacement }] }] });
    assert.equal((await adapter.install(root)).supported, true);
    assert.equal(await fs.readFile(path.join(root, 'consumer.js'), 'utf8'), prefix + replacement + suffix);
    assert.equal((await adapter.status(root)).supported, true);
    assert.equal((await adapter.install(root)).supported, true);
    await adapter.remove(root);
    assert.equal(await fs.readFile(path.join(root, 'consumer.js'), 'utf8'), prefix + original + suffix);
    assert.equal((await adapter.status(root)).supported, false);
});
