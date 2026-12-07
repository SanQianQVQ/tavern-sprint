import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverUpdateReleases, verifyPublishedUpdateRelease } from '../server/update-releases.js';

const release = (id, tag, overrides = {}) => ({
    id, tag_name: tag, draft: false, prerelease: tag.includes('-'), published_at: '2026-12-07T06:00:00Z', ...overrides,
});

test('the default channel only uses published formal releases in numeric version order', async () => {
    const payload = [
        release(1, 'v0.1.9'),
        release(2, 'v0.1.99-beta.1'),
        release(3, 'v0.1.12', { draft: true }),
        release(4, 'v0.1.11', { published_at: null }),
        release(5, 'v0.1.10'),
        release(6, 'v0.1.50', { prerelease: true }),
        release(7, 'v0.1.51-beta.1', { prerelease: false }),
        release(8, '../tags/v0.1.99'),
    ];
    const actual = await discoverUpdateReleases(undefined, { fetchImpl: async () => Response.json(payload) });
    assert.deepEqual(actual, [
        { id: 5, tag: 'v0.1.10', version: '0.1.10', channel: 'stable' },
        { id: 1, tag: 'v0.1.9', version: '0.1.9', channel: 'stable' },
    ]);
});

test('the preview channel orders beta numbers correctly and never offers a draft or a formal release', async () => {
    const payload = [
        release(1, 'v0.1.31-beta.2'),
        release(2, 'v0.1.31-beta.10'),
        release(3, 'v0.1.31-rc.1'),
        release(4, 'v0.1.31'),
        release(5, 'v0.1.32-beta.1', { draft: true }),
        release(6, 'v0.1.32-beta.01'),
    ];
    const fetchImpl = async () => Response.json(payload);
    assert.deepEqual((await discoverUpdateReleases('preview', { fetchImpl })).map(item => item.tag),
        ['v0.1.31-rc.1', 'v0.1.31-beta.10', 'v0.1.31-beta.2']);
    await assert.rejects(discoverUpdateReleases('main', { fetchImpl }), { status: 400 });
});

test('release lookup failures remain distinct from a channel with no published candidates', async () => {
    const signal = new AbortController().signal;
    const fetchImpl = async (url, options) => {
        assert.equal(url, 'https://api.github.com/repos/SanQianQVQ/tavern-sprint/releases?per_page=100');
        assert.equal(options.redirect, 'error');
        assert.equal(options.signal, signal);
        return new Response(null, { status: 503 });
    };
    await assert.rejects(discoverUpdateReleases('stable', { fetchImpl, signal }), { code: 'UPDATE_RELEASES_UNAVAILABLE' });
    await assert.rejects(discoverUpdateReleases('stable', {
        fetchImpl: async () => Response.json({ releases: [] }),
    }), { code: 'UPDATE_RELEASES_INVALID' });
    assert.deepEqual(await discoverUpdateReleases('stable', {
        fetchImpl: async () => Response.json([release(1, 'v0.1.31-beta.1')]),
    }), []);
});

test('a staged update verifies its published ID and peels an annotated tag before installation', async () => {
    const tag = 'v0.1.31-beta.2', commit = 'b'.repeat(40);
    const target = { id: 4, tag, version: tag.slice(1), channel: 'preview', commit };
    let moved = false, withdrawn = false;
    const runner = async (_command, args) => {
        if (args.includes('--get-url')) return { stdout: 'https://github.com/SanQianQVQ/tavern-sprint.git\n' };
        const ref = `refs/tags/${tag}`;
        assert.deepEqual(args, ['ls-remote', 'https://github.com/SanQianQVQ/tavern-sprint.git', ref, `${ref}^{}`]);
        return { stdout: `${'a'.repeat(40)}\t${ref}\n${moved ? 'c'.repeat(40) : commit}\t${ref}^{}\n` };
    };
    const fetchImpl = async url => {
        assert.equal(url, 'https://api.github.com/repos/SanQianQVQ/tavern-sprint/releases/4');
        return withdrawn ? new Response(null, { status: 404 }) : Response.json(release(4, tag));
    };
    const verify = () => verifyPublishedUpdateRelease(target, '.', { runner, fetchImpl });
    await verify();
    moved = true;
    await assert.rejects(verify(), { code: 'UPDATE_RELEASE_CHANGED' });
    moved = false;
    withdrawn = true;
    await assert.rejects(verify(), { code: 'UPDATE_RELEASE_CHANGED' });
});
