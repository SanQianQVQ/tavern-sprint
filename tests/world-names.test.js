import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const api = await import('../server/world-names.js').catch(() => ({}));
const settings = `    const worldFiles = fs
        .readdirSync(request.user.directories.worlds)
        .filter(file => path.extname(file).toLowerCase() === '.json')
        .sort((a, b) => a.localeCompare(b));
    const world_names = worldFiles.map(item => path.parse(item).name);`;
const consumer = `export async function updateWorldInfoList() {
    const result = await fetch('/api/settings/get', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({}),
    });

    if (result.ok) {
        const data = await result.json();
        const editorSelected = String($('#world_editor_select').find(':selected').text());
        world_names = data.world_names?.length ? data.world_names : [];
        $('#world_info').find('option[value!=""]').remove();
        $('#world_editor_select').find('option[value!=""]').remove();

        world_names.forEach((item, i) => {
            const globalListOption = new Option(item, i.toString());
            globalListOption.selected = selected_world_info.includes(item);
            const editorListOption = new Option(item, i.toString());
            editorListOption.selected = editorSelected === item;
            $('#world_info').append(globalListOption);
            $('#world_editor_select').append(editorListOption);
        });
    }
}`;
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'world-names-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const put = async (name, value) => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value); return file; };
    const file = await put('public/scripts/world-info.js', consumer);
    await put('src/endpoints/settings.js', settings);
    const worlds = path.join(root, 'worlds'); await fs.mkdir(worlds);
    return { root, file, worlds, put, user: { directories: { worlds } } };
}
function runConsumer(source, fetchImpl, initial = ['Previous']) {
    const lists = { '#world_info': [], '#world_editor_select': [] };
    const $ = selector => ({ find: query => ({ text: () => 'Beta', remove: () => { lists[selector] = []; } }), append: option => lists[selector].push(option) });
    function Option(text, value) { this.text = text; this.value = value; }
    const run = new Function('fetch', 'getRequestHeaders', '$', 'Option', 'world_names', 'selected_world_info', `${source.replace('export async function', 'async function')}\nreturn updateWorldInfoList().then(()=>world_names);`);
    return { result: run(fetchImpl, () => ({ 'X-CSRF-Token': 'synthetic' }), $, Option, initial, ['Alpha']), lists };
}

test('world names match native case-insensitive extension and filename locale sorting with one readdir and zero content reads', async t => {
    assert.equal(typeof api.readWorldNames, 'function');
    const f = await fixture(t);
    const names = ['z.json', 'Alpha.JSON', 'Beta.Json', '多点.v2.json', '.json', 'ignored.txt'];
    for (const name of names) await fs.writeFile(path.join(f.worlds, name), 'synthetic unreadable content'.repeat(1000));
    await fs.mkdir(path.join(f.worlds, 'directory.json')); names.push('directory.json');
    const readdir = fs.readdir; let reads = 0;
    t.mock.method(fs, 'readdir', async (...args) => { reads++; return readdir(...args); });
    for (const method of ['readFile', 'open', 'stat', 'lstat']) t.mock.method(fs, method, async () => { throw Error(`Unexpected ${method}: names must not read bodies or inspect files`); });
    const result = await api.readWorldNames(f.user);
    assert.deepEqual(result, { world_names: names.filter(name => path.extname(name).toLowerCase() === '.json').sort((a, b) => a.localeCompare(b)).map(name => path.parse(name).name) });
    assert.equal(reads, 1);
});

test('each user reads their live directory after import, rename and delete; directory failures remain failures', async t => {
    assert.equal(typeof api.readWorldNames, 'function');
    const a = await fixture(t), b = await fixture(t);
    await fs.writeFile(path.join(a.worlds, 'A.json'), '{}'); await fs.writeFile(path.join(b.worlds, 'B.json'), '{}');
    assert.deepEqual(await api.readWorldNames(a.user), { world_names: ['A'] });
    assert.deepEqual(await api.readWorldNames(b.user), { world_names: ['B'] });
    await fs.rename(path.join(a.worlds, 'A.json'), path.join(a.worlds, 'Renamed.JSON'));
    assert.deepEqual(await api.readWorldNames(a.user), { world_names: ['Renamed'] });
    await fs.rm(path.join(a.worlds, 'Renamed.JSON'));
    assert.deepEqual(await api.readWorldNames(a.user), { world_names: [] });
    await fs.rmdir(a.worlds); await assert.rejects(api.readWorldNames(a.user), { code: 'ENOENT' });
});

test('precise consumer patch preserves other BaiBaoKu edits and is idempotent and reversible', async t => {
    assert.equal(typeof api.installWorldNamesPatch, 'function');
    const f = await fixture(t), unrelated = '// existing baibaoku tokenizer bridge\n';
    await fs.writeFile(f.file, unrelated + consumer);
    assert.equal((await api.installWorldNamesPatch(f.root)).supported, true);
    const first = await fs.readFile(f.file, 'utf8');
    assert.equal((await api.worldNamesPatchStatus(f.root)).supported, true);
    await api.installWorldNamesPatch(f.root); assert.equal(await fs.readFile(f.file, 'utf8'), first);
    await fs.appendFile(f.file, '\n// new independent edit\n'); await api.removeWorldNamesPatch(f.root);
    assert.equal(await fs.readFile(f.file, 'utf8'), unrelated + consumer + '\n// new independent edit\n');
    assert.equal((await api.worldNamesPatchStatus(f.root)).supported, false);
});

