import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
const server = await import('../server/startup.js').catch(()=>({}));
const browser = await import('../frontend/startup.js').catch(()=>({}));
function splitResponse(text, width=7) {
    const bytes=new TextEncoder().encode(text); let position=0;
    return new Response(new ReadableStream({pull(controller){if(position>=bytes.length){controller.close();return;}controller.enqueue(bytes.slice(position,position+=width));}}),{headers:{'content-type':'application/x-ndjson'}});
}
async function frameText(data,kind='settings') { let text=''; for await(const frame of server.objectFrames(data,kind)) text+=JSON.stringify(frame)+'\n'; return text; }
test('startup frames preserve complete native fields, preset string types and Unicode across chunk boundaries', async()=>{
    assert.equal(typeof server.objectFrames,'function'); assert.equal(typeof browser.parseFrames,'function');
    const original={settings:'{"username":"用户"}',presets:['{"name":"A","prompt":"中文\\n文本"}'],quickReplyPresets:[{name:'Q',qrList:[{message:'原文'}]}],enabled:true,request_compression:{enabled:false},empty:[]};
    assert.deepEqual(await browser.parseFrames(splitResponse(await frameText(original)),'settings'),original);
});
test('startup parser rejects missing end, wrong counts, malformed items and trailing frames',async()=>{
    assert.equal(typeof browser.parseFrames,'function');
    const text=await frameText({presets:['one','two']});
    const lines=text.trimEnd().split('\n');
    await assert.rejects(browser.parseFrames(splitResponse(lines.slice(0,-1).join('\n')+'\n'),'settings'),/end|终止/i);
    const broken=JSON.parse(lines.at(-1));broken.items++;
    await assert.rejects(browser.parseFrames(splitResponse([...lines.slice(0,-1),JSON.stringify(broken)].join('\n')+'\n'),'settings'),/count|计数/i);
    await assert.rejects(browser.parseFrames(splitResponse(text+'{}\n'),'settings'),/after|终止/i);
    await assert.rejects(browser.parseFrames(splitResponse(text.replace('"index":1','"index":7')),'settings'),/index|顺序/i);
});
test('stream writer honors backpressure and ends with a validated complete object',async()=>{
    assert.equal(typeof server.writeFrames,'function');
    const stream=new PassThrough({highWaterMark:16});
    const response=new Response(Readable.toWeb(stream),{headers:{'content-type':'application/x-ndjson'}});
    const expected={presets:Array.from({length:20},(_,i)=>`preset-${i}`)};
    const writing=server.writeFrames(stream,server.objectFrames(expected,'settings'));
    assert.deepEqual(await browser.parseFrames(response,'settings'),expected); await writing;
});
test('startup private reader falls back only for missing service and preserves real error responses',async()=>{
    assert.equal(typeof browser.readStartup,'function');
    const plan={providers:{settingsStreaming:'tavern'},capabilities:{settingsStreaming:{supported:true}}};
    for(const status of [404,503,401,403,500]) {
        const calls=[];
        const result=await browser.readStartup('settings',{method:'POST',headers:{'X-CSRF-Token':'token'},body:'{}'},{planPromise:Promise.resolve(plan),fetchImpl:async(url,init)=>{
            calls.push({url,init});return new Response(JSON.stringify({settings:'native'}),{status:calls.length===1?status:200});
        }});
        const fallback=status===404||status===503;
        assert.equal(calls.length,fallback?2:1);
        assert.equal(result.response.status,fallback?200:status);
        if(fallback){assert.equal(calls[1].url,'/api/settings/get');assert.deepEqual(result.data,{settings:'native'});assert.equal(calls[1].init.headers['X-CSRF-Token'],'token');}
    }
    let reads=0;
    await assert.rejects(browser.readStartup('settings',{method:'POST'},{planPromise:Promise.resolve(plan),fetchImpl:async()=>{reads++;return splitResponse('{bad}\n');}}));
    assert.equal(reads,1);
});
test('BaiBaoKu active settings ownership consumes only its existing native route',async()=>{
    const previous=globalThis.__baibaokuEarlyBridge;
    globalThis.__baibaokuEarlyBridge={installed:true,settingsAccelerationEnabled:true};
    try {
        const calls=[];
        const result=await browser.readStartup('settings',{method:'POST'},{planPromise:Promise.resolve({providers:{settingsStreaming:'tavern'},capabilities:{settingsStreaming:{supported:true}}}),fetchImpl:async url=>{calls.push(url);return Response.json({settings:'owned'});}});
        assert.deepEqual(calls,['/api/settings/get']);assert.equal(result.data.settings,'owned');
    } finally {globalThis.__baibaokuEarlyBridge=previous;}
});
test('settings framing never stringifies a complete preset collection',async()=>{
    const presets=['{"name":"a"}','{"name":"b"}'];
    presets.toJSON=()=>{throw new Error('whole collection serialization');};
    assert.deepEqual((await browser.parseFrames(splitResponse(await frameText({presets})),'settings')).presets,presets.slice());
});
test('missing item values and wrong root shapes are rejected rather than accepted as partial data',async()=>{
    const missing='{"type":"start","protocol":1,"kind":"characters","shape":"array"}\n{"type":"item","index":0}\n{"type":"end","fields":0,"items":1,"arrays":{}}\n';
    await assert.rejects(browser.parseFrames(splitResponse(missing),'characters'),/value|值/i);
    await assert.rejects(browser.parseFrames(splitResponse(await frameText({},'characters')),'characters'),/shape|结构/i);
});
test('disconnect stops producing frames while backpressured',async()=>{
    const stream=new PassThrough({highWaterMark:1});let produced=0;
    async function* frames(){while(true){produced++;yield {value:'x'.repeat(1024)};}}
    const writing=server.writeFrames(stream,frames());
    await new Promise(resolve=>setImmediate(resolve));stream.destroy();
    await assert.rejects(writing,{name:'AbortError'});assert.equal(produced,1);
});
test('startup UI capabilities disable only the abilities actually owned by BaiBaoKu',()=>{
    assert.equal(typeof browser.applyStartupOwnership,'function');
    const caps={settingsStreaming:{supported:true},characterStreaming:{supported:true},quickReplyRead:{supported:true},corePreload:{supported:true}};
    const result=browser.applyStartupOwnership(caps,{__baibaokuEarlyBridge:{installed:true,settingsAccelerationEnabled:true,characterListAccelerationEnabled:false}});
    assert.equal(result.settingsStreaming.supported,false);assert.equal(result.quickReplyRead.supported,false);
    assert.equal(result.characterStreaming.supported,true);assert.equal(result.corePreload.supported,true);
    assert.equal(caps.settingsStreaming.supported,true);
});
test('new text NDJSON media type is parsed while the earlier application NDJSON type remains compatible',async()=>{
    const content=await frameText({presets:['full']});
    assert.equal(server.FRAME_CONTENT_TYPE,'text/x-ndjson');
    for(const type of ['text/x-ndjson; charset=utf-8','application/x-ndjson'])assert.deepEqual(await browser.parseFrames(new Response(content,{headers:{'content-type':type}}),'settings'),{presets:['full']});
});
test('the writer installs one drain listener even when middleware proxies drain without proxying removal',async()=>{
 const {EventEmitter}=await import('node:events');const response=new EventEmitter(),codec=new EventEmitter();const nativeOn=response.on;let registrations=0;
 response.on=function(event,listener){if(event==='drain'){registrations++;codec.on(event,listener);return this;}return nativeOn.call(this,event,listener);};
 response.write=()=>{queueMicrotask(()=>codec.emit('drain'));return false;};response.end=()=>{};
 await server.writeFrames(response,server.objectFrames({presets:Array.from({length:30},()=> 'body')},'settings'));
 assert.equal(registrations,1);
});

test('preset activation uses the fetch installed while waiting for the early plan',async t=>{
    const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
    const calls=[];const response=()=>splitResponse('{"type":"start","protocol":1,"kind":"settings","shape":"object"}\n{"type":"end","fields":0,"items":0,"arrays":{}}\n');
    globalThis.fetch=async()=>{calls.push('old');return response();};
    let release;const planPromise=new Promise(resolve=>{release=resolve;});
    const pending=browser.readStartup('settings',{method:'POST'},{planPromise,activatePresets:async(_data,{fetchImpl})=>{await fetchImpl('/catalog/preset');}});
    globalThis.fetch=async()=>{calls.push('private');return response();};
    release({providers:{presetLazy:'tavern'},capabilities:{presetLazy:{supported:true}}});await pending;
    assert.deepEqual(calls,['private','private']);
});
