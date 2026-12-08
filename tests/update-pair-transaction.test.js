import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { installUpdatePatches } from '../server/update-patch.js';
import { TERMS_VERSION } from '../shared/terms.js';

const exec = promisify(execFile);
const origin = 'https://github.com/SanQianQVQ/tavern-sprint.git';
const previous = { id: 11, tag: 'v1.0.0', version: '1.0.0', channel: 'stable' };
const candidate = { id: 12, tag: 'v1.1.0-beta.1', version: '1.1.0-beta.1', channel: 'preview' };
const frontend = { global: false, extensionName: 'tavern-sprint' };
const sentinel = '{"character":"keep me","bytes":[13,10,0]}\r\n';
const consent = '{  "prepared": true, "extra": "preserve formatting" }\n';

async function put(root, name, value) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
}
async function fixture(t, { global = false, realPreparation = false, deploymentReceipt = consent } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-paired-host-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dataRoot = path.join(root, 'custom-data');
    const pug = 'plugins/tavern-sprint';
    const ext = global ? 'public/scripts/extensions/third-party/tavern-sprint' : 'custom-data/default-user/extensions/tavern-sprint';
    const updateDir = '.tavern-sprint-updates';
    const stage = name => `${updateDir}/stage-${name}`;
    const git = async (target, ...args) => (await exec('git', args, {cwd:path.join(root,target)})).stdout.trim();
    const copy = (from, to) => fs.cp(path.join(root,from),path.join(root,to),{recursive:true});
    const read = name => fs.readFile(path.join(root,name),'utf8');
    const json = async name => JSON.parse(await read(name));
    await put(root, 'package.json', '{"type":"module","version":"1.19.1"}');
    await put(root, 'server.js', `globalThis.DATA_ROOT = process.env.TEST_DATA_ROOT ?? ${JSON.stringify(dataRoot)};
try {
    await import('./src/server-main.js');
} catch (error) {
    console.error(error);
}
`);
    await put(root, 'src/plugin-loader.js', '            const pluginRepo = git(pluginPath);');
    await put(root, 'src/util.js', 'export function getConfigValue() { return process.env.TEST_ACCOUNTS === "true"; }');
    await put(root, 'src/server-main.js', `import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { once } from 'node:events';

const serverEvents = new EventEmitter();
if (process.env.TEST_FAIL === 'import') throw new Error('native module import failed');
const EVENT_NAMES = { SERVER_STARTED: 'server-started' };
const cliArgs = {};
function express() {
    const middleware = [];
    return {
        use: fn => middleware.push(fn),
        listen(...args) {
            return createServer((req,res) => {
                res.set = res.setHeader;
                res.sendStatus = status => { res.statusCode = status; res.end(); };
                const handlers = middleware.values();
                const next = () => {
                    const { value, done } = handlers.next();
                    if (done) return res.sendStatus(404);
                    value(req,res,next);
                };
                next();
            }).listen(...args);
        },
    };
}
const app = express();
app.use(async (_req,res) => res.end(await fs.readFile('public/script.js','utf8')));
let listener;
class ServerStartup {
    constructor(app) { this.app = app; }
    async start() {
        listener = this.app.listen(0,'127.0.0.1');
        await once(listener,'listening');
        return { port: listener.address().port };
    }
}
async function postSetupTasks({ port }) {
    const browserLaunchUrl = 'http://127.0.0.1:' + port + '/pair';
    await fs.writeFile('before-event.txt', String((await fetch(browserLaunchUrl)).status));
    if (process.env.TEST_FAIL === 'boot') throw new Error('candidate failed after listen');
    if (process.env.TEST_FAIL === 'exit') process.exit(89);
    serverEvents.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });
    try {
        const status = await fetch(browserLaunchUrl);
        await fs.writeFile('after-event.txt', await status.text());
    } finally {
        listener.close();
    }
}
Promise.resolve()
    .then(async () => {
        try {
            const { init } = await import('../plugins/tavern-sprint/server/index.js');
            await init({use(){},get(){},post(){}});
        } catch (error) { console.error('plugin init failure:', error.message); }
    })
    .then(() => new ServerStartup(app, cliArgs).start())
    .then(postSetupTasks);
`);
    await put(root, 'public/script.js', 'old adapter');
    if (deploymentReceipt!==null) await put(root, '.tavern-sprint-consent.json', deploymentReceipt);
    await put(root, 'custom-data/default-user/settings.json', sentinel);
    await put(root, `${pug}/package.json`, '{"name":"tavern-sprint","type":"module","version":"1.0.0"}');
    await put(root, `${pug}/manifest.json`, JSON.stringify({version:previous.version, homePage:origin}));
    await put(root, `${pug}/server/update-files.json`, '["public/script.js"]');
    await put(root, `${pug}/server/update-release.json`, '{"pairProtocol":1,"dataEpoch":1}');
    await put(root, `${pug}/server/index.js`, `export async function init() {
        if (process.env.TEST_FAIL === 'plugin') throw new Error('plugin inactive');
        globalThis[Symbol.for('TavernSprint.pairedBoot')]?.activate(import.meta.url);
    }`);
    await put(root, `${pug}/tools/uninstall.js`, `
        import fs from 'node:fs/promises';
        import { setTimeout as sleep } from 'node:timers/promises';
        await fs.writeFile('public/script.js','native');
        if (process.env.TEST_ORPHAN === 'uninstall') {
            process.kill(process.ppid,'SIGKILL');
            await fs.writeFile('orphan-started','');
            for (let i=0;i<1000;i++) {
                if (await fs.access('release-orphan').then(() => true, () => false)) break;
                await sleep(10);
            }
            await fs.writeFile('public/script.js','orphan finished');
        }
    `);
    await put(root, `${pug}/tools/prepare-startup.js`, `
        import fs from 'node:fs/promises';
        import { installUpdatePatches } from ${JSON.stringify(new URL('../server/update-patch.js',import.meta.url).href)};
        const { version } = JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8'));
        await fs.writeFile('public/script.js',version === ${JSON.stringify(candidate.version)} ? 'new adapter' : 'old adapter');
        await fs.writeFile('.tavern-sprint-consent.json','{"prepared":true}');
        const patch = await installUpdatePatches(process.cwd(),{pluginRoot:${JSON.stringify(path.join(root,pug))}});
        if (!patch.pairedSupported) throw new Error(patch.pairedReason || patch.reason);
        const recovery = '.tavern-sprint-updates/pair-recovery-' + process.env.TAVERN_SPRINT_PAIR_BOOT_ID;
        await fs.appendFile(recovery + '/next-bootstrap.mjs','\\n// Prepared candidate bootstrap\\n');
        await fs.appendFile(recovery + '/next-runner/server/update-transaction.js','\\n// Prepared candidate runner\\n');
    `);
    await git(pug, 'init', '-b', 'main');
    await git(pug, 'config', 'user.email', 'fixture@example.invalid');
    await git(pug, 'config', 'user.name', 'Update fixture');
    await git(pug, 'remote', 'add', 'origin', origin);
    await git(pug, 'add', '.');
    await git(pug, 'commit', '-qm', 'old installation');
    const previousCommit = await git(pug, 'rev-parse', 'HEAD');
    await copy(pug, ext);
    const patch = await installUpdatePatches(root,{pluginRoot:path.join(root,pug)});
    assert.equal(patch.pairedSupported, true, patch.pairedReason);
    await copy(pug, stage('server'));
    if (realPreparation) {
        const stagedServer=path.join(root,stage('server'));
        for (const dir of ['server','shared']) await fs.cp(path.resolve(dir),path.join(stagedServer,dir),{recursive:true});
        for (const file of ['tools/prepare-startup.js','tools/apply-update.js']) await fs.copyFile(path.resolve(file),path.join(stagedServer,file));
        await fs.symlink(path.resolve('node_modules'),path.join(root,'node_modules'),'junction');
    }
    await put(root, `${stage('server')}/package.json`, JSON.stringify({name:'tavern-sprint',type:'module',version:candidate.version}));
    await put(root, `${stage('server')}/manifest.json`, JSON.stringify({version:candidate.version,homePage:origin}));
    await git(stage('server'), 'add', '.');
    await git(stage('server'), 'commit', '-qm', 'paired preview');
    const commit = await git(stage('server'), 'rev-parse', 'HEAD');
    await copy(stage('server'), stage('frontend'));
    const active = { channel: 'stable', release: {...previous, commit:previousCommit}, frontend:{...frontend,global}, state:'idle' };
    const release = {...candidate,commit};
    await put(root, `${updateDir}/pair-state.json`, JSON.stringify(active));
    const queue = (release, previousCommit) => put(root, `${updateDir}/pending-pair.json`, JSON.stringify({
        version:1,dataRoot,accountsEnabled:global,release,
        server:{pluginPath:pug,stage:'stage-server',previousCommit},
        frontend:{...frontend,global,stage:'stage-frontend',previousCommit},
    }));
    await queue(release,previousCommit);
    const returnToStable = async () => {
        await copy(pug,stage('server'));
        await git(stage('server'),'checkout','-B','main',previousCommit);
        await copy(stage('server'),stage('frontend'));
        await queue(active.release,commit);
    };
    await put(root, 'fixture-network.mjs', `import cp from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
const oldFetch = globalThis.fetch;
const releases = ${JSON.stringify([active.release, release])};
globalThis.fetch = async (url, options) => {
    const release = releases.find(record => String(url) === 'https://api.github.com/repos/SanQianQVQ/tavern-sprint/releases/' + record.id);
    if (!release) return oldFetch(url, options);
    if (process.env.TEST_FAIL === 'offline') throw new TypeError('fixture network offline');
    return new Response(JSON.stringify({id:release.id,tag_name:release.tag,draft:false,prerelease:release.channel==='preview',published_at:'2026-12-07T00:00:00Z'}));
};
const oldExec = cp.execFile;
cp.execFile = function (program,args,...rest) {
    if (program === 'git' && args[0] === 'ls-remote' && !args.includes('--get-url')) {
        const release = releases.find(record => args.includes('refs/tags/' + record.tag));
        const output = release ? release.commit + '\\trefs/tags/' + release.tag : '';
        return oldExec.call(this, process.execPath, ['-e', 'console.log(' + JSON.stringify(output) + ')'], ...rest);
    }
    return oldExec.call(this, program, args, ...rest);
};
cp.execFile[promisify.custom] = (program,args,options) => new Promise((resolve,reject) =>
    cp.execFile(program,args,options,(error,stdout,stderr) => error ? reject(Object.assign(error,{stdout,stderr})) : resolve({stdout,stderr})));
syncBuiltinESMExports();

const oldRename = fs.rename;
fs.rename = async (from,to) => {
    const step = from.endsWith(${JSON.stringify(pug)}) && to.endsWith('/previous') ? 'server-backup'
        : from.endsWith(${JSON.stringify(ext)}) && to.endsWith('/previous') ? 'frontend-backup'
        : from.endsWith('/candidate') && to.endsWith(${JSON.stringify(pug)}) ? 'server-install'
        : from.endsWith('/candidate') && to.endsWith(${JSON.stringify(ext)}) ? 'frontend-install' : '';
    if (process.env.TEST_FAIL === 'restore' && from.endsWith('/previous') && to.endsWith(${JSON.stringify(ext)})) {
        throw new Error('fixture could not restore frontend');
    }
    const result = await oldRename(from,to);
    if (step && step === process.env.TEST_INTERRUPT) process.kill(process.pid,'SIGKILL');
    return result;
};
`);
    const start = (env={}) => exec(process.execPath, ['--import=./fixture-network.mjs','server.js'], {
        cwd:root,timeout:8000,env:{...process.env,TEST_ACCOUNTS:String(global),...env},
    });
    const installed = async () => [(await json(`${pug}/package.json`)).version,(await json(`${ext}/manifest.json`)).version];
    const observed = name => read(name);
    const state = () => json(`${updateDir}/pair-state.json`);
    const journal = () => json(`${updateDir}/pair-transaction.json`);
    const checkData = async () => assert.equal(await read('custom-data/default-user/settings.json'), sentinel);
    return {root,ext,start,installed,observed,state,journal,active,release,checkData,returnToStable};
}

