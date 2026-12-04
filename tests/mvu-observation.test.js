import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { classifyMvuTiming, observeMvuLoads } from '../frontend/mvu-observation.js';
const url='https://cdn.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate/artifact/bundle.js';
test('timing classification never treats opaque or outer ServiceWorker zeros as cache hits',()=>{
 const entry={responseStart:2,transferSize:0,encodedBodySize:100,decodedBodySize:200,responseStatus:200};
 assert.equal(classifyMvuTiming(entry).source,'http-cache');
 assert.equal(classifyMvuTiming({...entry,responseStart:0}).source,'unknown');
 assert.equal(classifyMvuTiming({...entry,workerStart:1}).source,'unknown');
 assert.equal(classifyMvuTiming({...entry,transferSize:400}).source,'network');
 assert.equal(classifyMvuTiming({...entry,transferSize:300}).source,'revalidated');
 assert.equal(classifyMvuTiming({...entry,responseStatus:404}).source,'failed');
});
test('actual script observation excludes prefetches, associates completed warmup, resets on chat change and disposes',()=>{
 const dom=new JSDOM('<body></body>',{url:'https://st.test/'}), callbacks=[];
 let disconnected=0;
 dom.window.PerformanceObserver=class {constructor(fn){callbacks.push(fn);}observe(){}disconnect(){disconnected++;}};
 const tracker=observeMvuLoads({globals:dom.window,accepts:value=>value===url,warmedAt:()=>1,onChange(){}});
 const emit=(initiatorType,startTime=dom.window.performance.now()+1)=>callbacks[0]({getEntries:()=>[{name:url,initiatorType,startTime,responseEnd:startTime+3,duration:3,responseStart:startTime+1,transferSize:0,encodedBodySize:100,decodedBodySize:200}]});
 emit('fetch');assert.equal(tracker.snapshot().loads.length,0);
 emit('script');assert.equal(tracker.snapshot().loads[0].source,'http-cache');assert.equal(tracker.snapshot().loads[0].prewarmed,true);
 tracker.reset();assert.equal(tracker.snapshot().loads.length,0);
 tracker.dispose();assert.equal(disconnected,1);dom.window.close();
});

test('chat reset runs before helper frame loading while script discovery keeps normal event order', async () => {
 const {installMvuPreload}=await import('../frontend/mvu-preload.js');const {EventEmitter}=await import('node:events');
 const dom=new JSDOM('<body></body>',{url:'https://st.test/'}), events=new EventEmitter();let callback;
 events.makeFirst=function(name,handler){this.removeListener(name,handler);this.prependListener(name,handler);};
 dom.window.PerformanceObserver=class{constructor(fn){callback=fn;}observe(){}disconnect(){}};
 dom.window.fetch=async()=>new Response('ok');dom.window.requestIdleCallback=fn=>setTimeout(fn,0);dom.window.cancelIdleCallback=clearTimeout;
 events.on('chat',()=>{const start=dom.window.performance.now()+1;callback({getEntries:()=>[{name:url,initiatorType:'script',startTime:start,responseEnd:start+1,duration:1,responseStart:start,transferSize:400,encodedBodySize:100,decodedBodySize:200}]});});
 const runtime=installMvuPreload({globals:dom.window,context:{eventSource:events,eventTypes:{APP_READY:'ready',CHAT_CHANGED:'chat'}}});
 try{events.emit('ready');await runtime.scan();events.emit('chat');assert.equal(runtime.snapshot().observation.loads.length,1);}
 finally{runtime.dispose();assert.equal(events.listenerCount('chat'),1);dom.window.close();}
});
