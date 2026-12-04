import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
const api=await import('../server/character-png-reader.js').catch(()=>({}));
const root=process.env.SILLYTAVERN_ROOT;

test('bounded PNG reader preserves native text precedence, encoding, validation and file parsing', {skip:!root},async t=>{
 assert.equal(typeof api.createCharacterPngReader,'function');
 const require=createRequire(path.join(root,'package.json')),crc=require('crc-32');
 const native=await import(pathToFileURL(path.join(root,'src/character-card-parser.js')).href);
 const reader=api.createCharacterPngReader(fs),dir=fs.mkdtempSync(path.join(os.tmpdir(),'bounded-png-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const chunk=(type,data)=>{const tag=Buffer.from(type),length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(data.length);checksum.writeInt32BE(crc.buf(Buffer.concat([tag,data])));return Buffer.concat([length,tag,data,checksum]);};
 const png=chunks=>Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',Buffer.alloc(13)),...chunks,chunk('IEND',Buffer.alloc(0))]);
 const text=(key,value)=>chunk('tEXt',Buffer.from(`${key}\0${Buffer.from(value).toString('base64')}`,'latin1'));
 const cases=[
  png([text('chara','{"name":"v1"}')]),
  png([text('CHARA','v2'),text('CcV3','中文🌏'),text('ccv3','ignored later')]),
  png([text('ccv3','first v3'),text('chara','second v2'),text('ccv3','last v3')]),
  png([chunk('tEXt',Buffer.from('other\0plain latin1 text')),text('chara','payload')]),
  png([text('ÀCHARA','ignored'),text('CHaRa','kept'),chunk('ruST',Buffer.alloc(70000,37))]),
  png([text('chara','x'.repeat(100000)),text('ccv3','cross-block🌏'.repeat(10000))]),
  png([chunk('tEXt',Buffer.from('chara'))]),
 ];
 for(const [i,image] of cases.entries()){const expected=native.read(image);assert.equal(reader.read(image),expected);const file=path.join(dir,`${i}.png`);fs.writeFileSync(file,image);assert.equal(await reader.parse(file),expected);}

 assert.equal(typeof reader.write,'function');
 assert.throws(()=>native.write(cases[0],''),/Only Latin-1/);
 assert.throws(()=>reader.write(cases[0],''),/Only Latin-1/);
 const editing=JSON.stringify({name:'Changed🌏',description:'full body',spec:'chara_card_v2',spec_version:'2.0',data:{name:'Changed🌏',creator_notes:'exact notes'}});
 for(const image of [...cases,png([]),png([text('chara','first'),text('ccv3','v3'),text('CHARA','last'),chunk('tEXt',Buffer.from('source\0unrelated'))])]) {
  assert.deepEqual(reader.write(image,editing),native.write(image,editing));
  for(const data of ['not JSON','null','42','"text"','[]'])assert.deepEqual(reader.write(image,data),native.write(image,data));
 }
 const bad=[Buffer.from('not png'),png([]),png([text('other','nothing')]),png([text('chara','ok'),chunk('tEXt',Buffer.from('other\0bad\0text'))]),png([text('chara','ok')]).subarray(0,-12)];
 const corrupted=png([text('chara','ok')]);corrupted[20]^=1;bad.push(corrupted);
 for(const image of bad){assert.throws(()=>native.read(image));assert.throws(()=>reader.read(image));}
 const impossibleLength=png([text('chara','ok')]);impossibleLength.writeUInt32BE(0xffffffff,8);assert.throws(()=>reader.read(impossibleLength),/prematurely/);
 const earlyEnd=png([text('chara','valid')]);assert.equal(reader.read(earlyEnd.subarray(0,-4)),native.read(earlyEnd.subarray(0,-4)));
 await assert.rejects(reader.parse(path.join(dir,'0.png'),'webp'),/Unsupported format/);
});

test('native PNG adapter opts in per user, preserves default parse/write/read, and reverses exactly', {skip:!root},async t=>{
 const patch=await import('../server/character-png-patch.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-png-adapter-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'src/endpoints'),{recursive:true});fs.copyFileSync(new URL('./fixtures/character-png-consumers.js',import.meta.url),path.join(dir,'src/endpoints/characters.js'));fs.symlinkSync(path.join(root,'node_modules'),path.join(dir,'node_modules'),'dir');fs.symlinkSync(path.join(root,'src/png'),path.join(dir,'src/png'),'dir');fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}');
 const target=path.join(dir,patch.CHARACTER_PNG_FILE),original=fs.readFileSync(path.join(root,patch.CHARACTER_PNG_FILE),'utf8');fs.writeFileSync(target,original);
 assert.equal((await patch.installCharacterPngPatch(dir)).supported,true);assert.equal((await patch.installCharacterPngPatch(dir)).supported,true);assert.equal((await patch.characterPngPatchStatus(dir)).supported,true);assert.equal((await patch.characterPngCapability(dir,{supported:true})).supported,true);
 const parser=await import(pathToFileURL(target).href),registry=patch.createCharacterPngRegistry();t.after(()=>registry.dispose());registry.attach();
 const dirs=path.join(dir,'characters');fs.mkdirSync(dirs);const user={directories:{characters:dirs}};
 const image=fs.readFileSync(path.join(root,'public/img/ai4.png')),value=JSON.stringify({name:'Original',description:'完整正文🌏',creator_notes:'notes'}),file=path.join(dirs,'one.png');fs.writeFileSync(file,parser.write(image,value));
 const native=await parser.parse(file);assert.equal(await registry.read(file),undefined);
 registry.configure(user,true);const other=path.join(dir,'other-characters');fs.mkdirSync(other);const otherFile=path.join(other,'one.png');fs.copyFileSync(file,otherFile);assert.equal(await registry.read(otherFile),undefined);assert.equal(await registry.read(file),native);assert.equal(await parser.parse(file),native);
 // Actual native editing/export round trip keeps the original body and writer.
 const edited=parser.write(fs.readFileSync(file),JSON.stringify({...JSON.parse(native),name:'Edited'}));fs.writeFileSync(file,edited);assert.equal(JSON.parse(await parser.parse(file)).name,'Edited');assert.equal(JSON.parse(parser.read(edited)).description,'完整正文🌏');
 const realpath=fs.promises.realpath;let release;
 fs.promises.realpath=async (...args)=>{if(args[0]===file)await new Promise(resolve=>{release=resolve;});return realpath(...args);};
 t.after(()=>{fs.promises.realpath=realpath;});
 const reading=registry.read(file);registry.configure(user,true);release();assert.equal(await reading,parser.read(edited),'Repeated enabled configuration preserves in-flight optimized read');
 const disabling=registry.read(file);registry.configure(user,false);release();assert.equal(await disabling,undefined,'Actual disable revokes pending optimized read');fs.promises.realpath=realpath;

 // Execute the actual patched native write/export caller bodies, including native
 // export privacy mutation, and prove the same request user's provider controls both.
 const hostSource=fs.readFileSync(path.join(root,'src/endpoints/characters.js'),'utf8');
 const privateBody=hostSource.slice(hostSource.indexOf('function unsetPrivateFields('),hostSource.indexOf('function readFromV2('));
 const lodash=createRequire(path.join(root,'package.json'))('lodash');
 const unsetPrivateFields=new Function('_',`${privateBody};return unsetPrivateFields;`)(lodash);
 const {mutateJsonString}=await import(pathToFileURL(path.join(root,'src/util.js')).href);
 let nativeReads=0,nativeWrites=0,exported;
 const callerSource=fs.readFileSync(path.join(dir,'src/endpoints/characters.js'),'utf8').replaceAll('export function','function').replace('export const','const');
 const callers=new Function('fs','fsPromises','path','read','write','mutateJsonString','unsetPrivateFields','sanitize','mime','memoryCache','useDiskCache','parseImageBuffer','writeFileAtomicSync',`${callerSource};return {writeCharacterData,registerCharacterExport};`)(fs,fs.promises,path,image=>{nativeReads++;return parser.read(image);},(image,data)=>{nativeWrites++;return parser.write(image,data);},mutateJsonString,unsetPrivateFields,x=>x,{lookup:()=>false},new Map(),false,async image=>image,(file,data)=>fs.writeFileSync(file,data));
 let exportHandler;callers.registerCharacterExport({post:(route,middleware,handler)=>{exportHandler=handler;}},()=>{});
 const request={user,body:{format:'png',avatar_url:'one.png'}},response={setHeader(){},send:value=>{exported=value;},sendStatus:code=>assert.fail(`Export status ${code}`)};
 for(const enabled of [true,false]) {
  registry.configure(user,enabled);nativeReads=0;nativeWrites=0;
  const data=JSON.stringify({...JSON.parse(native),name:'Written',fav:true,chat:'Private chat',data:{extensions:{fav:true},description:'Full export body'}});
  assert.equal(await callers.writeCharacterData(edited,data,'one',request),true);await exportHandler(request,response);
  const exportedData=JSON.parse(parser.read(exported));assert.equal(exportedData.data.description,'Full export body');assert.equal(exportedData.fav,false);assert.equal(exportedData.data.extensions.fav,false);assert.equal(exportedData.chat,undefined);
  assert.equal(nativeReads,enabled?0:1);assert.equal(nativeWrites,enabled?0:2);
  assert.deepEqual(exported,parser.write(fs.readFileSync(file),mutateJsonString(parser.read(fs.readFileSync(file)),unsetPrivateFields)));
 }
 const require=createRequire(path.join(root,'package.json')),chunks=require('png-chunks-extract')(image);
 const {default:encodePng}=await import(pathToFileURL(path.join(root,'src/png/encode.js')).href);
 chunks.splice(-1,0,{name:'tEXt',data:Buffer.from('chara')});fs.writeFileSync(path.join(dirs,'empty.png'),Buffer.from(encodePng(chunks)));
 t.mock.method(console,'error',()=>{});
 for(const enabled of [false,true]) {
  registry.configure(user,enabled);let status;
  await exportHandler({user,body:{format:'png',avatar_url:'empty.png'}},{setHeader(){},send(){status=200;},sendStatus(code){status=code;}});
  assert.equal(status,500,'Empty metadata export must retain the native failure');
 }
 registry.configure(user,false);assert.equal(await registry.read(file),undefined);assert.equal(await parser.parse(file),parser.read(fs.readFileSync(file)));

 const outside=path.join(dir,'outside.png');fs.writeFileSync(outside,edited);fs.symlinkSync(outside,path.join(dirs,'escape.png'));registry.configure(user,true);await assert.rejects(registry.read(path.join(dirs,'escape.png')),error=>error.code==='UNSAFE_CHARACTER_PATH');
 registry.dispose();assert.equal(registry.forUser(user),undefined);assert.equal(await parser.parse(file),parser.read(fs.readFileSync(file)));
 await patch.removeCharacterPngPatch(dir);assert.equal(fs.readFileSync(target,'utf8'),original);assert.equal((await patch.characterPngPatchStatus(dir)).supported,false);
});


test('known parser source is recognized and uninstall preserves unknown or independently changed native implementations',async t=>{
 const patch=await import('../server/character-png-patch.js');
 const baseline=fs.readFileSync(new URL('./fixtures/character-png-parser.js',import.meta.url),'utf8');
 assert.equal(api.supportsNativeCharacterPngParser(baseline),true);
 assert.equal(api.supportsNativeCharacterPngParser(baseline.replaceAll("=== 'ccv3'", "=== 'other'")),false);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'png-remove-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.mkdirSync(path.join(dir,'src/endpoints'),{recursive:true});fs.copyFileSync(new URL('./fixtures/character-png-consumers.js',import.meta.url),path.join(dir,'src/endpoints/characters.js'));
 const file=path.join(dir,patch.CHARACTER_PNG_FILE),unknown='export const parse = () => "new native version";\n';
 fs.writeFileSync(file,unknown);assert.equal((await patch.installCharacterPngPatch(dir)).supported,false);await patch.removeCharacterPngPatch(dir);assert.equal(fs.readFileSync(file,'utf8'),unknown);
 fs.writeFileSync(file,baseline);assert.equal((await patch.installCharacterPngPatch(dir)).supported,true);
 fs.writeFileSync(file,fs.readFileSync(file,'utf8').replaceAll("=== 'ccv3'", "=== 'other'"));await patch.removeCharacterPngPatch(dir);
 assert.equal(fs.readFileSync(file,'utf8'),baseline.replaceAll("=== 'ccv3'", "=== 'other'"));
 fs.writeFileSync(file,baseline);await patch.installCharacterPngPatch(dir);fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('if (tavernSprintData !== undefined)', 'if (true)'));
 await assert.rejects(patch.removeCharacterPngPatch(dir),/modified/);
});


test('PNG direct consumers coexist with fresh-reader adaptation in complete native modules', {skip:!root},async t=>{
 const png=await import('../server/character-png-patch.js'),startup=await import('../server/startup-patch.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'png-native-cycle-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}');
 for(const relative of png.CHARACTER_PNG_FILES){fs.mkdirSync(path.dirname(path.join(dir,relative)),{recursive:true});fs.copyFileSync(path.join(root,relative),path.join(dir,relative));}
 const first=await startup.installStartupPatches(dir);assert.equal(first['src/endpoints/characters.js'].supported,true);
 const before=new Map(png.CHARACTER_PNG_FILES.map(file=>[file,fs.readFileSync(path.join(dir,file),'utf8')]));
 assert.equal((await png.installCharacterPngPatch(dir)).supported,true);assert.equal((await png.installCharacterPngPatch(dir)).supported,true);
 const second=await startup.installStartupPatches(dir);assert.equal(second['src/endpoints/characters.js'].supported,true);
 for(const relative of png.CHARACTER_PNG_FILES)execFileSync(process.execPath,['--check',path.join(dir,relative)]);
 assert.equal((await png.characterPngPatchStatus(dir)).supported,true);await png.removeCharacterPngPatch(dir);
 for(const [file,source] of before)assert.equal(fs.readFileSync(path.join(dir,file),'utf8'),source);
});
