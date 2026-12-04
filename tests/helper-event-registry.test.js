import test from 'node:test';
import assert from 'node:assert/strict';
import { createHelperEventRegistry } from '../server/helper-event-registry.js';
function fixture() {
    const events = new Map(), globals = { __tavernSprintHelperEvents: true }, originalCalls = [];
    const emitter = {
        on(event, fn) { const list = events.get(event) || []; list.push(fn); events.set(event, list); },
        removeListener(event, fn) { const list = events.get(event) || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
        makeFirst(event, fn) { this.removeListener(event, fn); const list = events.get(event) || []; list.unshift(fn); events.set(event, list); },
        makeLast(event, fn) { this.removeListener(event, fn); this.on(event, fn); },
        async emit(event, ...args) { for (const fn of [...(events.get(event) || [])]) await fn(...args); },
    };
    const original = Object.fromEntries(['on','once','first','last','remove','clearEvent','clearListener','clearAll'].map(method => [method, function(...args) { originalCalls.push({ method, owner: this, args }); return 'original'; }]));
    const api = createHelperEventRegistry({ emitter, original, enabled: () => globals.__tavernSprintHelperEvents === true, messageEvents: () => ['message_updated'] });
    return { api, events, globals, originalCalls, emitter, count: event => events.get(event)?.length || 0 };
}
test('stop and once own exactly one native registration; duplicate callbacks do not multiply', async () => {
    const { api, count, emitter } = fixture(), owner = {}, listener = () => {};
    for (const method of ['on','once','first','last']) for (let round = 0; round < 10; round++) api.call(owner, method, ['x', listener]).stop();
    assert.equal(count('x'), 0);
    api.call(owner, 'on', ['x', listener]); api.call(owner, 'once', ['x', listener]); api.call(owner, 'on', ['x', listener]);
    assert.equal(count('x'), 1); api.call(owner, 'clearAll', []); assert.equal(count('x'), 0);
    api.call(owner, 'once', ['x', listener]); api.call(owner, 'clearAll', []); assert.equal(count('x'), 0); await emitter.emit('x');
});
test('once clears before synchronous recursion, exceptions, invalid IDs, and pending async callbacks', async () => {
    const { api, count, emitter, events } = fixture(), owner = {}; let calls = 0;
    api.call(owner, 'once', ['x', () => { calls++; void emitter.emit('x'); }]); await emitter.emit('x'); assert.equal(calls, 1);
    api.call(owner, 'once', ['x', () => { throw Error('expected'); }]); assert.throws(() => events.get('x')[0](), /expected/); assert.equal(count('x'), 0);
    api.call(owner, 'once', ['message_updated', () => calls++]); await emitter.emit('message_updated', 'invalid'); assert.equal(count('message_updated'), 0); assert.equal(calls, 1);
    let release; const pending = new Promise(resolve => release = resolve);
    api.call(owner, 'once', ['x', () => { calls++; return pending; }]); const emitted = emitter.emit('x'); await emitter.emit('x'); assert.equal(calls, 2); release(); await emitted;
});
test('old handles and old emitter snapshots cannot affect a renewed callback', async () => {
    const { api, count, emitter } = fixture(), owner = {}; let calls = 0; const callback = () => calls++;
    const old = api.call(owner, 'on', ['x', callback]); old.stop(); const fresh = api.call(owner, 'on', ['x', callback]); old.stop(); assert.equal(count('x'), 1); fresh.stop();
    api.call(owner, 'on', ['x', () => { api.call(owner, 'remove', ['x', callback]); api.call(owner, 'on', ['x', callback]); }]);
    api.call(owner, 'on', ['x', callback]); await emitter.emit('x'); assert.equal(calls, 0);
});
test('same IDs remain different owners; clear methods and ordering preserve other registrations', async () => {
    const { api, count, emitter } = fixture(), old = { name: 'same' }, current = { name: 'same' }, output = [];
    const a = () => output.push('a'), b = () => output.push('b');
    api.call(old, 'on', ['x', a]); api.call(current, 'on', ['x', a]); api.call(current, 'once', ['y', a]);
    api.call(old, 'clearAll', []); assert.equal(count('x'), 1); api.call(current, 'clearListener', [a]); assert.equal(count('x') + count('y'), 0);
    api.call(current, 'on', ['x', a]); api.call(current, 'on', ['x', b]); api.call(current, 'first', ['x', b]); await emitter.emit('x'); assert.deepEqual(output, ['b','a']);
    output.length = 0; api.call(current, 'last', ['x', b]); await emitter.emit('x'); assert.deepEqual(output, ['a','b']);
    api.call(current, 'on', ['z', a]); api.call(current, 'clearEvent', ['x']); assert.equal(count('x'), 0); assert.equal(count('z'), 1);
});
test('runtime feature choices latch per owner until clearAll, never switch live registries', () => {
    const { api, globals, originalCalls, count } = fixture(), owner = {}, fn = () => {};
    globals.__tavernSprintHelperEvents = false; assert.equal(api.call(owner, 'on', ['x', fn]), 'original');
    globals.__tavernSprintHelperEvents = true; api.call(owner, 'remove', ['x', fn]); assert.deepEqual(originalCalls.map(x => x.method), ['on','remove']);
    api.call(owner, 'clearAll', []); api.call(owner, 'on', ['x', fn]); assert.equal(count('x'), 1);
    globals.__tavernSprintHelperEvents = false; api.call(owner, 'clearAll', []); assert.equal(count('x'), 0);
});
test('diagnostic counters become active only on actual fixed registration and retain no owners', () => {
    const diagnostics={active:false,registered:0,released:0,activeListeners:0,activatedOwners:0};
    const emitter={on(){},removeListener(){}};
    let enabled=false;
    const api=createHelperEventRegistry({emitter,original:{on(){},clearAll(){}},enabled:()=>enabled,messageEvents:()=>[],diagnostics});
    const owner={},callback=()=>{};api.call(owner,'on',['x',callback]);assert.equal(diagnostics.active,false);
    api.call(owner,'clearAll',[]);enabled=true;const handle=api.call(owner,'on',['x',callback]);
    assert.deepEqual(diagnostics,{active:true,registered:1,released:0,activeListeners:1,activatedOwners:1});
    handle.stop();handle.stop();assert.equal(diagnostics.activeListeners,0);assert.equal(diagnostics.released,1);
});
