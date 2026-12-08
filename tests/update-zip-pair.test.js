import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { createUpdateService, mountUpdateRoutes } from '../server/updates.js';
import { installUpdatePatches } from '../server/update-patch.js';
import { runCommand } from '../server/update-common.js';

const repoApi = 'https://api.github.com/repos/SanQianQVQ/tavern-sprint';
const origin = 'https://github.com/SanQianQVQ/tavern-sprint';
const compatibility = { pairProtocol: 1, dataEpoch: 1 };
const input = { global: false, extensionName: 'tavern-sprint', channel: 'stable' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const a = { id: 1, version: '1.0.0', tag: 'v1.0.0', commit: 'a'.repeat(40) };
const b = { id: 2, version: '1.0.1', tag: 'v1.0.1', commit: 'b'.repeat(40) };

async function put(root, name, value, mode) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value, { mode });
}

// Independent ZIP fixture writer: ordinary stored entries, including Unix mode
// information. The updater reads the ZIP bytes (not this fixture's local tree).
function zip(entries) {
    const contents = [], central = [];
    let offset = 0;
    for (const { name, bytes, mode } of entries) {
        const filename = Buffer.from('tavern-sprint/' + name);
        let crc = -1;
        for (const byte of bytes) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
        }
        crc = (crc ^ -1) >>> 0;
        const compressed = bytes.length > 256 ? deflateRawSync(bytes) : bytes;
        const local = Buffer.alloc(30), index = Buffer.alloc(46);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        if (compressed !== bytes) local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(bytes.length, 22);
        local.writeUInt16LE(filename.length, 26);
        index.writeUInt32LE(0x02014b50, 0);
        index.writeUInt16LE(0x0314, 4);
        local.copy(index, 6, 4, 30);
        index.writeUInt32LE((mode << 16) >>> 0, 38);
        index.writeUInt32LE(offset, 42);
        contents.push(local, filename, compressed);
        central.push(index, filename);
        offset += local.length + filename.length + compressed.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(central.reduce((size, entry) => size + entry.length, 0), 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...contents, ...central, end]);
}

