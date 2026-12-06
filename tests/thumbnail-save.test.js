import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransport} from '../frontend/transport.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('successful cropped avatar upload schedules refresh without consuming or changing the upload/response',async()=>{
 const updates=[],body=new FormData();body.set('avatar_url','alice.png');body.set('avatar',new Blob(['image']),'new.png');const response=new Response('OK');
 const transport=createTransport({origin:'https://st.test',enabled:{thumbnailCache:true},onThumbnailSaved:value=>updates.push(value),fetch:async(input,init)=>{assert.equal(input,'/api/characters/edit-avatar?crop=x');assert.equal(init.body,body);return response;}});
 const result=await transport.fetch('/api/characters/edit-avatar?crop=x',{method:'POST',body});assert.equal(result,response);assert.equal(result.bodyUsed,false);await tick();assert.deepEqual(updates,[{type:'avatar',file:'alice.png'}]);
});
test('failed saves, text-only edits, disabled caching and remote requests never prefetch thumbnails',async()=>{
 const updates=[],body=new FormData();body.set('avatar_url','alice.png');
 let ok=true;const transport=createTransport({origin:'https://st.test',enabled:{thumbnailCache:true},onThumbnailSaved:value=>updates.push(value),fetch:async()=>new Response('OK',{status:ok?200:500})});
 await transport.fetch('/api/characters/edit',{method:'POST',body});body.set('avatar',new Blob(['image']),'new.png');ok=false;await transport.fetch('/api/characters/edit-avatar',{method:'POST',body});ok=true;await transport.fetch('https://other.test/api/characters/edit-avatar',{method:'POST',body});await tick();assert.deepEqual(updates,[]);
 const off=createTransport({origin:'https://st.test',enabled:{},onThumbnailSaved:value=>updates.push(value),fetch:async()=>new Response('OK')});await off.fetch('/api/characters/edit-avatar',{method:'POST',body});await tick();assert.deepEqual(updates,[]);
});
test('persona and background uploads use the native returned filename',async()=>{
 const updates=[],body=new FormData();body.set('avatar',new Blob(['image']),'test.png');
 const transport=createTransport({origin:'https://st.test',enabled:{thumbnailCache:true},onThumbnailSaved:value=>updates.push(value),fetch:async input=>input.includes('avatars')?Response.json({path:'stored.png'}):new Response('stored-bg.png')});
 await transport.fetch('/api/avatars/upload',{method:'POST',body});await transport.fetch('/api/backgrounds/upload',{method:'POST',body});await tick();assert.deepEqual(updates,[{type:'persona',file:'stored.png'},{type:'bg',file:'stored-bg.png'}]);
});
test('observing a background upload still invalidates background list speculation',async()=>{
 const calls=[],body=new FormData();body.set('avatar',new Blob(['image']),'test.png');
 const transport=createTransport({origin:'https://st.test',enabled:{thumbnailCache:true,parallelBackgrounds:true},fetch:async input=>{calls.push(input);return input.endsWith('/upload')?new Response('test.png'):Response.json({generation:calls.length});}});
 await transport.fetch('/api/backgrounds/all',{method:'POST',body:'{}'});
 await transport.fetch('/api/backgrounds/upload',{method:'POST',body});
 const result=await transport.fetch('/api/backgrounds/folders',{method:'POST',body:'{}'});
 assert.equal((await result.json()).generation,4);assert.equal(calls.filter(path=>path.endsWith('/folders')).length,2);
});
