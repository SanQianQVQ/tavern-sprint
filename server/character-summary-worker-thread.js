import { createCharacterPngReader, supportsNativeCharacterPngParser } from './character-png-reader.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData, threadId } from 'node:worker_threads';

function section(source, start, end, includeEnd = false) {
    const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
    if (from < 0 || to < 0 || source.indexOf(start, from + 1) !== -1) throw new Error('Unsupported native character projection');
    return source.slice(from, to + (includeEnd ? end.length : 0));
}
const root = workerData.root;
const require = createRequire(path.join(root, 'package.json'));
const native = relative => import(pathToFileURL(path.join(root, relative)).href);
if (!supportsNativeCharacterPngParser(fs.readFileSync(path.join(root, 'src/character-card-parser.js'), 'utf8'))) throw new Error('Unsupported native character PNG parser');
const { parse } = createCharacterPngReader(fs);
const [{ deepMerge, humanizedDateTime, tryParse }, { readWorldInfoFile }] = await Promise.all([
    native('src/util.js'), native('src/endpoints/worldinfo.js'),
]);
const source = fs.readFileSync(path.join(root, 'src/endpoints/characters.js'), 'utf8');
// These are the host's actual projection functions, not a parallel field mapping.
// Importing the entire character router would initialize its config/cache machinery
// in another isolate. Only its pure native projection and uncached PNG read run here.
const helpers = section(source, 'const calculateChatSize =', '/**\n * processCharacter');
const conversion = section(source, 'function getCharaCardV2(', 'async function importFromYaml(');
const body = section(source, 'const imgFile = path.join(directories.characters, item);', 'return shallow ? toShallow(character) : character;', true)
    .replace('await readCharacterData(imgFile)', 'await parse(imgFile)');
if (!body.includes('await parse(imgFile)')) throw new Error('Unsupported native character read');
const project = new Function('fs', 'path', '_', 'parse', 'deepMerge', 'humanizedDateTime', 'tryParse', 'readWorldInfoFile',
    `${helpers}\n${conversion}\nreturn async (item, directories, shallow) => { ${body} };`)(fs, path, require('lodash'), parse, deepMerge, humanizedDateTime, tryParse, readWorldInfoFile);

parentPort.on('message', async ({ sequence, id, directories, shallow = true }) => {
    let nativeProjection = false;
    try {
        const rootPath = fs.realpathSync(directories.characters), file = fs.realpathSync(path.join(directories.characters, id));
        const relative = path.relative(rootPath, file);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Object.assign(new Error('Unsafe character path'), { code: 'UNSAFE_CHARACTER_PATH' });
        nativeProjection = true;
        const summary = await project(id, directories, shallow);
        if (!summary?.name) throw Object.assign(new Error('Invalid character'), { code: 'INVALID_CHARACTER' });
        const serialized = new TextEncoder().encode(JSON.stringify(summary));
        const metadata = { name: summary.name, fav: summary.fav, date_added: summary.date_added, create_date: summary.create_date, data_size: summary.data_size };
        parentPort.postMessage({ sequence, result: { serialized, metadata, workerThreadId: threadId } }, [serialized.buffer]);
    } catch (error) { parentPort.postMessage({ sequence, error: { name: error.name, code: error.code, nativeProjection } }); }
});
parentPort.postMessage({ ready: true });
