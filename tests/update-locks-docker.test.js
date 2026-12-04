import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { installUpdatePatches } from '../server/update-patch.js';

const exec = promisify(execFile);
const image = process.env.TAVERN_SPRINT_DOCKER_TEST_IMAGE;

test('Docker restart reuses PID 1; a paused live container excludes a second namespace and an updater', {skip:!image, timeout:120000}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-docker-lock-'));
    const name = `tavern-lock-${randomUUID()}`;
    t.after(async () => {
        await exec('docker', ['unpause', name]).catch(() => {});
        await exec('docker', ['rm', '-f', name]).catch(() => {});
        await fs.rm(root, {recursive:true, force:true});
    });
    const pluginRoot = path.join(root, 'plugins/tavern-sprint');
    await fs.mkdir(pluginRoot, {recursive:true});
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'server.js'), "    await import('./src/server-main.js');");
    await fs.writeFile(path.join(root, 'src/plugin-loader.js'), '            const pluginRepo = git(pluginPath);');
    assert.equal((await installUpdatePatches(root, {pluginRoot})).supported, true);
    await fs.writeFile(path.join(root, 'host.mjs'), `
await (await import('./.tavern-sprint-updates/bootstrap.mjs')).beforeServerStart('plugins/tavern-sprint');
console.log('READY:' + process.pid);
setInterval(() => {}, 1000);
`);
    await fs.writeFile(path.join(root, '.tavern-sprint-updates/runtime.json'), '{"version":2,"pid":1,"token":"previous-container"}');
    const identity = process.platform === 'linux' ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
    const mounted = [...identity, '--network', 'none', '--mount', `type=bind,src=${root},dst=/app`, '-w', '/app'];
    async function ready(args) {
        const child = spawn('docker', args, {stdio:['ignore','pipe','pipe']});
        let output = '';
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Container did not become ready: ${output}`)), 30000);
            const done = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
            child.once('error', done);
            child.once('exit', code => done(new Error(`Container ${args.join(" ")} exited (${code}): ${output}`)));
            child.stderr.on('data', chunk => { output += chunk; });
            child.stdout.on('data', chunk => { output += chunk; if (output.includes('READY:1')) done(); });
        });
        return child;
    }
    await fs.writeFile(path.join(root, 'legacy.mjs'), `
import fs from 'node:fs';
fs.writeFileSync('.tavern-sprint-updates/runtime.json', JSON.stringify({pid:process.pid}));
console.log('READY:' + process.pid);
setInterval(() => {}, 1000);
`);
    await ready(['run', '--name', name, ...mounted, image, 'node', 'legacy.mjs']);
    await assert.rejects(exec('docker', ['run', '--rm', ...mounted, image, 'node', 'host.mjs']), /一次性.*迁移/);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, '.tavern-sprint-updates/runtime.json'))), {pid:1});
    await exec('docker', ['rm', '-f', name]);
    // Explicit migration only after stopping the legacy owner.
    await exec('docker', ['run', '--rm', ...mounted, image, 'node', '-e', "require('fs').renameSync('.tavern-sprint-updates/runtime.json', 'legacy-runtime.backup.json')"]);
    const first = await ready(['run', '--name', name, ...mounted, image, 'node', 'host.mjs']);
    assert.equal(JSON.parse(await fs.readFile(path.join(root, '.tavern-sprint-updates/runtime.json'))).pid, 1);
    // No heartbeat expiry may steal a lock from a paused process, even in a
    // different PID and network namespace with the exact same PID number.
    await exec('docker', ['pause', name]);
    try {
        await assert.rejects(exec('docker', ['run', '--rm', ...mounted, image, 'node', 'host.mjs']), /UPDATE_LOCK_BUSY/);
        await assert.rejects(exec('docker', ['run', '--rm', ...mounted, image, 'node', '.tavern-sprint-updates/runner/apply-update.js', '/app']), /UPDATE_LOCK_BUSY/);
    } finally { await exec('docker', ['unpause', name]); }
    await exec('docker', ['kill', '--signal', 'KILL', name]);
    await fs.access(path.join(root, '.tavern-sprint-updates/runtime.json'));
    const second = await ready(['start', '-a', name]);
    assert.equal(JSON.parse(await fs.readFile(path.join(root, '.tavern-sprint-updates/runtime.json'))).pid, 1);
    await exec('docker', ['kill', '--signal', 'KILL', name]);
    const third = await ready(['start', '-a', name]);
    assert.equal(JSON.parse(await fs.readFile(path.join(root, '.tavern-sprint-updates/runtime.json'))).pid, 1);
    // Keep handles owned by the test; container cleanup terminates their streams.
    assert.ok(first.pid && second.pid && third.pid);
});
