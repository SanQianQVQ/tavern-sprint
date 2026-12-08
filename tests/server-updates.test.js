import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { usesSystemFlock } from '../server/update-lock.js';

const exec = promisify(execFile);
const updates = await import('../server/updates.js').catch(() => ({}));
const transaction = await import('../server/update-transaction.js').catch(() => ({}));
const patches = await import('../server/update-patch.js').catch(() => ({}));
const origin = 'https://github.com/SanQianQVQ/tavern-sprint.git';
const admin = {profile:{admin:true}};
const user = {profile:{admin:false}};
async function put(root, name, content) {
    const file = path.join(root,name); await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,content);
}
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'tavern-update-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const pluginRoot = path.join(root,'plugins/tavern-sprint');
    const remote = path.join(root,'remote');
    await put(pluginRoot,'package.json',JSON.stringify({name:'tavern-sprint',version:'1.0.0',type:'module'}));
    await put(pluginRoot,'package-lock.json',JSON.stringify({name:'tavern-sprint',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'tavern-sprint',version:'1.0.0'}}}));
    await put(pluginRoot,'server/update-files.json',JSON.stringify(['public/script.js']));
    await put(pluginRoot,'tools/uninstall.js',`import fs from 'node:fs/promises';await fs.writeFile(process.argv[2]+'/public/script.js','native');`);
    await put(pluginRoot,'tools/prepare-startup.js',`import fs from 'node:fs/promises';await fs.writeFile(process.argv[2]+'/public/script.js','old adapter');`);
    await put(root,'public/script.js','old adapter');
    await put(root,'server.js',"try {\n    await import('./src/server-main.js');\n} catch (error) {console.error(error);}");
    await put(root,'src/plugin-loader.js','            const pluginRepo = git(pluginPath);');
    await patches.installUpdatePatches(root,{pluginRoot});
    await put(pluginRoot,'.gitignore','node_modules/\n');
    await exec('git',['init','-b','main'],{cwd:pluginRoot});
    await exec('git',['config','user.email','test@example.invalid'],{cwd:pluginRoot});
    await exec('git',['config','user.name','Update test'],{cwd:pluginRoot});
    await exec('git',['add','.'],{cwd:pluginRoot}); await exec('git',['commit','-qm','old'],{cwd:pluginRoot});
    await exec('git',['remote','add','origin',origin],{cwd:pluginRoot});
    await exec('git',['clone','--bare',pluginRoot,remote]);
    const author = path.join(root,'author'); await exec('git',['clone',remote,author]);
    await exec('git',['config','user.email','test@example.invalid'],{cwd:author}); await exec('git',['config','user.name','Update test'],{cwd:author});
    await put(author,'package.json',JSON.stringify({name:'tavern-sprint',version:'2.0.0',type:'module'}));
    await put(author,'tools/prepare-startup.js',`import fs from 'node:fs/promises';await fs.writeFile(process.argv[2]+'/public/script.js','new adapter');if(process.env.TAVERN_TEST_PREPARE_FAIL)throw new Error('prepare failed');`);
    await exec('git',['add','.'],{cwd:author}); await exec('git',['commit','-qm','new'],{cwd:author}); await exec('git',['push'],{cwd:author});
    const latest = (await exec('git',['rev-parse','HEAD'],{cwd:author})).stdout.trim();
    const calls=[];
    const runner=async(command,args,options={})=>{
        calls.push([command,...args]);
        const redirected=args.includes('--get-url')?args:args.map(arg=>arg===origin?remote:arg);
        const result=await exec(command,redirected,{...options,env:{...process.env,...options.env}});
        if(command==='git' && args[0]==='clone') await exec('git',['remote','set-url','origin',origin],{cwd:args.at(-1)});
        return result;
    };
    return {root,pluginRoot,remote,author,latest,calls,runner};
}

test('check and stage use fixed origin without changing loaded source or dependencies',async t=>{
    assert.equal(typeof updates.createUpdateService,'function');
    const f=await fixture(t); const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    assert.deepEqual((await service.status(admin)).policy,{checkEnabled:true,autoUpdate:false});
    const current=(await exec('git',['rev-parse','HEAD'],{cwd:f.pluginRoot})).stdout.trim();
    const checked=await service.check(admin);assert.equal(checked.server.latestCommit,f.latest);assert.equal(checked.server.updateAvailable,true);
    const staged=await service.stage(admin);assert.equal(staged.server.state,'staged');assert.equal(staged.server.requiresRestart,true);
    assert.equal((await exec('git',['rev-parse','HEAD'],{cwd:f.pluginRoot})).stdout.trim(),current);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');
    assert.ok(f.calls.some(call=>call[0].includes('npm')&&call.includes('--ignore-scripts')));
    assert.ok(!f.calls.some(call=>call.includes('pull')));
});

test('server update policies and staging require admin; checks remain available when disabled',async t=>{
    assert.equal(typeof updates.createUpdateService,'function');const f=await fixture(t);
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await assert.rejects(service.stage(user),error=>error.status===403);
    await assert.rejects(service.setPolicy(user,{checkEnabled:false,autoUpdate:false}),error=>error.status===403);
    await assert.rejects(service.setPolicy(admin,{checkEnabled:false,autoUpdate:true}),error=>error.status===400);
    await service.setPolicy(admin,{checkEnabled:false,autoUpdate:false});assert.equal((await service.check(user)).server.updateAvailable,true);
    assert.equal((await service.status(user)).capabilities.canStage,false);
});

test('dirty installed trees and nonofficial origin cannot be staged',async t=>{
    assert.equal(typeof updates.createUpdateService,'function');const f=await fixture(t);
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await put(f.pluginRoot,'package.json','{"name":"local change"}');await assert.rejects(service.stage(admin),/未提交|修改/);
    await exec('git',['checkout','--','package.json'],{cwd:f.pluginRoot});await exec('git',['remote','set-url','origin','https://example.invalid/other.git'],{cwd:f.pluginRoot});
    await assert.rejects(service.stage(admin),/官方/);
});

for(const fail of [false,true])test(`startup transaction ${fail?'restores old plugin and source after preparation failure':'applies staged release with old uninstall before new prepare'}`,async t=>{
    assert.equal(typeof transaction.applyPendingUpdate,'function');const f=await fixture(t);
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());await service.stage(admin);
    const runner=async(command,args,options={})=>f.runner(command,args,{...options,env:{...options.env,...(fail?{TAVERN_TEST_PREPARE_FAIL:'1'}:{})}});
    const outcome=await transaction.applyPendingUpdate(f.root,{pluginRoot:f.pluginRoot,runner});
    assert.equal(outcome.applied,!fail);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),fail?'old adapter':'new adapter');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.pluginRoot,'package.json'),'utf8')).version,fail?'1.0.0':'2.0.0');
    assert.equal(outcome.rolledBack,fail);
});

test('startup hook and native auto-pull exclusion are exact and removable',async t=>{
    assert.equal(typeof patches.installUpdatePatches,'function');const f=await fixture(t);
    const entry="try {\n    await import('./src/server-main.js');\n} catch (error) { console.error(error); }\n";
    const loader="async function updatePlugins(pluginsPath) { for (const directory of directories) { const pluginPath = path.join(pluginsPath, directory);\n            const pluginRepo = git(pluginPath); } }";
    await put(f.root,'server.js',entry);await put(f.root,'src/plugin-loader.js',loader);
    assert.equal((await patches.installUpdatePatches(f.root,{pluginRoot:f.pluginRoot})).supported,true);
    const modified=await fs.readFile(path.join(f.root,'src/plugin-loader.js'),'utf8');assert.match(modified,/TavernSprint/);assert.match(modified,/continue/);
    await patches.removeUpdatePatches(f.root);
    assert.equal(await fs.readFile(path.join(f.root,'server.js'),'utf8'),entry);assert.equal(await fs.readFile(path.join(f.root,'src/plugin-loader.js'),'utf8'),loader);
});

