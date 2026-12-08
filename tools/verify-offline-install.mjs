import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';
import { isOfflineMemberPath, verifyInstalledFiles } from '../server/offline-files.js';
import { observeAcorn, raiseTermuxHostParsers, termuxLockProbe } from './offline-termux-verification.mjs';

const exec = promisify(execFile);
const [host, archiveA, archiveB] = process.argv.slice(2);
if (!host || !archiveA) {
    console.error('Usage: node tools/verify-offline-install.mjs <disposable-sillytavern> <zip-directory> [<other-version-zip-directory>]');
    process.exit(2);
}
const root = path.resolve(host);
const backend = path.join(root, 'plugins/tavern-sprint');
const frontend = path.join(root, 'public/scripts/extensions/third-party/tavern-sprint');
const config = path.join(root, 'config.yaml');
const api = '/api/plugins/tavern-sprint';
const exists = filename => fs.stat(filename).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
});

const windowsTar = process.platform === 'win32' && path.join(process.env.SystemRoot, 'System32/tar.exe');
async function archiveMembers(archive) {
    const names = (await (windowsTar ? exec(windowsTar, ['-tf', archive]) : exec('unzip', ['-Z1', archive])))
        .stdout.trimEnd().split(/\r?\n/);
    const listing = (await (windowsTar ? exec(windowsTar, ['-tvf', archive]) : exec('unzip', ['-Zl', archive])))
        .stdout.trimEnd().split(/\r?\n/);
    const detail = windowsTar ? listing : listing.slice(2, -1);
    assert.equal(detail.length, names.length);
    const paths = new Map();
    const directories = new Set();
    const members = new Set();
    for (const [index, name] of names.entries()) {
        assert.ok(detail[index].startsWith('-') && detail[index].endsWith(' ' + name), 'Only regular ZIP members are allowed');
        const segments = name.split('/');
        assert.equal(segments.shift(), 'tavern-sprint');
        assert.ok(isOfflineMemberPath(segments.join('/')), 'Invalid ZIP member path');
        let prefix = 'tavern-sprint';
        for (const segment of segments) {
            prefix += '/' + segment;
            const key = prefix.toLowerCase();
            assert.ok(!paths.has(key) || paths.get(key) === prefix, 'Case-colliding ZIP member');
            paths.set(key, prefix);
            if (prefix !== name) {
                assert.ok(!members.has(prefix), 'File used as a ZIP directory');
                directories.add(prefix);
            }
        }
        assert.ok(!directories.has(name), 'File used as a ZIP directory');
        assert.ok(!members.has(name), 'Duplicate ZIP member');
        members.add(name);
    }
    assert.ok(members.delete('tavern-sprint/install-manifest.json'), 'Missing ZIP install manifest');
    return [...members].map(name => name.slice('tavern-sprint/'.length)).sort();
}

async function extractPair(directory, destination) {
    const names = await fs.readdir(directory);
    const pair = {};
    for (const component of ['frontend', 'backend']) {
        const entries = names.filter(name => name.startsWith('tavern-sprint-v') && name.endsWith(`-${component}.zip`));
        assert.equal(entries.length, 1, `Expected one ${component} ZIP per input directory`);
        const unpacked = path.join(destination, component);
        await fs.mkdir(unpacked, { recursive:true });
        const archive = path.resolve(directory, entries[0]);
        const members = await archiveMembers(archive);
        if (windowsTar) await exec(windowsTar, ['-xf', archive, '-C', unpacked]);
        else await exec('unzip', ['-q', archive, '-d', unpacked]);
        const tree = path.join(unpacked, 'tavern-sprint');
        const manifest = JSON.parse(await fs.readFile(path.join(tree, 'install-manifest.json'), 'utf8'));
        assert.equal(manifest.schemaVersion, 1);
        assert.equal(manifest.component, component);
        assert.equal(manifest.tag, 'v' + manifest.version);
        assert.equal(entries[0], `tavern-sprint-${manifest.tag}-${component}.zip`);
        assert.match(manifest.commit, /^[a-f0-9]{40}$/);
        assert.deepEqual(Object.keys(manifest.files).sort(), members);
        await verifyInstalledFiles(tree, manifest);
        pair[component] = tree;
        if (component === 'backend') {
            for (const key of ['tag','commit','version','pairProtocol','dataEpoch']) assert.equal(manifest[key], pair.manifest[key]);
            assert.deepEqual(manifest.host, pair.manifest.host);
            pair.backendManifest = manifest;
        } else pair.manifest = manifest;
    }
    return pair;
}