for (const global of [false,true]) {
    test(`native server admits the ${global?'global':'default-user'} pair only after plugin activation and listening`,async t=>{
        const f = await fixture(t,{global});
        await f.start();
        assert.deepEqual(await f.installed(),[candidate.version,candidate.version]);
        assert.equal(await f.observed('before-event.txt'),'503');
        assert.equal(await f.observed('after-event.txt'),'new adapter');
        assert.deepEqual(await f.state(),{channel:'preview',release:f.release,frontend:{...frontend,global},state:'idle',message:'前后端更新已完成'});
        assert.match(await f.observed('.tavern-sprint-updates/bootstrap.mjs'),/Prepared candidate bootstrap/);
        assert.match(await f.observed('.tavern-sprint-updates/runner/server/update-transaction.js'),/Prepared candidate runner/);
        await assert.rejects(f.journal(),{code:'ENOENT'});
        await f.checkData();
    });
}

for (const consentCase of [
    { name:'no deployment receipt', record:null, installs:true },
    { name:'superseded deployment receipt', record:{version:'2025-01-01',accepted:true,acceptedAt:'2025-01-01T00:00:00Z',prepared:true}, installs:true },
    ...['true',1,null].map(prepared=>({name:`invalid prepared value ${JSON.stringify(prepared)}`,record:{version:TERMS_VERSION,accepted:true,acceptedAt:'2026-12-07T00:00:00Z',prepared},installs:false})),
]) {
    test(`candidate preparation validates consent before modifying the host (${consentCase.name})`,async t=>{
        const record=consentCase.record===null?null:JSON.stringify(consentCase.record);
        const f=await fixture(t,{realPreparation:true,deploymentReceipt:record});
        const bootstrap=await f.observed('.tavern-sprint-updates/bootstrap.mjs');
        const {stderr}=await f.start();
        const version=consentCase.installs?candidate.version:previous.version;
        assert.deepEqual(await f.installed(),[version,version],stderr);
        assert.equal((await f.state()).state,consentCase.installs?'idle':'failed');
        if (record===null) await assert.rejects(f.observed('.tavern-sprint-consent.json'),{code:'ENOENT'});
        else assert.equal(await f.observed('.tavern-sprint-consent.json'),record);
        if (consentCase.installs) {
            assert.equal(await f.observed('before-event.txt'),'503');
            assert.deepEqual((await f.state()).release,f.release);
        } else {
            assert.match(stderr,/DEPLOYMENT_CONSENT_RECORD_INVALID/);
            assert.equal(await f.observed('after-event.txt'),'old adapter');
            assert.equal(await f.observed('.tavern-sprint-updates/bootstrap.mjs'),bootstrap);
            await assert.rejects(f.observed('.tavern-sprint-startup-patch.json'),{code:'ENOENT'});
        }
        await assert.rejects(f.journal(),{code:'ENOENT'});
        await f.checkData();
    });
}

