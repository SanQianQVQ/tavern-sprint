import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';

const core = { features: ['worldCache'], takeovers: [], skippedExtensions: [] };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function mount(t, { onApply = async () => {}, locale = 'zh-CN' } = {}) {
    const dom = new JSDOM('<button id="before">Previous focus</button>');
    t.after(() => dom.window.close());
    const { document, Event, HTMLDialogElement } = dom.window;
    // JSDOM lacks the native dialog top layer; exercise the UI against the same open state.
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    const i18n = createI18n({
        globals: dom.window,
        loadLocale: async code => JSON.parse(await readFile(new URL(`../frontend/locales/${code}.json`, import.meta.url))),
    });
    await i18n.setLanguage(locale);
    const actions = { applies: [], reloads: 0, closes: 0 };
    const before = document.querySelector('#before');
    before.focus();
    const { createOnboardingUi } = await import('../frontend/onboarding-ui.js');
    assert.equal(typeof createOnboardingUi, 'function');
    const ui = createOnboardingUi({
        document, i18n,
        onApply(ids) { actions.applies.push(ids); return onApply(); },
        onReload() { actions.reloads++; },
        onClose() { actions.closes++; },
    });
    const dialog = () => document.querySelector('dialog.ts-onboarding-dialog');
    const query = selector => dialog().querySelector(selector);
    const primary = () => query('[data-action="primary"]');
    const secondary = () => query('[data-action="secondary"]');
    const view = () => query('[data-view]:not([hidden])').dataset.view;
    const cancel = () => dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
    return { ui, dialog, document, before, i18n, actions, query, primary, secondary, view, cancel };
}

test('the direct offer submits once and only exposes manual reload after confirmed persistence', async t => {
    let confirm;
    const { ui, actions, view, primary, dialog, document, query, cancel } = await mount(t, {
        onApply: () => new Promise(resolve => { confirm = resolve; }),
    });
    ui.open(core);
    assert.equal(view(), 'offer');
    assert.equal(document.activeElement, query('h2'));
    primary().click();
    primary().click();
    cancel();
    assert.deepEqual(actions, { applies: [[]], reloads: 0, closes: 0 });
    assert.equal(dialog().open, true);
    assert.equal(view(), 'offer');
    confirm();
    await flush();
    assert.equal(view(), 'saved');
    assert.equal(document.activeElement, query('h2'));
    assert.equal(actions.reloads, 0);
    primary().click();
    assert.equal(actions.reloads, 1);
});

test('unavailable options are not preselected and returning to the offer preserves an opt-out', async t => {
    const { ui, actions, view, primary, secondary, query, dialog } = await mount(t);
    ui.open({
        ...core,
        takeovers: [{ id: 'characters', available: true }, { id: 'settings', available: false }],
    });
    primary().click();
    assert.equal(view(), 'ownership');
    assert.deepEqual([...dialog().querySelectorAll('[data-owner]:not([hidden])')].map(group => group.dataset.owner), ['library']);
    const characters = query('[value="characters"]');
    const settings = query('[value="settings"]');
    assert.equal(characters.checked, true);
    assert.equal(settings.checked, false);
    assert.equal(settings.disabled, true);
    assert.match(settings.closest('label').textContent, /当前不可用/);
    assert.equal(query('[data-takeover="avatars"]').hidden, true);
    characters.click();
    secondary().click();
    assert.equal(view(), 'offer');
    primary().click();
    assert.equal(characters.checked, false);
    settings.checked = true; // "checked" alone must not make an unavailable row eligible.
    primary().click();
    assert.deepEqual(actions.applies, [[]]);
    await flush();
    assert.equal(query('[data-confirmed]').hidden, true);
});

test('available items from both companions are preselected but only confirmed selections are applied', async t => {
    const { ui, actions, view, primary, query, dialog } = await mount(t);
    ui.open({ ...core, takeovers: [
        { id: 'characters', available: true }, { id: 'settings', available: true },
        { id: 'avatars', available: true }, { id: 'rendering', available: true },
    ] });
    primary().click();
    assert.equal(view(), 'ownership');
    assert.deepEqual([...dialog().querySelectorAll('input:checked')].map(input => input.value),
        ['characters', 'settings', 'avatars', 'rendering']);
    assert.deepEqual(actions.applies, []);
    query('[value="settings"]').click();
    primary().click();
    assert.deepEqual(actions.applies, [['characters', 'avatars', 'rendering']]);
});

test('offer skip and Escape preserve settings and restore the prior focus', async t => {
    const { ui, actions, primary, secondary, before, document, dialog, cancel } = await mount(t);
    const plan = { ...core, takeovers: [{ id: 'rendering', available: true }] };
    ui.open(plan);
    secondary().click();
    assert.equal(dialog(), null);
    assert.equal(document.activeElement, before);
    ui.open(plan);
    primary().click();
    cancel();
    assert.equal(dialog(), null);
    assert.equal(document.activeElement, before);
    assert.deepEqual(actions, { applies: [], reloads: 0, closes: 2 });
});

test('save failure stays in the dialog and allows retry without reselecting', async t => {
    let fail = true;
    const { ui, actions, view, primary, secondary, query, dialog } = await mount(t, {
        onApply: async () => { if (fail) throw new Error('offline'); },
    });
    ui.open({ ...core, takeovers: [{ id: 'rendering', available: true }] });
    primary().click();
    primary().click();
    await flush();
    assert.equal(view(), 'ownership');
    assert.match(query('[role="alert"]').textContent, /重试/);
    assert.equal(actions.reloads, 0);
    fail = false;
    primary().click();
    await flush();
    assert.deepEqual(actions.applies, [['rendering'], ['rendering']]);
    assert.equal(view(), 'saved');
    secondary().click();
    assert.equal(dialog(), null);
    assert.equal(actions.reloads, 0);
});

test('a stale plan replacement clears stale choices and goes back to review', async t => {
    const { ui, actions, view, primary, query } = await mount(t, {
        onApply: async () => {
            ui.update({ ...core, takeovers: [{ id: 'rendering', available: false }] });
            throw new Error('stale');
        },
    });
    ui.open({ ...core, takeovers: [{ id: 'rendering', available: true }] });
    primary().click();
    primary().click();
    await flush();
    assert.equal(view(), 'offer');
    assert.match(query('[role="alert"]').textContent, /再确认/);
    primary().click();
    assert.equal(query('[value="rendering"]').checked, false);
    assert.equal(query('[value="rendering"]').disabled, true);
    assert.deepEqual(actions.applies, [['rendering']]);
});

test('dependent features use the actual plan and remain accurate across language changes', async t => {
    const { ui, i18n, dialog, query, primary } = await mount(t, { locale: 'en' });
    ui.open({ ...core, features: ['silencePreload'], skippedExtensions: ['littleWhiteBoxPreload'] });
    assert.match(query('[data-addons]').textContent, /Silence audio acceleration/);
    assert.match(query('[data-skipped]').textContent, /小白X asset preloading/);
    assert.doesNotMatch(query('[data-skipped]').textContent, /installed/);
    await i18n.setLanguage('ar');
    assert.equal(dialog().dir, 'rtl');
    assert.match(query('[data-addons]').textContent, /تسريع صوت Silence/);
    await i18n.setLanguage('zh-CN');
    primary().click();
    await flush();
    assert.match(query('[data-saved-addons]').textContent, /Silence 音频加速/);
    assert.doesNotMatch(query('[data-saved-addons]').textContent, /小白X/);
});
