import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createRequire } from 'node:module';
import { init as initLexer, parse } from 'es-module-lexer';
import { init, exit } from '../server/index.js';
import { buildGraph, ModuleAnalysis } from '../server/graph.js';

const nativeRoot = process.env.SILLYTAVERN_TEST_ROOT;
test('authenticated HTTP serves the complete static early module graph, including avatar hints', {
    skip:nativeRoot ? false : 'Set SILLYTAVERN_TEST_ROOT to use native Express routing',
}, async t => {
    const nativeRequire = createRequire(path.join(nativeRoot, 'package.json'));
    const express = nativeRequire('express'), app = express(), router = express.Router();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-early-assets-'));
    const user = { directories:{ root:path.join(root, 'user'), extensions:path.join(root, 'user/extensions') } };
    await fs.mkdir(user.directories.extensions, { recursive:true });
    const previous = process.cwd();
    try { process.chdir(root); await init(router); } finally { process.chdir(previous); }
    app.use((req, _res, next) => { if (req.headers['x-test-user'] === 'one') req.user = user; next(); });
    app.use('/api/plugins/tavern-sprint', router);
    const server = http.createServer(app);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(async () => {
        await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
        await exit(); await fs.rm(root, { recursive:true, force:true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const prefix = '/api/plugins/tavern-sprint/assets/';
    assert.equal((await fetch(base + prefix + 'frontend/avatar-hints.js')).status, 401);
    await initLexer;
    const pending = [prefix + 'frontend/early.js'], seen = new Set();
    while (pending.length) {
        const address = pending.shift();
        if (seen.has(address)) continue;
        seen.add(address);
        const response = await fetch(base + address, { headers:{'x-test-user':'one'} });
        assert.equal(response.status, 200, address);
        assert.match(response.headers.get('content-type'), /javascript/);
        assert.match(response.headers.get('cache-control'), /private/);
        const source = await response.text();
        for (const entry of parse(source)[0]) {
            if (entry.d !== -1 || !entry.n?.startsWith('.')) continue;
            const dependency = new URL(entry.n, base + address).pathname;
            assert.ok(dependency.startsWith(prefix), dependency);
            pending.push(dependency);
        }
    }
    assert.ok(seen.has(prefix + 'frontend/avatar-hints.js'));
    assert.ok(!seen.has(prefix + 'frontend/extension-api.js'), 'discovery must not join the early static graph');
    const api = await fetch(base + prefix + 'frontend/extension-api.js', {headers:{'x-test-user':'one'}});
    assert.equal(api.status, 200);
    assert.match(api.headers.get('content-type'), /javascript/);
});

test('native extension preload discovery includes the shared avatar hints dependency', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sprint-avatar-graph-'));
    t.after(() => fs.rm(root, { recursive:true, force:true }));
    const folder = path.join(root, 'public/scripts/extensions/third-party/tavern-sprint/frontend');
    await fs.mkdir(folder, { recursive:true });
    for (const file of ['early.js', 'runtime.js', 'avatar-hints.js']) {
        await fs.copyFile(new URL('../frontend/' + file, import.meta.url), path.join(folder, file));
    }
    const prefix = '/scripts/extensions/third-party/tavern-sprint/frontend/';
    const graph = await buildGraph({ root, user:{directories:{extensions:path.join(root,'extensions')}},
        entries:[prefix+'early.js', prefix+'runtime.js'], allowed:new Set(['third-party/tavern-sprint']), analysis:new ModuleAnalysis(), extensionOnly:true });
    assert.equal(graph.filter(url => url === prefix+'avatar-hints.js').length, 1);
});
