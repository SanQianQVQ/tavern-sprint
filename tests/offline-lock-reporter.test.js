import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('lock diagnostics retain a source line and known code without echoing private test data', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lock-reporter-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, 'tests'));
    writeFileSync(path.join(root, 'tests/update-locks.test.js'), [
        'const { test } = require("node:test");',
        'test("private test label", () => fail());',
        'function fail() {',
        '  process.stdout.write("private stdout");',
        '  process.stderr.write("private stderr");',
        '  throw new Error("private outer message", {cause: Object.assign(new Error("private inner message"), {code:"EPERM"})});',
        '}',
        'test("another private label", () => { throw Object.assign(new Error("private"), {code:"PRIVATE_PATH_CODE"}); });',
    ].join('\n'));
    const reporter = new URL('../tools/offline-lock-reporter.mjs', import.meta.url);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter.href}`, 'tests/update-locks.test.js'], {
        cwd: root, env, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    const reports = [true, false].map(hasTestLine => [
        `Native lock test failed: test=${hasTestLine ? 2 : 'unknown'} source=6 code=EPERM`,
        `Native lock test failed: test=${hasTestLine ? 8 : 'unknown'} source=8 code=ERR_TEST_FAILURE`,
        'Native lock report complete',
        '',
    ].join('\n'));
    assert.ok(reports.includes(result.stdout), 'unexpected public lock summary');
    assert.ok(result.stderr === '', 'unexpected unfiltered stderr');
});