async function fixture(t, options = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ts-zip-pair-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const backend = path.join(root, 'plugins/tavern-sprint');
    const dataRoot = path.join(root, 'data');
    const userRoot = path.join(dataRoot, 'default-user');
    const userExtensions = path.join(userRoot, 'extensions');
    const frontend = options.globalFrontend
        ? path.join(root, 'public/scripts/extensions/third-party/tavern-sprint')
        : path.join(userExtensions, 'tavern-sprint');
    const directory = path.join(root, '.tavern-sprint-updates');
    const admin = { profile: { admin: true }, directories: { root: userRoot, extensions: userExtensions } };
    const putHost = (file, value) => put(root, file, value);
    const adapter = 'public/fixture-adapter.js';
    const consent = '.tavern-sprint-consent.json';
    const userFile = 'data/default-user/chats/keep.jsonl';
    const originalConsent = '{ "fixture": true }\n';
    const userData = 'untouched user data\n';
    await putHost('package.json', JSON.stringify({ type: 'module', version: options.hostVersion ?? '1.19.1' }));
    await putHost('server.js', `globalThis.DATA_ROOT = ${JSON.stringify(dataRoot)};
try {
    await import('./src/server-main.js');
} catch (error) {
    console.error(error);
}
`);
    await putHost('src/plugin-loader.js', '            const pluginRepo = git(pluginPath);');
    await putHost('src/util.js', 'export function getConfigValue() { return false; }');
    await putHost('src/server-main.js', `import fs from 'node:fs/promises';
import { init } from '../plugins/tavern-sprint/server/index.js';
const express = () => ({ use() {} });
const app = express();
const cliArgs = {};
const serverEvents = { emit() {} };
const EVENT_NAMES = { SERVER_STARTED: 'started' };
class ServerStartup { async start() {} }
async function postSetupTasks() {
    const browserLaunchUrl = '';
    serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });
    await fs.writeFile('observed.txt', await fs.readFile(${JSON.stringify(adapter)}, 'utf8'));
}
Promise.resolve().then(init)
    .then(() => new ServerStartup(app, cliArgs).start())
    .then(postSetupTasks);
`);
    await putHost(adapter, 'old adapter');
    await putHost(consent, originalConsent);
    await putHost(userFile, userData);
    const metadata = [], filesByUrl = new Map();
    for (const release of [a, b]) {
        const assets = [];
        const record = { id: release.id, tag_name: release.tag, target_commitish: 'main', draft: false, prerelease: false,
            published_at: '2026-12-07T06:00:00Z', assets };
        metadata.push(record);
        for (const component of ['frontend', 'backend']) {
            const isFrontend = component === 'frontend', candidate = release === b;
            const entries = Object.entries(isFrontend ? {
                'manifest.json': JSON.stringify({ version: release.version, homePage: origin, js: 'frontend/consent-entry.js' }),
                'frontend/consent-entry.js': 'export {};\n',
            } : {
                'package.json': JSON.stringify({ name: 'tavern-sprint', version: release.version, type: 'module' }),
                'package-lock.json': '{}',
                'server/update-release.json': JSON.stringify(compatibility),
                'server/update-files.json': JSON.stringify([adapter]),
                'server/update-zip-identity.js': 'export {};\n',
                'server/index.js': `export function init() { globalThis[Symbol.for('TavernSprint.pairedBoot')]?.activate(import.meta.url); }`,
                'node_modules/fixture-dependency/index.js': 'export {};\n',
                'tools/uninstall.js': `import fs from 'node:fs/promises'; await fs.writeFile(${JSON.stringify(adapter)}, 'native');`,
                'tools/prepare-startup.js': `import fs from 'node:fs/promises';
import { installUpdatePatches } from ${JSON.stringify(new URL('../server/update-patch.js', import.meta.url).href)};
await fs.writeFile(${JSON.stringify(adapter)}, 'new adapter');
await fs.writeFile(${JSON.stringify(consent)}, 'new consent');
const result = await installUpdatePatches(process.cwd(), { pluginRoot: ${JSON.stringify(backend)} });
if (!result.pairedSupported) throw new Error(result.pairedReason || result.reason);`,
            }).map(([name, value]) => ({ name, bytes: Buffer.from(value), mode: 0o100644 }));
            const manifest = {
                schemaVersion: 1, component, version: release.version, tag: release.tag, commit: release.commit, ...compatibility,
                host: { sillyTavern: (candidate && options.hostVersion) || '1.19.1', node: '>=20.3.0' },
                ...(isFrontend ? {} : { platforms: [{ platform: process.platform, arch: process.arch,
                    ...(['darwin', 'win32'].includes(process.platform) ? { nodeModuleAbis: [Number(process.versions.modules)] } : {}) }] }),
                files: Object.fromEntries(entries.map(({ name, bytes }) => [name, { sha256: sha(bytes), size: bytes.length, executable: false }])),
            };
            if (candidate && !isFrontend) options.candidateManifest?.(manifest);
            entries.push({ name: 'install-manifest.json', bytes: Buffer.from(JSON.stringify(manifest)), mode: 0o100644 });
            if (!candidate) {
                for (const { name, bytes } of entries) await put(isFrontend ? frontend : backend, name, bytes);
            }
            if (candidate && !isFrontend) options.candidateEntries?.(entries);
            const archive = zip(entries);
            const name = `tavern-sprint-${release.tag}-${component}.zip`;
            const url = `${origin}/releases/download/${release.tag}/${name}`;
            const asset = { id: assets.length + (candidate ? 20 : 10), state: 'uploaded', name, size: archive.length,
                browser_download_url: url, digest: 'sha256:' + sha(archive) };
            assets.push(asset);
            filesByUrl.set(url, candidate && !isFrontend && options.badDownload ? Buffer.alloc(archive.length) : archive);
        }
    }
    const patch = await installUpdatePatches(root, { pluginRoot: backend });
    assert.equal(patch.pairedSupported, true, patch.pairedReason);
    const urls = [];
    function metadataResponse(value) {
        const url = String(value);
        const record = metadata.find(item => url === `${repoApi}/releases/${item.id}` || url === `${repoApi}/releases/tags/${item.tag_name}`);
        if (record) return Response.json(record);
        if (url === repoApi + '/releases?per_page=100') return Response.json(metadata);
        if (url.startsWith(repoApi + '/contents/server/update-release.json?ref=')) return Response.json(compatibility);
        const annotation = 'c'.repeat(40);
        if (url === `${repoApi}/git/tags/${annotation}`) {
            return Response.json({ sha: annotation, object: { type: 'commit', sha: b.commit } });
        }
        for (const release of [a, b]) {
            if (url === `${repoApi}/git/ref/tags/${release.tag}`) {
                return Response.json({ ref: 'refs/tags/' + release.tag, object: release === b
                    ? { type: 'tag', sha: annotation } : { type: 'commit', sha: release.commit } });
            }
        }
        throw new Error('unexpected update URL: ' + url);
    }
    const fetchImpl = async (url) => {
        urls.push(String(url));
        const archive = filesByUrl.get(String(url));
        return archive ? new Response(archive) : metadataResponse(url);
    };
    const commands = [];
    const service = await createUpdateService(root, {
        runningBackendVersion: options.runningBackendVersion ?? a.version,
        pluginRoot: backend, fetchImpl, accountsEnabled: async () => false,
        runner: async command => { commands.push(command); throw new Error('ZIP invoked an external tool: ' + command); },
    });
    t.after(() => service.dispose());
    const pendingFile = path.join(directory, 'pending-pair.json');
    const pending = async () => JSON.parse(await fs.readFile(pendingFile, 'utf8'));
    const prepare = () => service.preparePair(admin, { ...input, releaseId: b.id, commit: b.commit });
    const installed = async () => Promise.all([backend, frontend].map(async dest =>
        JSON.parse(await fs.readFile(path.join(dest, 'install-manifest.json'), 'utf8')).version));
    await putHost('fixture-zip-network.mjs', `import fs from 'node:fs/promises';
import path from 'node:path';
const repoApi = ${JSON.stringify(repoApi)}, metadata = ${JSON.stringify(metadata)}, compatibility = ${JSON.stringify(compatibility)};
const a = ${JSON.stringify(a)}, b = ${JSON.stringify(b)};
if (process.env.TEST_ZIP_ASSET_CHANGED) metadata[1].assets[1].digest = 'sha256:' + 'f'.repeat(64);
const nativeRename = fs.rename;
fs.rename = async (from,to) => {
    const result = await nativeRename(from,to);
    if (process.env.TEST_ZIP_INTERRUPT && path.basename(from) === 'candidate' && to === ${JSON.stringify(backend)}) process.kill(process.pid, 'SIGKILL');
    return result;
};
globalThis.fetch = async function(url) {
    if (process.env.TEST_ZIP_OFFLINE) {
        await fs.writeFile('unexpected-network.txt', String(url));
        throw new Error('fixture offline');
    }
    return (${metadataResponse.toString()})(url);
};`);
    const start = env => runCommand(process.execPath, ['--import=./fixture-zip-network.mjs', 'server.js'], { cwd: root, env: { ...process.env, ...env }, timeout: 10_000 });
    return { root, directory, backend, frontend, pendingFile, pending, profile: admin, service, urls, commands, prepare, installed, start,
        read: file => fs.readFile(path.join(root, file), 'utf8'), adapter, consent, originalConsent, userFile, userData };
}