test('stale staged update preserves newly edited files and does not block the old server',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());await service.stage(admin);
    await put(f.pluginRoot,'local-note.txt','keep me');
    const result=await transaction.applyPendingUpdate(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});
    assert.equal(result.applied,false);assert.equal(result.rolledBack,false);
    assert.equal(await fs.readFile(path.join(f.pluginRoot,'local-note.txt'),'utf8'),'keep me');
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');
    await assert.rejects(fs.access(path.join(f.root,'.tavern-sprint-updates/pending.json')),error=>error.code==='ENOENT');
});

test('interrupted old-directory move is recovered using the journal before new host imports',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());await service.stage(admin);
    const dir=path.join(f.root,'.tavern-sprint-updates');const pending=JSON.parse(await fs.readFile(path.join(dir,'pending.json'),'utf8'));
    const journal={...pending,backup:'backup-interrupted',recovery:'recovery-interrupted',phase:'old-moved'};
    await put(dir,'recovery-interrupted/sources.json',JSON.stringify([{file:'public/script.js',mode:0o644,data:Buffer.from('old adapter').toString('base64')} ]));
    await put(dir,'transaction.json',JSON.stringify(journal));await fs.rename(f.pluginRoot,path.join(dir,journal.backup));await put(f.root,'public/script.js','native');
    const result=await transaction.applyPendingUpdate(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});assert.equal(result.rolledBack,true);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');assert.equal(JSON.parse(await fs.readFile(path.join(f.pluginRoot,'package.json'),'utf8')).version,'1.0.0');
});

test('update route methods return admin denials as 403 and expose independent server state',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    const routes=new Map();updates.mountUpdateRoutes({get:(name,fn)=>routes.set('GET '+name,fn),post:(name,fn)=>routes.set('POST '+name,fn)},service);
    for(const endpoint of ['/updates/stage','/updates/policy']) {
        let code=200,body;const res={status(value){code=value;return this;},json(value){body=value;}};
        await routes.get('POST '+endpoint)({user,body:{checkEnabled:false,autoUpdate:false}},res);assert.equal(code,403);assert.match(body.error,/管理员/);
    }
    let status;await routes.get('GET /updates/status')({user}, {json(value){status=value;}});assert.equal(status.isAdmin,false);assert.equal(status.policy.autoUpdate,false);
});

test('an upstream release-notes failure does not change update state or require admin to read', async t => {
    const f = await fixture(t);
    let upstreamReads = 0;
    const service = await updates.createUpdateService(f.root, {
        pluginRoot: f.pluginRoot, runner: f.runner, fetchImpl: async () => {
            upstreamReads++;
            throw new TypeError('Upstream unreachable');
        },
    });
    t.after(() => service.dispose());
    const routes = new Map();
    updates.mountUpdateRoutes({ get: (name, handler) => routes.set(name, handler), post() {} }, service);
    const before = await service.status(user);
    assert.equal(upstreamReads, 0);
    let status = 200, body;
    const response = {
        set(name, value) { assert.deepEqual([name, value], ['Cache-Control', 'private, no-store']); },
        status(value) { status = value; return this; },
        json(value) { body = value; },
    };
    const notes = routes.get('/updates/release-notes');
    await notes({ user, query: { role: 'running', tag: 'v1.0.0', commit: before.server.currentCommit } }, response);
    assert.equal(upstreamReads, 1);
    assert.equal(status, 502);
    assert.equal(body.code, 'UPDATE_RELEASES_UNAVAILABLE');
    assert.deepEqual(await service.status(user), before);
    assert.equal((await service.check(user)).server.updateAvailable, true);
});

test('running release notes reject the old process identity after a restart without rejecting the same target', async t => {
    const f = await fixture(t);
    const oldCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd: f.pluginRoot })).stdout.trim();
    const releases = {
        'v1.0.0': { id: 1, commit: oldCommit, body: 'Previous release' },
        'v2.0.0': { id: 2, commit: f.latest, body: 'Current release' },
    };
    let reads = 0;
    const fetchImpl = async url => {
        reads++;
        const tag = decodeURIComponent(url).split('/').at(-1);
        const { id, commit, body } = releases[tag];
        if (url.includes('/commits/')) return new Response(commit);
        return Response.json({ id, tag_name: tag, body, prerelease: false, draft: false, published_at: '2026-12-07T06:00:00Z' });
    };
    const options = { pluginRoot: f.pluginRoot, runner: f.runner, fetchImpl };
    const before = await updates.createUpdateService(f.root, options);
    t.after(() => before.dispose());
    const status = (await before.status(user)).server;
    const oldPage = { role: 'running', tag: `v${status.currentVersion}`, commit: status.currentCommit };
    assert.deepEqual(await before.releaseNotes(user, oldPage), { body: 'Previous release' });
    await before.dispose();
    await exec('git', ['fetch', f.remote, 'main'], { cwd: f.pluginRoot });
    await exec('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: f.pluginRoot });
    const restarted = await updates.createUpdateService(f.root, options);
    t.after(() => restarted.dispose());
    await assert.rejects(restarted.releaseNotes(user, oldPage), { status: 409, code: 'UPDATE_RELEASE_CHANGED' });
    assert.equal(reads, 2);
    await assert.rejects(restarted.releaseNotes(user, { ...oldPage, role: ['running'] }), { status: 400 });
    assert.equal(reads, 2);
    assert.deepEqual(await restarted.releaseNotes(user, { role: 'running', tag: 'v2.0.0', commit: f.latest }), { body: 'Current release' });
    assert.deepEqual(await restarted.releaseNotes(user, { ...oldPage, role: 'target' }), { body: 'Previous release' });
});

