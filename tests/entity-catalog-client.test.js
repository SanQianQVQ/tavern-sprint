import test from 'node:test';
import assert from 'node:assert/strict';
import { createEntityClient } from '../frontend/entity-catalog.js';

const item = id => ({ id, name: id.replace('.json', ''), revision: 'r1', metadata: {} });
const page = (items, nextCursor = null, total = items.length, generation = 'g1') => Response.json({ generation, total, items, nextCursor, failed: 0 });
function harness(responses) {
    const calls = [];
    const client = createEntityClient({ getHeaders: () => ({ 'X-CSRF-Token': 'test' }), wait: async () => {},
        fetchImpl: async (url, options) => { calls.push({ url, options }); return responses.shift(); } });
    return { client, calls };
}

test('entity list collects one consistent directory without reading bodies', async () => {
    const { client, calls } = harness([page([item('a.json')], 'next', 2), page([item('b.json')], null, 2)]);
    const result = await client.list('openai');
    assert.deepEqual(result.items.map(x => x.id), ['a.json', 'b.json']);
    assert.equal(result.generation, 'g1');
    assert.ok(calls.every(x => x.url.endsWith('/query')));
    assert.equal(JSON.parse(calls[1].options.body).cursor, 'next');
});

test('index build waits; changed cursor restarts without mixing snapshots', async () => {
    const { client } = harness([
        Response.json({ state: 'building' }, { status: 202 }), Response.json({ state: 'ready' }),
        page([item('old.json')], 'next', 2), Response.json({ code: 'ENTITY_CATALOG_CHANGED' }, { status: 409 }),
        page([item('new.json')], null, 1, 'g2'),
    ]);
    assert.deepEqual((await client.list('quickreplies')).items.map(x => x.id), ['new.json']);
});

test('partial, repeated, or mixed directory pages reject', async () => {
    for (const responses of [
        [page([item('a.json')], null, 2)],
        [page([item('a.json')], 'next', 2), page([item('a.json')], null, 2)],
        [page([item('a.json')], 'next', 2), page([item('b.json')], null, 2, 'other')],
    ]) await assert.rejects(harness(responses).client.list('openai'), /实体目录/);
});

test('get preserves raw model strings and exposes version and auth failures', async () => {
    const raw = '{ "prompt": "content", "temperature": 0 }';
    const { client, calls } = harness([Response.json({ id: 'a.json', revision: 'r2', body: raw })]);
    assert.equal((await client.get('openai', 'a.json')).body, raw);
    assert.deepEqual(JSON.parse(calls[0].options.body), { id: 'a.json' });
    for (const status of [401, 403, 404, 409, 500, 503]) {
        const { client } = harness([Response.json({ code: 'ENTITY_CHANGED' }, { status })]);
        await assert.rejects(client.get('openai', 'a.json'), error => error.status === status);
    }
});

test('identical in-flight gets share I/O, but not mutable objects or cancellation', async () => {
    let finish, calls = 0, transportSignal;
    const client = createEntityClient({ getHeaders: () => ({}), fetchImpl: async (_, options) => {
        calls++; transportSignal = options.signal;
        return new Promise(resolve => { finish = resolve; });
    } });
    const controller = new AbortController();
    const cancelled = client.get('quickreplies', 'a.json', { signal: controller.signal });
    const survivor = client.get('quickreplies', 'a.json');
    const second = client.get('quickreplies', 'a.json');
    await Promise.resolve(); controller.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal(transportSignal.aborted, false);
    finish(Response.json({ id: 'a.json', revision: 'r1', body: { name: 'a', qrList: [{ message: 'full' }] } }));
    const [a, b] = await Promise.all([survivor, second]);
    assert.equal(calls, 1); a.body.qrList[0].message = 'changed'; assert.equal(b.body.qrList[0].message, 'full');
});

test('one reader takes the parsed body without copying large strings', async t => {
    const clone = t.mock.method(globalThis, 'structuredClone');
    const body = { message: 'x'.repeat(8 * 1024 * 1024) };
    const { client } = harness([Response.json({ id: 'a.json', revision: 'r1', body })]);
    assert.equal((await client.get('quickreplies', 'a.json')).body.message, body.message);
    assert.equal(clone.mock.callCount(), 0);
});

test('shared readers need only one copy per additional surviving consumer', async t => {
    const clone = t.mock.method(globalThis, 'structuredClone');
    let finish;
    const client = createEntityClient({ getHeaders: () => ({}), fetchImpl: () => new Promise(resolve => { finish = resolve; }) });
    const controller = new AbortController();
    const cancelled = client.get('quickreplies', 'a.json', { signal: controller.signal });
    const first = client.get('quickreplies', 'a.json');
    const second = client.get('quickreplies', 'a.json');
    await Promise.resolve(); controller.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    finish(Response.json({ id: 'a.json', revision: 'r1', body: { qrList: [{ message: 'original' }] } }));
    const [a, b] = await Promise.all([first, second]);
    a.body.qrList[0].message = 'changed';
    assert.equal(b.body.qrList[0].message, 'original');
    assert.equal(clone.mock.callCount(), 1);
});

test('last cancellation and dispose abort requests and reject later calls', async () => {
    let transportSignal;
    const client = createEntityClient({ getHeaders: () => ({}), fetchImpl: (_, options) => {
        transportSignal = options.signal;
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    } });
    const controller = new AbortController();
    const get = client.get('openai', 'a.json', { signal: controller.signal });
    await Promise.resolve(); controller.abort();
    await assert.rejects(get, { name: 'AbortError' }); assert.ok(transportSignal.aborted);
    const listing = client.list('openai');
    await Promise.resolve(); client.dispose();
    await assert.rejects(listing, { name: 'AbortError' });
    await assert.rejects(client.get('openai', 'a.json'), { name: 'AbortError' });
});

test('unknown collections cannot become request paths', async () => {
    const { client, calls } = harness([]);
    await assert.rejects(client.list('../settings'));
    assert.equal(calls.length, 0);
});

test('valid native JSON without a template name stays explicit, including null', async () => {
    const descriptor = { id: 'unnamed.json', name: null, revision: 'r1', metadata: { namePresent: false } };
    const { client } = harness([page([descriptor]), Response.json({ id: 'unnamed.json', revision: 'r1', body: null })]);
    assert.deepEqual((await client.list('context')).items, [descriptor]);
    assert.equal((await client.get('context', 'unnamed.json')).body, null);
});