test('an explicit return to a lower numbered stable release boots both matching installations',async t=>{
    const f = await fixture(t);
    await f.start();
    assert.deepEqual(await f.installed(),[candidate.version,candidate.version]);
    await f.returnToStable();
    await f.start();
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal(await f.observed('before-event.txt'),'503');
    assert.equal(await f.observed('after-event.txt'),'old adapter');
    assert.deepEqual(await f.state(),{...f.active,message:'前后端更新已完成'});
    await f.checkData();
});

test('offline publication verification keeps the old pair running and preserves active channel',async t=>{
    const f = await fixture(t);
    const {stderr} = await f.start({ TEST_FAIL:'offline' });
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal(await f.observed('after-event.txt'),'old adapter');
    assert.equal((await f.state()).state,'failed');
    assert.deepEqual((await f.state()).release,f.active.release);
    assert.match(stderr,/fixture network offline/);
    assert.equal((await f.state()).message,'配对更新未应用，原版本继续运行。请查看服务器日志后重试。');
    await f.checkData();
});

for (const step of ['server-backup','frontend-backup','server-install','frontend-install']) {
    test(`restart recovers both installations after interruption at ${step}`,async t=>{
        const f = await fixture(t);
        await assert.rejects(f.start({TEST_INTERRUPT:step}),{signal:'SIGKILL'});
        await f.journal();
        await f.start();
        assert.deepEqual(await f.installed(),[previous.version,previous.version]);
        assert.equal(await f.observed('after-event.txt'),'old adapter');
        assert.equal(await f.observed('.tavern-sprint-consent.json'),consent);
        assert.deepEqual((await f.state()).release,f.active.release);
        await assert.rejects(f.journal(),{code:'ENOENT'});
        await f.checkData();
    });
}

