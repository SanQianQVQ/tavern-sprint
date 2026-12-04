import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const moduleUrl = new URL('../frontend/i18n.js', import.meta.url);
test('language selection honors explicit settings and Chinese script variants', async () => {
    const { resolveLocale } = await import(moduleUrl);
    for (const [input, expected] of [
        [{ preference:'fr', tavern:'zh-CN', browser:['en-US'] },'fr'],
        [{ tavern:'pt-BR', browser:['en'] },'pt'],
        [{ browser:['de-DE','es-MX'] },'es'],
        [{ tavern:'de-DE', browser:['zh-CN'] },'zh-CN'],
        [{ tavern:'zh-Hant-HK' },'zh-TW'],
        [{ tavern:'zh_Hans_SG' },'zh-CN'],
        [{ tavern:'zh-TW' },'zh-TW'],
        [{ tavern:'ar-EG' },'ar'],
        [{ tavern:'ur-PK' },'ur'],
        [{ preference:'unknown', browser:['id-ID'] },'id'],
        [{},'en'],
    ]) assert.equal(resolveLocale(input),expected,JSON.stringify(input));
});

import { JSDOM } from 'jsdom';
import { createI18n } from '../frontend/i18n.js';
const packs = {
    en: { '保存设置':'Save settings', '后台索引 {0}/{1} · 完整目录依赖稍后启用':'Index {0}/{1}; extensions start later', '语言包加载失败，请重试。':'Language pack failed. Retry.' },
    fr: { '保存设置':'Enregistrer' },
    ar: { '保存设置':'حفظ الإعدادات' },
};
function environment(options = {}) {
    const dom = new JSDOM('<section id="panel"><button title="保存设置">保存设置</button><input value="draft"></section>', { url:'https://example.test/' });
    return { dom, i18n: createI18n({ globals:dom.window, loadLocale: code => packs[code], ...options }) };
}
test('translation bindings preserve nodes and drafts, use English fallback, and never parse interpolated HTML', async t => {
    const { dom, i18n } = environment(); t.after(() => dom.window.close());
    const panel = dom.window.document.querySelector('#panel'), button = panel.querySelector('button'), input = panel.querySelector('input');
    i18n.translateTree(panel);
    await i18n.setLanguage('fr', { persist:true });
    assert.equal(button.textContent,'Enregistrer'); assert.equal(button.title,'Enregistrer');
    assert.equal(dom.window.localStorage.getItem('tavernSprint.language'),'fr');
    assert.equal(dom.window.localStorage.getItem('language'),null);
    i18n.bindText(button, () => i18n.t`后台索引 ${'<img src=x>'}/${10} · 完整目录依赖稍后启用`);
    assert.equal(button.textContent,'Index <img src=x>/10; extensions start later');
    assert.equal(button.querySelector('img'),null);
    await i18n.setLanguage('ar'); assert.equal(i18n.direction,'rtl');
    assert.equal(panel.querySelector('input'),input); assert.equal(input.value,'draft');
});
test('failed locale loads preserve active language and can be retried', async t => {
    let fail = true;
    const { dom, i18n } = environment({ loadLocale: async code => { if(code==='fr' && fail) throw Error('offline'); return packs[code]; } }); t.after(() => dom.window.close());
    await i18n.setLanguage('en');
    await assert.rejects(i18n.setLanguage('fr',{persist:true}), /offline/);
    assert.equal(i18n.locale,'en'); assert.equal(dom.window.localStorage.getItem('tavernSprint.language'),null);
    fail=false; await i18n.setLanguage('fr'); assert.equal(i18n.t('保存设置'),'Enregistrer');
});
test('the latest selection wins when language loads finish out of order', async t => {
    let finish;
    const { dom, i18n } = environment({ loadLocale: code => code==='fr' ? new Promise(resolve => {finish=()=>resolve(packs.fr);}) : packs[code] }); t.after(() => dom.window.close());
    const first=i18n.setLanguage('fr',{persist:true}); await Promise.resolve();
    await i18n.setLanguage('ar',{persist:true}); finish(); await first;
    assert.equal(i18n.locale,'ar'); assert.equal(dom.window.localStorage.getItem('tavernSprint.language'),'ar');
});
test('blocked local storage reports unsaved preference while applying language', async t => {
    const { dom } = environment(); t.after(() => dom.window.close());
    Object.defineProperty(dom.window,'localStorage',{get(){throw new DOMException('Denied','SecurityError');}});
    const i18n=createI18n({globals:dom.window,loadLocale:code=>packs[code]});
    assert.deepEqual(await i18n.setLanguage('fr',{persist:true}),{applied:true,saved:false});
    assert.equal(i18n.locale,'fr');
});

test('shipped locale catalogs have complete keys and preserve interpolation parameters', async () => {
    const { LANGUAGES } = await import(moduleUrl);
    const source=JSON.parse(await fs.readFile(new URL('../frontend/locales/zh-CN.json',import.meta.url),'utf8'));
    const placeholders=value=>[...value.matchAll(/\{\d+\}/g)].map(match=>match[0]).sort();
    for(const code of Object.keys(LANGUAGES)) {
        const values=JSON.parse(await fs.readFile(new URL(`../frontend/locales/${code}.json`,import.meta.url),'utf8'));
        assert.deepEqual(Object.keys(values).sort(),Object.keys(source).sort(),code);
        for(const [key,value] of Object.entries(values)) {
            assert.equal(typeof value,'string',`${code}: ${key}`);
            assert.ok(value.trim(),`${code}: ${key}`);
            assert.deepEqual(placeholders(value),placeholders(key),`${code}: ${key}`);
        }
    }
});

test('obsolete load failures do not reject or undo a newer successful language', async t => {
    let fail;
    const { dom, i18n }=environment({loadLocale:code=>code==='fr'?new Promise((resolve,reject)=>{fail=reject;}):packs[code]}); t.after(()=>dom.window.close());
    const first=i18n.setLanguage('fr',{persist:true}); await Promise.resolve();
    await i18n.setLanguage('ar',{persist:true}); fail(Error('offline'));
    assert.deepEqual(await first,{applied:false,saved:false});
    assert.equal(i18n.preference,'ar');
    assert.equal(dom.window.localStorage.getItem('tavernSprint.language'),'ar');
});

test('attribute bindings update independently without replacing labels or input children', async t => {
    const { dom, i18n } = environment(); t.after(() => dom.window.close());
    const input=dom.window.document.querySelector('input'); input.placeholder='保存设置';
    i18n.bindAttribute(input,'placeholder',()=>i18n.t('保存设置'));
    await i18n.setLanguage('fr');
    assert.equal(input.placeholder,'Enregistrer'); assert.equal(input.value,'draft');
});

test('replaced subtrees release text and attribute bindings without affecting live siblings', async t => {
    const {dom,i18n}=environment();t.after(()=>dom.window.close());
    const panel=dom.window.document.querySelector('#panel'),input=panel.querySelector('input');let staleRenders=0;
    i18n.bindAttribute(input,'placeholder',()=>i18n.t('保存设置'));
    for(let index=0;index<100;index++){
        const subtree=dom.window.document.createElement('div');panel.append(subtree);
        i18n.bindText(subtree,()=>{staleRenders++;return i18n.t('保存设置');});
        i18n.bindAttribute(subtree,'title',()=>{staleRenders++;return i18n.t('保存设置');});
        i18n.releaseTree(subtree);subtree.remove();
    }
    const rendered=staleRenders;await i18n.setLanguage('fr');
    assert.equal(staleRenders,rendered);assert.equal(input.placeholder,'Enregistrer');
});
