import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';
const { createChatRenderStatus } = await import('../frontend/chat-render-status.js').catch(() => ({}));

test('chat loading status keeps draft input usable and removes itself when ready', t => {
    assert.equal(typeof createChatRenderStatus, 'function');
    const dom = new JSDOM('<div id="sheld"><div id="chat"></div><form><div id="send_form"><textarea id="send_textarea">draft</textarea></div></form></div>');
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const view = createChatRenderStatus({ globals: dom.window, document });
    view.update({ loading: true, completed: 2, total: 10 });
    const status = document.querySelector('[data-tavern-sprint-chat-status]');
    assert.ok(status);
    assert.equal(status.getAttribute('role'), 'status');
    assert.match(status.textContent, /2\/10/);
    assert.equal(document.querySelector('#send_textarea').value, 'draft');
    assert.equal(document.querySelector('#send_textarea').disabled, false);
    view.update({ loading: true, completed: 4, total: 10 });
    assert.equal(document.querySelector('[data-tavern-sprint-chat-status]'), status);
    assert.match(status.textContent, /4\/10/);
    view.update({ loading: false, completed: 10, total: 10 });
    assert.equal(status.isConnected, false);
    view.dispose();
});

test('chat loading status follows language changes and releases bindings when disposed', async t => {
    assert.equal(typeof createChatRenderStatus, 'function');
    const dom = new JSDOM('<div id="send_form"></div>');
    t.after(() => dom.window.close());
    const key = '已准备 {0}/{1} 条消息';
    const i18n = createI18n({ globals: dom.window, loadLocale: code => ({ [key]: code === 'fr' ? '{0}/{1} messages prêts' : '{0}/{1} messages ready' }) });
    await i18n.setLanguage('en');
    const view = createChatRenderStatus({ globals: dom.window, document: dom.window.document, i18n });
    view.update({ loading: true, completed: 1, total: 3 });
    const node = dom.window.document.querySelector('[data-tavern-sprint-chat-status]');
    assert.equal(node.textContent, '1/3 messages ready');
    await i18n.setLanguage('fr');
    assert.equal(node.textContent, '1/3 messages prêts');
    view.dispose();
    view.update({ loading: true, completed: 2, total: 3 });
    assert.equal(dom.window.document.querySelector('[data-tavern-sprint-chat-status]'), null);
});
