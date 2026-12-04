import test from 'node:test';
import assert from 'node:assert/strict';
const { createHeavyTaskScheduler } = await import('../server/heavy-task-scheduler.js').catch(() => ({}));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('heavy work is bounded and foreground passes queued background without starving it', async () => {
    assert.equal(typeof createHeavyTaskScheduler, 'function');
    const scheduler = createHeavyTaskScheduler({ concurrency: 1, foregroundBurst: 2 });
    const gate = deferred(), started = [], jobs = [];
    jobs.push(scheduler.run(async () => { started.push('active'); await gate.promise; }));
    await Promise.resolve();
    jobs.push(scheduler.run(() => started.push('background')));
    for (let i = 0; i < 4; i++) jobs.push(scheduler.run(() => started.push(`foreground${i}`), { priority: true }));
    assert.deepEqual(started, ['active']);
    gate.resolve(); await Promise.all(jobs);
    assert.deepEqual(started, ['active', 'foreground0', 'foreground1', 'background', 'foreground2', 'foreground3']);
    await scheduler.dispose();
});

test('cancelled and excess queued work never runs; shutdown waits active work and rejects pending work', async () => {
    const scheduler = createHeavyTaskScheduler({ concurrency: 1, maxQueued: 1 });
    const gate = deferred(), controller = new AbortController();
    const active = scheduler.run(() => gate.promise);
    let ran = false;
    const cancelled = scheduler.run(() => { ran = true; }, { signal: controller.signal });
    const checked = assert.rejects(cancelled, { name: 'AbortError' });
    await assert.rejects(scheduler.run(() => { ran = true; }), { code: 'HEAVY_TASK_QUEUE_FULL' });
    controller.abort(); await checked;
    const pending = scheduler.run(() => { ran = true; });
    const closed = assert.rejects(pending, { code: 'HEAVY_TASKS_CLOSED' });
    let settled = false;
    const disposal = scheduler.dispose().then(() => { settled = true; });
    await closed; await Promise.resolve(); assert.equal(settled, false);
    gate.resolve(); await active; await disposal;
    assert.equal(ran, false);
    await assert.rejects(scheduler.run(() => {}), { code: 'HEAVY_TASKS_CLOSED' });
});

test('one admission budget gates actual world and preset body reads while revision-only hits bypass it', async t => {
    const fs = await import('node:fs/promises'), path = await import('node:path'), os = await import('node:os');
    const { EntityCatalogRegistry } = await import('../server/entity-catalog.js');
    const { createPrivateDataService, privateDataScope } = await import('../server/private-data.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-heavy-budget-'));
    const directories = { root, worlds: path.join(root, 'worlds'), openAI_Settings: path.join(root, 'presets') }, cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-heavy-cache-'));
    await Promise.all([directories.worlds, directories.openAI_Settings].map(value => fs.mkdir(value)));
    await fs.writeFile(path.join(directories.worlds, 'book.json'), '{"entries":{"0":{"content":"world body"}}}');
    await fs.writeFile(path.join(directories.openAI_Settings, 'preset.json'), '{"prompt":"preset body"}');
    const user = { directories }, scheduler = createHeavyTaskScheduler(), schedule = (task, options) => scheduler.run(task, options);
    const registry = new EntityCatalogRegistry({ cacheRoot, schedule });
    const service = createPrivateDataService({ worldId: name => `${name}.json`, entityCatalog: (u, c) => registry.forUser(u, c), schedule });
    let releaseHeld = () => {};
    t.after(async () => { releaseHeld();await service.dispose();await registry.dispose();await scheduler.dispose();await fs.rm(root, { recursive: true, force: true });await fs.rm(cacheRoot, { recursive: true, force: true }); });
    const scope = await privateDataScope(user), initial = await service.world(user, { name: 'book', scope });
    const gate = deferred(), held = scheduler.run(() => gate.promise);
    releaseHeld = gate.resolve;
    const catalog = await registry.forUser(user, 'openai');
    let worldDone = false, presetDone = false;
    const world = service.world(user, { name: 'book', scope }).then(result => { worldDone = true;return result; });
    const preset = catalog.get({ id: 'preset.json' }).then(result => { presetDone = true;return result; });
    assert.equal((await service.world(user, { name: 'book', scope, cachedRevision: initial.revision })).unchanged, true);
    // Let both filesystem preflights reach their body admissions.
    for (let i = 0; i < 100 && scheduler.snapshot().foreground < 2 && !worldDone && !presetDone; i++) await new Promise(resolve => setTimeout(resolve, 1));
    assert.equal(worldDone, false);assert.equal(presetDone, false);
    assert.equal(scheduler.snapshot().foreground, 2);
    gate.resolve();await held;
    assert.equal(JSON.parse((await world).text).entries[0].content, 'world body');
    assert.equal((await preset).body, '{"prompt":"preset body"}');
});
