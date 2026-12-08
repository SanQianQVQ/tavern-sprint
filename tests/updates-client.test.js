import test from 'node:test';
import assert from 'node:assert/strict';
const module = await import('../frontend/updates.js').catch(() => ({}));

test('update target uses the actual extension directory and exact registered scope', () => {
    assert.equal(typeof module.extensionUpdateTarget, 'function');
    assert.deepEqual(module.extensionUpdateTarget('https://example.test/scripts/extensions/third-party/renamed/frontend/index.js', { extensionTypes: { 'third-party/renamed': 'global' } }), { extensionName: 'renamed', global: true });
    assert.equal(module.extensionUpdateTarget('https://example.test/scripts/extensions/third-party/renamed/frontend/index.js', { extensionTypes: { 'third-party/other-renamed': 'local' } }), null);
});

test('checks are explicit, updates verify the official remote and native response', async () => {
    assert.equal(typeof module.createUpdateClient, 'function');
    const calls = [];
    const client = module.createUpdateClient({ target: { extensionName: 'renamed', global: false }, getHeaders: () => ({ 'X-CSRF-Token': 'test' }), fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return Response.json(url.endsWith('/check') ? { originVerified: true, remoteUrl: 'https://github.com/SanQianQVQ/tavern-sprint.git', currentBranchName: 'main', currentCommitHash: 'a'.repeat(40), isUpToDate: calls.some(call => call.url.endsWith('/update')) } : { shortCommitHash: 'aaaaaaa', originVerified: true, remoteUrl: 'https://github.com/SanQianQVQ/tavern-sprint.git', isUpToDate: false });
    } });
    assert.equal(calls.length, 0);
    const result = await client.updateFrontend();
    assert.equal(result.isUpToDate, true);
    assert.deepEqual(calls.map(call => call.url), ['/api/plugins/tavern-sprint/updates/frontend/check', '/api/plugins/tavern-sprint/updates/frontend/update', '/api/plugins/tavern-sprint/updates/frontend/check']);
    assert.equal(calls[1].options.headers['X-CSRF-Token'], 'test');
});

test('a foreign remote, unsupported install or HTTP error never claims an update', async () => {
    for (const result of [Response.json({ originVerified: true, remoteUrl: 'https://example.test/fake.git', currentBranchName: 'main', currentCommitHash: 'a', isUpToDate: false }), new Response('', { status: 403 })]) {
        const calls = [];
        const client = module.createUpdateClient({ target: { extensionName: 'renamed', global: false }, fetchImpl: async url => { calls.push(url); return result; } });
        await assert.rejects(client.updateFrontend());
        assert.equal(calls.length, 1);
    }
    const client = module.createUpdateClient({ target: null, fetchImpl: () => assert.fail('unsupported install must not request updates') });
    await assert.rejects(client.checkFrontend(), /安装目录/);
});

test('disabled checks suppress automatic work, manual actions remain available', async () => {
    const calls = [];
    const client = module.createUpdateClient({ target: { extensionName: 'renamed', global: false }, fetchImpl: async url => { calls.push(url); return Response.json({ originVerified: true, remoteUrl: 'https://github.com/sanqianqvq/tavern-sprint', currentBranchName: 'main', currentCommitHash: 'a', isUpToDate: true }); } });
    await client.automatic({ checkEnabled: false, autoUpdate: false });
    assert.equal(calls.length, 0);
    await client.checkFrontend();
    assert.equal(calls.length, 1);
});

test('turning off automatic updates while checking prevents a later install', async () => {
    let resolveCheck, enabled=true;
    const calls=[];
    const client=module.createUpdateClient({target:{extensionName:'tavern-sprint',global:false},fetchImpl:async url=>{
        calls.push(url);
        return new Promise(resolve=>{resolveCheck=resolve;});
    }});
    const job=client.automatic({checkEnabled:true,autoUpdate:true},()=>enabled);
    enabled=false;
    resolveCheck(Response.json({originVerified: true, remoteUrl:'https://github.com/sanqianqvq/tavern-sprint',currentBranchName:'main',currentCommitHash:'a',isUpToDate:false}));
    await job;
    assert.deepEqual(calls,['/api/plugins/tavern-sprint/updates/frontend/check']);
});

