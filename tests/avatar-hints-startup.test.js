import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { startPreloading } from '../frontend/early.js';
import { installRuntime } from '../frontend/runtime.js';
import { stopConsentFeatures } from '../frontend/consent.js';
import { TERMS_VERSION } from '../shared/terms.js';

const templates = ['character_template', 'user_avatar_template', 'inline_avatar_template'];
function environment(t, { accepted = true, provider = 'tavern', supported = true } = {}) {
    const dom = new JSDOM('<head></head><body>' + templates.map(id => `<div id="${id}"><img loading="eager" decoding="auto" src=""></div>`).join('') + '</body>', { url:'https://st.test/' });
    t.after(() => dom.window.close());
    const globals = dom.window, document = globals.document;
    globals.DOMTokenList.prototype.supports = () => true;
    if (supported) Object.defineProperty(globals.HTMLImageElement.prototype, 'loading', { configurable:true, value:'eager' });
    globals.Request = Request; globals.Response = Response;
    globals.fetch = async () => Response.json({});
    globals.SillyTavern = { getContext:() => ({ extensionSettings:{} }) };
    const plan = { core:[], providers:{ lazyAvatars:provider }, capabilities:{}, consent:{ version:TERMS_VERSION, accepted, deploymentAccepted:accepted, scope:'test-user', activation:{ state:accepted ? 'active' : 'inactive' } } };
    return { globals, document, plan, start:() => startPreloading(document, async () => Response.json(plan), { globals }) };
}
function cloneAvatar(document, id) {
    const clone = document.getElementById(id).cloneNode(true);
    clone.removeAttribute('id');
    const image = clone.querySelector('img');
    image.src = `/thumbnail?type=avatar&file=${id}.png`;
    document.body.append(clone);
    return image;
}

test('authorized startup prepares the first native avatar clones before deferred extensions run', async t => {
    const f = environment(t), running = f.start();
    await running.plan;
    for (const id of templates) {
        const image = cloneAvatar(f.document, id);
        assert.equal(image.getAttribute('loading'), 'lazy');
        assert.equal(image.getAttribute('decoding'), 'async');
        assert.match(image.src, /thumbnail\?type=avatar/);
    }
    assert.equal(f.globals[Symbol.for('tavern-sprint.runtime')], undefined);
    await running.preload;
});

for (const mode of ['native', 'unaccepted', 'unsupported']) test(`startup avatar hints leave native templates intact: ${mode}`, async t => {
    const f = environment(t, { provider:mode === 'native' ? 'native' : 'tavern', accepted:mode !== 'unaccepted', supported:mode !== 'unsupported' });
    const running = f.start(); await running.plan; await running.preload;
    for (const id of templates) {
        const image = cloneAvatar(f.document, id);
        assert.equal(image.getAttribute('loading'), 'eager');
        assert.equal(image.getAttribute('decoding'), 'auto');
    }
});

test('runtime activation adopts early hints without resetting existing clones or restoration metadata', async t => {
    const f = environment(t), running = f.start(); await running.plan; await running.preload;
    const image = cloneAvatar(f.document, templates[0]);
    const original = image.getAttribute('data-tavern-sprint-avatar');
    const instance = f.globals[Symbol.for('tavern-sprint.avatar-hints')];
    const runtime = installRuntime({ ...f, providers:{lazyAvatars:'tavern'} });
    assert.equal(f.globals[Symbol.for('tavern-sprint.avatar-hints')], instance);
    assert.equal(runtime.snapshot().metrics.avatarTemplates, 3);
    await runtime.dispose({ preserveAvatarHints:true });
    assert.equal(image.getAttribute('loading'), 'lazy');
    const settled = installRuntime({ ...f, providers:{lazyAvatars:'tavern'}, activationSettled:true });
    assert.equal(f.globals[Symbol.for('tavern-sprint.avatar-hints')], instance);
    assert.equal(image.getAttribute('data-tavern-sprint-avatar'), original);
    await settled.dispose();
    assert.equal(image.getAttribute('loading'), 'eager');
    assert.equal(image.getAttribute('decoding'), 'auto');
    assert.equal(f.document.querySelector('[data-tavern-sprint-avatar]'), null);
});

