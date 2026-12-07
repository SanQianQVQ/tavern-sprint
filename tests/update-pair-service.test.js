import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPairUpdater } from '../server/update-pair-service.js';
import { runCommand, UPDATE_ORIGIN } from '../server/update-common.js';
import { createUpdateService, mountRecoveryUpdateRoutes } from '../server/updates.js';
import { installUpdatePatches } from '../server/update-patch.js';

const stable = '0.1.30';
const preview = '0.1.31-beta.1';
const descriptor = { extensionName: 'TavernSprint', global: false };
const admin = { profile: { admin: true } };
const user = { profile: { admin: false } };
const compatibility = { pairProtocol: 1, dataEpoch: 1 };
const git = async (cwd, ...args) => (await runCommand('git', args, { cwd })).stdout.trim();

async function fixture(t, { nextStable = false } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ts-pair-service-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const server = path.join(root, 'plugins/TavernSprint'), dataRoot = path.join(root, 'data');
    const front = path.join(dataRoot, 'default-user/extensions/TavernSprint');
    const remote = path.join(root, 'remote'), directory = path.join(root, '.tavern-sprint-updates');
    const author = path.join(root, 'author');
    for (const dir of [path.dirname(server), path.dirname(front), directory, author]) await fs.mkdir(dir, { recursive: true });
    await git(author, 'init', '-b', 'main');
    const put = async (file, content) => {
        const output = path.join(author, file);
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.writeFile(output, typeof content === 'string' ? content : JSON.stringify(content));
    };
    await put('.gitignore', 'node_modules/\n');
    await put('server/update-files.json', ['public/script.js']);
    await put('server/update-release.json', compatibility);
    await put('tools/uninstall.js', '');
    await put('tools/prepare-startup.js', '');
    await put('frontend/consent-entry.js', '');
    const commits = new Map(), releases = [];
    const versions = [[stable, false], [preview, true]];
    if (nextStable) versions.push(['0.1.31', false]);
    for (const [version, prerelease] of versions) {
        const pkg = { name: 'tavern-sprint', type: 'module', version };
        await put('package.json', pkg);
        await put('package-lock.json', { name: pkg.name, version, lockfileVersion: 3, packages: { '': { name: pkg.name, version } } });
        await put('manifest.json', { version, homePage: 'https://github.com/SanQianQVQ/tavern-sprint' });
        await git(author, 'add', '.');
        await git(author, '-c', 'user.name=Update test', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', version);
        const tag = `v${version}`;
        await git(author, 'tag', tag);
        commits.set(version, await git(author, 'rev-parse', 'HEAD'));
        releases.push({ id: releases.length + 1, tag_name: tag, draft: false, prerelease, published_at: '2026-12-07T06:00:00Z' });
    }
    await git(root, 'clone', '--bare', author, remote);
    for (const dir of [server, front]) {
        await git(root, 'clone', remote, dir);
        await git(dir, 'reset', '--hard', commits.get(stable));
        await git(dir, 'remote', 'set-url', 'origin', UPDATE_ORIGIN);
    }
    const runner = async (command, args, options) => {
        const rewritten = args.includes('--get-url') ? args : args.map(arg => arg === UPDATE_ORIGIN ? remote : arg);
        const result = await runCommand(command, rewritten, options);
        if (command === 'git' && args[0] === 'clone') await git(args.at(-1), 'remote', 'set-url', 'origin', UPDATE_ORIGIN);
        return result;
    };
    const fetchImpl = async value => {
        const url = new URL(value);
        assert.equal(url.hostname, 'api.github.com');
        if (url.pathname.endsWith('/releases')) return Response.json(releases);
        const release = releases.find(item=>url.pathname.endsWith(`/releases/${item.id}`));
        if (release) return Response.json(release);
        if (url.pathname.endsWith('/contents/server/update-release.json')) {
            assert.ok([...commits.values()].includes(url.searchParams.get('ref')));
            return Response.json(compatibility);
        }
        assert.fail(`Unexpected release request: ${url.pathname}`);
    };
    const manager = createPairUpdater(root, {
        directory, pluginRoot: server, packageVersion: stable, compatibility, runner, fetchImpl,
        signal: new AbortController().signal, extensionTarget: async () => front,
        checkPatch: async () => ({ pairedSupported: true }), accountsEnabled: async () => false, getDataRoot: () => dataRoot,
    });
    return { manager, root, server, front, commits, directory, runner, fetchImpl };
}

test('default is formal; ordinary users cannot select preview, stage, or cancel', async t => {
    const { manager, directory } = await fixture(t);
    assert.equal((await manager.status()).channel, 'stable');
    assert.equal((await manager.check(admin, { ...descriptor, channel: 'stable' })).current, true);
    await assert.rejects(manager.check(user, { ...descriptor, channel: 'preview' }), { status: 403 });
    await assert.rejects(manager.prepare(user, {}), { status: 403 });
    await assert.rejects(manager.cancel(user), { status: 403 });
    const selected = JSON.parse(await fs.readFile(path.join(directory,'pair-state.json'),'utf8'));
    assert.equal(selected.release.version, stable);
    assert.deepEqual(selected.frontend, descriptor);
    assert.equal(await manager.checkScheduled(), null);
});

test('an administrator checking the two manually restored checkouts reconciles an old preview channel', async t => {
    const { manager, directory, commits } = await fixture(t);
    await fs.writeFile(path.join(directory,'pair-state.json'), JSON.stringify({
        channel: 'preview', release: { id: 2, version: preview, channel: 'preview', commit: commits.get(preview) },
        frontend: descriptor, state: 'idle',
    }));
    const input = { ...descriptor, channel: 'stable' };
    await manager.check(user, input);
    assert.equal((await manager.status()).channel, 'preview');
    const result = await manager.check(admin, input);
    assert.equal(result.current, true);
    assert.equal((await manager.status()).channel, 'stable');
    assert.equal((await manager.status()).release.commit, commits.get(stable));
});

test('one preview decision stages both copies at the same pinned commit, without changing the installed pair', async t => {
    const { manager, server, front, commits, directory } = await fixture(t);
    const input = { ...descriptor, channel: 'preview' };
    const { candidate, current } = await manager.check(admin, input);
    assert.equal(current, false);
    assert.equal(candidate.version, preview);
    await assert.rejects(manager.prepare(admin, { ...input, releaseId: candidate.id, commit: '0'.repeat(40) }), /重新检查/);
    await manager.prepare(admin, { ...input, releaseId: candidate.id, commit: candidate.commit });
    const status = await manager.status();
    assert.equal(status.channel, 'stable');
    assert.equal(status.state, 'staged');
    assert.deepEqual(status.pending, candidate);
    const record = await manager.pending();
    for (const dir of [server, front]) assert.equal(await git(dir, 'rev-parse', 'HEAD'), commits.get(stable));
    for (const part of ['server', 'frontend']) {
        assert.equal(await git(path.join(directory, record[part].stage), 'rev-parse', 'HEAD'), commits.get(preview));
    }
    await manager.cancel(admin);
    assert.equal(await manager.pending(), null);
    assert.equal((await manager.status()).channel, 'stable');
    for (const part of ['server', 'frontend']) await assert.rejects(fs.access(path.join(directory, record[part].stage)), { code: 'ENOENT' });
});

test('administrator recovery checks, stages and cancels only a formal release of the installed pair',async t=>{
    const f=await fixture(t,{nextStable:true});
    await fs.writeFile(path.join(f.root,'server.js'),"    await import('./src/server-main.js');\n");
    await fs.mkdir(path.join(f.root,'src'));
    await fs.writeFile(path.join(f.root,'src/plugin-loader.js'),'            const pluginRepo = git(pluginPath);');
    await fs.writeFile(path.join(f.root,'src/server-main.js'),`const app = express();
    serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });
    .then(() => new ServerStartup(app, cliArgs).start())
    .then(postSetupTasks);`);
    assert.equal((await installUpdatePatches(f.root,{pluginRoot:f.server})).pairedSupported,true);
    let service, requests=0;
    t.after(()=>service?.dispose());
    const handlers=new Map(), router={get:(p,fn)=>handlers.set('GET '+p,fn),post:(p,fn)=>handlers.set('POST '+p,fn)};
    mountRecoveryUpdateRoutes(router,async()=>{
        requests++;
        return service??=await createUpdateService(f.root,{pluginRoot:f.server,runner:f.runner,fetchImpl:f.fetchImpl,accountsEnabled:async()=>false});
    });
    const profile={profile:{admin:true},directories:{root:path.dirname(path.dirname(f.front)),extensions:path.dirname(f.front)}};
    async function request(method,endpoint,body,as=profile) {
        const res={code:200,status(value){this.code=value;return this;},json(value){this.body=value;}};
        const handle=handlers.get(`${method} /recovery/updates/${endpoint}`);
        assert.ok(handle,`missing recovery endpoint ${endpoint}`);
        await handle({user:as,body},res);
        return res;
    }
    const input={...descriptor,channel:'stable'};
    for (const endpoint of ['pair/check','pair/prepare','pair/cancel']) {
        assert.equal((await request('POST',endpoint,input,{...profile,profile:{admin:'true'}})).code,403);
    }
    assert.equal(requests,0);
    assert.equal((await request('POST','pair/check',{...input,channel:'preview'})).code,400);
    assert.equal((await request('GET','status')).body.pairedRecovery,true);
    assert.notEqual((await request('POST','stage',input)).code,200);
    const {body:checked}=await request('POST','pair/check',input);
    assert.equal(checked.candidate.version,'0.1.31');
    assert.equal(checked.current,false);
    const release={...input,releaseId:checked.candidate.id,commit:checked.candidate.commit};
    assert.equal((await request('POST','pair/prepare',{...release,channel:'preview'})).code,400);
    const {body:staged,code}=await request('POST','pair/prepare',release);
    assert.equal(code,200,staged.error);
    assert.equal(staged.pairedRecovery,true);
    assert.equal(staged.paired.state,'staged');
    assert.equal(staged.paired.pending.commit,f.commits.get('0.1.31'));
    for (const installed of [f.server,f.front]) assert.equal(await git(installed,'rev-parse','HEAD'),f.commits.get(stable));
    const {body:cancelled}=await request('POST','pair/cancel');
    assert.equal(cancelled.pairedRecovery,true);
    assert.equal(cancelled.paired.state,'idle');
    await assert.rejects(fs.access(path.join(f.directory,'pending-pair.json')),{code:'ENOENT'});
});