async function freePort() {
    const listener = net.createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const {port} = listener.address();
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    return port;
}

let running, output = '', stage = 'preflight';
const runtimeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
runtimeEnv.PATH = path.join(root, 'no-system-tools');
let nodeArgs = [];
const run = (script, ...args) => exec(process.execPath, [...nodeArgs, script, root, ...args], { cwd:root, timeout:30000, env:runtimeEnv });
async function start() {
    const port = await freePort();
    let cookie;
    const request = async (resource, init = {}) => {
        const headers = { ...init.headers };
        if (cookie) headers.Cookie = cookie;
        const response = await fetch(`http://127.0.0.1:${port}${resource}`, { ...init, headers, signal:AbortSignal.timeout(3000) });
        if (!cookie) cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
        return response;
    };
    output = '';
    running = spawn(process.execPath, [...nodeArgs, 'server.js', '--port', String(port), '--autorun=false'], { cwd:root, env:runtimeEnv, stdio:['ignore','pipe','pipe'] });
    for (const stream of [running.stdout, running.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-16000); });
    running.on('error', error => { output += error.code; });
    for (let attempt = 0; attempt < 150; attempt++) {
        if (running.exitCode !== null) break;
        try {
            if ((await request('/version')).ok) return request;
        } catch (error) {
            if (error.cause?.code !== 'ECONNREFUSED' && error.name !== 'TimeoutError') throw error;
        }
        await delay(200);
    }
    throw new Error('SillyTavern did not listen');
}

async function stop(signal = 'SIGTERM') {
    const child = running;
    running = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const exited = once(child, 'exit');
    const limit = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
        child.kill(signal);
        return await exited;
    } finally { clearTimeout(limit); }
}

async function frontendWorks(request, version) {
    const discovered = await (await request('/api/extensions/discover')).json();
    assert.ok(discovered.some(entry => entry.type === 'global' && entry.name === 'third-party/tavern-sprint'));
    const base = '/scripts/extensions/third-party/tavern-sprint';
    assert.equal((await (await request(base + '/manifest.json')).json()).version, version);
    for (const file of ['frontend/consent-entry.js', 'frontend/style.css', 'frontend/locales/zh-CN.json']) {
        assert.equal((await request(`${base}/${file}`)).status, 200);
    }
}