function runningZipIdentityRoute(service) {
    const routes = new Map();
    mountUpdateRoutes({ get() {}, post: (name, handler) => routes.set(name, handler) }, service);
    const handler = routes.get('/updates/pair/running-zip-identity');
    assert.equal(typeof handler, 'function', 'the consent-gated maintenance endpoint is registered');
    return async (user, fields) => {
        let status = 200, result;
        const res = { status(value) { status = value; return this; }, json(value) { result = value; } };
        const body = { global: input.global, extensionName: input.extensionName, frontendVersion: a.version, ...fields };
        await handler({ user, body }, res);
        assert.equal(status, 200);
        return result;
    };
}

test('maintenance reads the running ZIP pair without checking the candidate, local files, or remote', async t => {
    const f = await fixture(t);
    const queued = JSON.stringify({ release: { ...b, channel: 'stable' } });
    await fs.writeFile(f.pendingFile, queued);
    await fs.writeFile(path.join(f.backend, 'local-note.txt'), 'outside the archive inventory');
    const before = await fs.readdir(f.directory);
    const identity = runningZipIdentityRoute(f.service);
    const status = await f.service.status(f.profile);
    assert.equal(status.server.currentCommit, '');
    assert.equal(status.paired.pending.commit, b.commit);
    assert.deepEqual(await identity({ ...f.profile, profile: { admin: false } }), {
        tag: a.tag, version: a.version, commit: a.commit,
    });
    assert.deepEqual(f.urls, []);
    assert.deepEqual(f.commands, []);
    assert.deepEqual(await fs.readdir(f.directory), before);
    assert.equal(await fs.readFile(f.pendingFile, 'utf8'), queued);
});