test('patched native consumer keeps world names and editor/global selections without fetching settings bodies', async t => {
    assert.equal(typeof api.installWorldNamesPatch, 'function');
    const f = await fixture(t); await api.installWorldNamesPatch(f.root);
    const calls = [], source = await fs.readFile(f.file, 'utf8');
    const run = runConsumer(source, async (url, init) => { calls.push({ url, init }); return Response.json({ world_names: ['Alpha', 'Beta'] }); });
    assert.deepEqual(await run.result, ['Alpha', 'Beta']);
    assert.equal(calls.length, 1); assert.equal(calls[0].url, '/api/plugins/tavern-sprint/world-names');
    assert.equal(calls[0].init.method, 'POST'); assert.equal(calls[0].init.headers['X-CSRF-Token'], 'synthetic'); assert.deepEqual(JSON.parse(calls[0].init.body), {});
    assert.deepEqual(run.lists['#world_info'].map(option => option.selected), [true, false]);
    assert.deepEqual(run.lists['#world_editor_select'].map(option => option.selected), [false, true]);
});

test('only 404/503 use native fallback; auth/server/network errors do not fetch all settings or replace the old list', async t => {
    assert.equal(typeof api.installWorldNamesPatch, 'function');
    const f = await fixture(t); await api.installWorldNamesPatch(f.root); const source = await fs.readFile(f.file, 'utf8');
    for (const status of [404, 503, 401, 403, 500]) {
        const calls = [];
        const run = runConsumer(source, async url => { calls.push(url); return calls.length === 1 ? new Response('', { status }) : Response.json({ world_names: ['Native'] }); });
        assert.deepEqual(await run.result, status === 404 || status === 503 ? ['Native'] : ['Previous']);
        assert.deepEqual(calls, status === 404 || status === 503 ? ['/api/plugins/tavern-sprint/world-names', '/api/settings/get'] : ['/api/plugins/tavern-sprint/world-names']);
    }
    const network = Error('network failed'); await assert.rejects(runConsumer(source, async () => { throw network; }).result, error => error === network);
});

test('changed native semantics or modified patch disables only this adapter and never overwrites it', async t => {
    assert.equal(typeof api.installWorldNamesPatch, 'function');
    const f = await fixture(t);
    await f.put('src/endpoints/settings.js', settings.replace('.toLowerCase()', ''));
    assert.equal((await api.installWorldNamesPatch(f.root)).supported, false); assert.equal(await fs.readFile(f.file, 'utf8'), consumer);
    await f.put('src/endpoints/settings.js', settings); await api.installWorldNamesPatch(f.root);
    const modified = (await fs.readFile(f.file, 'utf8')).replace('/api/plugins/tavern-sprint/world-names', '/api/other/world-names');
    await fs.writeFile(f.file, modified);
    assert.equal((await api.worldNamesPatchStatus(f.root)).supported, false); assert.equal((await api.installWorldNamesPatch(f.root)).supported, false);
    await assert.rejects(api.removeWorldNamesPatch(f.root), /modified/i); assert.equal(await fs.readFile(f.file, 'utf8'), modified);
});

test('unknown consumer or symlink is left intact and unavailable only for world names', async t => {
    assert.equal(typeof api.installWorldNamesPatch, 'function');
    const f = await fixture(t), changed = consumer.replace('export async function updateWorldInfoList()', 'export async function replacementList()');
    await fs.writeFile(f.file, changed);
    assert.equal((await api.installWorldNamesPatch(f.root)).supported, false); assert.equal(await fs.readFile(f.file, 'utf8'), changed);
    const target = path.join(f.root, 'target.js'); await fs.rename(f.file, target); await fs.symlink(target, f.file);
    assert.equal((await api.installWorldNamesPatch(f.root)).supported, false);
    await assert.rejects(api.removeWorldNamesPatch(f.root), /普通文件/); assert.equal(await fs.readFile(target, 'utf8'), changed);
});
test('world names require ordinary nonempty native settings source to confirm incompatibility',async t=>{
    const f=await fixture(t);
    assert.equal((await api.installWorldNamesPatch(f.root)).supported,true);
    const native=await f.put('src/endpoints/settings.js',' \n');
    assert.equal((await api.worldNamesPatchStatus(f.root)).confirmedIncompatible,undefined);
    const alternate=await f.put('alternate-settings.js','export function changedHostSettings() {}');
    await fs.rm(native);await fs.symlink(alternate,native);
    assert.equal((await api.worldNamesPatchStatus(f.root)).confirmedIncompatible,undefined);
    await fs.rm(native);await fs.copyFile(alternate,native);
    assert.equal((await api.worldNamesPatchStatus(f.root)).confirmedIncompatible,true);
});
