import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installUpdatePatches } from '../server/update-patch.js';
import { usesSystemFlock } from '../server/update-lock.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../tools/apply-update.js', import.meta.url));
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-lock-'));
    const children = [];
    t.after(async () => {
        // Windows cannot delete a loaded native library. Stop owners before
        // removing the immutable bundle that their processes have loaded.
        for (const {child} of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.all(children.map(({ended}) => ended));
        await fs.rm(root, {recursive:true, force:true});
    });
    const pluginRoot = path.join(root, 'plugins/tavern-sprint');
    await fs.mkdir(pluginRoot, { recursive: true });
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'server.js'), "    await import('./src/server-main.js');");
    await fs.writeFile(path.join(root, 'src/plugin-loader.js'), '            const pluginRepo = git(pluginPath);');
    assert.equal((await installUpdatePatches(root, { pluginRoot })).supported, true);
    await fs.writeFile(path.join(root, 'host.mjs'), `
import fs from 'node:fs';
const directory = '.tavern-sprint-updates';
if (process.env.SELF_LOCK) fs.writeFileSync(directory + '/' + process.env.SELF_LOCK, JSON.stringify({pid:process.pid,...(process.env.LOCK_V2 ? {version:2,token:'old-owner'} : {})}));
try {
    await (await import('./.tavern-sprint-updates/bootstrap.mjs')).beforeServerStart('plugins/tavern-sprint');
    process.send({ready:true, pid:process.pid});
    setInterval(() => {}, 1000);
} catch (error) {
    process.send({error:error.message});
    process.exit(1);
}
`);
    return { root, pluginRoot, children, directory: path.join(root, '.tavern-sprint-updates') };
}
async function start(t, f, env = {}, file = 'host.mjs') {
    const child = spawn(process.execPath, [file], { cwd: f.root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const ended = once(child, 'exit');
    f.children.push({child, ended});
    const result = await Promise.race([once(child, 'message').then(([value]) => value), ended.then(() => ({error:output}))]);
    // A denied host sends its result before exiting; leave teardown to stop live owners.
    if (!result.ready) await ended;
    return { child, ended, result };
}

for (const file of ['runtime.json', 'apply.json']) test(`startup recovers v2 ${file} reusing its own PID`, async t => {
    const f = await fixture(t);
    const host = await start(t, f, { SELF_LOCK:file, LOCK_V2:'1' });
    assert.equal(host.result.ready, true, host.result.error);
});

test('v2 stale diagnostic records never substitute for a kernel lease', async t => {
    const f = await fixture(t);
    for (const file of ['runtime.json', 'apply.json']) await fs.writeFile(path.join(f.directory, file), JSON.stringify({version:2,pid:process.pid,token:'old-owner'}));
    const host = await start(t, f);
    assert.equal(host.result.ready, true, host.result.error);
    const record = JSON.parse(await fs.readFile(path.join(f.directory, 'runtime.json')));
    assert.equal(record.version, 2);
    assert.notEqual(record.token, 'old-owner');
});

test('a live legacy owner is not silently discarded', async t => {
    const f = await fixture(t);
    const record = JSON.stringify({pid:process.pid});
    await fs.writeFile(path.join(f.directory, 'runtime.json'), record);
    const host = await start(t, f);
    assert.match(host.result.error, /运行|旧版|legacy/);
    await assert.rejects(exec(process.execPath, [cli, f.root]), /运行|旧版|legacy/);
    assert.equal(await fs.readFile(path.join(f.directory, 'runtime.json'), 'utf8'), record);
});

test('one lease excludes startup, the direct CLI and the copied CLI while a host lives', async t => {
    const f = await fixture(t);
    const host = await start(t, f);
    assert.equal(host.result.ready, true, host.result.error);
    const second = await start(t, f);
    assert.match(second.result.error, /运行|锁|使用/);
    for (const tool of [cli, path.join(f.directory, 'runner/apply-update.js')]) {
        await assert.rejects(exec(process.execPath, [tool, f.root]), /运行|锁|使用/);
    }
    assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'runtime.json'))).pid, host.result.pid);
});

test('SIGKILL releases the lease despite a surviving runtime record; startup can repeat', async t => {
    const f = await fixture(t);
    const first = await start(t, f);
    assert.equal(first.result.ready, true, first.result.error);
    first.child.kill('SIGKILL'); await first.ended;
    await fs.access(path.join(f.directory, 'runtime.json'));
    const second = await start(t, f);
    assert.equal(second.result.ready, true, second.result.error);
    second.child.kill('SIGKILL'); await second.ended;
    const third = await start(t, f);
    assert.equal(third.result.ready, true, third.result.error);
});