test('maintenance returns no ZIP identity when the running or installed pair cannot be confirmed', async t => {
    const f = await fixture(t);
    const identity = runningZipIdentityRoute(f.service);
    assert.equal(await identity(f.profile, { frontendVersion: b.version }), null);
    assert.equal(await identity(f.profile, { frontendVersion: a.version.split('.') }), null);
    assert.equal(await identity(f.profile, { extensionName: '../tavern-sprint' }), null);
    const file = path.join(f.frontend, 'install-manifest.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.mkdir(path.join(f.frontend, '.git'));
    assert.equal(await identity(f.profile), null);
    await fs.rmdir(path.join(f.frontend, '.git'));
    await fs.writeFile(file, JSON.stringify({ ...manifest, commit: b.commit }));
    assert.equal(await identity(f.profile), null);
    await fs.writeFile(file, JSON.stringify({ ...manifest, tag: b.tag }));
    assert.equal(await identity(f.profile), null);
    await fs.rm(file);
    assert.equal(await identity(f.profile), null);
    assert.deepEqual(f.urls, []);
    assert.deepEqual(f.commands, []);
});

test('maintenance requires the loaded backend version, rather than the package version on disk', async t => {
    const f = await fixture(t, { runningBackendVersion: b.version });
    assert.equal((await f.service.status(f.profile)).server.currentVersion, a.version);
    assert.equal(await runningZipIdentityRoute(f.service)(f.profile), null);
});

test('maintenance does not expose global ZIP identity to a non-admin or an unauthenticated caller', async t => {
    const f = await fixture(t, { globalFrontend: true });
    const identity = runningZipIdentityRoute(f.service);
    assert.deepEqual(await identity(f.profile, { global: true }), { tag: a.tag, version: a.version, commit: a.commit });
    assert.equal(await identity({ ...f.profile, profile: { admin: false } }, { global: true }), null);
    assert.equal(await identity(undefined, { global: true }), null);
});

test('global ZIP identity checks the current account for shadows while updates still check all accounts', async t => {
    const f = await fixture(t, { globalFrontend: true });
    const identity = runningZipIdentityRoute(f.service);
    const target = { ...input, global: true };
    const otherCopy = path.join(f.root, 'data/another-user/extensions/alternate-name');
    await fs.cp(f.frontend, otherCopy, { recursive: true });
    await assert.rejects(f.service.checkPair(f.profile, target), /有用户单独安装了 TavernSprint/);
    assert.deepEqual(await identity(f.profile, target), { tag: a.tag, version: a.version, commit: a.commit });

    const currentCopy = path.join(f.profile.directories.extensions, input.extensionName);
    await fs.cp(f.frontend, currentCopy, { recursive: true });
    assert.equal(await identity(f.profile, target), null);
    await fs.rm(currentCopy, { recursive: true });
    await fs.symlink(otherCopy, currentCopy, 'junction');
    assert.equal(await identity(f.profile, target), null);
    assert.deepEqual(f.urls, []);
});

test('checks, stages, and cancels an official ZIP pair without Git or npm', async t => {
    const f = await fixture(t);
    assert.deepEqual(f.urls, []);
    const status = await f.service.status(f.profile);
    assert.equal(status.capabilities.canCheck, true);
    assert.equal(status.capabilities.canPair, true);
    assert.deepEqual(status.policy, { checkEnabled: false, autoUpdate: false });
    await assert.rejects(f.service.setPolicy(f.profile, { checkEnabled: true, autoUpdate: true }), /手动/);
    assert.deepEqual(await f.service.checkPair(f.profile, input), {
        candidate: { ...b, channel: 'stable' }, current: false,
    });
    assert.equal(f.urls.some(url => url.includes('/download/')), false);
    assert.equal((await f.prepare()).paired.pending.commit, b.commit);
    assert.deepEqual(await f.installed(), [a.version, a.version]);
    const queued = await f.pending();
    assert.equal(queued.version, 2);
    assert.equal(JSON.stringify(queued).includes('node_modules/fixture-dependency/index.js'), false);
    assert.equal((await f.service.cancelPair(f.profile)).paired.state, 'idle');
    await assert.rejects(fs.access(f.pendingFile), { code: 'ENOENT' });
    for (const side of ['server', 'frontend']) {
        await assert.rejects(fs.access(path.join(f.directory, queued[side].stage)), { code: 'ENOENT' });
    }
});

test('refuses ZIP staging when only the old paired runner is installed', async t => {
    const f = await fixture(t);
    await fs.rm(path.join(f.directory, 'runner/server/update-zip-identity.js'), { force: true });
    const status = await f.service.status(f.profile);
    assert.equal(status.capabilities.canPair, false);
    assert.match(status.capabilities.canPairReason, /prepare-startup/);
    await assert.rejects(f.prepare(), /prepare-startup/);
    assert.deepEqual(f.urls, []);
});

test('treats ZIP/Git mixed pairs as manual migrations rather than converting either side', async t => {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.frontend, '.git'));
    await assert.rejects(f.service.checkPair(f.profile, input), /混装/);
    await assert.rejects(f.prepare(), /混装/);
    assert.deepEqual(f.urls, []);
});