test('ZIP running notes require this process to identify the authenticated account and role', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ts-running-zip-notes-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const pluginRoot = path.join(root, 'plugins/tavern-sprint');
    const frontend = path.join(root, 'public/scripts/extensions/third-party/tavern-sprint');
    const dataRoot = path.join(root, 'data');
    const account = (handle, admin = true, created = 1) => ({
        profile: { handle, admin, created },
        directories: { root: path.join(dataRoot, handle), extensions: path.join(dataRoot, handle, 'extensions') },
    });
    const first = account('first'), second = account('second');
    await fs.mkdir(first.directories.extensions, { recursive: true });
    await fs.mkdir(second.directories.extensions, { recursive: true });
    const identity = { tag: 'v1.0.0', version: '1.0.0', commit: 'a'.repeat(40) };
    const compatibility = { pairProtocol: 1, dataEpoch: 1 };
    await put(pluginRoot, 'package.json', JSON.stringify({ name: 'tavern-sprint', version: identity.version }));
    await put(pluginRoot, 'server/update-release.json', JSON.stringify(compatibility));
    await put(frontend, 'manifest.json', JSON.stringify({ version: identity.version, homePage: 'https://github.com/SanQianQVQ/tavern-sprint' }));
    for (const [location, component, file] of [[pluginRoot, 'backend', 'package.json'], [frontend, 'frontend', 'manifest.json']]) {
        await put(location, 'install-manifest.json', JSON.stringify({
            schemaVersion: 1, component, ...identity, ...compatibility,
            host: { node: '>=20.3.0', sillyTavern: '1.19.1' },
            ...(component === 'backend' ? { platforms: [{ platform: process.platform, arch: process.arch }] } : {}),
            files: { [file]: { sha256: 'b'.repeat(64), size: 1, executable: false } },
        }));
    }
    let officialReads = 0;
    const options = { pluginRoot, runningBackendVersion: identity.version, getDataRoot: () => dataRoot, accountsEnabled: async () => true,
        fetchImpl: async url => {
            officialReads++;
            if (url.endsWith('/releases/tags/' + identity.tag)) return Response.json({
                id: 3, tag_name: identity.tag, body: 'Running ZIP notes', prerelease: false, draft: false, published_at: '2026-12-07T06:00:00Z',
            });
            assert.ok(url.endsWith('/commits/refs%2Ftags%2F' + identity.tag), url);
            return new Response(identity.commit);
        },
    };
    const service = await updates.createUpdateService(root, options);
    t.after(() => service.dispose());
    const makeRequest = service => {
        const routes = new Map();
        updates.mountUpdateRoutes({ get: (name, handler) => routes.set('GET ' + name, handler), post: (name, handler) => routes.set('POST ' + name, handler) }, service);
        return async (route, request) => {
            let status = 200, body;
            await routes.get(route)(request, {
                set() {},
                status(value) { status = value; return this; },
                json(value) { body = value; },
            });
            return { status, body };
        };
    };
    const request = makeRequest(service);
    const readNotes = (request, user, query = {}) => request('GET /updates/release-notes', {
        user, query: { role: 'running', tag: identity.tag, commit: identity.commit, ...query },
    });
    const identify = user => request('POST /updates/pair/running-zip-identity', {
        user, body: { global: true, extensionName: 'tavern-sprint', frontendVersion: identity.version },
    });
    assert.equal((await service.status(first)).server.currentCommit, '');
    assert.equal((await readNotes(request, first)).status, 409);
    assert.equal(officialReads, 0);
    assert.deepEqual(await identify(first), { status: 200, body: identity });
    assert.equal(officialReads, 0);
    for (const isolated of [second, account('first', false), account('first', true, 2)]) {
        assert.equal((await readNotes(request, isolated)).body.code, 'UPDATE_RELEASE_CHANGED');
    }
    assert.deepEqual(await identify(account('first', false)), { status: 200, body: null });
    assert.equal((await readNotes(request, first, { commit: 'f'.repeat(40) })).status, 409);
    assert.equal(officialReads, 0);
    assert.deepEqual(await identify(second), { status: 200, body: identity });

    // Once identified, the notes GET does not open or validate either installation manifest again.
    await fs.rename(path.join(frontend, 'install-manifest.json'), path.join(frontend, 'saved-manifest.json'));
    for (const user of [first, second]) {
        assert.deepEqual(await readNotes(request, user), { status: 200, body: { body: 'Running ZIP notes' } });
    }
    await service.dispose();
    const restarted = await updates.createUpdateService(root, options);
    t.after(() => restarted.dispose());
    assert.equal((await readNotes(makeRequest(restarted), first)).status, 409);
    assert.equal(officialReads, 4);
});

test('staged release notes require the queued identity before and after the remote read', async t => {
    const f = await fixture(t);
    await put(f.pluginRoot, 'server/update-release.json', '{"pairProtocol":1,"dataEpoch":1}');
    const release = { id: 2, tag: 'v2.0.0', version: '2.0.0', commit: f.latest, channel: 'stable' };
    await put(f.root, '.tavern-sprint-updates/pending-pair.json', JSON.stringify({
        release, frontend: { stage: 'stage-frontend' }, server: { stage: 'stage-server' },
    }));
    let reads = 0, startFetch, finishFetch, pause = false;
    const fetching = new Promise(resolve => { startFetch = resolve; });
    const waitForCancellation = new Promise(resolve => { finishFetch = resolve; });
    const service = await updates.createUpdateService(f.root, {
        pluginRoot: f.pluginRoot, runner: f.runner,
        fetchImpl: async url => {
            reads++;
            if (url.includes('/commits/')) return new Response(release.commit);
            if (pause) { startFetch(); await waitForCancellation; }
            return Response.json({ id: release.id, tag_name: release.tag, body: 'Queued release', prerelease: false, draft: false, published_at: '2026-12-07T06:00:00Z' });
        },
    });
    t.after(() => service.dispose());
    const queued = { role: 'staged', tag: release.tag, commit: release.commit, releaseId: String(release.id) };
    await assert.rejects(service.releaseNotes(user, { ...queued, releaseId: '1' }), { code: 'UPDATE_RELEASE_CHANGED' });
    assert.equal(reads, 0);
    assert.deepEqual(await service.releaseNotes(user, queued), { body: 'Queued release' });
    pause = true;
    const reading = assert.rejects(service.releaseNotes(user, queued), { code: 'UPDATE_RELEASE_CHANGED' });
    await fetching;
    try { await service.cancelPair(admin); }
    finally { finishFetch(); }
    await reading;
    assert.equal((await service.status(user)).paired.pending, undefined);
    const completedReads = reads;
    await assert.rejects(service.releaseNotes(user, queued), { code: 'UPDATE_RELEASE_CHANGED' });
    assert.equal(reads, completedReads);
});

test('normal host entry applies pending update before importing host modules',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());await service.stage(admin);
    await put(f.root,'package.json','{"type":"module"}');
    await put(f.root,'src/server-main.js',`import fs from 'node:fs/promises';await fs.writeFile('observed.txt',await fs.readFile('public/script.js','utf8'));`);
    await exec(process.execPath,['server.js'],{cwd:f.root});
    assert.equal(await fs.readFile(path.join(f.root,'observed.txt'),'utf8'),'new adapter');
    await assert.rejects(fs.access(path.join(f.root,'.tavern-sprint-updates/runtime.json')),error=>error.code==='ENOENT');
});

