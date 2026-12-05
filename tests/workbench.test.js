import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';
import { compactStatus, createSectionNavigation, installTheme } from '../frontend/workbench.js';
const t = value => value;
test('short states preserve observed distinctions and do not call ready features running', () => {
    assert.deepEqual(compactStatus({state:'inactive',label:'TavernSprint 未接管'},t),{label:'未启用',tone:'off'});
    assert.deepEqual(compactStatus({state:'active',label:'本页已启用'},t),{label:'运行中',tone:'running'});
    assert.deepEqual(compactStatus({state:'ready',label:'已就绪'},t),{label:'已就绪',tone:'running'});
    assert.deepEqual(compactStatus({state:'reload'},t),{label:'待刷新',tone:'warning'});
    assert.equal(compactStatus({state:'checking'},t).tone,'processing');
    assert.equal(compactStatus({state:'unavailable'},t).tone,'error');
    assert.equal(compactStatus({state:'external',label:'柏宝库运行中'},t).label,'柏宝库运行中');
});
test('peer navigation keeps input nodes and drafts; RTL arrows and selection callback are scoped', async () => {
    const dom=new JSDOM('<section><div id="a"><input></div><div id="b"></div></section>',{url:'https://example.test'});
    const document=dom.window.document, container=document.querySelector('section');
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});await i18n.setLanguage('ar');
    const input=document.querySelector('input');input.value='draft';const calls=[];
    const nav=createSectionNavigation({container,panes:[{id:'a',label:'A',element:document.querySelector('#a')},{id:'b',label:'B',element:document.querySelector('#b')}],i18n,onSelect:id=>calls.push(id)});
    nav.select('b');assert.equal(input.value,'draft');assert.equal(document.querySelector('#a').hidden,true);
    nav.buttons[1].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    assert.equal(nav.selected,'a');assert.equal(input,document.querySelector('input'));assert.deepEqual(calls,['a','b','a']);
    nav.dispose();dom.window.close();
});
test('theme is independently browser-local and host is the default; denied storage is reported',()=>{
    const dom=new JSDOM('<section><select></select><p></p></section>',{url:'https://example.test'});const panel=dom.window.document.querySelector('section');
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});
    const theme=installTheme({panel,select:panel.querySelector('select'),feedback:panel.querySelector('p'),i18n,globals:dom.window});
    assert.equal(panel.dataset.theme,'host');panel.querySelector('select').value='orange';panel.querySelector('select').dispatchEvent(new dom.window.Event('change'));
    assert.equal(panel.dataset.theme,'orange');assert.equal(dom.window.localStorage.getItem('tavernSprint.theme'),'orange');assert.equal(dom.window.localStorage.getItem('tavernSprint.language'),null);
    theme.dispose();dom.window.close();
});
test('blocked storage keeps host default and reports an unsaved theme without breaking controls',()=>{
    const dom=new JSDOM('<section><select></select><p></p></section>',{url:'https://example.test'});
    const panel=dom.window.document.querySelector('section');
    Object.defineProperty(dom.window,'localStorage',{get(){throw new Error('Storage blocked');}});
    const i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});
    const theme=installTheme({panel,select:panel.querySelector('select'),feedback:panel.querySelector('p'),i18n,globals:dom.window});
    assert.equal(panel.dataset.theme,'host');
    panel.querySelector('select').value='orange';panel.querySelector('select').dispatchEvent(new dom.window.Event('change'));
    assert.equal(panel.dataset.theme,'orange');assert.equal(panel.querySelector('p').dataset.tone,'warning');
    assert.ok(panel.querySelector('p').textContent);theme.dispose();dom.window.close();
});
test('module cards expose icons, titles and descriptions without a select and retain drafts across navigation',async()=>{
    const dom=new JSDOM('<section><div id="a"><input></div><div id="b"></div></section>',{url:'https://example.test'});
    const d=dom.window.document,container=d.querySelector('section'),i18n=createI18n({globals:dom.window,loadLocale:async()=>({})});
    const nav=createSectionNavigation({container,i18n,variant:'cards',panes:[{id:'a',label:'A',description:'First module',icon:'read',element:d.querySelector('#a')},{id:'b',label:'B',description:'Second module',icon:'cache',element:d.querySelector('#b')}]});
    assert.equal(container.querySelector('select'),null);assert.equal(container.querySelectorAll('.ts-module-nav button').length,2);
    assert.equal(nav.buttons[0].querySelector('strong').textContent,'A');assert.equal(nav.buttons[0].querySelector('small').textContent,'First module');assert.ok(nav.buttons[0].querySelector('svg[aria-hidden="true"]'));
    d.querySelector('input').value='draft';nav.select('b');await i18n.setLanguage('ar');nav.buttons[1].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
    assert.equal(nav.selected,'a');assert.equal(d.querySelector('input').value,'draft');nav.dispose();dom.window.close();
});
test('inline subnavigation never creates a mobile picker',()=>{
    const dom=new JSDOM('<section><div id="a"></div></section>'),container=dom.window.document.querySelector('section');
    const nav=createSectionNavigation({container,variant:'inline',panes:[{id:'a',label:'A',element:container.firstElementChild}]});
    assert.equal(container.querySelector('select'),null);assert.ok(container.querySelector('.ts-inline-nav'));nav.dispose();dom.window.close();
});

