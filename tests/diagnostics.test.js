import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createDiagnostics} from '../frontend/diagnostics.js';

test('diagnostics uses flat private counters and live startup counters without inventing missing metrics',()=>{
    const dom=new JSDOM('<section></section>'),container=dom.window.document.querySelector('section');
    const diagnostics=createDiagnostics({container,read:()=>({runtime:{active:true,metrics:{readsCoalesced:3}}}),globals:{__tavernSprintStartupParallel:{started:2,completed:1,failed:0,active:1},__tavernSprintPrivateData:{snapshot:()=>({active:true,persistentHits:7,downloadedBodies:2,versionChecks:4,invalidations:1})},__tavernSprintQuickReplies:{snapshot(){throw new Error('Unavailable');}}}});
    diagnostics.refresh();const sections=[...container.querySelectorAll('.ts-diagnostic-section')];const get=title=>sections.find(section=>section.querySelector('h4').textContent===title);
    assert.deepEqual([...get('启动并发预取').querySelectorAll('dd')].map(node=>node.textContent),['2','1','0','1']);
    assert.deepEqual([...get('私人正文缓存').querySelectorAll('dd')].map(node=>node.textContent),['7','2','4','1']);
    assert.deepEqual([...get('本页累计计数').querySelectorAll('dd')].map(node=>node.textContent),['3']);
    assert.match(get('快速回复').textContent,/Unavailable/);dom.window.close();
});