async function backendWorks(request, version) {
    const health = await request(api + '/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).version, version);
}

async function activeConsent(request) {
    const token = await (await request('/csrf-token')).json();
    const consent = await (await request(api + '/consent')).json();
    assert.equal(consent.accepted, false);
    assert.equal(consent.deploymentAccepted, false);
    assert.equal(consent.isAdmin, true);
    for (const route of ['/deployment','']) {
        const response = await request(api + '/consent' + route, {
            method:'POST',
            headers:{ 'x-csrf-token':token.token, 'content-type':'application/json' },
            body:JSON.stringify({ version:consent.version, accepted:true }),
        });
        assert.equal(response.status, 200);
    }
    const activated = await (await request(api + '/consent')).json();
    assert.equal(activated.deploymentAccepted, true);
    assert.equal(activated.accepted, true);
    assert.equal(activated.activation.state, 'active');
}

async function resources(request) {
    const worker = await request(api + '/asset-worker.js');
    assert.equal(worker.status, 200);
    assert.equal(worker.headers.get('service-worker-allowed'), '/');
    assert.match(await worker.text(), /addEventListener/);
    const base = 'frontend/vendor/';
    const wasm = async file => {
        const response = await request(`${api}/assets/${base}${file}`);
        assert.equal(response.status, 200);
        const bytes = await response.arrayBuffer();
        assert.equal(WebAssembly.validate(bytes), true);
        return bytes;
    };
    const body = new TextEncoder().encode('离线 TavernSprint '.repeat(100));
    const br = await import(pathToFileURL(path.join(backend, base, 'brotli-wasm/brotli_wasm.js')));
    await br.default(await wasm('brotli-wasm/brotli_wasm_bg.wasm'));
    assert.deepEqual(new Uint8Array(brotliDecompressSync(br.compress(body, {quality:4}))), body);
    const zstdBytes = await wasm('zstd-wasm/zstd.wasm');
    const zstd = await import(pathToFileURL(path.join(backend, base, 'zstd-wasm/module.js')));
    const { compress } = await import(pathToFileURL(path.join(backend, base, 'zstd-wasm/simple/compress.js')));
    zstd.Module.init(zstdBytes);
    await zstd.waitInitialized();
    assert.deepEqual(new Uint8Array(zstdDecompressSync(compress(body))), body);
}

async function install(pair, both) {
    await run(path.join(pair.backend, 'tools/prepare-startup.js'), '--check');
    await fs.cp(pair.backend, backend, { recursive:true, errorOnExist:true, force:false });
    if (both) await fs.cp(pair.frontend, frontend, { recursive:true, errorOnExist:true, force:false });
    await run(path.join(backend, 'tools/prepare-startup.js'));
}

async function reInstall(pair, backup) {
    await run(path.join(pair.backend, 'tools/prepare-startup.js'), '--check');
    const restoreTool = path.join(backend, 'tools/uninstall.js');
    await run(restoreTool);
    await fs.mkdir(backup);
    await fs.rename(backend, path.join(backup, 'backend'));
    await fs.rename(frontend, path.join(backup, 'frontend'));
    await install(pair, true);
}

async function testRaisedAcorn(pair, observer) {
    const prepare = path.join(backend, 'tools/prepare-startup.js');
    const uninstall = path.join(backend, 'tools/uninstall.js');
    const main = path.join(root, 'src/server-main.js');
    await run(uninstall);
    const stock = await fs.readFile(main, 'utf8');
    const raised = raiseTermuxHostParsers(stock);
    await fs.writeFile(main, raised);
    await observer.reset();
    await run(prepare);
    await observer.raised();
    const patched = await fs.readFile(main, 'utf8');
    assert.match(patched, /TavernSprint upload compression parser begin/);
    assert.match(patched, /TavernSprint CDN public files begin/);
    assert.equal(patched.match(/limit: '1024mb'/g)?.length, 2);
    assert.ok(patched.includes("bodyParser.json({ limit: '1024mb' })"));
    assert.ok(patched.includes("bodyParser.urlencoded({ extended: true, limit: '1024mb' })"));
    await observer.reset();
    const request = await start();
    await backendWorks(request, pair.manifest.version);
    const configResponse = await request(api + '/config');
    assert.equal(configResponse.status, 200);
    const {consent, uploadCompression} = await configResponse.json();
    assert.equal(consent.activation.state, 'active');
    assert.equal(uploadCompression.supported, true);
    assert.equal(uploadCompression.requiresRestart, false);
    const cdnResponse = await request(api + '/cdn');
    assert.equal(cdnResponse.status, 200);
    const {capabilities} = await cdnResponse.json();
    assert.equal(capabilities.credentialsProtected, true);
    assert.equal(capabilities.requiresRestart, false);
    assert.equal(capabilities.reason, '');
    await observer.raised();
    await stop();
    await run(uninstall);
    assert.equal(await fs.readFile(main, 'utf8'), raised, 'Uninstall must preserve both native 1024 MiB settings');
    await fs.writeFile(main, stock);
    await observer.reset();
    await run(prepare);
    await observer.stock();
}

let scratch;
try {
    for (const destination of [backend, frontend, config, path.join(root, '.tavern-sprint-updates')]) {
        assert.equal(await exists(destination), false, 'Use a fresh disposable SillyTavern directory');
    }
    assert.ok(await exists(path.join(root, 'node_modules/express')), 'Install the host runtime dependencies before blocking the network');
    scratch = await fs.mkdtemp(path.join(root, '.offline-test-'));
    const a = await extractPair(archiveA, path.join(scratch, 'a'));
    const b = archiveB && await extractPair(archiveB, path.join(scratch, 'b'));
    if (b) {
        assert.notEqual(a.manifest.version, b.manifest.version);
        assert.equal(a.manifest.dataEpoch, b.manifest.dataEpoch);
    }
    stage = 'Termux Acorn ZIP capability';
    const observer = process.platform === 'android' && await observeAcorn(
        [a, b].filter(Boolean), scratch, path.join(await fs.realpath(root), 'plugins/tavern-sprint'));
    if (observer) {
        nodeArgs = observer.args;
        await observer.reset();
    }
    const template = await fs.readFile(path.join(root, 'default/config.yaml'), 'utf8');
    await fs.writeFile(config, template.replace(/^enableServerPlugins: false/m, 'enableServerPlugins: true')
        .replace(/^enableServerPluginsAutoUpdate: true/m, 'enableServerPluginsAutoUpdate: false'), { flag:'wx' });

    stage = 'frontend only';
    await fs.mkdir(path.dirname(frontend), { recursive:true });
    await fs.cp(a.frontend, frontend, { recursive:true });
    let request = await start();
    await frontendWorks(request, a.manifest.version);
    assert.equal((await request(api + '/health')).status, 404);
    await stop();
    await fs.rename(frontend, path.join(scratch, 'frontend-only'));

    stage = 'backend only';
    await install(a, false);
    request = await start();
    await backendWorks(request, a.manifest.version);
    assert.equal((await request('/scripts/extensions/third-party/tavern-sprint/manifest.json')).status, 404);
    await activeConsent(request);
    await resources(request);
    stage = 'real lock';
    const reacquire = process.platform === 'android' && await termuxLockProbe(root, a.backendManifest);
    if (reacquire) assert.throws(reacquire, {code:'UPDATE_LOCK_BUSY'});
    else await assert.rejects(run(path.join(backend, 'tools/prepare-startup.js'), '--check'));
    const killed = await stop('SIGKILL');
    if (reacquire) {
        assert.deepEqual(killed, [null, 'SIGKILL'], 'Expected the host to exit by SIGKILL');
        reacquire();
    }

    stage = 'same-version pair';
    await fs.cp(a.frontend, frontend, { recursive:true });
    request = await start();
    await frontendWorks(request, a.manifest.version);
    await backendWorks(request, a.manifest.version);
    assert.equal((await (await request(api + '/consent')).json()).accepted, true);
    const stopped = await stop();
    if (reacquire) {
        assert.deepEqual(stopped, [0, null], 'Expected graceful host shutdown without the SIGKILL fallback');
        reacquire();
    }
    if (observer) await observer.stock();

    const sentinel = path.join(root, 'data/default-user/offline-install-test.txt');
    await fs.writeFile(sentinel, 'user data survives package replacement', { flag:'wx' });
    const steps = b ? [a, b, a] : [a];
    const observed = new Set();
    for (const [index, pair] of steps.entries()) {
        stage = `replace pair ${pair.manifest.version}`;
        await reInstall(pair, path.join(scratch, `backup-${index}`));
        request = await start();
        await frontendWorks(request, pair.manifest.version);
        await backendWorks(request, pair.manifest.version);
        assert.equal((await (await request(api + '/consent')).json()).accepted, true);
        assert.equal(await fs.readFile(sentinel, 'utf8'), 'user data survives package replacement');
        await stop();
        if (observer) await observer.stock();
        if (observer && observer.supported.has(pair) && !observed.has(pair)) {
            stage = `Termux Acorn ZIP load ${pair.manifest.version}`;
            await testRaisedAcorn(pair, observer);
            observed.add(pair);
        }
    }
    if (observer) console.log('Termux: verified stock 500 MiB without Acorn and native 1024 MiB with ZIP-local Acorn 8.16.0.');
    else if (process.platform === 'android') console.log('Termux: this ZIP does not include the 1024 MiB Acorn adapter.');
    console.log(b ? 'Offline installation, same-version reinstall and A–B–A passed' : 'Offline installation and same-version reinstall passed');
} catch (error) {
    // Do not publish native output, file paths, or environment identifiers.
    const code = error.code || error.name;
    const busy = output.includes('UPDATE_LOCK_BUSY') ? '; UPDATE_LOCK_BUSY' : '';
    console.error(`Offline verification failed: ${stage} (${String(code).replace(/[^A-Za-z0-9_ -]/g, '').slice(0, 96)}${busy})`);
    process.exitCode = 1;
} finally {
    await stop();
    if (scratch && process.exitCode !== 1) await fs.rm(scratch, { recursive:true, force:true });
}