for (const fail of ['import','plugin','boot']) {
    test(`an unready candidate at ${fail} rolls back before serving application bytes`,async t=>{
        const f = await fixture(t);
        await assert.rejects(f.start({TEST_FAIL:fail}),{code:1});
        if(fail==='boot')assert.equal(await f.observed('before-event.txt'),'503');
        await assert.rejects(f.observed('after-event.txt'),{code:'ENOENT'});
        assert.deepEqual(await f.installed(),[previous.version,previous.version]);
        assert.equal(await f.observed('public/script.js'),'old adapter');
        assert.equal(await f.observed('.tavern-sprint-consent.json'),consent);
        assert.deepEqual((await f.state()).release,f.active.release);
        assert.equal((await f.state()).message,'配对更新未完成，已恢复原版本。请查看服务器日志后重试。');
        await f.checkData();
    });
}

test('restart keeps the healthy runner and restores both trees after exit before the listening acknowledgement',async t=>{
    const f = await fixture(t);
    const bootstrap = await f.observed('.tavern-sprint-updates/bootstrap.mjs');
    const runner = await f.observed('.tavern-sprint-updates/runner/server/update-transaction.js');
    await assert.rejects(f.start({TEST_FAIL:'exit'}),{code:89});
    assert.equal(await f.observed('before-event.txt'),'503');
    assert.deepEqual(await f.installed(),[candidate.version,candidate.version]);
    assert.deepEqual(await f.state(),f.active);
    assert.equal(await f.observed('.tavern-sprint-updates/bootstrap.mjs'),bootstrap);
    assert.equal(await f.observed('.tavern-sprint-updates/runner/server/update-transaction.js'),runner);
    await f.start({TEST_FAIL:'offline'});
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal(await f.observed('after-event.txt'),'old adapter');
    assert.equal(await f.observed('.tavern-sprint-consent.json'),consent);
    await f.checkData();
});