test('simultaneous startup admits exactly one owner', async t => {
    const f = await fixture(t);
    const hosts = await Promise.all(Array.from({length:4}, () => start(t, f)));
    assert.equal(hosts.filter(host => host.result.ready).length, 1);
});

test('copied bootstrap and runner work without the plugin tree, including runner-previous', async t => {
    const f = await fixture(t);
    await fs.rm(f.pluginRoot, {recursive:true});
    await fs.rename(path.join(f.directory, 'runner'), path.join(f.directory, 'runner-previous'));
    const host = await start(t, f);
    assert.equal(host.result.ready, true, host.result.error);
});

test('a failed startup transaction releases the lease and does not erase recovery state', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.directory, 'transaction.json'), '{invalid');
    const first = await start(t, f);
    assert.ok(first.result.error);
    await first.ended;
    assert.equal(await fs.readFile(path.join(f.directory, 'transaction.json'), 'utf8'), '{invalid');
    await fs.rm(path.join(f.directory, 'transaction.json'));
    const next = await start(t, f);
    assert.equal(next.result.ready, true, next.result.error);
});

test('manual apply recovers stale v2 apply diagnostics without a runtime lock', async t => {
    const f = await fixture(t);
    const transaction = new URL('../server/update-transaction.js', import.meta.url).href;
    const program = `import fs from 'node:fs';
fs.writeFileSync('.tavern-sprint-updates/apply.json', JSON.stringify({version:2,pid:process.pid,token:'stale'}));
await (await import(${JSON.stringify(transaction)})).applyPendingUpdate(process.cwd());`;
    await exec(process.execPath, ['--input-type=module', '-e', program], {cwd:f.root});
    await assert.rejects(fs.access(path.join(f.directory, 'apply.json')), {code:'ENOENT'});
});

test('old bootstrap is reported as requiring preparation; repeated prepare reuses immutable dependencies', async t => {
    const f = await fixture(t);
    const { updatePatchStatus } = await import('../server/update-patch.js');
    const dependencies = async () => usesSystemFlock ? null : JSON.parse(await fs.readFile(path.join(f.directory, 'lock-dependencies.json')));
    const first = await dependencies();
    await fs.writeFile(path.join(f.directory, 'bootstrap.mjs'), '// old PID-only bootstrap');
    assert.equal((await updatePatchStatus(f.root, {pluginRoot:f.pluginRoot})).supported, false);
    assert.equal((await installUpdatePatches(f.root, {pluginRoot:f.pluginRoot})).supported, true);
    assert.equal((await updatePatchStatus(f.root, {pluginRoot:f.pluginRoot})).supported, true);
    assert.deepEqual(await dependencies(), first);
    const host = await start(t, f);
    assert.equal(host.result.ready, true, host.result.error);
    // A newer copied runner still contends with the old loaded runner's lease.
    assert.equal((await installUpdatePatches(f.root, {pluginRoot:f.pluginRoot})).supported, true);
    await assert.rejects(exec(process.execPath, [path.join(f.directory, 'runner/apply-update.js'), f.root]), /运行|锁|使用/);
});

test('an updater holding the gate excludes startup until it exits; the lock inode survives', async t => {
    const f = await fixture(t);
    const transaction = new URL('../server/update-transaction.js', import.meta.url).href;
    await fs.writeFile(path.join(f.directory, 'pending.json'), JSON.stringify({version:1,pluginPath:'plugins/tavern-sprint',stage:'stage-test',previousCommit:'old',commit:'new'}));
    await fs.writeFile(path.join(f.root, 'updater.mjs'), `
const {applyPendingUpdate} = await import(${JSON.stringify(transaction)});
await applyPendingUpdate(process.cwd(), {runner:async () => {
    process.send({ready:true,pid:process.pid});
    await new Promise(() => {setInterval(() => {}, 1000);});
}});
`);
    const updater = await start(t, f, {}, 'updater.mjs');
    assert.equal(updater.result.ready, true, updater.result.error);
    const inode = (await fs.stat(path.join(f.directory, 'process.lock'))).ino;
    const blocked = await start(t, f);
    assert.match(blocked.result.error, /运行|锁|使用/);
    updater.child.kill('SIGKILL'); await updater.ended;
    await fs.access(path.join(f.directory, 'apply.json'));
    // Remove only this test's deliberately unfinished pending candidate.
    await fs.rm(path.join(f.directory, 'pending.json'));
    const host = await start(t, f);
    assert.equal(host.result.ready, true, host.result.error);
    assert.equal((await fs.stat(path.join(f.directory, 'process.lock'))).ino, inode);
});

