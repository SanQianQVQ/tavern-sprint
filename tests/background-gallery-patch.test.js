import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { installBackgroundGalleryPatch, backgroundGalleryPatchStatus, removeBackgroundGalleryPatch } from '../server/background-gallery-patch.js';
import { prepareBackgroundGallery } from '../frontend/background-gallery.js';
const file='public/scripts/backgrounds.js';
const native=JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/startup-pipeline-native.json.gz',import.meta.url))))[file];
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'background-gallery-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.writeFile(path.join(root,file),native);return root;}
const section=(source,signature)=>{const from=source.indexOf(signature);return source.slice(from,source.indexOf('\n}',from)+2);};
test('actual gallery renders latest native sorted rows and /autobg materializes before querying titles',async t=>{
 const root=await fixture(t);assert.equal((await installBackgroundGalleryPatch(root)).supported,true);assert.equal((await backgroundGalleryPatchStatus(root)).supported,true);
 const source=await fs.readFile(path.join(root,file),'utf8');const dom=new JSDOM('<div id="Backgrounds" class="closedDrawer"><div id="bg_menu_content"></div></div>');t.after(()=>dom.window.close());
 const document=dom.window.document;const gallery=await prepareBackgroundGallery({planPromise:{providers:{backgroundGalleryLazy:'tavern'},capabilities:{backgroundGalleryLazy:{supported:true}}},document,globals:dom.window});
 const clicks=[],images=[],prompts=[];let syncs=0,loaders=0;
 const $=selector=>({empty(){document.querySelector(selector).replaceChildren();},append(node){document.querySelector(selector).append(node);}});
 const create=image=>{images.push(image);const node=document.createElement('div');node.className='bg_example';const title=document.createElement('span');title.className='BGSampleTitle';title.innerText=image.filename;title.addEventListener('click',()=>clicks.push(image.filename));node.append(title);return node;};
 const body=section(source,'function renderSystemBackgrounds(backgrounds) {')+'\n'+section(source,'async function autoBackgroundCommand() {')+'\nreturn {renderSystemBackgrounds,autoBackgroundCommand};';
 const functions=new Function('$','tavernSprintGallery','sortBackgrounds','createThumbnailElement','syncGroupSelectionUi','activateLazyLoader','highlightSelectedBackground','onBackgroundFilterInput','document','toastr','stringFormat','autoBgPrompt','generateQuietPrompt','Fuse',body)($,gallery,values=>values.sort(),create,()=>syncs++,()=>loaders++,()=>{},()=>{},document,{warning:message=>assert.fail(message)},(text,list)=>list,'prompt',async options=>{prompts.push(options.quietPrompt);return 'B.png';},class {constructor(options){this.options=options;} search(){return [{item:this.options.find(option=>option.text==='B.png')}];}});
 functions.renderSystemBackgrounds([{filename:'old.png'}]);functions.renderSystemBackgrounds([{filename:'B.png',isAnimated:true},{filename:'A.png',isAnimated:false}]);
 assert.equal(document.querySelectorAll('.bg_example').length,0);await functions.autoBackgroundCommand();
 assert.deepEqual(images,[{filename:'A.png',isCustom:false,isAnimated:false},{filename:'B.png',isCustom:false,isAnimated:true}]);assert.deepEqual(clicks,['B.png']);assert.deepEqual(prompts,['- A.png\n- B.png']);assert.equal(syncs,1);assert.equal(loaders,1);
 functions.renderSystemBackgrounds([{filename:'C.png'}]);assert.equal(document.querySelectorAll('.BGSampleTitle')[0].innerText,'C.png');assert.equal(loaders,2);
 await removeBackgroundGalleryPatch(root);assert.equal(await fs.readFile(path.join(root,file),'utf8'),native);
});
test('gallery source drift and edited adapter refuse replacement',async t=>{
 const root=await fixture(t);await fs.writeFile(path.join(root,file),native.replace('async function autoBackgroundCommand() {','async function changedAutoBackgroundCommand() {'));assert.equal((await installBackgroundGalleryPatch(root)).supported,false);
 await fs.writeFile(path.join(root,file),native);await installBackgroundGalleryPatch(root);const modified=(await fs.readFile(path.join(root,file),'utf8')).replace('tavernSprintGallery?.flush();','tavernSprintGallery?.changedFlush();');await fs.writeFile(path.join(root,file),modified);await assert.rejects(removeBackgroundGalleryPatch(root),/modified/);assert.equal(await fs.readFile(path.join(root,file),'utf8'),modified);
});
