#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHAT_ANCHOR, CHAT_PATCH } from '../server/chat-index-patch.js';
import { ChatLineIndex } from '../server/chat-index.js';
import { installObserver } from './observe-server.mjs';

export function selectChatSample(entries, perBucket = 6) {
    if (!Number.isInteger(perBucket) || perBucket < 1) throw new Error('perBucket must be positive');
    const chats = entries.filter(row => row.kind === 'chat');
    const selected = [];
    for (const bucket of ['small', 'medium', 'large']) {
        const rows = chats.filter(row => row.group === 'main' && row.bucket === bucket).sort((a, b) => a.targetContentBytes - b.targetContentBytes);
        if (rows.length < perBucket) throw new Error(`Insufficient ${bucket} chat samples`);
        for (let i = 0; i < perBucket; i++) selected.push(rows[Math.floor(i * (rows.length - 1) / Math.max(1, perBucket - 1))]);
    }
    return [...selected, ...chats.filter(row => row.group !== 'main')];
}

function nativeFunction(source, optimized) {
    const start = source.indexOf('export async function getChatInfo(');
    const end = source.indexOf('\nexport const router', start);
    if (start < 0 || end < 0) throw new Error('Unsupported native getChatInfo source');
    let body = source.slice(start, end).replace('export async function', 'async function');
    if (body.split(CHAT_ANCHOR).length !== 2 || body.includes('TavernSprint')) throw new Error('Expected pristine supported native getChatInfo');
    if (optimized) body = body.replace(CHAT_ANCHOR, CHAT_PATCH);
    const tryParse = text => { try { return JSON.parse(text); } catch { return null; } };
    // Only the display formatter is replaced; both variants receive the same function.
    return new Function('fs', 'path', 'readline', 'formatBytes', 'tryParse', '_', `${body}\nreturn getChatInfo;`)(fs, path, readline, String, tryParse, { isObjectLike: value => value !== null && typeof value === 'object' });
}

async function runPhase(options) {
    const manifest = JSON.parse(fs.readFileSync(path.join(options.dataRoot, 'tavern-sprint-synthetic-fixture.json'), 'utf8'));
    const selected = selectChatSample(manifest.entries, options.perBucket);
    const source = fs.readFileSync(path.join(options.sillytavern, 'src/endpoints/chats.js'), 'utf8');
    const fn = nativeFunction(source, options.phase !== 'native');
    const index = new ChatLineIndex(options.cache, { boundary: path.dirname(options.cache) });
    const hook = Symbol.for('tavern-sprint.chat-line-index');
    if (globalThis[hook]) throw new Error('Unexpected pre-existing chat index hook');
    globalThis[hook] = file => index.read(file);
    const observer = await installObserver({ dataRoot: options.dataRoot });
    observer.reset(options.phase);
    let cursor = 0;
    const values = new Array(selected.length);
    const started = performance.now();
    try {
        await Promise.all(Array.from({ length: 4 }, async () => {
            while (cursor < selected.length) {
                const i = cursor++;
                const file = path.resolve(options.dataRoot, 'default-user', selected[i].files[0].path);
                if (!file.startsWith(options.dataRoot + path.sep)) throw new Error('Fixture path escapes data root');
                values[i] = await fn(file, {}, true);
            }
        }));
        // Native readline resolves just before stream close; allow close callbacks to settle.
        await new Promise(resolve => setImmediate(resolve));
        const elapsedMs = performance.now() - started;
        return { phase: options.phase, elapsedMs, observation: observer.snapshot(), indexMetrics: { ...index.metrics }, values };
    } finally { delete globalThis[hook]; await observer.close(); }
}

export async function benchmarkChatIndex(options) {
    if (fs.existsSync(options.cache)) throw new Error('Use a new cache directory; refusing to mix old index state');
    fs.mkdirSync(options.cache, { recursive: true });
    const phases = [];
    for (const phase of ['native', 'first-build', 'restart-warm']) {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--sillytavern', options.sillytavern, '--data-root', options.dataRoot, '--cache', options.cache, '--per-bucket', String(options.perBucket), '--phase', phase], { stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        child.stdout.setEncoding('utf8'); child.stdout.on('data', text => { output += text; });
        await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${phase} exited ${code}`))); });
        phases.push(JSON.parse(output));
    }
    assert.deepEqual(phases[1].values, phases[0].values);
    assert.deepEqual(phases[2].values, phases[0].values);
    assert.equal(phases[2].indexMetrics.builds, 0);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.dataRoot, 'tavern-sprint-synthetic-fixture.json'), 'utf8'));
    const selected = selectChatSample(manifest.entries, options.perBucket);
    const result = {
        scope: 'File-layer stratified microbenchmark, not HTTP, APP_READY or full-library timing',
        nativeSource: 'SillyTavern src/endpoints/chats.js getChatInfo; identical String display formatter in both variants',
        conditions: { concurrency: 4, freshProcessPerPhase: true, order: ['native', 'first-build', 'restart-warm'], osCacheCleared: false, runsPerPhase: 1, node: process.version, platform: process.platform },
        sample: selected.map(row => ({ index: row.index, group: row.group, bucket: row.bucket, contentBytes: row.actualContentBytes, fileBytes: row.actualFileBytes })),
        totalSampleFiles: selected.length, totalSampleFileBytes: selected.reduce((sum, row) => sum + row.actualFileBytes, 0),
        correctness: { nativeAndIndexedObjectsDeepEqual: true, restartedIndexObjectsDeepEqual: true },
        phases: phases.map(({ values, ...row }) => row),
    };
    fs.writeFileSync(options.output, JSON.stringify(result, null, 2) + '\n');
    return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const args = process.argv.slice(2); const options = { perBucket: 6 };
    const keys = { '--sillytavern': 'sillytavern', '--data-root': 'dataRoot', '--cache': 'cache', '--output': 'output', '--per-bucket': 'perBucket', '--phase': 'phase' };
    for (let i = 0; i < args.length; i += 2) {
        if (!keys[args[i]] || !args[i + 1]) throw new Error('Expected --sillytavern PATH --data-root PATH --cache NEW_PATH --output FILE [--per-bucket N]');
        options[keys[args[i]]] = args[i + 1];
    }
    for (const key of ['sillytavern', 'dataRoot', 'cache']) { if (!options[key]) throw new Error(`Missing ${key}`); options[key] = path.resolve(options[key]); }
    options.perBucket = Number(options.perBucket);
    if (options.phase) {
        if (!['native', 'first-build', 'restart-warm'].includes(options.phase)) throw new Error('Invalid phase');
        console.log(JSON.stringify(await runPhase(options)));
    } else {
        if (!options.output) throw new Error('Missing --output');
        const result = await benchmarkChatIndex(options);
        console.log(JSON.stringify({ files: result.totalSampleFiles, phases: result.phases.map(row => ({ phase: row.phase, elapsedMs: row.elapsedMs, reads: row.observation.reads })) }));
    }
}