for (const file of ['runtime.json', 'apply.json']) test(`legacy ${file} needs explicit migration even when its PID equals the new process`, async t => {
    const f = await fixture(t);
    const host = await start(t, f, {SELF_LOCK:file});
    assert.match(host.result.error, /一次性.*迁移/);
    const record = JSON.parse(await fs.readFile(path.join(f.directory, file)));
    assert.equal(record.version, undefined);
    await host.ended;
    await fs.rename(path.join(f.directory, file), path.join(f.directory, file + '.backup'));
    const next = await start(t, f);
    assert.equal(next.result.ready, true, next.result.error);
});

test('direct CLI can replace its own plugin tree using the external native-lock bundle', async t => {
    const f = await fixture(t);
    const put = async (root, file, text) => { const target=path.join(root,file); await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,text); };
    // Match the updater's Git environment, including Windows system-level
    // autocrlf settings, so the fixture does not become dirty at handoff.
    const gitEnv = {...process.env, GIT_CONFIG_NOSYSTEM:'1'};
    const git = async (cwd, args) => (await exec('git', args, {cwd,env:gitEnv})).stdout.trim();
    await put(f.pluginRoot, 'package.json', '{"name":"tavern-sprint","version":"1.0.0","type":"module"}');
    await put(f.pluginRoot, 'server/update-files.json', '["public/test.js"]');
    await put(f.pluginRoot, 'tools/apply-update.js', await fs.readFile(cli));
    await put(f.pluginRoot, 'tools/uninstall.js', "import fs from 'node:fs';fs.writeFileSync(process.argv[2]+'/public/test.js','native');");
    await put(f.pluginRoot, 'tools/prepare-startup.js', "import fs from 'node:fs';fs.writeFileSync(process.argv[2]+'/public/test.js','old');");
    await put(f.root, 'public/test.js', 'old');
    await git(f.pluginRoot, ['init','-b','main']);
    await git(f.pluginRoot, ['config','user.email','test@example.invalid']);
    await git(f.pluginRoot, ['config','user.name','Lock test']);
    await git(f.pluginRoot, ['add','.']); await git(f.pluginRoot, ['commit','-qm','old']);
    const previousCommit = await git(f.pluginRoot, ['rev-parse','HEAD']);
    const origin = 'https://github.com/SanQianQVQ/tavern-sprint.git';
    await git(f.pluginRoot, ['remote','add','origin',origin]);
    const stage = path.join(f.directory, 'stage-direct-cli');
    await exec('git', ['clone',f.pluginRoot,stage], {env:gitEnv});
    await git(stage, ['remote','set-url','origin',origin]);
    await git(stage, ['config','user.email','test@example.invalid']);
    await git(stage, ['config','user.name','Lock test']);
    await put(stage, 'tools/prepare-startup.js', "import fs from 'node:fs';fs.writeFileSync(process.argv[2]+'/public/test.js','new');");
    await git(stage, ['add','.']); await git(stage, ['commit','-qm','new']);
    const commit = await git(stage, ['rev-parse','HEAD']);
    await put(f.directory, 'pending.json', JSON.stringify({version:1,pluginPath:'plugins/tavern-sprint',stage:path.basename(stage),previousCommit,commit}));
    for (const repository of [f.pluginRoot, stage]) assert.equal(await git(repository, ['status','--porcelain']), '');
    const result = await exec(process.execPath, [path.join(f.pluginRoot,'tools/apply-update.js'),f.root]);
    assert.match(result.stdout, /更新已应用/, result.stderr);
    assert.equal(await fs.readFile(path.join(f.root,'public/test.js'),'utf8'), 'new');
    assert.equal(await git(f.pluginRoot,['rev-parse','HEAD']), commit);
    await assert.rejects(fs.access(path.join(f.directory,'apply.json')), {code:'ENOENT'});
});


test('Linux preparation reports a missing flock command before replacing a working bootstrap', {skip:process.platform !== 'linux'}, async t => {
    const f = await fixture(t);
    const bootstrap = await fs.readFile(path.join(f.directory, 'bootstrap.mjs'), 'utf8');
    const emptyPath = path.join(f.root, 'empty-bin');
    await fs.mkdir(emptyPath);
    const module = new URL('../server/update-patch.js', import.meta.url).href;
    const program = `const result = await (await import(${JSON.stringify(module)})).installUpdatePatches(${JSON.stringify(f.root)}, {pluginRoot:${JSON.stringify(f.pluginRoot)}}); console.log(JSON.stringify(result));`;
    const result = await exec(process.execPath, ['--input-type=module','-e',program], {env:{...process.env,PATH:emptyPath}});
    assert.equal(JSON.parse(result.stdout).supported, false);
    assert.match(JSON.parse(result.stdout).reason, /ENOENT/);
    assert.equal(await fs.readFile(path.join(f.directory, 'bootstrap.mjs'), 'utf8'), bootstrap);
});

