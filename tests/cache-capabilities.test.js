import test from 'node:test';
import assert from 'node:assert/strict';
const helper=await import('../frontend/cache-capabilities.js').catch(()=>({}));
test('browser cache prerequisites disable only the affected optimization',()=>{
    assert.equal(typeof helper.cacheCapability,'function');
    assert.equal(helper.cacheCapability('worldCache',{supported:true},{}).supported,false);
    assert.equal(helper.cacheCapability('worldCache',{supported:true},{indexedDB:{}}).supported,true);
    assert.equal(helper.cacheCapability('assetCache',{supported:true},{isSecureContext:false,navigator:{serviceWorker:{}},caches:{}}).supported,false);
    assert.equal(helper.cacheCapability('assetCache',{supported:true},{isSecureContext:true,navigator:{serviceWorker:{}},caches:{}}).supported,true);
    assert.equal(helper.cacheCapability('corePreload',{supported:true},{}).supported,true);
    assert.equal(helper.cacheCapability('worldCache',{supported:false,reason:'host'},{indexedDB:{}}).reason,'host');
});
