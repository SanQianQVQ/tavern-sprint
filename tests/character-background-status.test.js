import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { prepareCharacterBackground, readBackgroundCharacterCatalog, deferCharacterExtensions } from '../frontend/character-background.js';

async function setup(t, fetchImpl) {
    const dom = new JSDOM('<div id="rightNavHolder"><button class="drawer-toggle"></button><nav id="right-nav-panel" class="closedDrawer"><button id="rm_button_characters"></button><div id="rm_ch_create_block"></div><div id="rm_characters_block" style="display:none"></div></nav></div><div id="sheld"><div id="chat"></div></div>', { url: 'http://localhost/' });
    const globals = dom.window;
    globals.__tavernSprintPlan = Promise.resolve({ providers: { characterCatalog: 'tavern' }, capabilities: { characterCatalog: { supported: true, background: true } } });
    const gate = await prepareCharacterBackground({ globals });
    t.after(() => { gate.dispose(); dom.window.close(); });
    const result = await readBackgroundCharacterCatalog({}, { globals, fetchImpl });
    return { globals, gate, result, document: globals.document };
}
const first = () => Response.json({ state: 'building', complete: false, inventoryVersion: 'v', inventory: ['a.png'], readyCount: 1, items: [{ id: 'a.png', revision: 'r', summary: { avatar: 'a.png', name: 'A', shallow: true } }], nextOffset: 1, progress: { done: 1, total: 2 }, errors: [] });

test('background startup is visible in the chat while the character drawer is closed, and opens its details', async t => {
    const { gate, document } = await setup(t, async () => first());
    const banner = document.querySelector('#tavern-sprint-character-status');
    assert.ok(banner, 'A closed character drawer must not hide the startup state');
    assert.equal(banner.parentElement.id, 'sheld');
    assert.match(banner.textContent, /1\/2/);
    assert.match(banner.textContent, /扩展.*稍后/);
    let toggles = 0, selections = 0;
    document.querySelector('#rm_button_characters').onclick = () => {
        selections++; document.querySelector('#rm_ch_create_block').style.display = 'none';
        document.querySelector('#rm_characters_block').style.display = 'flex';
    };
    document.querySelector('.drawer-toggle').onclick = () => {
        assert.equal(document.querySelector('#rm_ch_create_block').style.display, 'none', 'Hide the giant editor before opening its drawer');
        toggles++; document.querySelector('nav').className = 'openDrawer';
    };
    let outsidePresses = 0;
    document.documentElement.addEventListener('mousedown', () => outsidePresses++);
    banner.querySelector('button').dispatchEvent(new document.defaultView.MouseEvent('mousedown', { bubbles: true }));
    banner.querySelector('button').click();
    banner.querySelector('button').click();
    assert.equal(toggles, 1, 'Do not close an already open drawer');
    assert.equal(selections, 1, 'Do not reset an already open directory');
    assert.equal(outsidePresses, 0, 'The progress control is not an outside-drawer dismissal');
    assert.equal(document.querySelector('#tavern-sprint-character-background details').open, true);
    gate.dispose();
    assert.equal(document.querySelector('#tavern-sprint-character-status'), null);
});

test('chat startup status stays through deferred extension initialization, then leaves the chat', async t => {
    let requests = 0;
    const { globals, gate, result, document } = await setup(t, async (_url, init) => {
        if (++requests === 1) return first();
        return Response.json({ state: 'ready', complete: true, inventoryVersion: 'v', readyCount: 1, items: [], nextOffset: 1, progress: { done: 1, total: 1 }, errors: [], ...(JSON.parse(init.body).finalize ? { manifest: [{ id: 'a.png', revision: 'r' }] } : {}) });
    });
    let release, started;
    const holding = new Promise(resolve => { release = resolve; });
    const starting = new Promise(resolve => { started = resolve; });
    deferCharacterExtensions(async () => { started(); await holding; }, { globals });
    await gate.attach({ characters: result.data, normalize: x => x, render: async () => {}, commitComplete: async () => {} });
    await gate.ready;
    const finishing = gate.finishStartup({ hide: async () => {} });
    await starting;
    assert.match(document.querySelector('#tavern-sprint-character-status').textContent, /正在启动扩展/);
    release(); await finishing;
    assert.equal(document.querySelector('#tavern-sprint-character-status'), null);
    assert.match(document.querySelector('#tavern-sprint-character-background').textContent, /扩展已启动/);
});

test('background errors remain visible in the chat and are rendered as text', async t => {
    let requests = 0;
    const { gate, result, document } = await setup(t, async () => ++requests === 1 ? first() : Response.json({}, { status: 503 }));
    await gate.attach({ characters: result.data, normalize: x => x, render: async () => {}, commitComplete: async () => {} });
    await assert.rejects(gate.ready, /503/);
    const banner = document.querySelector('#tavern-sprint-character-status');
    assert.match(banner.textContent, /503/);
    assert.equal(banner.dataset.state, 'error');
});
