import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDebugContext } from '../frontend/debug-context.js';

test('sensitive content is opt-in, generation events are observed without intercepting fetch, and deselection clears records',()=>{
    const eventSource=new EventEmitter();const context={eventSource,eventTypes:{GENERATE_AFTER_DATA:'data',CHAT_COMPLETION_SETTINGS_READY:'chat',CHAT_CHANGED:'changed'},chat:[{name:'用户',mes:'私密对话',is_user:true,extra:{api_key:'secret'}}],characterId:0,characters:[{name:'角色',description:'私密设定',data:{extensions:{secret:'secret'}}}]};
    const recorder=createDebugContext({getContext:()=>context});
    assert.deepEqual(recorder.collect({}),{});assert.equal(eventSource.listenerCount('data'),0);
    recorder.setRecording(true);assert.equal(eventSource.listenerCount('data'),1);
    eventSource.emit('data',{prompt:'私密请求',api_key:'secret',reverse_proxy:'https://token@example.com',custom_include_headers:'secret'},true);
    assert.equal(recorder.count,0);
    eventSource.emit('chat',{messages:[{role:'user',content:'私密请求'}],model:'test',proxy_password:'secret',headers:{Authorization:'secret'},custom_include_body:'secret'});
    const files=recorder.collect({chat:true,character:true,requests:true});
    assert.equal(files['chat.json'].messages[0].mes,'私密对话');assert.equal(files['character.json'].card.name,'角色');
    assert.equal(files['requests.json'].entries[0].payload.messages[0].content,'私密请求');
    assert.ok(!JSON.stringify(files).includes('secret'));
    recorder.setRecording(false);assert.equal(recorder.count,0);assert.equal(eventSource.listenerCount('chat'),0);
    assert.equal(recorder.collect({requests:true})['requests.json'].entries.length,0);
    recorder.dispose();assert.equal(eventSource.listenerCount('changed'),0);
});
test('switching chats clears opt-in records; request and chat size limits are explicit',()=>{
    const eventSource=new EventEmitter();let resets=0;
    const context={eventSource,eventTypes:{GENERATE_AFTER_DATA:'data',CHAT_CHANGED:'changed'},chat:[{mes:'x'.repeat(400000)}]};
    const recorder=createDebugContext({getContext:()=>context,onReset:()=>resets++});
    recorder.setRecording(true);for(let i=0;i<12;i++)eventSource.emit('data',{prompt:'x'.repeat(400000)});
    const requests=recorder.collect({requests:true})['requests.json'];assert.ok(requests.dropped>0);assert.ok(requests.entries[0].truncated);
    assert.equal(recorder.collect({chat:true})['chat.json'].truncated,true);
    eventSource.emit('changed');assert.equal(recorder.count,0);assert.equal(resets,1);assert.equal(eventSource.listenerCount('data'),0);
    recorder.dispose();
});

test('NovelAI input is preserved with the same bounded opt-in policy as prompt',()=>{
    const eventSource=new EventEmitter();const recorder=createDebugContext({getContext:()=>({eventSource,eventTypes:{GENERATE_AFTER_DATA:'data'}})});
    recorder.setRecording(true);eventSource.emit('data',{input:'NovelAI private prompt',model:'erato',api_key:'credential'});
    const files=recorder.collect({requests:true});assert.equal(files['requests.json'].entries[0].payload.input,'NovelAI private prompt');assert.ok(!JSON.stringify(files).includes('credential'));recorder.dispose();
});
