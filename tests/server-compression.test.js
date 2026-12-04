import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const api = await import('../tools/benchmark-compression.mjs').catch(() => ({}));
test('compression experiment measures every codec against its existing baseline and verifies round trips', async () => {
    assert.equal(typeof api.benchmarkBuffer,'function');
    const report = api.benchmarkBuffer('synthetic-json', Buffer.from(JSON.stringify({items:Array.from({length:30},(_,i)=>({name:`card-${i}`,text:'Synthetic test text '.repeat(15)}))})),3);
    assert.equal(report.results.length,8);
    assert.deepEqual(report.results.map(x=>`${x.codec}:${x.level}`).sort(),['br:4','br:5','br:6','br:8','gzip:1','gzip:4','gzip:6','gzip:9']);
    for(const row of report.results) {
        assert.equal(row.samples.length,3);
        assert.ok(row.samples.every(x=>x.roundTripEqual && x.compressionCpuMs >= 0 && x.compressionWallMs >= 0));
        assert.ok(row.bytes > 0 && row.bytes < report.sourceBytes);
        const baseline = report.results.find(x=>x.codec===row.codec && x.level===(row.codec==='br'?4:6));
        assert.equal(row.byteSavingVsBaseline,baseline.bytes-row.bytes);
    }
});
test('CLI validates repeat count and reports metrics without copying input contents', async t => {
    assert.equal(typeof api.runExperiment,'function');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'compression-test-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=path.join(root,'data.json'), output=path.join(root,'result.json');
    await fs.writeFile(file,JSON.stringify({privateMarker:'never copy source contents',text:'synthetic'.repeat(400)}));
    await assert.rejects(api.runExperiment({inputs:[{label:'test',path:file,kind:'json'}],runs:2,output}),/at least 3/);
    await api.runExperiment({inputs:[{label:'test',path:file,kind:'json'}],runs:3,output});
    const data=await fs.readFile(output,'utf8');
    assert.ok(!data.includes('never copy source contents'));
    const result=JSON.parse(data);
    assert.equal(result.inputs[0].label,'test');
    assert.equal(result.metadata.runs,3);
    assert.equal(result.metadata.baselines.br,4);
});