test('anchors installed ZIPs to the old official manifest, not a locally rewritten manifest', async t => {
    const f = await fixture(t);
    const file = path.join(f.frontend, 'frontend/consent-entry.js');
    await fs.writeFile(file, 'locally modified');
    const marker = path.join(f.frontend, 'install-manifest.json');
    const manifest = JSON.parse(await fs.readFile(marker, 'utf8'));
    manifest.files['frontend/consent-entry.js'] = { sha256: sha('locally modified'), size: 16, executable: false };
    await fs.writeFile(marker, JSON.stringify(manifest));
    await assert.rejects(f.prepare(), /清单|修改/);
    await assert.rejects(fs.access(f.pendingFile), { code: 'ENOENT' });
});

for (const [title, options, reason] of [
    ['bytes that do not match the official asset SHA-256', { badDownload: true }, /SHA-256|摘要/],
    ['extra files not in the install manifest', { candidateEntries: entries =>
        entries.push({ name: 'unexpected.txt', bytes: Buffer.from('extra'), mode: 0o100644 }) }, /清单|未声明/],
    ['a non-regular ZIP entry', { candidateEntries: entries => { entries[0].mode = 0o120777; } }, /普通文件|符号链接/],
    ['an unsupported platform/ABI', { candidateManifest: manifest => { manifest.platforms = [{ platform: 'darwin', arch: 'arm64', nodeModuleAbis: [999] }]; } }, /平台|ABI/],
]) test(`rejects ${title} without queueing or changing the old pair`, async t => {
    const f = await fixture(t, options);
    await assert.rejects(f.prepare(), reason);
    await assert.rejects(fs.access(f.pendingFile), { code: 'ENOENT' });
    assert.deepEqual(await f.installed(), [a.version, a.version]);
});

test('applies an official ZIP pair through the standalone runner before native startup', async t => {
    const f = await fixture(t);
    await f.prepare();
    const started = await f.start();
    assert.match(started.stdout, /前端与服务器已配对更新/);
    assert.deepEqual(await f.installed(), [b.version, b.version]);
    assert.equal(await f.read('observed.txt'), 'new adapter');
    assert.equal(await f.read(f.userFile), f.userData);
    await assert.rejects(fs.access(f.pendingFile), { code: 'ENOENT' });
});

test('recovers a half-swapped ZIP pair offline and restores the host and consent snapshots', async t => {
    const f = await fixture(t);
    await f.prepare();
    await assert.rejects(f.start({ TEST_ZIP_INTERRUPT: '1' }), { signal: 'SIGKILL' });
    assert.deepEqual(await f.installed(), [b.version, a.version]);
    const recovered = await f.start({ TEST_ZIP_OFFLINE: '1' });
    assert.match(recovered.stderr, /已恢复旧版本/);
    assert.deepEqual(await f.installed(), [a.version, a.version]);
    assert.equal(await f.read('observed.txt'), 'old adapter');
    assert.equal(await f.read(f.consent), f.originalConsent);
    assert.equal(await f.read(f.userFile), f.userData);
    await assert.rejects(f.read('unexpected-network.txt'), { code: 'ENOENT' });
});