test('Android preparation explains how to provide flock when it is not in PATH', async t => {
    const f = await fixture(t);
    const emptyPath = path.join(f.root, 'empty-bin');
    await fs.mkdir(emptyPath);
    const module = new URL('../server/update-patch.js', import.meta.url).href;
    const program = `Object.defineProperty(process, 'platform', {value:'android'});
        const {installUpdatePatches} = await import(${JSON.stringify(module)});
        console.log(JSON.stringify(await installUpdatePatches(process.cwd(), {pluginRoot:'plugins/tavern-sprint'})));`;
    const {stdout} = await exec(process.execPath, ['--input-type=module','-e',program], {cwd:f.root,env:{...process.env,PATH:emptyPath}});
    const result = JSON.parse(stdout);
    assert.equal(result.supported, false);
    assert.match(result.reason, /flock.*pkg install util-linux/);
});

test('Android preparation and copied startup runner share the system flock without a native bundle', {skip:!['linux','android'].includes(process.platform)}, async t => {
    const f = await fixture(t);
    const patches = new URL('../server/update-patch.js', import.meta.url).href;
    const lock = new URL('../server/update-lock.js', import.meta.url).href;
    const program = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import path from 'node:path';
        import {pathToFileURL} from 'node:url';
        Object.defineProperty(process, 'platform', {value:'android'});
        const root = process.cwd(), pluginPath = 'plugins/tavern-sprint';
        const directory = path.join(root, '.tavern-sprint-updates');
        const {installUpdatePatches} = await import(${JSON.stringify(patches)});
        const result = await installUpdatePatches(root, {pluginRoot:pluginPath});
        assert.equal(result.supported, true, result.reason);
        await assert.rejects(fs.access(path.join(directory, 'lock-dependencies.json')), {code:'ENOENT'});
        const {beforeServerStart} = await import(pathToFileURL(path.join(directory, 'bootstrap.mjs')));
        await beforeServerStart(pluginPath);
        const {acquireUpdateLock,hasRuntimeUpdateLease} = await import(${JSON.stringify(lock)});
        assert.equal(hasRuntimeUpdateLease(root), true);
        assert.throws(() => acquireUpdateLock(root), {code:'UPDATE_LOCK_BUSY'});
    `;
    await exec(process.execPath, ['--input-type=module','-e',program], {cwd:f.root});
});


test('a newly installed direct CLI refuses a legacy prepared runner', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.directory, 'runtime.json'), JSON.stringify({pid:process.pid}));
    await fs.writeFile(path.join(f.directory, 'runner/server/update-transaction.js'), `
import fs from 'node:fs';
export async function applyPendingUpdate(root) {
    fs.writeFileSync(root + '/unexpected-apply', 'legacy runner was called');
    return {applied:true};
}
`);
    await assert.rejects(exec(process.execPath, [cli,f.root]), /旧版 PID 锁.*prepare-startup/);
    await assert.rejects(fs.access(path.join(f.root, 'unexpected-apply')), {code:'ENOENT'});
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.directory,'runtime.json'))), {pid:process.pid});
});

test('runtime lease ownership is shared across copied runner and plugin modules, not inferred from PID records', async t => {
    const f=await fixture(t);
    // Keep both modules in one child so Windows can unload the copied native
    // library before the fixture removes its immutable dependency directory.
    const program = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        const root = ${JSON.stringify(f.root)};
        const pluginLock = await import(${JSON.stringify(new URL('../server/update-lock.js',import.meta.url).href)});
        const copiedLock = await import(${JSON.stringify(pathToFileURL(path.join(f.directory,'runner/server/update-lock.js')).href)});
        await fs.writeFile(${JSON.stringify(path.join(f.directory,'runtime.json'))},JSON.stringify({version:2,pid:process.pid,token:'unowned'}));
        assert.equal(pluginLock.hasRuntimeUpdateLease(root),false);
        const lease = copiedLock.acquireUpdateLock(root);
        try {
            lease.record('runtime.json');
            assert.equal(pluginLock.hasRuntimeUpdateLease(root),true);
            assert.throws(()=>pluginLock.acquireUpdateLock(root),{code:'UPDATE_LOCK_BUSY'});
        } finally { lease.release(); }
        assert.equal(pluginLock.hasRuntimeUpdateLease(root),false);
    `;
    await exec(process.execPath,['--input-type=module','-e',program]);
});
