import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProviders, providerOptions } from '../frontend/config.js';
test('unsupported native optimization is forced off, independent features remain on', () => {
 const state = normalizeProviders({corePreload:'tavern',readCoalescing:'tavern'}, {corePreload:{supported:false,reason:'missing entry'},readCoalescing:{supported:true}});
 assert.equal(state.corePreload,'native'); assert.equal(state.readCoalescing,'tavern');
});
test('unknown providers cannot activate hooks and third party options require active owner', () => {
 assert.equal(normalizeProviders({saveQueue:'bogus'},{}).saveQueue,'native');
 const options = providerOptions('saveQueue',{supported:false,reason:'conflict'}, {baibaoku:true});
 assert.equal(options.find(x=>x.value==='tavern').disabled,true);
 assert.equal(options.find(x=>x.value==='baibaoku').disabled,false);
 assert.equal(providerOptions('lazyAvatars',{supported:true},{}).find(x=>x.value==='baibaixiang').disabled,true);
});
test('a known overlap permits an explicit next-navigation handover, structural failure does not', () => {
 assert.equal(providerOptions('saveQueue',{supported:false,underlyingSupported:true,conflict:true},{baibaoku:true}).find(x=>x.value==='tavern').disabled,false);
});
test('a stored but unavailable external provider cannot remain selected', () => {
 const result=normalizeProviders({saveQueue:'baibaoku',lazyAvatars:'baibaixiang'}, {
  saveQueue:{supported:true,providerAvailability:{baibaoku:{available:false}}},
  lazyAvatars:{supported:true,providerAvailability:{baibaixiang:{available:true}}},
 });
 assert.equal(result.saveQueue,'native');
 assert.equal(result.lazyAvatars,'baibaixiang');
});
