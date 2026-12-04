import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nativeFs from 'node:fs';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { CHAT_ANCHOR, CHAT_PATCH, createChatIndexRegistry } from '../server/chat-index-patch.js';
if (!process.argv[2]) throw new Error('Usage: node tools/verify-chat-index.mjs /path/to/SillyTavern');
const source = await fs.readFile(path.join(path.resolve(process.argv[2]), 'src/endpoints/chats.js'),'utf8');
if (source.includes('TavernSprint chat line index')) throw new Error('Baseline contains a TavernSprint chat index patch; use an unmodified SillyTavern checkout');
const start = source.indexOf('export async function getChatInfo(');
const end = source.indexOf('\nexport const router', start);
if (start < 0 || end <= start) throw new Error('Native getChatInfo function boundaries are not recognized');
const fn = source.slice(start,end).replace('export async function', 'async function');
if (fn.split(CHAT_ANCHOR).length !== 2) throw new Error('Native getChatInfo index anchor must match exactly once');
const root = await fs.mkdtemp(path.join(os.tmpdir(),'ts-native-chat-'));
const lodash = {isObjectLike: x=>x!==null && typeof x==='object'};
const parse = text=>{try{return JSON.parse(text);}catch{return null;}};
const make = (body, globals = {})=>new Function('fs','path','readline','formatBytes','tryParse','_','globalThis',body+'\nreturn getChatInfo;')(nativeFs,path,readline,n=>String(n),parse,lodash,globals);
let indexReads = 0;
const original=make(fn), optimized=make(fn.replace(CHAT_ANCHOR,CHAT_PATCH), {
 [Symbol.for('tavern-sprint.chat-line-index')]: file => { indexReads++; return registry.read(file); },
});
const registry=createChatIndexRegistry();
const user={directories:{root,chats:path.join(root,'chats')}};
await fs.mkdir(user.directories.chats);registry.configure(user,true);
const variants=[
 '', '\n', '{}\n', '{"chat_metadata":{"x":1}}\n',
 '{"chat_metadata":{"x":1}}\n{"name":"角色","mes":"末尾😀","send_date":"date"}\n',
 '{"chat_metadata":{"x":1}}\r\n{"name":"角色","mes":"正文"}\r\n\r\n',
 '{}\n{"name":"角色","mes":"正文"}\nBROKEN',
 '{}\n{"name":"角色","mes":"正文"}',
 '{}\r{"name":"角色","mes":"正文"}\r',
 '{"chat_metadata":[]}\n{"character_name":"角色","mes":""}\n',
];
try {
 for(let i=0;i<variants.length;i++) {
  const file=path.join(user.directories.chats,`case${i}.jsonl`); await fs.writeFile(file,variants[i]);
  for(const metadata of [false,true]) {
   assert.deepEqual(await optimized(file,{avatar:'a.png'},metadata),await original(file,{avatar:'a.png'},metadata));
   assert.deepEqual(await optimized(file,{avatar:'a.png'},metadata),await original(file,{avatar:'a.png'},metadata));
   const matcher=texts=>texts.some(x=>x.includes('正文'));
   assert.deepEqual(await optimized(file,{},metadata,matcher),await original(file,{},metadata,matcher));
  }
 }
 assert.ok(indexReads > 0, 'Optimized path must actually read the index');
 console.log(JSON.stringify({indexReads,nativeSource:'SillyTavern 1.19.1 src/endpoints/chats.js getChatInfo',variants:variants.length,comparisons:variants.length*6,passed:true}));
} finally {registry.dispose();await fs.rm(root,{recursive:true,force:true});}
