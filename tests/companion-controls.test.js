import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';
import * as runtime from '../frontend/runtime.js';
import { reconcileToolkitOwnership } from '../frontend/startup.js';
const ids={lazyAvatars:'bai_bai_toolkit_character_list_avatar_lazy_load_enabled',chatRendering:'bai_bai_toolkit_long_chat_dom_render_optimization_enabled',settings:'bai_bai_toolkit_baibaoku_settings_acceleration_enabled',themes:'bai_bai_toolkit_baibaoku_lazy_theme_loading_enabled',characters:'bai_bai_toolkit_fast_character_list_enabled'};
function fixture() {
    const dom=new JSDOM('<div id="extensions_settings2"></div>',{url:'https://tavern.test'}),globals=dom.window,hints=[];
    const root=globals.document.getElementById('extensions_settings2');
    for(const [name,id] of Object.entries(ids)) root.insertAdjacentHTML('beforeend',`<label for="${id}" title="Original help"><input type="checkbox" id="${id}"><span>${name}</span></label>`);
    root.insertAdjacentHTML('beforeend','<label><input id="unrelated" type="checkbox">Unrelated setting</label>');
    assert.equal(typeof runtime.installCompanionControls,'function');
    const controls=runtime.installCompanionControls({globals,i18n:createI18n({globals}),onHint:message=>hints.push(message)});
    return {globals,root,hints,controls,close(){controls.dispose();globals.close();}};
}
test('managed controls show separate checked disabled presentation while real settings stay off',()=>{
    const f=fixture();try {
        let writes=0;
        for(const input of f.root.querySelectorAll('input'))input.addEventListener('input',()=>writes++);
        f.controls.update({lazyAvatars:{owned:true},chatRendering:{owned:true},settings:{owned:true,features:['设置保存队列','预设正文按需加载']},characters:{owned:true}});
        for(const [name,id] of Object.entries(ids)) {
            const input=f.globals.document.getElementById(id),row=input.closest('label');
            assert.equal(input.checked,false);assert.equal(input.disabled,false);assert.equal(input.hidden,true);
            const display=row.querySelector('[data-tavern-sprint-display]');
            assert.equal(display.checked,true);assert.equal(display.disabled,true);assert.equal(display.id,'');assert.equal(display.name,'');
            assert.equal(row.dataset.tavernSprintManaged,name);assert.match(row.textContent,/TavernSprint/);
        }
        assert.match(f.globals.document.getElementById(ids.themes).closest('label').textContent,/依赖.*关闭/);
        assert.equal(writes,0);assert.equal(f.globals.document.getElementById('unrelated').hidden,false);
    } finally {f.close();}
});
test('managed rows block pointer and keyboard activation with a host hint, not companion writes',()=>{
    const f=fixture();try {
        f.controls.update({settings:{owned:true,features:['设置保存队列','预设正文按需加载']}});
        const input=f.globals.document.getElementById(ids.settings),row=input.closest('label');let writes=0;
        input.addEventListener('input',()=>writes++);
        row.click();row.focus();row.dispatchEvent(new f.globals.KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));
        assert.equal(f.globals.document.activeElement,row);assert.equal(writes,0);assert.equal(input.checked,false);
        assert.equal(f.hints.length,2);assert.match(f.hints[0],/设置保存队列.*预设正文按需加载/);
        assert.match(f.hints[0],/柏宝库/);
        f.globals.document.getElementById('unrelated').click();assert.equal(f.globals.document.getElementById('unrelated').checked,true);
    } finally {f.close();}
});
test('Sprint reconciliation can use a locked real control without persisting the display checkbox',()=>{
    const f=fixture();try {
        const input=f.globals.document.getElementById(ids.lazyAvatars),live={enabled:false},settings={characterListAvatarLazyLoadEnabled:false};
        f.globals.__baiBaiToolkitExtensionInstalled={__baiBaiToolkitCharacterListAvatarLazyLoad:live};
        f.globals.extension_settings={baiBaiToolkit:{...settings}};
        input.addEventListener('input',()=>{settings.characterListAvatarLazyLoadEnabled=input.checked;Object.assign(f.globals.extension_settings.baiBaiToolkit,settings);live.enabled=input.checked;});
        f.controls.update({lazyAvatars:{owned:true}});
        reconcileToolkitOwnership({lazyAvatars:'baibaixiang'},{globals:f.globals});
        assert.equal(live.enabled,true);assert.equal(settings.characterListAvatarLazyLoadEnabled,true);
        f.controls.update({});assert.equal(input.hidden,false);assert.equal(input.checked,true);assert.equal(input.closest('label').querySelector('[data-tavern-sprint-display]'),null);
        reconcileToolkitOwnership({lazyAvatars:'tavern'},{globals:f.globals});f.controls.update({lazyAvatars:{owned:true}});
        assert.equal(input.checked,false);assert.equal(settings.characterListAvatarLazyLoadEnabled,false);
    } finally {f.close();}
});
test('late companion controls inherit locks and disposal restores attributes without changing real flags',async()=>{
    const f=fixture();try {
        const old=f.globals.document.getElementById(ids.lazyAvatars).closest('label');old.remove();
        f.controls.update({lazyAvatars:{owned:true,pending:true}});
        f.root.insertAdjacentHTML('beforeend',`<label for="${ids.lazyAvatars}" title="Late help"><input id="${ids.lazyAvatars}" type="checkbox">Avatar</label>`);
        await Promise.resolve();
        const input=f.globals.document.getElementById(ids.lazyAvatars),row=input.closest('label');
        assert.equal(input.hidden,true);assert.match(row.textContent,/待刷新/);
        f.controls.dispose();assert.equal(input.hidden,false);assert.equal(input.checked,false);assert.equal(row.getAttribute('tabindex'),null);assert.equal(row.title,'Late help');
    } finally {f.close();}
});