test('consent revocation restores early templates and clones even before runtime installation', async t => {
    const f = environment(t), running = f.start(); await running.plan; await running.preload;
    const image = cloneAvatar(f.document, templates[1]);
    assert.equal(image.getAttribute('loading'), 'lazy');
    await stopConsentFeatures(f.globals);
    assert.equal(image.getAttribute('loading'), 'eager');
    assert.equal(image.getAttribute('decoding'), 'auto');
    assert.equal(f.document.querySelector('[data-tavern-sprint-avatar]'), null);
});

test('settled provider conflicts release early hints instead of overwriting another owner', async t => {
    const f = environment(t), running = f.start(); await running.plan; await running.preload;
    const image = cloneAvatar(f.document, templates[2]);
    assert.equal(image.getAttribute('loading'), 'lazy');
    f.globals.__baiBaiToolkitExtensionInstalled = { __baiBaiToolkitCharacterListAvatarLazyLoad:{enabled:true} };
    const runtime = installRuntime({ ...f, providers:{lazyAvatars:'tavern'}, activationSettled:true });
    assert.equal(runtime.snapshot().providers.lazyAvatars, 'baibaixiang');
    assert.equal(image.getAttribute('loading'), 'eager');
    assert.equal(f.document.querySelector('[data-tavern-sprint-avatar]'), null);
    await runtime.dispose();
});

function parserEnvironment(t) {
    const f = environment(t), markup = f.document.body.innerHTML;
    f.document.body.innerHTML = '';
    let state = 'loading';
    Object.defineProperty(f.document, 'readyState', { get:() => state });
    return { ...f, finish() {
        f.document.body.innerHTML = markup;
        state = 'interactive';
        f.document.dispatchEvent(new f.globals.Event('readystatechange'));
    } };
}
test('async head entry waits for template parsing without delaying core preloads', async t => {
    const f = parserEnvironment(t); f.plan.core = ['/core.js'];
    const append = f.document.head.append.bind(f.document.head);
    f.document.head.append = link => { append(link); queueMicrotask(() => link.dispatchEvent(new f.globals.Event('load'))); };
    let consumed = false;
    const running = f.start(); running.plan.then(() => { consumed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(consumed, false, 'native clone consumers wait until hints are ready');
    assert.equal(f.document.querySelector('link').getAttribute('href'), '/core.js');
    f.finish(); await running.plan; await running.preload;
    for (const id of templates) assert.equal(cloneAvatar(f.document, id).getAttribute('loading'), 'lazy');
});
test('revocation during template parsing cancels deferred hints without stranding startup', async t => {
    const f = parserEnvironment(t), running = f.start();
    await new Promise(resolve => setImmediate(resolve));
    await stopConsentFeatures(f.globals);
    await running.plan;
    f.finish(); await running.preload;
    for (const id of templates) assert.equal(cloneAvatar(f.document, id).getAttribute('loading'), 'eager');
    assert.equal(f.globals[Symbol.for('tavern-sprint.avatar-hints')], undefined);
});

test('leaving a page releases ownership without making deferred avatar clones eager', async t => {
    const f = environment(t), running = f.start(); await running.plan; await running.preload;
    const image = cloneAvatar(f.document, templates[0]);
    const runtime = installRuntime({ ...f, providers:{lazyAvatars:'tavern'}, activationSettled:true });
    f.globals.dispatchEvent(new f.globals.PageTransitionEvent('pagehide', { persisted:false }));
    assert.equal(f.globals[Symbol.for('tavern-sprint.avatar-hints')], undefined);
    assert.equal(image.getAttribute('loading'), 'lazy', 'discarded pages must not start offscreen image loads');
    assert.equal(image.getAttribute('decoding'), 'async');
    await runtime.dispose();
});
