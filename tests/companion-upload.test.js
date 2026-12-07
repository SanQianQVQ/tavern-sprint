import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { installCompanionControls } from '../frontend/runtime.js';
import { createChatUploadOwnership } from '../frontend/companion-upload.js';

test('chat upload leaves BaiBai Toolkit alone until a saved takeover, then restores its unchanged preference', () => {
    let enabled = true;
    const isEnabled = () => enabled;
    const wrappedFetch = () => {};
    wrappedFetch.__baiBaiToolkitSaveRequestGzipFetchPatched = true;
    const hook = { isEnabled, wrappedFetch, originalFetch() {} };
    const globals = { __baiBaiToolkitSaveRequestGzipFetchPatched:hook };
    const ownership = createChatUploadOwnership({globals});
    assert.deepEqual(ownership.sync(false),{installed:true,available:true,owned:false});
    assert.equal(hook.isEnabled,isEnabled);
    assert.equal(ownership.sync(true).owned,true);
    assert.equal(hook.isEnabled(),false);
    enabled = false;
    ownership.release();
    assert.equal(hook.isEnabled,isEnabled);
    assert.equal(hook.isEnabled(),false);
});

test('an installed but incompatible chat upload hook is never taken over', () => {
    const globals = { __baiBaiToolkitExtensionInstalled:{} };
    const ownership = createChatUploadOwnership({globals});
    assert.deepEqual(ownership.sync(true),{installed:true,available:false,owned:false});
});

test('the managed chat upload row preserves the real BaiBai Toolkit checkbox on release', t => {
    const id = 'bai_bai_toolkit_save_request_gzip_enabled';
    const {window} = new JSDOM(`<div id="extensions_settings2"><label><input id="${id}" type="checkbox" checked></label></div>`);
    t.after(() => window.close());
    const input = window.document.getElementById(id);
    const row = input.closest('label');
    const controls = installCompanionControls({globals:window,i18n:{t:key=>key,subscribe:()=>()=>{}}});
    t.after(controls.dispose);
    controls.update({chatUpload:{owned:true}});
    assert.equal(input.hidden,true);
    assert.equal(input.checked,true);
    assert.equal(row.querySelector('[data-tavern-sprint-display]').checked,true);
    assert.match(row.title,/传输压缩/);
    controls.update({chatUpload:{owned:false}});
    assert.equal(input.hidden,false);
    assert.equal(input.checked,true);
});
