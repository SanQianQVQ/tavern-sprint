import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import { pathToFileURL } from 'node:url';
const api=await import('../server/character-summary-worker.js').catch(()=>({}));

test('native summary worker projects real PNG fields off the main thread and transfers serialized summaries', {skip:!process.env.SILLYTAVERN_ROOT}, async t=>{
    assert.equal(typeof api.createCharacterSummaryWorker,'function');
    const root=process.env.SILLYTAVERN_ROOT,dir=await fs.mkdtemp(path.join(os.tmpdir(),'summary-worker-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const directories={root:dir,characters:path.join(dir,'characters'),chats:path.join(dir,'chats')};
    await fs.mkdir(directories.characters);await fs.mkdir(directories.chats);
    const parser=await import(pathToFileURL(path.join(root,'src/character-card-parser.js')).href);
    const image=await fs.readFile(path.join(root,'public/img/ai4.png'));
    const card={spec:'chara_card_v2',chat:'Existing chat',data:{name:'Native card',description:'full private body',creator_notes:'original note '.repeat(10000),tags:['one'],extensions:{fav:true}}};
    await fs.writeFile(path.join(directories.characters,'one.png'),parser.write(image,JSON.stringify(card)));
    const worker=await api.createCharacterSummaryWorker({root});t.after(()=>worker.dispose());
    const result=await worker.readSummary('one.png',directories);
    assert.ok(result.serialized instanceof Uint8Array);assert.ok(result.workerThreadId>0);
    const summary=JSON.parse(Buffer.from(result.serialized).toString('utf8'));
    assert.equal(summary.shallow,true);assert.equal(summary.avatar,'one.png');assert.equal(summary.name,'Native card');assert.equal(summary.chat,'Existing chat');
    assert.equal(summary.data.creator_notes,card.data.creator_notes);assert.deepEqual(summary.data.tags,['one']);assert.equal(summary.description,undefined);
    assert.equal(result.metadata.name,summary.name);assert.equal(result.metadata.data_size,summary.data_size);
    await assert.rejects(worker.readSummary('../one.png',directories),error=>error.code==='INVALID_CHARACTER_ID');
    await fs.writeFile(path.join(directories.characters,'bad.png'),'not a png');
    await assert.rejects(worker.readSummary('bad.png',directories));
    await worker.dispose();await assert.rejects(worker.readSummary('one.png',directories),error=>error.code==='SUMMARY_WORKER_CLOSED');
});


test('repeated real 8 MiB card projections fit a 256 MiB heap without retaining prior PNGs', {skip:!process.env.SILLYTAVERN_ROOT},async t=>{
 const root=process.env.SILLYTAVERN_ROOT,dir=await fs.mkdtemp(path.join(os.tmpdir(),'summary-worker-large-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const directories={root:dir,characters:path.join(dir,'characters'),chats:path.join(dir,'chats')};await fs.mkdir(directories.characters);await fs.mkdir(directories.chats);
 const parser=await import(pathToFileURL(path.join(root,'src/character-card-parser.js')).href),image=await fs.readFile(path.join(root,'public/img/ai4.png'));
 const data={name:'Large native card',description:'x'.repeat(8*1024*1024),creator_notes:'n'.repeat(1024*1024),personality:'',scenario:'',first_mes:'',mes_example:'',tags:['kept'],extensions:{fav:true,custom:{preserved:7}}};
 await fs.writeFile(path.join(directories.characters,'large.png'),parser.write(image,JSON.stringify({spec:'chara_card_v2',spec_version:'2.0',chat:'Saved chat',data})));
 const script=`import {createCharacterSummaryWorker} from ${JSON.stringify(new URL('../server/character-summary-worker.js',import.meta.url).href)};
 const [root,directories]=process.argv.slice(2);const worker=await createCharacterSummaryWorker({root});
 try {for(let i=0;i<10;i++){const result=await worker.readSummary('large.png',JSON.parse(directories));const summary=JSON.parse(Buffer.from(result.serialized).toString());if(summary.data.creator_notes!=='n'.repeat(1024*1024)||summary.data.extensions.fav!==true||summary.chat!=='Saved chat'||!summary.shallow)throw new Error('Native field mismatch');}console.log(JSON.stringify({maxRssBytes:process.resourceUsage().maxRSS*1024}));}finally{await worker.dispose();}`;
 const scriptFile=path.join(dir,'probe.mjs');await fs.writeFile(scriptFile,script);
 const output=execFileSync(process.execPath,['--max-old-space-size=256',scriptFile,root,JSON.stringify(directories)],{encoding:'utf8',timeout:30000});
 const result=JSON.parse(output.trim().split('\n').at(-1));assert.ok(result.maxRssBytes<512*1024*1024,`Repeated one-card memory peak ${result.maxRssBytes}`);
 await t.test('large edited-card PNG exports preserve full fields within the same constrained heap',async()=>{
  const writerScript=`import fs from 'node:fs';import {createCharacterPngReader} from ${JSON.stringify(new URL('../server/character-png-reader.js',import.meta.url).href)};
  const codec=createCharacterPngReader(fs);let image=fs.readFileSync(process.argv[2]);
  for(let i=0;i<3;i++){const data=JSON.parse(codec.read(image));data.description=data.data.description;data.fav=false;data.data.extensions.fav=false;delete data.chat;image=codec.write(image,JSON.stringify(data));}
  const data=JSON.parse(codec.read(image));if(data.description!=='x'.repeat(8*1024*1024)||data.data.description!==data.description||data.data.creator_notes!=='n'.repeat(1024*1024)||data.data.extensions.custom.preserved!==7||data.fav!==false||data.chat!==undefined)throw new Error('Export field mismatch');console.log(JSON.stringify({maxRssBytes:process.resourceUsage().maxRSS*1024,exportBytes:image.length}));`;
  const writerFile=path.join(dir,'writer-probe.mjs');await fs.writeFile(writerFile,writerScript);
  const written=execFileSync(process.execPath,['--max-old-space-size=256',writerFile,path.join(directories.characters,'large.png')],{encoding:'utf8',timeout:30000});
  const metrics=JSON.parse(written.trim());assert.ok(metrics.maxRssBytes<768*1024*1024,`Repeated PNG export peak ${metrics.maxRssBytes}`);t.diagnostic(`PNG export bytes ${metrics.exportBytes}; peak RSS ${metrics.maxRssBytes}`);
 });
});

test('full native card projection shares the worker and preserves full JSON, world book and live chat stats', {skip:!process.env.SILLYTAVERN_ROOT}, async t => {
    const root=process.env.SILLYTAVERN_ROOT, dir=await fs.mkdtemp(path.join(os.tmpdir(),'full-character-worker-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const directories={root:dir,characters:path.join(dir,'characters'),chats:path.join(dir,'chats'),worlds:path.join(dir,'worlds')};
    await Promise.all(Object.values(directories).slice(1).map(value=>fs.mkdir(value)));
    const parser=await import(pathToFileURL(path.join(root,'src/character-card-parser.js')).href), image=await fs.readFile(path.join(root,'public/img/ai4.png'));
    const card={spec:'chara_card_v3',spec_version:'3.0',chat:'Existing',data:{name:'Full native',description:'x'.repeat(8*1024*1024),personality:'retained',scenario:'scene',first_mes:'hello',mes_example:'example',creator_notes:'note',tags:['kept'],extensions:{fav:true,custom:{retained:7}},character_book:{name:'Embedded',entries:[]}}};
    const text=JSON.stringify(card);
    await fs.writeFile(path.join(directories.characters,'full.png'),parser.write(image,text));
    await fs.mkdir(path.join(directories.chats,'full'));
    await fs.writeFile(path.join(directories.chats,'full','saved.jsonl'),'a chat\n');
    const worker=await api.createCharacterSummaryWorker({root});t.after(()=>worker.dispose());
    assert.equal(typeof worker.readCharacter,'function');
    const full=await worker.readCharacter('full.png',directories), summary=await worker.readSummary('full.png',directories);
    assert.equal(full.workerThreadId,summary.workerThreadId);
    const value=JSON.parse(Buffer.from(full.serialized).toString());
    assert.equal(value.shallow,undefined);assert.equal(value.avatar,'full.png');assert.equal(value.name,'Full native');
    assert.equal(value.description,card.data.description);assert.deepEqual(value.data,card.data);
    assert.equal(value.json_data,text);assert.equal(value.chat,'Existing');assert.equal(value.chat_size,7);
    assert.ok(value.date_last_chat>0);assert.ok(value.date_added>0);
    await fs.writeFile(path.join(directories.chats,'full','saved.jsonl'),'updated chat\n');
    assert.equal(JSON.parse(Buffer.from((await worker.readCharacter('full.png',directories)).serialized)).chat_size,13);
    await fs.writeFile(path.join(directories.characters,'bad.png'),'not a png');
    await assert.rejects(worker.readCharacter('bad.png',directories),error=>error.nativeProjection===true);
    const abort=new AbortController();abort.abort();
    await assert.rejects(worker.readCharacter('full.png',directories,{signal:abort.signal}),{name:'AbortError'});
});
