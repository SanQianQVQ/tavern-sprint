import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const api=await import('../frontend/background-gallery.js').catch(()=>({}));
const plan={providers:{backgroundGalleryLazy:'tavern'},capabilities:{backgroundGalleryLazy:{supported:true}}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('closed gallery defers only latest render until first open, then consumers render synchronously',async t=>{
 assert.equal(typeof api.prepareBackgroundGallery,'function');const dom=new JSDOM('<div id="Backgrounds" class="closedDrawer"></div>');t.after(()=>dom.window.close());
 const handle=await api.prepareBackgroundGallery({planPromise:plan,document:dom.window.document,globals:dom.window});let value=0;
 assert.equal(handle.defer(()=>value=1),true);assert.equal(handle.defer(()=>value=2),true);assert.equal(value,0);
 dom.window.document.querySelector('#Backgrounds').classList.replace('closedDrawer','openDrawer');await tick();assert.equal(value,2);assert.equal(handle.defer(()=>value=3),false);handle.dispose();
});
test('a direct DOM consumer can flush a hidden gallery; disabling also materializes native DOM',async t=>{
 assert.equal(typeof api.prepareBackgroundGallery,'function');const dom=new JSDOM('<div id="Backgrounds" class="closedDrawer"></div>');t.after(()=>dom.window.close());
 const handle=await api.prepareBackgroundGallery({planPromise:plan,document:dom.window.document,globals:dom.window});let renders=0;
 handle.defer(()=>{renders++;assert.equal(handle.defer(()=>assert.fail('recursive deferral')),false);});handle.flush();assert.equal(renders,1);handle.flush();assert.equal(renders,1);
 handle.dispose();handle.dispose();assert.equal(handle.defer(()=>{}),false);
 assert.equal(await api.prepareBackgroundGallery({planPromise:{...plan,providers:{backgroundGalleryLazy:'native'}},document:dom.window.document,globals:dom.window}),null);
});
