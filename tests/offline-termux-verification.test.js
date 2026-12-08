import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { observeAcorn } from '../tools/offline-termux-verification.mjs';

test('Termux verification rejects a backend that declares Acorn but ships the old adapter and no Acorn files', async t => {
    const backend = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-termux-acorn-test-'));
    t.after(() => fs.rm(backend, {recursive:true, force:true}));
    await fs.mkdir(path.join(backend, 'server'));
    await fs.writeFile(path.join(backend, 'server/upload-compression-patch.js'), 'export function installUploadCompressionPatch() {}\n');
    const pkg = path.join(backend, 'package.json');
    const pair = {backend, backendManifest:{files:{}}};
    await fs.writeFile(pkg, JSON.stringify({type:'module'}));
    assert.equal(await observeAcorn([pair], backend, backend), null);
    await fs.writeFile(pkg, JSON.stringify({type:'module', dependencies:{acorn:'8.16.0'}}));
    await assert.rejects(observeAcorn([pair], backend, backend), /Acorn requires the approved backend adapter/);
});

test('Termux stock probe detects any ZIP-local Acorn load but ignores the host copy', {skip:!nodeModule.registerHooks}, async t => {
    const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-termux-load-test-')));
    t.after(() => fs.rm(work, {recursive:true, force:true}));
    const backend = path.join(work, 'plugins/tavern-sprint');
    await fs.mkdir(path.join(backend, 'server'), {recursive:true});
    await fs.writeFile(path.join(backend, 'package.json'), JSON.stringify({type:'module', dependencies:{acorn:'8.16.0'}}));
    await fs.writeFile(path.join(backend, 'server/upload-compression-patch.js'),
        "export async function raisedUploadParsersBefore() { await import('acorn'); }\n");
    const files = {};
    for (const root of [work, backend]) {
        const pkg = path.join(root, 'node_modules/acorn');
        await fs.mkdir(path.join(pkg, 'dist'), {recursive:true});
        for (const [file, contents] of Object.entries({
            'package.json':JSON.stringify({version:'8.16.0', license:'MIT', exports:'./dist/acorn.mjs'}),
            'LICENSE':'MIT (test fixture)',
            'dist/acorn.mjs':'export const parsed = true;',
        })) {
            await fs.writeFile(path.join(pkg, file), contents);
            if (root === backend) files['node_modules/acorn/' + file] = {};
        }
    }
    const observer = await observeAcorn([{backend, backendManifest:{files}}], work, backend);
    async function run(root, source) {
        const script = path.join(root, 'caller.mjs');
        await fs.writeFile(script, source);
        await promisify(execFile)(process.execPath, [...observer.args, script]);
    }
    await observer.reset();
    await run(work, "import 'acorn';");
    await observer.stock();
    await run(backend, "import 'acorn';");
    await assert.rejects(observer.stock(), /Stock 500 MiB must not load Acorn/);
    await assert.rejects(observer.raised(), /Expected the adapter to resolve Acorn/);
    const hostAdapter = path.join(work, 'server/upload-compression-patch.js');
    await fs.mkdir(path.dirname(hostAdapter));
    // Make the host module resolve the ZIP dependency, but retain its distinct parent URL.
    await fs.symlink(path.join(backend, 'node_modules'), path.join(work, 'server/node_modules'), 'junction');
    await fs.writeFile(path.join(work, 'package.json'), JSON.stringify({type:'module'}));
    await fs.writeFile(hostAdapter, "export async function hostProbe() { await import('acorn'); }");
    await observer.reset();
    await run(work, "import { hostProbe } from './server/upload-compression-patch.js'; await hostProbe();");
    await assert.rejects(observer.stock(), /Stock 500 MiB must not load Acorn/);
    await assert.rejects(observer.raised(), /Expected the adapter to resolve Acorn/);
    await observer.reset();
    await run(backend, "import { raisedUploadParsersBefore } from './server/upload-compression-patch.js'; await raisedUploadParsersBefore();");
    await observer.raised();
});
