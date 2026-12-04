import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPolicy, effectivePolicy } from '../frontend/cache-policy.js';

test('external refresh inherits independently of retention and validates strategy and interval', () => {
    let policies=applyPolicy({}, {level:'default'}, {externalRefreshMs:60000});
    policies=applyPolicy(policies,{level:'category',id:'external'},{externalStrategy:'network-first',ttlMs:120000});
    const item={level:'item',id:'["asset","https://example.test/a.js"]'};
    policies=applyPolicy(policies,item,{externalStrategy:'stale-while-revalidate',externalRefreshMs:300000});
    const value=effectivePolicy(policies,'external',item.id);
    assert.equal(value.ttlMs,120000);assert.equal(value.externalRefreshMs,300000);assert.equal(value.externalStrategy,'stale-while-revalidate');
    policies=applyPolicy(policies,item,{externalStrategy:null,externalRefreshMs:null});
    assert.equal(effectivePolicy(policies,'external',item.id).externalRefreshMs,60000);
    assert.equal(effectivePolicy(policies,'external',item.id).externalStrategy,'network-first');
    assert.equal(effectivePolicy({},'external').externalRefreshMs,600000);
    assert.equal(effectivePolicy({},'external').externalStrategy,'stale-while-revalidate');
    for(const patch of [{externalRefreshMs:59999},{externalRefreshMs:2592000001},{externalRefreshMs:1.5},{externalStrategy:'cache-first'}])assert.throws(()=>applyPolicy({}, {level:'default'},patch));
});
