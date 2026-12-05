import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const api = await import('../frontend/chat-progress-preference.js').catch(() => ({}));
function setup(t) {
    const dom = new JSDOM('<select></select><p></p>', { url: 'https://example.test' });
    t.after(() => dom.window.close());
    return { dom, globals: dom.window, select: dom.window.document.querySelector('select'), feedback: dom.window.document.querySelector('p') };
}
test('progress preference defaults to C and offers A/B/C plus off without saving feature settings', t => {
    assert.equal(typeof api.installChatProgressPreference, 'function');
    const env = setup(t), events = [];
    env.globals.addEventListener('tavern-sprint:chat-progress-style', e => events.push(e.detail));
    const control = api.installChatProgressPreference(env);t.after(() => control.dispose());
    assert.equal(env.select.value, 'overlay');
    assert.deepEqual([...env.select.options].map(x => x.value), ['inline', 'toast', 'overlay', 'off']);
    env.select.value = 'toast';env.select.dispatchEvent(new env.globals.Event('change'));
    assert.equal(env.globals.localStorage.getItem('tavernSprint.chatProgressStyle'), 'toast');
    assert.equal(api.readChatProgressStyle(env.globals), 'toast');
    assert.deepEqual(events, ['toast']);
    assert.equal(env.globals.localStorage.length, 1);
    env.select.value = 'off'; env.select.dispatchEvent(new env.globals.Event('change'));
    assert.equal(api.readChatProgressStyle(env.globals), 'off');
});
test('invalid or blocked storage uses C; an unsaved selection still applies and is reported', t => {
    assert.equal(typeof api.readChatProgressStyle, 'function');
    const env = setup(t);env.globals.localStorage.setItem('tavernSprint.chatProgressStyle', 'other');
    assert.equal(api.readChatProgressStyle(env.globals), 'overlay');
    Object.defineProperty(env.globals, 'localStorage', { get() { throw Error('blocked'); } });
    const events=[];env.globals.addEventListener('tavern-sprint:chat-progress-style', e=>events.push(e.detail));
    const control=api.installChatProgressPreference(env);t.after(()=>control.dispose());
    env.select.value='inline';env.select.dispatchEvent(new env.globals.Event('change'));
    assert.deepEqual(events,['inline']);assert.equal(env.feedback.dataset.tone,'warning');assert.ok(env.feedback.textContent);
});