for (const executable of [true,false]) test(`Android update ${executable?'applies on restart':'rolls back when Node cannot be relaunched'}`,{skip:!usesSystemFlock},async t=>{
    const f=await fixture(t);
    for(const directory of ['server','shared','tools']) {
        await fs.cp(path.resolve(directory),path.join(f.author,directory),{recursive:true});
    }
    // As in the optional adapter tests, the host provides the parser when the
    // staged fixture has no dependencies of its own. npm ci itself runs normally.
    await fs.cp(path.resolve('node_modules/es-module-lexer'),path.join(f.root,'node_modules/es-module-lexer'),{recursive:true});
    await exec('git',['add','.'],{cwd:f.author});
    await exec('git',['commit','-qm','real preparation tool'],{cwd:f.author});
    await exec('git',['push'],{cwd:f.author});
    const oldCommit=(await exec('git',['rev-parse','HEAD'],{cwd:f.pluginRoot})).stdout.trim();
    const newCommit=(await exec('git',['rev-parse','HEAD'],{cwd:f.author})).stdout.trim();
    await put(f.root,'package.json','{"type":"module"}');
    await put(f.root,'android-platform.mjs',`
        import path from 'node:path';
        Object.defineProperty(process,'platform',{value:'android'});
        if(process.env.TAVERN_TEST_NODE_UNAVAILABLE) {
            Object.defineProperty(process,'execPath',{value:path.resolve('unavailable-node')});
        }
    `);
    await put(f.root,'src/server-main.js',`
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        assert.equal(process.platform,'android');
        const pkg=JSON.parse(await fs.readFile('plugins/tavern-sprint/package.json','utf8'));
        await fs.writeFile('observed-version.txt',pkg.version);
    `);
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});
    t.after(()=>service.dispose());
    const staged=await service.stage(admin);
    assert.equal(staged.server.state,'staged');
    assert.equal(staged.server.stagedCommit,newCommit);
    assert.ok(f.calls.some(call=>call[0]==='npm'&&call.includes('--ignore-scripts')));

    const result=await exec(process.execPath,['server.js'],{
        cwd:f.root,env:{...process.env,NODE_OPTIONS:'--import=./android-platform.mjs',TAVERN_TEST_NODE_UNAVAILABLE:executable?'':'1'},
    });
    assert.match(executable?result.stdout:result.stderr,executable?/服务器更新已应用/:/更新失败，已恢复旧版本并继续启动/);
    assert.equal((await exec('git',['rev-parse','HEAD'],{cwd:f.pluginRoot})).stdout.trim(),executable?newCommit:oldCommit);
    assert.equal(await fs.readFile(path.join(f.root,'observed-version.txt'),'utf8'),executable?'2.0.0':'1.0.0');
    const directory=path.join(f.root,'.tavern-sprint-updates');
    for(const file of ['pending.json','transaction.json','lock-dependencies.json']) {
        await assert.rejects(fs.access(path.join(directory,file)),{code:'ENOENT'});
    }
});

test('applying while a host process is alive is rejected before any source mutation',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());await service.stage(admin);
    await put(f.root,'.tavern-sprint-updates/runtime.json',JSON.stringify({pid:process.pid}));
    const tool=new URL('../tools/apply-update.js',import.meta.url);
    await assert.rejects(exec(process.execPath,[tool.pathname,f.root]),/运行|running/);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');
});

test('disabled scheduled checks perform no remote work and explicit checks still work',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    t.mock.timers.enable({apis:['setTimeout']});
    await service.setPolicy(admin,{checkEnabled:false,autoUpdate:false});service.start();t.mock.timers.tick(24*60*60*1000);
    assert.equal(f.calls.some(call=>call.includes('ls-remote')),false);
    t.mock.timers.reset();await service.check(admin);assert.equal(f.calls.some(call=>call.includes('ls-remote')),true);
});

test('unavailable update storage disables only the updater and exposes its reason',async t=>{
    const f=await fixture(t);await fs.rm(path.join(f.root,'.tavern-sprint-updates'),{recursive:true});await put(f.root,'.tavern-sprint-updates','not a directory');
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    const status=await service.status(admin);assert.equal(status.capabilities.canStage,false);assert.match(status.capabilities.reason,/存储|目录/);
    await assert.rejects(service.stage(admin),error=>error.status===503);
});

test('policy changes become effective only after successful durable writes',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await fs.mkdir(path.join(f.root,'.tavern-sprint-updates/policy.json'));
    await assert.rejects(service.setPolicy(admin,{checkEnabled:false,autoUpdate:false}));
    assert.deepEqual((await service.status(admin)).policy,{checkEnabled:true,autoUpdate:false});
    await fs.rmdir(path.join(f.root,'.tavern-sprint-updates/policy.json'));
    await Promise.all([service.setPolicy(admin,{checkEnabled:true,autoUpdate:true}),service.setPolicy(admin,{checkEnabled:false,autoUpdate:false})]);
    assert.deepEqual((await service.status(admin)).policy,{checkEnabled:false,autoUpdate:false});
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root,'.tavern-sprint-updates/policy.json'),'utf8')),{checkEnabled:false,autoUpdate:false});
});

test('transaction uninstall preserves the recovery entry until the new prepare finishes',async t=>{
    const f=await fixture(t);
    const patchModule=await import('../server/patch.js');
    await put(f.root,'public/index.html','<html><head></head></html>');
    await patchModule.removePatch(f.root,{preserveUpdater:true});
    assert.equal((await patches.updatePatchStatus(f.root,{pluginRoot:f.pluginRoot})).supported,true);
    await patchModule.removePatch(f.root);
    assert.equal((await patches.updatePatchStatus(f.root,{pluginRoot:f.pluginRoot})).supported,false);
});

test('automatic updates wait for the startup window and stage without replacing running code',async t=>{
    const f=await fixture(t);const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await service.setPolicy(admin,{checkEnabled:true,autoUpdate:true});
    let scheduled;
    t.mock.method(globalThis,'setTimeout',(callback,delay)=>{scheduled={callback,delay};return {unref(){}};});
    service.start();assert.equal(scheduled.delay,60_000);
    assert.equal(f.calls.some(call=>call.includes('ls-remote')),false);
    await scheduled.callback();
    assert.equal((await service.status(admin)).server.requiresRestart,true);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.pluginRoot,'package.json'),'utf8')).version,'1.0.0');
});

test('local modifications block installation but not read-only update detection',async t=>{
    const f=await fixture(t);await put(f.pluginRoot,'local-note.txt','keep me');
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    const status=await service.check(admin);assert.equal(status.server.updateAvailable,true);assert.equal(status.capabilities.canCheck,true);assert.equal(status.capabilities.canStage,false);
    await assert.rejects(service.stage(admin),/修改/);assert.equal(await fs.readFile(path.join(f.pluginRoot,'local-note.txt'),'utf8'),'keep me');
});

test('a clean local commit outside official main is not replaced by an update',async t=>{
    const f=await fixture(t);await put(f.pluginRoot,'local-note.txt','keep committed work');await exec('git',['add','.'],{cwd:f.pluginRoot});await exec('git',['commit','-qm','local work'],{cwd:f.pluginRoot});
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await assert.rejects(service.stage(admin),error=>error.code===128);
    assert.equal(await fs.readFile(path.join(f.pluginRoot,'local-note.txt'),'utf8'),'keep committed work');
});

async function frontendFixture(t) {
    const f=await fixture(t);const userRoot=path.join(f.root,'data/alice'),extensions=path.join(userRoot,'extensions'),frontend=path.join(extensions,'tavern-sprint');
    await fs.mkdir(extensions,{recursive:true});await exec('git',['clone',f.pluginRoot,frontend]);await exec('git',['remote','set-url','origin',origin],{cwd:frontend});
    const identity={profile:{admin:false},directories:{root:userRoot,extensions}};
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    return {...f,frontend,identity,service};
}

test('controlled frontend update fast-forwards only the authenticated user extension',async t=>{
    const f=await frontendFixture(t);assert.equal(typeof f.service.checkFrontend,'function');
    const target={extensionName:'tavern-sprint',global:false};
    const checked=await f.service.checkFrontend(f.identity,target);assert.equal(checked.originVerified,true);assert.equal(checked.isUpToDate,false);
    const result=await f.service.updateFrontend(f.identity,target);assert.equal(result.updated,true);assert.equal(result.currentCommitHash,f.latest);
    assert.equal((await exec('git',['rev-parse','HEAD'],{cwd:f.frontend})).stdout.trim(),f.latest);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.pluginRoot,'package.json'),'utf8')).version,'1.0.0');
    assert.equal((await f.service.updateFrontend(f.identity,target)).updated,false);
});

