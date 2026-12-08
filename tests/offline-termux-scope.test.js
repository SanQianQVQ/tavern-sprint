import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('Termux scope compares the correct Git trees and fails closed', async t => {
    const { termuxScope, termuxGate, flockMatrix } = await import('../tools/offline-termux-scope.mjs');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-scope-test-'));
    t.after(() => fs.rmSync(cwd, {recursive:true, force:true}));
    const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8', stdio:['ignore','pipe','ignore'],
        env:{...process.env, GIT_AUTHOR_NAME:'Test', GIT_AUTHOR_EMAIL:'test@example.invalid',
            GIT_COMMITTER_NAME:'Test', GIT_COMMITTER_EMAIL:'test@example.invalid'}}).trimEnd();
    git('init', '-q');
    const commit = (name, value) => {
        fs.mkdirSync(path.dirname(path.join(cwd, name)), {recursive:true});
        fs.writeFileSync(path.join(cwd, name), value);
        git('add', '--', name);
        git('commit', '-qm', 'Test fixture');
        return git('rev-parse', 'HEAD');
    };
    const root = commit('server/index.js', 'base');
    const base = commit('server/index.js', 'base-branch-only change');
    git('update-ref', 'refs/remotes/origin/main', base);
    git('checkout', '--detach', root);
    const docs = commit('docs/maintenance.md', 'docs');
    const related = commit('package-lock.json', '{}');
    const zero = '0'.repeat(40);
    const push = (before, after) => ({before, after, repository:{default_branch:'main'}});
    const check = (kind, payload, ref = 'refs/heads/topic') => termuxScope(kind, ref, payload, cwd);
    assert.equal(check('pull_request', {pull_request:{base:{sha:base}, head:{sha:docs}}}), 'unrelated');
    assert.equal(check('push', push(docs, related)), 'fast');
    assert.equal(check('push', push(zero, docs)), 'unrelated');
    assert.equal(check('push', push(zero, related)), 'fast');
    assert.equal(check('push', push(zero, base), 'refs/heads/main'), 'fast');
    assert.equal(check('push', push('f'.repeat(40), related)), 'unknown');
    assert.equal(check('push', push('--all', related)), 'unknown');
    assert.equal(check('push', push(zero, related), 'refs/tags/v1.0.0'), 'full');
    assert.equal(check('workflow_dispatch', {}), 'full');

    assert.deepEqual(flockMatrix('fast').include.map(({platform, arch}) => [platform,arch]), [['android','x64']]);
    assert.equal(flockMatrix('full').include.length, 4);
    assert.equal(termuxGate('unrelated', 'success', 'skipped', 'skipped', 'skipped'), true);
    assert.equal(termuxGate('fast', 'success', 'success', 'success', 'success'), true);
    for (const failure of ['failure','cancelled','skipped']) {
        for (let index = 0; index < 4; index++) {
            const results = ['success','success','success','success'];
            results[index] = failure;
            assert.equal(termuxGate('fast', ...results), false);
        }
    }
    assert.equal(termuxGate('unknown', 'failure', 'skipped', 'skipped', 'skipped'), false);
});
