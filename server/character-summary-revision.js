import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

function section(source,start,end,includeEnd=false) {
    const from=source.indexOf(start),to=source.indexOf(end,from+start.length);
    if(from<0 || to<0)throw new Error(`Unsupported character summary mapping: ${start}`);
    return source.slice(from,to+(includeEnd?end.length:0));
}

/** Semantic source identity for persisted summaries, not a file-integrity check. */
export function summaryRevisionFromSources(source,parser,helpers,dependencies,worldReader='',workerSource='',pngReader='') {
    const parts=[
        section(source,'function getCacheKey(', 'async function writeCharacterData('),
        section(source,'const calculateChatSize =', 'const processCharacter ='),
        section(source,'const imgFile = path.join(directories.characters, item);','return shallow ? toShallow(character) : character;',true),
        section(source,'function getCharaCardV2(', 'async function importFromYaml('),
        parser,helpers,dependencies,worldReader,workerSource,pngReader,
    ];
    return 'summary-v4:'+createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export async function characterSummaryRevision(root) {
    const [source,parser,util,worldReader,workerSource,pngReader,...versions]=await Promise.all([
        fs.readFile(path.join(root,'src/endpoints/characters.js'),'utf8'),
        fs.readFile(path.join(root,'src/character-card-parser.js'),'utf8'),
        fs.readFile(path.join(root,'src/util.js'),'utf8'),
        fs.readFile(path.join(root,'src/endpoints/worldinfo.js'),'utf8'),
        fs.readFile(new URL('./character-summary-worker-thread.js',import.meta.url),'utf8'),
        fs.readFile(new URL('./character-png-reader.js',import.meta.url),'utf8'),
        ...['lodash','png-chunks-extract','png-chunk-text'].map(name=>fs.readFile(path.join(root,'node_modules',name,'package.json'),'utf8').then(text=>JSON.parse(text).version)),
    ]);
    const helpers=section(util,'export function deepMerge(', 'export function clientRelativePath(');
    return summaryRevisionFromSources(source,parser,helpers,JSON.stringify(versions),worldReader,workerSource,pngReader);
}