test('background readiness waits for full QR lifecycle and supports cancellation', async () => {
    let finish;
    const promise=new Promise(resolve=>{finish=resolve;});
    const globals={__tavernSprintQuickReplyLifecycle:{snapshot:()=>({ready:false,closed:false}),whenReady:()=>promise}};
    let completed=false;
    const waiting=module.waitForUpdateReadiness({globals}).then(value=>{completed=value;return value;});
    await Promise.resolve();assert.equal(completed,false);
    const controller=new AbortController();
    const cancelled=module.waitForUpdateReadiness({globals,signal:controller.signal});
    controller.abort();await assert.rejects(cancelled,{name:'AbortError'});
    finish(true);assert.equal(await waiting,true);
    assert.equal(await module.waitForUpdateReadiness({globals:{},registry:{findExtension:()=>({enabled:true})}}),false);
});

test('known missing Git skips automatic frontend checks and gives manual actions its availability reason',async()=>{
    const reason='未找到 Git，请管理员安装 Git 并重启酒馆';
    const client=module.createUpdateClient({target:{extensionName:'tavern-sprint',global:false},getFrontendCapabilities:()=>({canCheck:false,canUpdate:false,reason}),fetchImpl:()=>assert.fail('unavailable frontend must not issue an update request')});
    const result=await client.automatic({checkEnabled:true,autoUpdate:true});assert.equal(result.unavailable,true);assert.equal(result.reason,reason);
    await assert.rejects(client.checkFrontend(),error=>error.message===reason);
});

test('paired checks never prepare and preparation submits the exact reviewed release identity', async () => {
    const target = { extensionName: 'renamed', global: true };
    const release = { id: 42, tag: 'v0.1.31-beta.1', version: '0.1.31-beta.1', channel: 'preview', commit: 'a'.repeat(40) };
    const calls = [];
    const client = module.createUpdateClient({ target, getHeaders: () => ({ 'X-CSRF-Token': 'test' }), fetchImpl: async (url, options) => {
        calls.push([url.split('/updates')[1], JSON.parse(options.body), options.headers['X-CSRF-Token']]);
        if (url.endsWith('/pair/check')) return Response.json({ candidate: release, current: false });
        if (url.endsWith('/pair/prepare')) return Response.json({ error: 'Release withdrawn' }, { status: 409 });
        return Response.json({ paired: { state: 'idle' } });
    } });
    assert.deepEqual(await client.checkPair('preview'), { candidate: release, current: false });
    assert.equal(calls.length, 1);
    await assert.rejects(client.preparePair(release), { message: 'Release withdrawn', status: 409 });
    await client.cancelPair();
    assert.deepEqual(calls, [
        ['/pair/check', { ...target, channel: 'preview' }, 'test'],
        ['/pair/prepare', { ...target, channel: 'preview', releaseId: 42, commit: release.commit }, 'test'],
        ['/pair/cancel', {}, 'test'],
    ]);
});

test('release notes use a read-only request pinned to the selected tag and commit', async () => {
    const commit = 'a'.repeat(40), tag = 'v0.1.31-beta.1';
    const calls = [];
    const abort = new AbortController();
    const client = module.createUpdateClient({ getHeaders: () => ({ 'X-CSRF-Token': 'test' }), fetchImpl: async (url, options) => {
        calls.push([url, options]);
        return Response.json({ body: '## Changes' });
    } });
    assert.equal(calls.length, 0);
    assert.deepEqual(await client.releaseNotes({ role: 'staged', tag, commit, id: 42 }, abort.signal), { body: '## Changes' });
    assert.deepEqual(await client.releaseNotes({ role: 'running', tag, commit }), { body: '## Changes' });
    assert.deepEqual(calls.map(([url]) => url), [
        `/api/plugins/tavern-sprint/updates/release-notes?role=staged&tag=${tag}&commit=${commit}&releaseId=42`,
        `/api/plugins/tavern-sprint/updates/release-notes?role=running&tag=${tag}&commit=${commit}`,
    ]);
    assert.equal(calls[0][1].method, 'GET');
    assert.equal(calls[0][1].body, undefined);
    assert.equal(calls[0][1].signal, abort.signal);
    assert.equal(calls[0][1].headers['X-CSRF-Token'], 'test');
});

test('running ZIP identity posts the exact loaded frontend without a release, commit or channel', async () => {
    const target = { extensionName: 'TavernSprint', global: true };
    const signal = new AbortController().signal;
    const identity = { tag: 'v0.1.31', version: '0.1.31', commit: 'a'.repeat(40) };
    const client = module.createUpdateClient({ target, fetchImpl: async (url, options) => {
        assert.equal(url, '/api/plugins/tavern-sprint/updates/pair/running-zip-identity');
        assert.equal(options.method, 'POST');
        assert.equal(options.signal, signal);
        assert.deepEqual(JSON.parse(options.body), { ...target, frontendVersion: identity.version });
        return Response.json(identity);
    } });
    assert.deepEqual(await client.runningZipIdentity(identity.version, signal), identity);
});
