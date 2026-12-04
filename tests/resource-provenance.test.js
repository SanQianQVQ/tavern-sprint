import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installResourceProvenance } from '../frontend/resource-provenance.js';
const settle=()=>new Promise(resolve=>setTimeout(resolve,35));
function fixture() {
 const dom=new JSDOM('<body><div id="chat"><div class="mes" mesid="0" ch_name="Alice" is_user="false" is_system="false"><div class="avatar"><img src="/thumbnail?type=avatar&file=alice.png"></div><div class="mes_text"><img src="https://cdn.test/card.png"></div></div></div><img id="page-image" src="https://cdn.test/site.png"></body>',{url:'https://st.test/'});
 const reports=[],context={characterId:0,characters:[{avatar:'alice.png',name:'Alice'}],chat:[{name:'Alice',is_user:false,is_system:false}],groupId:null};
 const w=dom.window;
 Object.defineProperty(w.performance,'getEntriesByType',{value:()=>[{name:'https://cdn.test/card.png'},{name:'https://cdn.test/site.png'}]});
 const asset={ready:Promise.resolve(true),snapshot:()=>({active:true,sourceTracking:true}),reportSources:async entries=>reports.push(...entries)};
 w.__tavernSprintAssetCache=asset;w.SillyTavern={getContext:()=>context};
 return {dom,w,reports,context};
}
test('observed message resource ownership requires native message evidence, not merely the selected card',async t=>{
 const f=fixture();const monitor=installResourceProvenance({globals:f.w});t.after(()=>{monitor.dispose();f.dom.window.close();});await settle();
 assert.deepEqual(f.reports.find(r=>r.url.endsWith('/card.png')).sources,[{kind:'character',id:'alice.png',label:'Alice'}]);
 assert.equal(f.reports.find(r=>r.url.endsWith('/site.png')).sources[0].kind,'page');
 f.reports.length=0;f.context.characterId=1;f.context.characters.push({avatar:'bob.png',name:'Bob'});
 const img=f.w.document.querySelector('.mes_text img');img.src='https://cdn.test/unknown.png';img.dispatchEvent(new f.w.Event('load'));await settle();
 assert.equal(f.reports.some(r=>r.url.endsWith('/unknown.png')),false);
});
test('group messages use original_avatar and user/system content is never assigned to a character',async t=>{
 const f=fixture();f.context.groupId='g';f.context.chat[0].original_avatar='alice.png';
 const monitor=installResourceProvenance({globals:f.w});t.after(()=>{monitor.dispose();f.dom.window.close();});await settle();
 assert.equal(f.reports.find(r=>r.url.endsWith('/card.png')).sources[0].id,'alice.png');
 f.reports.length=0;f.context.chat[0].is_user=true;f.w.document.querySelector('.mes').setAttribute('is_user','true');
 const img=f.w.document.querySelector('.mes_text img');img.src='https://cdn.test/user.png';img.dispatchEvent(new f.w.Event('load'));await settle();assert.equal(f.reports.some(r=>r.url.endsWith('/user.png')),false);
});
test('same-origin embedded frontend resource timing is tied to its owning message and observers stop on disposal',async t=>{
 const f=fixture(),frame=f.w.document.createElement('iframe');f.w.document.querySelector('.mes_text').append(frame);
 Object.defineProperty(frame.contentWindow.performance,'getEntriesByType',{value:()=>[{name:'https://cdn.test/dynamic.js'}]});
 const monitor=installResourceProvenance({globals:f.w});t.after(()=>f.dom.window.close());await settle();
 assert.equal(f.reports.find(r=>r.url.endsWith('/dynamic.js')).sources[0].id,'alice.png');
 monitor.dispose();f.reports.length=0;f.w.document.querySelector('#page-image').dispatchEvent(new f.w.Event('load'));await settle();assert.equal(f.reports.length,0);
});

test('same-name group chat switches do not attach stale DOM resources to the new original_avatar',async t=>{
 const f=fixture();f.context.groupId='g';f.context.chat[0].original_avatar='other-alice.png';
 const monitor=installResourceProvenance({globals:f.w});t.after(()=>{monitor.dispose();f.dom.window.close();});await settle();
 assert.equal(f.reports.some(r=>r.url.endsWith('/card.png')),false);
});

test('native attachment containers and dynamically loaded media keep the message owner',async t=>{
 const f=fixture();const attachment=f.w.document.createElement('div');attachment.className='mes_media_wrapper';f.w.document.querySelector('.mes').append(attachment);
 const monitor=installResourceProvenance({globals:f.w});t.after(()=>{monitor.dispose();f.dom.window.close();});await settle();
 const image=f.w.document.createElement('img');image.src='https://cdn.test/attachment.png';attachment.append(image);image.dispatchEvent(new f.w.Event('load'));
 const audio=f.w.document.createElement('audio');audio.src='https://cdn.test/voice.mp3';attachment.append(audio);audio.dispatchEvent(new f.w.Event('loadeddata'));await settle();
 for(const name of ['attachment.png','voice.mp3'])assert.equal(f.reports.find(row=>row.url.endsWith(name)).sources[0].id,'alice.png');
});

test('no DOM observers or source reports start when external caching is not active',async t=>{
 const f=fixture();f.w.__tavernSprintAssetCache.snapshot=()=>({active:true,sourceTracking:false});
 let observers=0;f.w.MutationObserver=class {constructor(){observers++}observe(){}disconnect(){}};
 const monitor=installResourceProvenance({globals:f.w});t.after(()=>{monitor.dispose();f.dom.window.close();});await settle();
 assert.equal(observers,0);assert.equal(f.reports.length,0);
});