test('an official alphabetically first remote cannot hide a malicious origin',async t=>{
    const f=await frontendFixture(t);assert.equal(typeof f.service.checkFrontend,'function');
    await exec('git',['remote','add','aaa',origin],{cwd:f.frontend});await exec('git',['remote','set-url','origin','https://example.invalid/attacker.git'],{cwd:f.frontend});
    const before=f.calls.length,target={extensionName:'tavern-sprint',global:false};
    await assert.rejects(f.service.checkFrontend(f.identity,target),/官方/);await assert.rejects(f.service.updateFrontend(f.identity,target),/官方/);
    assert.equal(f.calls.slice(before).some(call=>call.includes('fetch')||call.includes('ls-remote')),false);
});

test('frontend updates reject traversal, symlinks and nonadmin global installation',async t=>{
    const f=await frontendFixture(t);assert.equal(typeof f.service.checkFrontend,'function');
    await assert.rejects(f.service.updateFrontend(f.identity,{extensionName:'../tavern-sprint',global:false}),error=>error.status===400);
    await assert.rejects(f.service.updateFrontend(f.identity,{extensionName:'tavern-sprint',global:true}),error=>error.status===403);
    await fs.symlink(f.pluginRoot,path.join(f.identity.directories.extensions,'server-link'),'dir');
    await assert.rejects(f.service.updateFrontend(f.identity,{extensionName:'server-link',global:false}),/链接|目录/);
    await put(f.frontend,'local.txt','do not replace');await assert.rejects(f.service.updateFrontend(f.identity,{extensionName:'tavern-sprint',global:false}),/修改/);
});

test('admin global frontend updates use the host global directory',async t=>{
    const f=await frontendFixture(t);const globalRoot=path.join(f.root,'public/scripts/extensions/third-party');await fs.mkdir(globalRoot,{recursive:true});const installed=path.join(globalRoot,'tavern-sprint');
    await exec('git',['clone',f.pluginRoot,installed]);await exec('git',['remote','set-url','origin',origin],{cwd:installed});
    const result=await f.service.updateFrontend({...f.identity,profile:{admin:true}},{extensionName:'tavern-sprint',global:true});assert.equal(result.updated,true);
    assert.equal((await exec('git',['rev-parse','HEAD'],{cwd:installed})).stdout.trim(),f.latest);
    assert.notEqual((await exec('git',['rev-parse','HEAD'],{cwd:f.frontend})).stdout.trim(),f.latest);
});

test('controlled frontend updates refuse divergent committed user changes',async t=>{
    const f=await frontendFixture(t);await exec('git',['config','user.email','test@example.invalid'],{cwd:f.frontend});await exec('git',['config','user.name','Frontend test'],{cwd:f.frontend});
    await put(f.frontend,'local.txt','committed customization');await exec('git',['add','.'],{cwd:f.frontend});await exec('git',['commit','-qm','customize'],{cwd:f.frontend});
    await assert.rejects(f.service.updateFrontend(f.identity,{extensionName:'tavern-sprint',global:false}),/快进/);
    assert.equal(await fs.readFile(path.join(f.frontend,'local.txt'),'utf8'),'committed customization');
});

for(const scope of ['local','global','environment','parameters'])test(`Git ${scope} URL rewrites cannot redirect server or frontend updates`,async t=>{
    const f=await frontendFixture(t);
    const lowercase=origin.toLowerCase();
    await exec('git',['remote','set-url','origin',lowercase],{cwd:f.pluginRoot});await exec('git',['remote','set-url','origin',lowercase],{cwd:f.frontend});
    const key=`url.${f.remote}.insteadOf`;
    const environment={};
    if(scope==='local')for(const cwd of [f.pluginRoot,f.frontend])await exec('git',['config',key,origin],{cwd});
    if(scope==='global') {
        const config=path.join(f.root,'global.gitconfig');await exec('git',['config','--file',config,key,origin]);environment.GIT_CONFIG_GLOBAL=config;
    }
    if(scope==='environment')Object.assign(environment,{GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:key,GIT_CONFIG_VALUE_0:origin});
    if(scope==='parameters')environment.GIT_CONFIG_PARAMETERS=`'${key}=${origin}'`;
    const options={cwd:f.pluginRoot,env:{...process.env,...environment}};
    assert.equal((await exec('git',['remote','get-url','origin'],options)).stdout.trim(),lowercase);
    assert.equal((await exec('git',['ls-remote','--get-url',origin],options)).stdout.trim(),f.remote);
    // This is an actual transport to the disposable local repository, never the network.
    assert.equal((await exec('git',['ls-remote',origin,'refs/heads/main'],options)).stdout.trim().split(/\s+/)[0],f.latest);
    const calls=[];
    const runner=async(command,args,opts={})=>{calls.push(args);return exec(command,args,{...opts,env:{...process.env,...opts.env,...environment}});};
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    await assert.rejects(service.check(admin),/重写|传输/);
    await assert.rejects(service.checkFrontend(f.identity,{extensionName:'tavern-sprint',global:false}),/重写|传输/);
    await assert.rejects(service.updateFrontend(f.identity,{extensionName:'tavern-sprint',global:false}),/重写|传输/);
    assert.equal(calls.some(args=>args[0]==='fetch'||args[0]==='clone'||args[0]==='ls-remote'&&!args.includes('--get-url')),false);
});

test('server clone separately verifies URL rewriting in its staging working directory',async t=>{
    const f=await fixture(t);await exec('git',['init'],{cwd:f.root});await exec('git',['config',`url.${f.remote}.insteadOf`,origin],{cwd:f.root});
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    assert.equal((await service.check(admin)).server.updateAvailable,true);
    await assert.rejects(service.stage(admin),/重写|传输/);
    assert.equal(f.calls.some(call=>call[0]==='git'&&call[1]==='clone'),false);
});

test('turning off an automatic update during download prevents pending installation',async t=>{
    const f=await fixture(t);let release,started;
    const entered=new Promise(resolve=>{started=resolve;});const gate=new Promise(resolve=>{release=resolve;});
    const runner=async(command,args,options)=>{if(command==='git'&&args[0]==='clone'){started();await gate;}return f.runner(command,args,options);};
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    await service.setPolicy(admin,{checkEnabled:true,autoUpdate:true});let scheduled;
    t.mock.method(globalThis,'setTimeout',(callback)=>{scheduled=callback;return {unref(){}};});service.start();
    const automatic=scheduled();await entered;
    await service.setPolicy(admin,{checkEnabled:false,autoUpdate:false});release();await automatic;
    const status=await service.status(admin);assert.equal(status.server.requiresRestart,false);assert.notEqual(status.server.state,'staged');
    await assert.rejects(fs.access(path.join(f.root,'.tavern-sprint-updates/pending.json')),error=>error.code==='ENOENT');
    assert.equal((await service.stage(admin)).server.state,'staged');
});