test('failed restore aborts startup and retains the recovery journal for the next start',async t=>{
    const f = await fixture(t);
    await assert.rejects(f.start({TEST_INTERRUPT:'frontend-install'}),{signal:'SIGKILL'});
    await assert.rejects(f.start({TEST_FAIL:'restore'}),{code:1});
    await f.journal();
    await assert.rejects(f.observed('after-event.txt'),{code:'ENOENT'});
    await f.start();
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal(await f.observed('after-event.txt'),'old adapter');
    await f.checkData();
});

test('startup waits for a live orphaned uninstall writer before recovering its journal',async t=>{
    const f = await fixture(t);
    t.after(() => fs.writeFile(path.join(f.root,'release-orphan'),'').catch(() => {}));
    await assert.rejects(f.start({TEST_ORPHAN:'uninstall'}),{signal:'SIGKILL'});
    const before = await f.journal();
    await assert.rejects(f.start(),{code:1,stderr:/配对更新工具仍在运行/});
    assert.equal(await f.observed('public/script.js'),'native');
    assert.deepEqual(await f.journal(),before);
    await put(f.root,'release-orphan','');
    let lastError;
    for (let i=0;i<50;i++) {
        try { await f.start(); lastError = null; break; }
        catch (error) {
            if (!/配对更新工具仍在运行/.test(error.stderr)) throw error;
            lastError = error;
            await sleep(10);
        }
    }
    if (lastError) throw lastError;
    assert.equal(await f.observed('after-event.txt'),'old adapter');
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    await assert.rejects(exec(process.execPath, [
        '.tavern-sprint-updates/runner/server/update-pair-tool.js', f.root, before.id, 'uninstall',
    ], { cwd:f.root }), { code:1,stderr:/配对更新事务已结束/ });
    assert.equal(await f.observed('public/script.js'),'old adapter');
    await f.checkData();
});

test('startup does not follow a local extension link outside the effective data root',async t=>{
    const f = await fixture(t);
    const target = path.join(f.root,f.ext);
    const outside = path.join(f.root,'other-user-extension');
    await fs.rename(target,outside);
    await fs.symlink(outside,target,'dir');
    await f.start();
    assert.equal((await fs.lstat(target)).isSymbolicLink(),true);
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal((await f.state()).state,'failed');
    await f.checkData();
});

test('a changed data root cannot apply a staged update to an otherwise identical user tree',async t=>{
    const f = await fixture(t);
    const different = path.join(f.root,'different-data');
    const duplicate = path.join(different,'default-user/extensions/tavern-sprint');
    await fs.cp(path.join(f.root,f.ext),duplicate,{recursive:true});
    await f.start({TEST_DATA_ROOT:different});
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal(JSON.parse(await fs.readFile(path.join(duplicate,'manifest.json'),'utf8')).version,previous.version);
    assert.equal((await f.state()).state,'failed');
    await f.checkData();
});

test('a second user installation shadows a global pair and prevents startup application',async t=>{
    const f = await fixture(t,{global:true});
    await put(f.root,'custom-data/another-user/extensions/other-name/manifest.json',JSON.stringify({homePage:origin}));
    await f.start();
    assert.deepEqual(await f.installed(),[previous.version,previous.version]);
    assert.equal((await f.state()).state,'failed');
    await f.checkData();
});