test('expanded navigation reveals peer panes without losing selection or input identity',()=>{
    const dom=new JSDOM('<section><div id="a"><input></div><div id="b"></div></section>');
    const container=dom.window.document.querySelector('section'), input=container.querySelector('input');
    const nav=createSectionNavigation({container,variant:'cards',panes:[{id:'a',label:'A',description:'A',icon:'read',element:container.querySelector('#a')},{id:'b',label:'B',description:'B',icon:'cache',element:container.querySelector('#b')}]});
    input.value='draft';nav.select('b');nav.setExpanded(true);
    assert.equal(container.querySelector('[role=tablist]').hidden,true);
    assert.ok([...container.querySelectorAll('#a,#b')].every(node=>!node.hidden && node.getAttribute('role')==='region'));
    nav.setExpanded(false);assert.equal(nav.selected,'b');assert.equal(container.querySelector('#a').hidden,true);
    assert.equal(container.querySelector('input'),input);assert.equal(input.value,'draft');
    nav.dispose();dom.window.close();
});

test('layout defaults to cards, persists locally, and reports denied storage without blocking the applied mode',async()=>{
    const {installLayout}=await import('../frontend/workbench.js');
    const dom=new JSDOM('<section><select></select><p></p></section>',{url:'https://example.test'});
    const panel=dom.window.document.querySelector('section'), select=panel.querySelector('select'),feedback=panel.querySelector('p');
    const modes=[], layout=installLayout({panel,select,feedback,globals:dom.window,onChange:mode=>modes.push(mode)});
    assert.equal(layout.value,'cards');select.value='flat';select.dispatchEvent(new dom.window.Event('change'));
    assert.equal(layout.value,'flat');assert.equal(dom.window.localStorage.getItem('tavernSprint.layout'),'flat');
    layout.dispose();
    const restored=installLayout({panel,select,feedback,globals:dom.window});assert.equal(restored.value,'flat');restored.dispose();
    Object.defineProperty(dom.window,'localStorage',{get(){throw Error('blocked');}});
    const blocked=installLayout({panel,select,feedback,globals:dom.window});assert.equal(blocked.value,'cards');
    select.value='flat';select.dispatchEvent(new dom.window.Event('change'));
    assert.equal(blocked.value,'flat');assert.equal(feedback.dataset.tone,'warning');assert.ok(feedback.textContent);
    blocked.dispose();dom.window.close();
});


test('partial warmup keeps its warning label instead of an unavailable or inactive badge', () => {
    assert.deepEqual(compactStatus({state:'warning',label:'部分预热未完成'},t),{label:'部分预热未完成',tone:'warning'});
    assert.deepEqual(compactStatus({state:'error',label:'预热失败'},t),{label:'预热失败',tone:'error'});
    assert.deepEqual(compactStatus({state:'processing',label:'正在预热 MVU'},t),{label:'正在预热 MVU',tone:'processing'});
});

test('narrow-panel tab rules wrap navigation instead of hiding pages in horizontal overflow', async t => {
    const { readFile } = await import('node:fs/promises');
    const dom = new JSDOM('<style></style>');
    t.after(() => dom.window.close());
    const document = dom.window.document;
    document.querySelector('style').textContent = (await readFile(new URL('../frontend/style.css', import.meta.url), 'utf8')).replace(/^@import.*$/gm, '');
    for (const selector of ['#tavern-sprint-settings .ts-overview', '#tavern-sprint-settings .ts-page-head']) {
        const header = [...document.styleSheets[0].cssRules].find(rule => rule.selectorText === selector);
        assert.equal(header.style.getPropertyValue('flex-wrap'), 'wrap');
    }
    const title = [...document.styleSheets[0].cssRules].find(rule => rule.selectorText === '#tavern-sprint-settings .inline-drawer-header>b').style;
    assert.equal(title.getPropertyValue('min-width'), '0');
    assert.equal(title.getPropertyValue('overflow-wrap'), 'anywhere');
    const narrow = [...document.styleSheets[0].cssRules].find(rule => rule.conditionText === 'tavern-sprint (max-width:759px)');
    const rules = [...narrow.cssRules];
    const tabs = rules.find(rule => rule.selectorText === '#tavern-sprint-settings .ts-tabs').style;
    const button = rules.find(rule => rule.selectorText === '#tavern-sprint-settings .ts-tabs button').style;
    assert.equal(tabs.getPropertyValue('flex-wrap'), 'wrap');
    assert.notEqual(tabs.getPropertyValue('overflow-x'), 'auto');
    assert.equal(button.getPropertyValue('white-space'), 'normal');
    assert.equal(button.getPropertyValue('max-width'), '100%');
    const smallRules = [...document.styleSheets[0].cssRules].filter(rule => rule.conditionText === 'tavern-sprint (max-width:420px)').flatMap(rule => [...rule.cssRules]);
    const summary = smallRules.find(rule => rule.selectorText === '#tavern-sprint-settings .ts-update-summary').style;
    assert.equal(summary.getPropertyValue('grid-template-columns'), 'minmax(0,1fr) max-content');
});