for(const failure of ['optional','io','updater','terms'])test(`update preparation handles ${failure} failures without changing optional compatibility semantics`,async t=>{
    const f=await fixture(t);const repository=new URL('../',import.meta.url).pathname;
    await consentFixture(f.root);
    for(const name of ['server','tools','shared'])await fs.cp(path.join(repository,name),path.join(f.author,name),{recursive:true});
    if(failure==='terms') {
        const file=path.join(f.author,'shared/terms.js');
        await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace(/export const TERMS_VERSION = '[^']+';/,"export const TERMS_VERSION = '2099-01-01';"));
    }
    await fs.cp(path.join(repository,'node_modules/es-module-lexer'),path.join(f.root,'node_modules/es-module-lexer'),{recursive:true});
    if(!usesSystemFlock) {
        const lockDependencies=JSON.parse(await fs.readFile(path.join(f.root,'.tavern-sprint-updates/lock-dependencies.json'),'utf8'));
        await fs.cp(path.join(f.root,'.tavern-sprint-updates',lockDependencies.directory,'node_modules'),path.join(f.root,'node_modules'),{recursive:true});
    }

    await exec('git',['add','.'],{cwd:f.author});await exec('git',['commit','-qm','real preparation tool'],{cwd:f.author});await exec('git',['push'],{cwd:f.author});
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    await service.stage(admin);
    const runner=async(command,args,options)=>{
        if(command===process.execPath&&args[0].endsWith('/tools/prepare-startup.js')) {
            if(failure==='io') {
                const preload=path.join(f.root,'fail-write.mjs');
                await fs.writeFile(preload,`import fs from 'node:fs/promises';const write=fs.writeFile;fs.writeFile=async(file,...args)=>{if(String(file).includes('.tavern-sprint-startup-patch.json.'))throw Object.assign(new Error('simulated write failure'),{code:'EIO'});return write(file,...args);};`);
                options={...options,env:{...options.env,NODE_OPTIONS:`--import=${preload}`}};
            }
            if(failure==='updater')await put(f.root,'src/plugin-loader.js','incompatible update loader');
        }
        return f.runner(command,args,options);
    };
    const outcome=await transaction.applyPendingUpdate(f.root,{pluginRoot:f.pluginRoot,runner});
    const applies = ['optional','terms'].includes(failure);
    assert.equal(outcome.applied,applies);assert.equal(outcome.rolledBack,!applies);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.pluginRoot,'package.json'),'utf8')).version,applies?'2.0.0':'1.0.0');
    if (failure==='terms') {
        assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'native');
        assert.notEqual(JSON.parse(await fs.readFile(path.join(f.root,'.tavern-sprint-consent.json'),'utf8')).version,'2099-01-01');
    }
});

test('preparation classifies missing optional sources separately from installation write failures',async t=>{
    const f=await fixture(t);const {atomicWrite,patchFailure}=await import('../server/patch.js');
    const missing=await fs.readFile(path.join(f.root,'optional-missing.js')).catch(error=>error);
    assert.equal(patchFailure(missing).failureKind,'incompatible');
    const writeFailure=await atomicWrite(path.join(f.root,'missing-parent/adapter.js'),'source').catch(error=>error);
    assert.equal(writeFailure.code,'ENOENT');assert.equal(patchFailure(writeFailure).failureKind,'error');
    assert.equal(patchFailure(Object.assign(new Error('permission denied'),{code:'EACCES'})).failureKind,'error');
    assert.equal(patchFailure(new TypeError('unexpected installer bug')).failureKind,'error');
});

test('failed preparation restores all five native character consumers and their old adapter record',async t=>{
    const f=await fixture(t);
    const behavior=await import('../server/character-behavior-patch.js');
    const fixtureSources=JSON.parse(await fs.readFile(new URL('./fixtures/character-native.json',import.meta.url),'utf8'));
    const native=process.env.SILLYTAVERN_ROOT
        ? Object.fromEntries(await Promise.all(Object.keys(fixtureSources).map(async file=>[file,await fs.readFile(path.join(process.env.SILLYTAVERN_ROOT,file),'utf8')])))
        : fixtureSources;
    const inventory=await fs.readFile(new URL('../server/update-files.json',import.meta.url),'utf8');
    for(const [file,source] of Object.entries(native))await put(f.root,file,source);
    assert.equal((await behavior.installCharacterBehaviorPatches(f.root)).supported,true);
    const originals=new Map();
    for(const file of [...Object.keys(native),'.tavern-sprint-character-behavior-patch.json'])originals.set(file,{body:await fs.readFile(path.join(f.root,file)),mode:(await fs.stat(path.join(f.root,file))).mode});
    const moduleUrl=new URL('../server/character-behavior-patch.js',import.meta.url).href;
    await put(f.pluginRoot,'tools/uninstall.js',`import {removeCharacterBehaviorPatches} from ${JSON.stringify(moduleUrl)};await removeCharacterBehaviorPatches(process.argv[2]);`);
    await put(f.pluginRoot,'server/update-files.json',inventory);
    await exec('git',['add','.'],{cwd:f.pluginRoot});await exec('git',['commit','-qm','installed character adapter'],{cwd:f.pluginRoot});
    await put(f.author,'server/update-files.json',inventory);await put(f.author,'tools/prepare-startup.js',`throw new Error('injected preparation failure');`);
    await exec('git',['add','.'],{cwd:f.author});await exec('git',['commit','-qm','candidate with failing preparation'],{cwd:f.author});
    const stage=path.join(f.root,'.tavern-sprint-updates/stage-character-rollback');await exec('git',['clone',f.author,stage]);await exec('git',['remote','set-url','origin',origin],{cwd:stage});
    const previousCommit=(await exec('git',['rev-parse','HEAD'],{cwd:f.pluginRoot})).stdout.trim();const commit=(await exec('git',['rev-parse','HEAD'],{cwd:stage})).stdout.trim();
    await put(f.root,'.tavern-sprint-updates/pending.json',JSON.stringify({version:1,pluginPath:'plugins/tavern-sprint',stage:path.basename(stage),previousCommit,commit}));
    const result=await transaction.applyPendingUpdate(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});assert.equal(result.rolledBack,true);
    for(const [file,original] of originals) {
        assert.ok((await fs.readFile(path.join(f.root,file))).equals(original.body),`${file}: old adapter was not restored`);
        assert.equal((await fs.stat(path.join(f.root,file))).mode,original.mode,`${file}: file mode changed`);
    }
    assert.equal((await behavior.characterBehaviorPatchStatus(f.root)).supported,true);
});

