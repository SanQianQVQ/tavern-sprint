import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { installBaibaiSortableCleanup } from '../frontend/baibai-sortable-cleanup.js';
import { installRuntime } from '../frontend/runtime.js';

const require = createRequire(import.meta.url);
const sortableSource = readFileSync(require.resolve('sortablejs'), 'utf8');

function environment(t) {
    const dom = new JSDOM('<div id="completion_prompt_manager"></div><div id="chat"></div>', { runScripts: 'outside-only', url: 'https://tavern.test' });
    const globals = dom.window;
    globals.eval(sortableSource);
    const { document, Sortable } = globals;
    const root = document.querySelector('#completion_prompt_manager');
    const metrics = {};
    const instances = [];
    function list({ parent = root, group = 'bai-bai-preset-prompts', nested = false } = {}) {
        const el = document.createElement('ul');
        if (nested) el.className = 'bai-bai-preset-group-list';
        else { el.id = 'completion_prompt_manager_list'; el.className = 'bai-bai-toolkit-preset-drag-ready'; }
        el.innerHTML = '<li>One</li><li>Two</li>';
        parent.append(el);
        const raw = new Sortable(el, { group, forceFallback: true });
        instances.push(raw);
        // Vue exposes a proxy, not the registered raw instance. It must not be destroyed directly.
        el.__draggable_component__ = { sortableInstance: new Proxy(raw, {
            get(target, key, receiver) {
                if (key === 'destroy') throw new Error('Use constructor.get(el), not the exposed Vue proxy');
                return Reflect.get(target, key, receiver);
            },
        }) };
        return { el, raw };
    }
    const settle = async () => {
        // Let MutationObserver enqueue cleanup before waiting for its timer task.
        await Promise.resolve();
        await new Promise(resolve => globals.setTimeout(resolve, 0));
    };
    t.after(() => {
        Sortable.active = null; Sortable.dragged = null;
        for (const raw of instances) if (raw.el) raw.destroy();
        globals.close();
    });
    return { globals, document, Sortable, root, metrics, list, settle };
}

test('removed top-level and nested BBTools lists release real Sortable registration', async t => {
    const env = environment(t);
    const top = env.list(), nested = env.list({ parent: top.el.firstElementChild, nested: true });
    const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
    top.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(top.el), null);
    assert.equal(env.Sortable.get(nested.el), null);
    assert.equal(top.raw.el, null); assert.equal(nested.raw.el, null);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 2);
});

test('removed BBTools global-library lists release their real Sortable registration', async t => {
    const env = environment(t);
    const library = env.list({ group: 'bai-bai-global-library', nested: true });
    const group = env.list({ parent: library.el.firstElementChild, group: 'bai-bai-global-library', nested: true });
    library.el.classList.add('bai-bai-preset-global-library-list');
    group.el.classList.add('bai-bai-preset-global-library-list');
    const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
    library.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(library.el), null);
    assert.equal(env.Sortable.get(group.el), null);
    assert.equal(library.raw.el, null); assert.equal(group.raw.el, null);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 2);
});

test('connected moves and reinsertions retain working Sortables; nested removals are reclaimed', async t => {
    const env = environment(t);
    const top = env.list(), nested = env.list({ parent: top.el.firstElementChild, nested: true });
    const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
    top.el.remove(); env.root.append(top.el);
    await env.settle();
    assert.equal(env.Sortable.get(top.el), top.raw);
    assert.equal(env.Sortable.get(nested.el), nested.raw);
    nested.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(nested.el), null);
    assert.equal(env.Sortable.get(top.el), top.raw);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 1);
});

