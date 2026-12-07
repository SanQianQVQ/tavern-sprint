import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPairUpdater } from '../server/update-pair-service.js';
import { runCommand, UPDATE_ORIGIN } from '../server/update-common.js';

const stable = '0.1.30';
const preview = '0.1.31-beta.1';
const descriptor = { extensionName: 'TavernSprint', global: false };
const admin = { profile: { admin: true } };
const user = { profile: { admin: false } };
const compatibility = { pairProtocol: 1, dataEpoch: 1 };
const git = async (cwd, ...args) => (await runCommand('git', args, { cwd })).stdout.trim();

async function fixture(t) {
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
    for (const [version, prerelease] of [[stable, false],[preview,true]]) {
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
        if (url.pathname.endsWith('/releases/2')) return Response.json(releases[1]);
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
    return { manager, server, front, commits, directory };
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