test('recovery inventory covers every source adapter file set and patch record',async()=>{
    const {CHAT_RENDER_PATCH_FILES}=await import('../server/chat-render-patch.js');
    const {HELPER_RESOURCE_PATCH_FILES}=await import('../server/helper-resource-patch.js');
    const {MARKDOWN_SPAN_PATCH_FILES}=await import('../server/markdown-span-patch.js');
    const {MACRO_TEXT_PATCH_FILES}=await import('../server/macro-text-patch.js');
    const {PRESET_CATALOG_PATCH_FILES}=await import('../server/preset-catalog-patch.js');
    const {QUICK_REPLY_PATCH_FILES}=await import('../server/quick-reply-catalog-patch.js');
    const {STARTUP_PARALLEL_PATCH_FILES}=await import('../server/startup-parallel-patch.js');
    const {CHARACTER_BACKGROUND_FILES}=await import('../server/character-background-patch.js');
    const {CHARACTER_PNG_FILE}=await import('../server/character-png-patch.js');
    const {STARTUP_READ_AHEAD_PATCH_FILES}=await import('../server/startup-read-ahead-patch.js');
    const {ACTIVE_API_STATUS_PATCH_FILES}=await import('../server/active-api-status-patch.js');
    const {BACKGROUND_GALLERY_PATCH_FILES}=await import('../server/background-gallery-patch.js');
    const {CHARACTER_WORKER_FILES}=await import('../server/character-worker-patch.js');
    const {UPLOAD_CLIENT_PATCH_FILES}=await import('../server/upload-client-patch.js');
    const {UPLOAD_COMPRESSION_PATCH_FILES}=await import('../server/upload-compression-patch.js');
    const character=JSON.parse(await fs.readFile(new URL('./fixtures/character-native.json',import.meta.url),'utf8'));
    const modules=['chat-render-patch','helper-resource-patch','markdown-span-patch','chat-depth-patch','active-api-status-patch','patch','startup-patch','settings-save-patch','character-catalog-patch','character-background-patch','character-png-patch','character-behavior-patch','chat-index-patch','world-names','macro-text-patch','preset-catalog-patch','quick-reply-catalog-patch','startup-parallel-patch','update-patch','private-data-patch','compression-patch','cdn-patch','startup-read-ahead-patch','background-gallery-patch','character-worker-patch','upload-client-patch','upload-compression-patch'];
    const records=[];
    for(const module of modules) {
        const source=await fs.readFile(new URL(`../server/${module}.js`,import.meta.url),'utf8');
        records.push(...source.matchAll(/\.tavern-sprint-[a-z-]+\.json/g));
    }
    const expected=[...new Set(['public/index.html','public/script.js','public/scripts/world-info.js','server.js','src/server-main.js','src/plugin-loader.js','src/endpoints/settings.js','src/endpoints/characters.js','src/endpoints/chats.js',CHARACTER_PNG_FILE,...Object.keys(character),...CHARACTER_BACKGROUND_FILES,...MACRO_TEXT_PATCH_FILES,...MARKDOWN_SPAN_PATCH_FILES,...CHAT_RENDER_PATCH_FILES,...HELPER_RESOURCE_PATCH_FILES,...PRESET_CATALOG_PATCH_FILES,...QUICK_REPLY_PATCH_FILES,...STARTUP_PARALLEL_PATCH_FILES,...STARTUP_READ_AHEAD_PATCH_FILES,...BACKGROUND_GALLERY_PATCH_FILES,...ACTIVE_API_STATUS_PATCH_FILES,...CHARACTER_WORKER_FILES,...UPLOAD_CLIENT_PATCH_FILES,...UPLOAD_COMPRESSION_PATCH_FILES,...records.map(match=>match[0])].map(file=>path.posix.normalize(file)))].sort();
    const actual=JSON.parse(await fs.readFile(new URL('../server/update-files.json',import.meta.url),'utf8'));
    assert.deepEqual(actual,expected);
});

test('missing Git reports actionable availability for both server and frontend',async t=>{
    const f=await frontendFixture(t);const empty=path.join(f.root,'empty-bin');await fs.mkdir(empty);
    const runner=(command,args,options)=>exec(command,args,{...options,env:{...options.env,PATH:empty}});
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    const status=await service.status(admin);assert.equal(status.capabilities.frontend?.canCheck,false);assert.equal(status.capabilities.frontend?.canUpdate,false);
    assert.match(status.capabilities.frontend.reason,/Git.*安装|安装.*Git/);assert.doesNotMatch(status.capabilities.frontend.reason,/spawn|ENOENT/);
    await assert.rejects(service.checkFrontend(f.identity,{extensionName:'tavern-sprint',global:false}),error=>error.code==='GIT_UNAVAILABLE'&&error.status===503);
});

test('a nongit server installation does not disable a valid frontend repository',async t=>{
    const f=await frontendFixture(t);await fs.rm(path.join(f.pluginRoot,'.git'),{recursive:true});
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    const status=await service.status(admin);assert.equal(status.capabilities.canCheck,false);assert.equal(status.capabilities.frontend?.canCheck,true);
    assert.equal((await service.checkFrontend(f.identity,{extensionName:'tavern-sprint',global:false})).originVerified,true);
});

test('missing npm disables server staging but preserves frontend update capability',async t=>{
    const f=await fixture(t);const empty=path.join(f.root,'empty-bin');await fs.mkdir(empty);
    const {installStagedDependencies}=await import('../server/update-common.js');
    const runner=(command,args,options)=>{
        if(command!=='npm'&&command!=='npm.cmd')return f.runner(command,args,options);
        const env=Object.fromEntries(Object.entries(options.env).filter(([key])=>key.toLowerCase()!=='path'));
        return installStagedDependencies({...options,env:{...env,PATH:empty}},exec);
    };
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    await assert.rejects(service.stage(admin),error=>error.code==='NPM_UNAVAILABLE'&&/npm.*安装|安装.*npm/.test(error.message)&&!error.message.includes('ENOENT'));
    const status=await service.status(admin);assert.equal(status.capabilities.canStage,false);assert.equal(status.capabilities.canCheck,true);assert.equal(status.capabilities.frontend.canCheck,true);
});

for(const component of ['server','frontend'])test(`a command-local Git failure at ${component} ancestry check does not disable other updates`,async t=>{
    const f=await frontendFixture(t);const empty=path.join(f.root,'empty-bin');await fs.mkdir(empty);
    const runner=(command,args,options)=>command==='git'&&args[0]==='merge-base'?exec(command,args,{...options,env:{...options.env,PATH:empty}}):f.runner(command,args,options);
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    const before=(await exec('git',['rev-parse','HEAD'],{cwd:component==='server'?f.pluginRoot:f.frontend})).stdout;
    const action=component==='server'?service.stage(admin):service.updateFrontend(f.identity,{extensionName:'tavern-sprint',global:false});
    await assert.rejects(action,error=>error.code==='UPDATE_EXECUTION_UNAVAILABLE'&&/目录.*执行环境/.test(error.message));
    assert.equal((await service.status(admin)).capabilities.frontend.canCheck,true);
    assert.equal((await exec('git',['rev-parse','HEAD'],{cwd:component==='server'?f.pluginRoot:f.frontend})).stdout,before);
});

test('Windows npm installation detects a missing command before invoking the production shell',async t=>{
    const {installStagedDependencies}=await import('../server/update-common.js');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'tavern-npm-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    let invoked=false;
    await assert.rejects(installStagedDependencies({cwd:root,env:{Path:root}},()=>{invoked=true;},'win32'),error=>error.code==='NPM_UNAVAILABLE'&&error.status===503&&/安装.*Node.js/.test(error.message));
    assert.equal(invoked,false);
    const bin=path.join(root,'Node installation');await fs.mkdir(bin);await put(bin,'npm.cmd','@echo off\r\n');
    let call;
    await installStagedDependencies({cwd:root,env:{Path:`${root};"${bin}"`}},async(...args)=>{call=args;},'win32');
    assert.equal(call[0],'npm.cmd');assert.equal(call[2].shell,true);
    assert.deepEqual(call[1],['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund']);
});