test('upstream destruction and incompatible interfaces are skipped without affecting other lists', async t => {
    const env = environment(t);
    const upstream = env.list(), wrongGroup = env.list({ group: 'regex' }), noBridge = env.list(), wrongRaw = env.list();
    delete noBridge.el.__draggable_component__;
    wrongRaw.el.__draggable_component__.sortableInstance = { constructor: { get: () => wrongGroup.raw } };
    const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
    upstream.raw.destroy(); env.root.replaceChildren(); await env.settle();
    assert.equal(env.Sortable.get(upstream.el), null);
    for (const item of [wrongGroup, noBridge, wrongRaw]) assert.equal(env.Sortable.get(item.el), item.raw);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 0);
});

for (const state of ['active', 'dragged']) {
    test(`an unrelated drag's ${state} state defers every cleanup until the release task`, async t => {
        const env = environment(t);
        const top = env.list(), nested = env.list({ parent: top.el.firstElementChild, nested: true });
        const library = env.list({ parent: top.el.lastElementChild, group: 'bai-bai-global-library', nested: true });
        const regex = env.list({ parent: env.document.querySelector('#chat'), group: 'regex' });
        const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
        regex.el.firstElementChild.dispatchEvent(new env.globals.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 0 }));
        if (state === 'active') {
            // jsdom has no layout hit-testing; the actual drag lifecycle still runs in Sortable.
            env.document.elementFromPoint = () => regex.el.firstElementChild;
            env.document.dispatchEvent(new env.globals.MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 40, clientY: 40, buttons: 1 }));
            await new Promise(resolve => env.globals.setTimeout(resolve, 5));
        }
        const activeState = state === 'active' ? regex.raw : regex.el.firstElementChild;
        assert.equal(env.Sortable[state], activeState);
        top.el.remove(); await env.settle();
        assert.equal(env.Sortable.get(top.el), top.raw);
        assert.equal(env.Sortable.get(nested.el), nested.raw);
        assert.equal(env.Sortable[state], activeState);
        assert.equal(env.Sortable.get(library.el), library.raw);
        env.document.dispatchEvent(new env.globals.MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 0 }));
        assert.equal(env.Sortable.active, null);
        assert.equal(env.Sortable.dragged, null);
        await env.settle();
        assert.equal(env.Sortable.get(top.el), null);
        assert.equal(env.Sortable.get(nested.el), null);
        assert.equal(env.Sortable.get(library.el), null);
        assert.equal(env.Sortable.get(regex.el), regex.raw);
    });
}

test('dispose cancels pending work, stops observation, and preserves connected and deferred lists', async t => {
    const env = environment(t);
    const pending = env.list(), connected = env.list();
    const dispose = installBaibaiSortableCleanup(env);
    pending.el.remove(); await Promise.resolve();
    dispose(); dispose();
    connected.el.remove(); env.document.dispatchEvent(new env.globals.Event('dragend'));
    await env.settle();
    assert.equal(env.Sortable.get(pending.el), pending.raw);
    assert.equal(env.Sortable.get(connected.el), connected.raw);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 0);
});

test('only the stable prompt-manager subtree is observed, not chat changes', async t => {
    const env = environment(t);
    const chatList = env.list({ parent: env.document.querySelector('#chat') });
    const dispose = installBaibaiSortableCleanup(env); t.after(dispose);
    chatList.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(chatList.el), chatList.raw);
    assert.equal(env.metrics.baibaiSortablesDestroyed, 0);
});

test('runtime installs selected compatibility cleanup and disposes it', async t => {
    const env = environment(t);
    env.globals.fetch = async () => Response.json({});
    env.globals.Request = Request; env.globals.Response = Response;
    env.globals.__baiBaiToolkitExtensionInstalled = {};
    const runtime = installRuntime({ ...env, providers: { presetMemoryCleanup: 'tavern' } });
    const first = env.list(); first.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(first.el), null);
    assert.equal(runtime.snapshot().metrics.baibaiSortablesDestroyed, 1);
    const next = env.list(); await runtime.dispose();
    next.el.remove(); await env.settle();
    assert.equal(env.Sortable.get(next.el), next.raw);
});
