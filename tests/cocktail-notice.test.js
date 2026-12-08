import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { bootConsent } from '../frontend/consent-bootstrap.js';
import { createI18n } from '../frontend/i18n.js';
import { TERMS_VERSION } from '../shared/terms.js';

const noticeSelector = '#ts-cocktail-compatibility[open]';
const receipt = 'tavernSprint.cocktailCompatibilityNotice.v1';

async function start(t, {
    version = '0.1.17', enabled = true, loaded = true, installed = true,
    accepted = true, mode = 'frontend', scope = 'fixture', handle = 'alice', accountsEnabled, storage, offerOnboarding = () => false,
} = {}) {
    const { window } = new JSDOM('<button id="before">Previous focus</button>', { url:'https://silly.test/' });
    t.after(() => window.close());
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    if (storage) Object.defineProperty(window, 'localStorage', {value:storage});
    else storage = window.localStorage;
    window[Symbol.for('tavernSprint.i18n')] = createI18n({ globals:window, loadLocale:async () => ({}) });
    // Drive the same APP_READY / idle boundary without depending on real timer durations.
    let ready;
    const queue = [];
    window.requestIdleCallback = fn => queue.push(fn);
    const runtime = new window.AbortController();
    window[Symbol.for('tavern-sprint.runtime')] = { configurationSignal:runtime.signal };
    if (loaded === 'regex') window.__stRegexRefreshOptimizer = {};
    else if (loaded) window.__stChatRenderOptimizer = {};
    else window.__stChatRenderOptimizerLoaded = true;
    const context = {
        eventTypes:{ APP_READY:'ready' }, eventSource:{ once(type, fn) { assert.equal(type, 'ready'); ready = fn; } },
        extensionSettings:{}, accountStorage:{
            getItem() { assert.fail('notice must not read native account storage'); },
            setItem() { assert.fail('notice must not write native account settings'); },
        },
    };
    window.SillyTavern = { getContext:() => context };
    window.fetch = () => assert.fail('unexpected request');
    let registryReads = 0, userModuleReads = 0;
    const registry = {
        findExtension(name) { assert.equal(name, 'cocktail'); return installed ? { name:'third-party/cocktail', enabled } : null; },
        getExtensionManifest(name) { assert.equal(name, 'third-party/cocktail'); return { version }; },
    };
    await bootConsent({
        globals:window,
        read:async () => ({ accepted, deploymentAccepted:true, mode, version:TERMS_VERSION, scope, activation:{ state:'active' } }),
        activate:async () => {},
        suspend:async () => ({ reloadRequired:false }),
        loadRegistry:async () => { registryReads++; return registry; },
        loadUser:async () => {
            userModuleReads++;
            return { accountsEnabled, currentUser:handle ? { handle } : null, getCurrentUserHandle:() => handle || 'default-user' };
        },
        loadOnboarding:async () => ({ offerOnboarding }),
    });
    const before = window.document.getElementById('before');
    before.focus();
    return {
        window, runtime, storage, before,
        registryReads:() => registryReads, userModuleReads:() => userModuleReads,
        notice:() => window.document.querySelector(noticeSelector),
        async appReady() {
            ready?.();
            assert.ok(!window.document.querySelector(noticeSelector));
            for (const run of queue) run();
            await new Promise(resolve => setImmediate(resolve));
        },
    };
}

test('only an enabled and initialized affected Cocktail version produces a notice', async t => {
    for (const conditions of [
        { version:'0.1.18' }, { version:'1.0.0' }, { version:'0.1.17-dev' }, { version:null },
        { installed:false }, { enabled:false }, { loaded:false }, { accepted:false }, { handle:null },
        { handle:null, accountsEnabled:true },
    ]) {
        const app = await start(t, conditions);
        await app.appReady();
        assert.equal(app.notice(), null, JSON.stringify(conditions));
        assert.equal(app.storage.length, 0);
        if (conditions.loaded === false || conditions.accepted === false) assert.equal(app.registryReads(), 0);
    }
});

test('browser acknowledgment is immediate and isolated by the actual frontend account', async t => {
    const first = await start(t, { version:'0.1.0' });
    await first.appReady();
    assert.match(first.notice().textContent, /0\.1\.0/);
    assert.equal(first.window.document.activeElement, first.notice().querySelector('h2'));
    const details = first.notice().querySelector('[data-action="secondary"]');
    assert.equal(decodeURIComponent(details.hash), '#与鸡尾酒一同使用');
    assert.equal(first.storage.length, 0);
    first.notice().querySelector('[data-action="primary"]').click();
    assert.equal(first.storage.getItem(receipt + ':frontend:alice'), 'true');
    assert.equal(first.notice(), null);
    assert.equal(first.window.document.activeElement, first.before);

    const sameAccount = await start(t, { storage:first.storage });
    await sameAccount.appReady();
    assert.equal(sameAccount.notice(), null);
    assert.equal(sameAccount.registryReads(), 0);

    const anotherAccount = await start(t, { storage:first.storage, handle:'bob', loaded:'regex' });
    await anotherAccount.appReady();
    assert.match(anotherAccount.notice().textContent, /0\.1\.17/);
    anotherAccount.notice().dispatchEvent(new anotherAccount.window.Event('cancel', { cancelable:true }));
    assert.equal(anotherAccount.notice(), null);
    assert.equal(anotherAccount.storage.getItem(receipt + ':frontend:bob'), null);
});

test('first-run onboarding owns the modal until dismissal; account changes retire the notice', async t => {
    let dismiss;
    const app = await start(t, { mode:'server', offerOnboarding(args) {
        dismiss = args.onDismiss;
        return true;
    } });
    await app.appReady();
    assert.equal(app.notice(), null);
    assert.equal(app.registryReads(), 0);
    dismiss();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(app.notice());
    app.runtime.abort();
    assert.equal(app.notice(), null);
    assert.equal(app.storage.length, 0);
});

test('server mode scopes the same browser to the server-confirmed account without reading the user module', async t => {
    const first = await start(t, { mode:'server', scope:'scope-a', handle:null });
    await first.appReady();
    assert.ok(first.notice());
    first.notice().querySelector('[data-action="primary"]').click();
    assert.equal(first.storage.getItem(receipt + ':server:scope-a'), 'true');
    assert.equal(first.userModuleReads(), 0);

    const same = await start(t, { mode:'server', scope:'scope-a', storage:first.storage });
    await same.appReady();
    assert.equal(same.notice(), null);

    const other = await start(t, { mode:'server', scope:'scope-b', storage:first.storage });
    await other.appReady();
    assert.ok(other.notice());
    assert.equal(other.userModuleReads(), 0);
});

test('frontend-only single-user mode uses the host default account without a currentUser object', async t => {
    const app = await start(t, { accountsEnabled:false, handle:null });
    await app.appReady();
    assert.ok(app.notice());
    app.notice().querySelector('[data-action="primary"]').click();
    assert.equal(app.storage.getItem(receipt + ':frontend:default-user'), 'true');

    const sameAccount = await start(t, { accountsEnabled:false, handle:null, storage:app.storage });
    await sameAccount.appReady();
    assert.equal(sameAccount.notice(), null);
});
