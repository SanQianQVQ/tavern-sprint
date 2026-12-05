import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installCharacterPngPatch, characterPngPatchStatus, removeCharacterPngPatch } from '../server/character-png-patch.js';
import { installCharacterWorkerPatch, characterWorkerPatchStatus, removeCharacterWorkerPatch } from '../server/character-worker-patch.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'character-patch-composition-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'src/endpoints'), { recursive: true });
    const source = (await Promise.all(['character-png-consumers.js', 'character-worker-consumer.js'].map(file => fs.readFile(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')))).join('\n');
    const parser = await fs.readFile(new URL('./fixtures/character-png-parser.js', import.meta.url), 'utf8');
    const consumerFile = path.join(root, 'src/endpoints/characters.js'), parserFile = path.join(root, 'src/character-card-parser.js');
    await fs.writeFile(consumerFile, source);await fs.writeFile(parserFile, parser);
    return { root, source, parser, consumerFile, parserFile };
}

for (const order of ['png-first', 'worker-first']) test(`PNG and full-reader adapters remain effective and byte-idempotent: ${order}`, async t => {
    const f = await fixture(t);
    const installers = order === 'png-first' ? [installCharacterPngPatch, installCharacterWorkerPatch] : [installCharacterWorkerPatch, installCharacterPngPatch];
    for (const install of installers) assert.equal((await install(f.root)).supported, true);
    assert.equal((await characterPngPatchStatus(f.root)).supported, true);
    assert.equal((await characterWorkerPatchStatus(f.root)).supported, true);
    const combined = await fs.readFile(f.consumerFile, 'utf8'), parser = await fs.readFile(f.parserFile, 'utf8');
    // Both alternating orders must preserve the other adapter's export position.
    for (const install of [...installers, ...installers.toReversed()]) {
        assert.equal((await install(f.root)).supported, true);
        assert.equal(await fs.readFile(f.consumerFile, 'utf8'), combined);
        assert.equal(await fs.readFile(f.parserFile, 'utf8'), parser);
        assert.equal((await characterPngPatchStatus(f.root)).supported, true);
        assert.equal((await characterWorkerPatchStatus(f.root)).supported, true);
    }
    const removers = order === 'png-first' ? [removeCharacterPngPatch, removeCharacterWorkerPatch] : [removeCharacterWorkerPatch, removeCharacterPngPatch];
    await removers[0](f.root);
    assert.equal((await (order === 'png-first' ? characterWorkerPatchStatus : characterPngPatchStatus)(f.root)).supported, true);
    await removers[1](f.root);
    assert.equal(await fs.readFile(f.consumerFile, 'utf8'), f.source);
    assert.equal(await fs.readFile(f.parserFile, 'utf8'), f.parser);
});

test('composition does not accept a changed hook or duplicate capability export', async t => {
    const f = await fixture(t);
    await installCharacterPngPatch(f.root);await installCharacterWorkerPatch(f.root);
    const combined = await fs.readFile(f.consumerFile, 'utf8');
    const changes = [
        { text: combined.replace('const outputImage = (tavernSprintPngWriter?.write || write)(inputImage, data);', 'const outputImage = write(inputImage, data);'), status: characterPngPatchStatus, install: installCharacterPngPatch },
        { text: combined.replace('?.(request, response)) return;', '?.(request, response)) throw new Error();'), status: characterWorkerPatchStatus, install: installCharacterWorkerPatch },
        { text: combined + '\n// TavernSprint character PNG consumer capability\nexport const tavernSprintCharacterPngConsumerVersion = 1;\n', status: characterPngPatchStatus, install: installCharacterPngPatch },
        { text: combined + '\n// TavernSprint foreground character worker capability\nexport const tavernSprintCharacterWorkerVersion = 1;\n', status: characterWorkerPatchStatus, install: installCharacterWorkerPatch },
    ];
    for (const item of changes) {
        await fs.writeFile(f.consumerFile, item.text);
        assert.equal((await item.status(f.root)).supported, false);
        assert.equal((await item.install(f.root)).supported, false);
        assert.equal(await fs.readFile(f.consumerFile, 'utf8'), item.text);
    }
});

test('PNG parser refuses simultaneous legacy and current capability declarations', async t => {
    const f = await fixture(t);
    assert.equal((await installCharacterPngPatch(f.root)).supported, true);
    const changed = await fs.readFile(f.parserFile, 'utf8') + '\n// TavernSprint character PNG capability\nexport const tavernSprintCharacterPngVersion = 1;\n';
    await fs.writeFile(f.parserFile, changed);
    assert.equal((await characterPngPatchStatus(f.root)).supported, false);
    assert.equal((await installCharacterPngPatch(f.root)).supported, false);
    assert.equal(await fs.readFile(f.parserFile, 'utf8'), changed);
});

test('prepared real host keeps both character adapters and the complete-catalog startup gate active', { skip: !process.env.SILLYTAVERN_ROOT, timeout: 30000 }, async t => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath, pathToFileURL } = await import('node:url');
    const nativeRoot = process.env.SILLYTAVERN_ROOT, root = await fs.mkdtemp(path.join(os.tmpdir(), 'character-composed-host-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    // A private source copy gives createService real native modules without
    // modifying the user's checkout or replacing them with permissive fixtures.
    for (const name of ['src', 'public', 'default']) await fs.cp(path.join(nativeRoot, name), path.join(root, name), { recursive: true });
    for (const name of ['package.json', 'server.js']) await fs.copyFile(path.join(nativeRoot, name), path.join(root, name));
    await fs.copyFile(path.join(nativeRoot, 'default/config.yaml'), path.join(root, 'config.yaml'));
    await fs.symlink(path.join(nativeRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    const plugin = path.join(root, 'plugins/tavern-sprint'), pluginSource = fileURLToPath(new URL('../', import.meta.url));
    await fs.mkdir(plugin, { recursive: true });
    for (const name of ['server', 'frontend', 'shared', 'tools']) await fs.cp(path.join(pluginSource, name), path.join(plugin, name), { recursive: true });
    for (const name of ['package.json', 'package-lock.json', 'manifest.json']) await fs.copyFile(path.join(pluginSource, name), path.join(plugin, name));
    await fs.symlink(path.join(pluginSource, 'node_modules'), path.join(plugin, 'node_modules'), 'dir');
    const prepare = path.join(plugin, 'tools/prepare-startup.js');
    await consentFixture(root);
    let prepared;
    try { prepared = execFileSync(process.execPath, [prepare, root], { encoding: 'utf8', cwd: root, timeout: 10000 }); }
    catch (error) { assert.fail(`${error.message}\n${error.stdout}\n${error.stderr}`); }
    const outcomes = JSON.parse(prepared);
    assert.equal(outcomes.characterPng.supported, true);assert.equal(outcomes.characterWorker.supported, true);
    const script = `import fs from 'node:fs/promises';import path from 'node:path';import {pathToFileURL} from 'node:url';
        const root=process.argv[2];globalThis.DATA_ROOT=path.join(root,'data');
        const {createService}=await import(${JSON.stringify(pathToFileURL(path.join(plugin, 'server/index.js')).href)});
        const {setConfigFilePath}=await import(pathToFileURL(path.join(root,'src/util.js')).href);setConfigFilePath(path.join(root,'config.yaml'));
        const {getUserDirectories}=await import(pathToFileURL(path.join(root,'src/users.js')).href);
        const directories=getUserDirectories('default-user');for(const directory of Object.values(directories))await fs.mkdir(directory,{recursive:true});
        await fs.writeFile(path.join(directories.root,'tavern-sprint-consent.json'),await fs.readFile(path.join(root,'.tavern-sprint-consent.json')));
        const service=await createService(root);try{const config=await service.getConfig({directories,profile:{handle:'default-user',created:1}});
        console.log('CAPABILITIES '+JSON.stringify({png:config.characterPng,worker:config.capabilities.characterWorker,catalog:config.capabilities.characterCatalog}));}finally{await service.dispose();}`;
    const probe = path.join(root, 'probe.mjs');await fs.writeFile(probe, script);
    const output = execFileSync(process.execPath, [probe, root], { encoding: 'utf8', cwd: root, timeout: 15000 });
    const line = output.split('\n').find(value => value.startsWith('CAPABILITIES '));
    assert.ok(line, output);
    const observed = JSON.parse(line.slice('CAPABILITIES '.length));
    assert.equal(observed.png.supported, true, observed.png.reason);
    assert.equal(observed.worker.supported, true, observed.worker.reason);
    assert.equal(observed.catalog.background, true, observed.catalog.backgroundReason);
});