test('a frontend cwd moved during Git spawn does not disable another account updates',async t=>{
    const f=await frontendFixture(t);
    const bobRoot=path.join(f.root,'data/bob'),extensions=path.join(bobRoot,'extensions'),bobFrontend=path.join(extensions,'tavern-sprint');
    await fs.mkdir(extensions,{recursive:true});await exec('git',['clone',f.pluginRoot,bobFrontend]);await exec('git',['remote','set-url','origin',origin],{cwd:bobFrontend});
    const bob={profile:{admin:false},directories:{root:bobRoot,extensions}};
    let moved=false,probes=0;
    const frontendPath=await fs.realpath(f.frontend),hostPath=await fs.realpath(f.root);
    const runner=async(command,args,options)=>{
        if(command==='git'&&options.cwd===frontendPath&&!moved){await fs.rename(f.frontend,f.frontend+'-moved');moved=true;}
        if(command==='git'&&args[0]==='--version'){assert.equal(options.cwd,hostPath);probes++;}
        return f.runner(command,args,options);
    };
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    const target={extensionName:'tavern-sprint',global:false};
    await assert.rejects(service.checkFrontend(f.identity,target),error=>error.code==='UPDATE_EXECUTION_UNAVAILABLE');
    assert.equal(moved,true);assert.equal(probes,1);
    assert.equal((await service.status(bob)).capabilities.frontend.canCheck,true);
    assert.equal((await service.checkFrontend(bob,target)).originVerified,true);
});

const publishedLockNeedsPreparation = process.platform === 'android';
const migrationCase = publishedLockNeedsPreparation
    ? 'Android update resumes after preparing a replacement for the published lock runner'
    : 'managed update migrates a published lock runner and activates accepted deployment in one restart';
for (const prepared of [false,true]) test(`${migrationCase} (prepared=${prepared})`,async t=>{
    const f=await fixture(t);
    // Use the real target installer and runtime; only remote access and dependency
    // installation are redirected to local fixtures as in the staging tests.
    for(const directory of ['server','shared','tools','frontend']) await fs.cp(path.resolve(directory),path.join(f.author,directory),{recursive:true});
    for(const file of ['package.json','package-lock.json']) await fs.copyFile(path.resolve(file),path.join(f.author,file));
    await put(f.author,'.gitignore','node_modules\n');
    await exec('git',['add','.'],{cwd:f.author});await exec('git',['commit','-qm','real preparation and runtime'],{cwd:f.author});await exec('git',['push'],{cwd:f.author});
    const runner=async(command,args,options)=>{
        if((command==='npm'||command==='npm.cmd')&&args[0]==='ci') {
            await fs.symlink(path.resolve('node_modules'),path.join(options.cwd,'node_modules'),'junction');
            return {stdout:'',stderr:''};
        }
        return f.runner(command,args,options);
    };
    await put(f.root,'package.json','{"type":"module","version":"1.19.1"}');
    await put(f.root,'public/index.html','<head></head>');
    const userRoot=path.join(f.root,'data/admin');await fs.mkdir(path.join(userRoot,'extensions'),{recursive:true});
    await consentFixture(f.root,[userRoot]);
    const deploymentFile=path.join(f.root,'.tavern-sprint-consent.json');
    const receipt=JSON.parse(await fs.readFile(deploymentFile));receipt.prepared=prepared;await fs.writeFile(deploymentFile,JSON.stringify(receipt));
    const account=await fs.readFile(path.join(userRoot,'tavern-sprint-consent.json'),'utf8');
    const lockFile=path.join(f.root,'.tavern-sprint-updates/runner/server/update-lock.js');
    const installedLock=await fs.readFile(lockFile,'utf8');
    const dependency=installedLock.match(/require\(([^)]+)\)\.flockSync/)[1];
    const publishedLock=await fs.readFile(new URL('./fixtures/update-lock-0.1.16.js',import.meta.url),'utf8');
    await fs.writeFile(lockFile,publishedLock.replace("'fs-ext-extra-prebuilt'",dependency));
    const service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner});t.after(()=>service.dispose());
    assert.equal((await service.stage(admin)).server.state,'staged');
    // This is the normal host entry: the external bootstrap runs before
    // importing the new plugin.
    await put(f.root,'src/server-main.js',`
import fs from 'node:fs/promises';
import {init,exit} from '../plugins/tavern-sprint/server/index.js';
import {hasRuntimeUpdateLease,acquireUpdateLock} from '../plugins/tavern-sprint/server/update-lock.js';
const handlers=new Map(),router={use(){},get(p,f){handlers.set('GET '+p,f);},post(p,f){handlers.set('POST '+p,f);}};
await init(router);
const user={profile:{admin:true},directories:{root:process.cwd()+'/data/admin',extensions:process.cwd()+'/data/admin/extensions'}};
let consent;await handlers.get('GET /consent')({user},{json(value){consent=value;}});
let locked=false;try{acquireUpdateLock(process.cwd()).release();}catch(error){locked=error.code==='UPDATE_LOCK_BUSY';}
await fs.writeFile('observed.json',JSON.stringify({consent,locked,registered:hasRuntimeUpdateLease(process.cwd()),compression:handlers.has('GET /compression')}));
await exit();
`);
    if (publishedLockNeedsPreparation) {
        // The published runner never supported Android. Recover by generating
        // a fresh runner while stopped, as in the documented manual preparation.
        await assert.rejects(exec(process.execPath,['server.js'],{cwd:f.root}),/fs-ext-extra-prebuilt/);
        const recovery=await patches.installUpdatePatches(f.root,{pluginRoot:f.pluginRoot});
        assert.equal(recovery.supported,true,recovery.reason);
    }
    const result=await exec(process.execPath,['server.js'],{cwd:f.root});
    assert.match(result.stdout,/服务器更新已应用/,result.stderr);
    const observed=JSON.parse(await fs.readFile(path.join(f.root,'observed.json')));
    assert.equal(observed.consent.activation.state,'active');assert.equal(observed.consent.accepted,true);
    assert.equal(observed.locked,true);assert.equal(observed.registered,publishedLockNeedsPreparation);assert.equal(observed.compression,true);
    const current=JSON.parse(await fs.readFile(deploymentFile));assert.equal(current.prepared,true);assert.equal(current.acceptedAt,receipt.acceptedAt);
    assert.equal(await fs.readFile(path.join(userRoot,'tavern-sprint-consent.json'),'utf8'),account);
    assert.match(await fs.readFile(lockFile,'utf8'),/TavernSprint\.runtimeUpdateLeases/);
    await assert.rejects(fs.access(path.join(f.root,'.tavern-sprint-updates/pending.json')),{code:'ENOENT'});
});

test('recovery routes lazily reuse the updater and can stage an update without starting optimization services',async t=>{
    const f=await fixture(t),service=await updates.createUpdateService(f.root,{pluginRoot:f.pluginRoot,runner:f.runner});t.after(()=>service.dispose());
    const routes=new Map();let requested=0;
    updates.mountRecoveryUpdateRoutes({get:(p,fn)=>routes.set('GET '+p,fn),post:(p,fn)=>routes.set('POST '+p,fn)},async()=>{requested++;return service;});
    const response=()=>({code:200,status(code){this.code=code;return this;},json(body){this.body=body;}});
    const denied=response();await routes.get('POST /recovery/updates/stage')({user},denied);assert.equal(denied.code,403);assert.equal(requested,0);
    for(const [key,expected] of [['GET /recovery/updates/status','idle'],['POST /recovery/updates/check','idle'],['POST /recovery/updates/stage','staged']]) {
        const result=response();await routes.get(key)({user:admin},result);assert.equal(result.code,200);assert.equal(result.body.server.state,expected);
    }
    assert.equal(requested,3);assert.equal(routes.has('POST /recovery/updates/policy'),false);
    assert.equal(await fs.readFile(path.join(f.root,'public/script.js'),'utf8'),'old adapter');
});
