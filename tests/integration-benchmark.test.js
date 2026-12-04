import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, summarize, safePath } from '../tools/benchmark.mjs';

test('benchmark arguments require an explicit target and positive run count', () => {
    assert.throws(() => parseArgs([]), /--url/);
    assert.throws(() => parseArgs(['--url', 'http://localhost:8127', '--runs', '0']), /runs/);
    assert.equal(parseArgs(['--url', 'http://localhost:8127', '--runs', '3']).runs, 3);
});

test('benchmark summaries preserve cache and network conditions and median statistics', () => {
    const results = [12, 20, 16].map(appReadyMs => ({ condition: 'local', cache: 'cold', appReadyMs, domReadyMs: 10, requestCount: 5, transferredBytes: 100, longestTaskMs: 80, totalBlockingMs: 30 }));
    const [summary] = summarize(results);
    assert.equal(summary.appReadyMs.median, 16);
    assert.equal(summary.appReadyMs.min, 12);
    assert.equal(summary.appReadyMs.max, 20);
    assert.equal(summary.runs, 3);
});

test('request labels exclude secrets, query values and private media names', () => {
    assert.equal(safePath('https://example.test/api/settings/get?token=secret'), '/api/settings/get');
    assert.equal(safePath('https://example.test/User%20Avatars/private-name.png'), '/User%20Avatars/[asset]');
    assert.equal(safePath('data:image/png;base64,private'), 'data:');
});

test('warm reload cannot reuse readiness from the previous document', async () => {
    const { isReady } = await import('../tools/benchmark.mjs');
    assert.equal(isReady({ timeOrigin: 100, appReady: 10, domReady: 9 }, 100), false);
    assert.equal(isReady({ timeOrigin: 200, domReady: 9 }, 100), false);
    assert.equal(isReady({ timeOrigin: 200, appReady: 10, domReady: 9 }, 100), true);
});

test('seed tool refuses an existing data root before changing its contents', async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { seedSandbox } = await import('../tools/seed-sandbox.mjs');
    const root = await mkdtemp(join(tmpdir(), 'sprint-seed-test-'));
    try {
        await writeFile(join(root, 'sentinel'), 'preserve');
        await assert.rejects(seedSandbox({ sillytavern: '/missing-upstream', dataRoot: root }), /already exists/);
        assert.equal(await readFile(join(root, 'sentinel'), 'utf8'), 'preserve');
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('large fixture explicitly scales storage, presets, modules and long chat', async () => {
    const { FIXTURE_PROFILES } = await import('../tools/seed-sandbox.mjs');
    const profile = FIXTURE_PROFILES.large;
    assert.equal(profile.characters * profile.chatsPerCharacter, 5000);
    assert.equal(profile.messagesPerChat, 100);
    assert.equal(profile.worldBooks * profile.entriesPerBook, 100000);
    assert.equal(profile.modelPresets, 200);
    assert.equal(profile.quickReplyPresets, 100);
    assert.equal(profile.syntheticExtensions, 60);
    assert.equal(profile.longChatMessages, 2000);
});

test('frame statistics retain long-frame counts instead of reporting only average FPS', async () => {
    const { summarizeFrames } = await import('../tools/benchmark-chat.mjs');
    const result = summarizeFrames([16, 17, 34, 51, 18]);
    assert.equal(result.p50Ms, 18);
    assert.equal(result.p95Ms, 51);
    assert.equal(result.over33Ms, 2);
    assert.equal(result.over50Ms, 1);
});

test('content-rich plan preserves counts, exact bucket shares and boundary controls', async () => {
    const { createRichPlan } = await import('../tools/seed-content-rich.mjs');
    const plan = createRichPlan();
    for (const [kind, count] of Object.entries({ character: 1000, chat: 5000, world: 200, preset: 200, quickReply: 100, extension: 60 })) {
        const rows = plan.filter(row => row.kind === kind && row.group === 'main');
        assert.equal(rows.length, count);
        assert.equal(rows.filter(row => row.bucket === 'small').length, count * .1);
        assert.equal(rows.filter(row => row.bucket === 'medium').length, count * .7);
        assert.equal(rows.filter(row => row.bucket === 'large').length, count * .2);
        assert.equal(plan.filter(row => row.kind === kind && row.group === 'boundary').length, 3);
        assert.ok(rows.every(row => row.targetContentBytes >= 500 * 1024 && row.targetContentBytes <= 8 * 1024 ** 2));
    }
    assert.deepEqual(createRichPlan(), plan);
});

test('semantic content is deterministic, entity-specific and not repeated single-block padding', async () => {
    const { createSemanticText } = await import('../tools/seed-content-rich.mjs');
    const input = { kind: 'world', entity: 2, part: 3, seed: 8127, entropyStyle: 'mixed' };
    const a = createSemanticText(12_000, input);
    assert.equal(createSemanticText(12_000, input), a);
    assert.notEqual(createSemanticText(12_000, { ...input, entity: 3 }), a);
    assert.ok(Buffer.byteLength(a) >= 12_000);
    assert.ok(Buffer.byteLength(a) < 13_000);
    assert.ok(new Set(a.trim().split('\n')).size > 20);
});

test('large-page timeout is explicit, positive and leaves the default unchanged', () => {
    assert.equal(parseArgs(['--url', 'http://localhost:8127']).timeoutMs, 180000);
    assert.equal(parseArgs(['--url', 'http://localhost:8127', '--timeout-ms', '600000']).timeoutMs, 600000);
    assert.throws(() => parseArgs(['--url', 'http://localhost:8127', '--timeout-ms', '0']), /timeout/);
});

test('response byte accounting keeps received chunks when loadingFinished is absent', async () => {
    const { recordResponseChunk, transferredBytes } = await import('../tools/benchmark.mjs');
    const streamed = {};
    recordResponseChunk(streamed, { encodedDataLength: 100, dataLength: 200 });
    recordResponseChunk(streamed, { encodedDataLength: 50, dataLength: 80 });
    assert.equal(streamed.receivedDecodedBytes, 280);
    assert.equal(transferredBytes([streamed, { bytes: 120, receivedEncodedBytes: 100 }]), 270);
});

test('single-page CDP does not claim complete worker traffic or valid worker throttling', async () => {
    const tool = await import('../tools/benchmark.mjs');
    assert.equal(typeof tool.measurementCoverage,'function');
    assert.equal(tool.measurementCoverage('constrained',true).valid,false);
    assert.equal(tool.measurementCoverage('local',true).networkTotalsComplete,false);
    assert.equal(tool.measurementCoverage('local',false).networkTotalsComplete,true);
    const rows=tool.summarize([{condition:'constrained',cache:'cold',validMeasurement:false,appReadyMs:1},{condition:'local',cache:'warm',validMeasurement:true,appReadyMs:50,domReadyMs:60,requestCount:null,transferredBytes:null,longestTaskMs:2,totalBlockingMs:0}]);
    assert.equal(rows.length,1);assert.equal(rows[0].transferredBytes,null);assert.equal(rows[0].appReadyMs.median,50);
});
