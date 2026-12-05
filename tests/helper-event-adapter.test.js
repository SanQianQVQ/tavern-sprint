import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { adaptHelperEvents } from '../server/helper-event-adapter.js';

test('unknown code and incomplete helper-shaped interfaces are not modified', () => {
    for (const source of ['export const x=1;', 'const api={_eventOn:fake};function fake(){}']) {
        const result = adaptHelperEvents(source);
        assert.equal(result.supported, false); assert.equal(result.source, source);
    }
});
const helper = process.env.TAVERN_HELPER_TEST_ROOT;
test('installed real helper entry uses independent dispatch for public and internal event callers', { skip: !helper }, async () => {
    const source = await fs.readFile(path.join(helper,'dist/index.js'),'utf8');
    const result = adaptHelperEvents(source);
    assert.equal(result.supported, true, result.reason);
    assert.ok(result.source.includes('__tavernSprintHelperEvents'));
    assert.ok(result.source.includes('new WeakMap()'));
    assert.equal(result.source.match(/import\.meta/g)?.length, source.match(/import\.meta/g)?.length);
    assert.equal(adaptHelperEvents(result.source).supported, false);
    assert.equal(adaptHelperEvents(source.replace('_eventOnce:', '_missingOnce:')).supported, false);
    for (const [before,after] of [
        ['let a=t(...i);','i.reverse();let a=t(...i);'],
        ['function mP(e,t){','function mP(e,t){t();'],
        ['function _P(){','function _P(){globalThis.extraCleanup();'],
        ['function eP(e,t,n){','function eP(e,t,n){globalThis.extraLookup();'],
    ]) {
        assert.ok(source.includes(before));
        const changed=source.replace(before,after), refused=adaptHelperEvents(changed);
        assert.equal(refused.supported,false,`must reject additional behavior: ${after}`);
        assert.equal(refused.source,changed);
    }

    // Source is loaded from an explicit local installation, never copied into the public fixture set.
    const begin = result.source.indexOf('var nP=new Map;'), end = result.source.indexOf('var vP=', begin);
    assert.ok(begin >= 0 && end > begin);
    const events = new Map(), emitter = {
        on(e,f) { const list=events.get(e)||[];list.push(f);events.set(e,list); },
        removeListener(e,f) { const list=events.get(e)||[],i=list.indexOf(f);if(i>=0)list.splice(i,1); },
        makeFirst(e,f) { this.removeListener(e,f);const list=events.get(e)||[];list.unshift(f);events.set(e,list); },
        makeLast(e,f) { this.removeListener(e,f);this.on(e,f); },
    };
    const getOrSet=(map,key,make)=>{if(!map.has(key))map.set(key,make());return map.get(key);};
    const api=Function('k','eP','gE','yP',result.source.slice(begin,end)+';return {on:sP,once:dP,clear:_P};')(emitter,getOrSet,function(){return this.name;},{});
    globalThis.__tavernSprintHelperEvents=true;
    try {
        const owner={name:'TH-test'}, callback=()=>{};
        for(let i=0;i<10;i++)api.on.call(owner,'probe',callback).stop();
        assert.equal(events.get('probe').length,0);
        api.once.call(owner,'probe',callback);api.clear.call(owner);assert.equal(events.get('probe').length,0);
        const old={name:'same'},fresh={name:'same'};
        api.on.call(old,'probe',callback);api.on.call(fresh,'probe',callback);api.clear.call(old);
        assert.equal(events.get('probe').length,1);api.clear.call(fresh);
    } finally { delete globalThis.__tavernSprintHelperEvents; }
});
test('source map cleanup never consumes normal strings or template text', {skip:!helper}, async()=>{
    const source=await fs.readFile(path.join(helper,'dist/index.js'),'utf8');
    const trailer='\n//# sourceMappingURL=index.js.map';
    assert.ok(source.endsWith(trailer));
    const withoutTrailer=source.slice(0,-trailer.length);
    const snippets=[
        'const featureText="//# sourceMappingURL=example";',
        'const featureTemplate=`line one\n//# sourceMappingURL=example\nline three`;',
    ];
    for(const snippet of snippets){
        const candidate=withoutTrailer+'\n'+snippet+trailer;
        const result=adaptHelperEvents(candidate);
        assert.equal(result.supported,true,result.reason);
        assert.ok(result.source.endsWith(snippet));
        assert.ok(result.source.includes(snippet));
    }
    // The existing map is no longer a confirmed trailer; refuse rather than edit
    // a possibly embedded comment in an unfamiliar module layout.
    const unfamiliar=source+'\nconst featureText="//# sourceMappingURL=example";';
    const refused=adaptHelperEvents(unfamiliar);
    assert.equal(refused.supported,false);assert.equal(refused.source,unfamiliar);
    const templateEnding=withoutTrailer+'\nconst featureTemplate=`\n//# sourceMappingURL=example`;';
    const templateResult=adaptHelperEvents(templateEnding);
    assert.equal(templateResult.supported,false);assert.equal(templateResult.source,templateEnding);
});
