import test from 'node:test';
import assert from 'node:assert/strict';
const { createConnectionMonitor } = await import('../frontend/connection.js').catch(() => ({}));

test('connection check coalesces concurrent probes and verifies the plugin identity', async () => {
    assert.equal(typeof createConnectionMonitor, 'function');
    let resolve, calls = 0;
    const monitor = createConnectionMonitor({ fetchImpl: () => { calls++; return new Promise(done => { resolve = done; }); } });
    const first = monitor.check(), second = monitor.check();
    assert.equal(calls, 1);
    resolve(Response.json({ id: 'tavern-sprint', version: '0.1.3', ready: true }));
    assert.equal((await first).state, 'online');
    assert.equal((await second).version, '0.1.3');
    monitor.dispose();
});

test('connection distinguishes missing plugin, login and unreachable server', async () => {
    for (const [response, state] of [[Response.json({}, { status: 404 }), 'missing'], [Response.json({}, { status: 401 }), 'auth'], [Response.json({ id: 'different', ready: true }), 'offline']]) {
        const monitor = createConnectionMonitor({ fetchImpl: async () => response });
        assert.equal((await monitor.check()).state, state);
        monitor.dispose();
    }
});

test('dispose cancels a pending probe without publishing an offline result', async () => {
    const observed = [];
    const monitor = createConnectionMonitor({ fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))), onChange: value => observed.push(value.state) });
    const pending = monitor.check(); monitor.dispose(); await pending;
    assert.deepEqual(observed, ['checking']);
});

test('synchronous probe failure can retry', async () => {
    let calls=0;const monitor=createConnectionMonitor({fetchImpl:()=>{if(!calls++)throw new Error('blocked');return Promise.resolve(Response.json({id:'tavern-sprint',version:'0.1.3',ready:true}));}});
    assert.equal((await monitor.check()).state,'offline');assert.equal((await monitor.check()).state,'online');monitor.dispose();
});