test('rechecking queued ZIP members prevents applying a staged tree changed after confirmation', async t => {
    const f = await fixture(t);
    await f.prepare();
    const queued = await f.pending();
    await fs.appendFile(path.join(f.directory, queued.frontend.stage, 'frontend/consent-entry.js'), '// changed');
    const started = await f.start();
    assert.match(started.stderr, /未应用/);
    assert.deepEqual(await f.installed(), [a.version, a.version]);
    assert.equal(await f.read('observed.txt'), 'old adapter');
});

test('an already-running ZIP can recover to a candidate for an upgraded SillyTavern host', async t => {
    const f = await fixture(t, { hostVersion: '1.20.0' });
    await f.prepare();
    const started = await f.start();
    assert.match(started.stdout, /前端与服务器已配对更新/);
    assert.deepEqual(await f.installed(), [b.version, b.version]);
});

test('reissued official asset bytes cannot replace a confirmed ZIP at restart', async t => {
    const f = await fixture(t);
    await f.prepare();
    const started = await f.start({ TEST_ZIP_ASSET_CHANGED: '1' });
    assert.match(started.stderr, /官方 ZIP 资产已变化/);
    assert.deepEqual(await f.installed(), [a.version, a.version]);
    assert.equal(await f.read('observed.txt'), 'old adapter');
});

test('recovery leaves the journal and the original backup when old ZIP bytes are damaged', async t => {
    const f = await fixture(t);
    await f.prepare();
    await assert.rejects(f.start({ TEST_ZIP_INTERRUPT: '1' }), { signal: 'SIGKILL' });
    const plugins = path.dirname(f.backend);
    const work = (await fs.readdir(plugins)).find(item => item.startsWith('.tavern-sprint-pair-'));
    const saved = path.join(plugins, work, 'previous/server/index.js');
    await fs.appendFile(saved, '// damaged');
    await assert.rejects(f.start({ TEST_ZIP_OFFLINE: '1' }), /官方安装清单不符/);
    await fs.access(saved);
    await fs.access(path.join(f.directory, 'pair-transaction.json'));
    await assert.rejects(f.read('unexpected-network.txt'), { code: 'ENOENT' });
});

test('ZIP recovery stops rather than removing an unknown tree that replaced the candidate', async t => {
    const f = await fixture(t);
    await f.prepare();
    await assert.rejects(f.start({ TEST_ZIP_INTERRUPT: '1' }), { signal: 'SIGKILL' });
    const journal = path.join(f.directory, 'pair-transaction.json');
    const { id } = JSON.parse(await fs.readFile(journal, 'utf8'));
    const previous = path.join(path.dirname(f.backend), `.tavern-sprint-pair-${id}`, 'previous');
    await fs.rename(f.backend, path.join(f.root, 'candidate-kept-by-admin'));
    await put(f.backend, 'notes.txt', 'keep these files');
    await assert.rejects(f.start({ TEST_ZIP_OFFLINE: '1' }), /保留目录与备份/);
    assert.equal(await fs.readFile(path.join(f.backend, 'notes.txt'), 'utf8'), 'keep these files');
    await fs.access(path.join(previous, 'install-manifest.json'));
    await fs.access(journal);
    await assert.rejects(f.read('unexpected-network.txt'), { code: 'ENOENT' });
});

test('a ZIP restarted offline keeps the installed versions and reports that it did not apply', async t => {
    const f = await fixture(t);
    await f.prepare();
    await f.start({ TEST_ZIP_OFFLINE: '1' });
    assert.deepEqual(await f.installed(), [a.version, a.version]);
    const { paired } = await f.service.status(f.profile);
    assert.equal(paired.state, 'failed');
    assert.equal(paired.failedBeforeSwap, true);
    assert.match(paired.message, /原版本.*联网后重新检查并暂存/);
    assert.equal(paired.pending, undefined);
});
