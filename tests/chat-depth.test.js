import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { FEATURES, defaultProviders } from '../shared/features.js';
import { normalizeProviders, providerOptions } from '../frontend/config.js';

const api = await import('../server/chat-depth-patch.js').catch(() => ({}));
const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/startup-pipeline-native.json.gz', import.meta.url))))['public/script.js'];
const original = native.slice(native.indexOf('        const usableMessages = chat.map('), native.indexOf('\n\n', native.indexOf('        const usableMessages = chat.map(')));
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-depth-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'public'));
    await fs.writeFile(path.join(root, 'public/script.js'), native);
    return root;
}
function depth(source) {
    const start = source.indexOf('        const regexPlacement = getRegexPlacement();');
    const end = source.indexOf('\n\n        mes = MessageFormatter.runStage', start);
    return new Function('chat', 'messageId', 'globalThis', source.slice(start, end).replace('        const regexPlacement = getRegexPlacement();', '') + '\nreturn depth;');
}
async function patched(t) {
    assert.equal(typeof api.installChatDepthPatch, 'function');
    const root = await fixture(t);
    assert.equal((await api.installChatDepthPatch(root)).supported, true);
    return { root, source: await fs.readFile(path.join(root, 'public/script.js'), 'utf8') };
}
const flag = { __tavernSprintChatDepth: true };

test('chat depth is a separately gated experimental feature with native defaults', () => {
    assert.equal(FEATURES.chatDepth?.experimental, true);
    assert.equal(defaultProviders().chatDepth, 'native');
    assert.equal(normalizeProviders({ chatDepth: 'tavern' }, { chatDepth: { supported: false } }).chatDepth, 'native');
    assert.equal(providerOptions('chatDepth', { supported: false }, {}).find(option => option.value === 'tavern').disabled, true);
});

test('real native depth adapter installs idempotently and restores exact original source', async t => {
    const { root, source } = await patched(t);
    assert.equal((await api.chatDepthPatchStatus(root)).supported, true);
    assert.ok(source.includes(original.replace(/^        /gm, '            ').replace('const depth =', 'depth =')));
    assert.equal((await api.installChatDepthPatch(root)).supported, true);
    assert.equal(await fs.readFile(path.join(root, 'public/script.js'), 'utf8'), source);
    await api.removeChatDepthPatch(root);
    assert.equal(await fs.readFile(path.join(root, 'public/script.js'), 'utf8'), native);
    assert.equal((await api.chatDepthPatchStatus(root)).supported, false);
});

test('numeric, coerced, system, sparse and repeated-object depths match the real native calculation', async t => {
    const { source } = await patched(t), baseline = depth(native), candidate = depth(source);
    const repeated = { is_system: false };
    const chats = [[], [{ is_system: true }], [repeated, { is_system: true }, repeated, {}], Array(4)];
    const sparse = Array(6); sparse[1] = repeated; sparse[4] = { is_system: true }; sparse[5] = repeated; chats.push(sparse);
    const ids = [-Infinity, -2, -1, -0, 0, 1, 2, 3, 4, 5, 6, 0.5, NaN, Infinity, undefined, null, false, true, '', '0', '01', '-1', '2.5'];
    for (const chat of chats) for (const messageId of ids) {
        const expected = baseline(chat, messageId, {});
        assert.equal(candidate(chat, messageId, flag), expected, `id=${String(messageId)}, length=${chat.length}`);
        assert.equal(candidate(chat, messageId, {}), expected);
    }
    for (const enabled of [true, false]) {
        let nativeConversions = 0, optimizedConversions = 0;
        const baselineId = { valueOf() { nativeConversions++; return nativeConversions > 2 ? 2 : 99; } };
        const candidateId = { valueOf() { optimizedConversions++; return optimizedConversions > 2 ? 2 : 99; } };
        const chat = [{}, {}, {}];
        assert.equal(candidate(chat, candidateId, enabled ? flag : {}), baseline(chat, baselineId, {}));
        assert.equal(optimizedConversions, nativeConversions);
        assert.throws(() => baseline([], Symbol('id'), {}), TypeError);
        assert.throws(() => candidate([], Symbol('id'), enabled ? flag : {}), TypeError);
        assert.throws(() => candidate([{}], Symbol('id'), enabled ? flag : {}), TypeError);
    }
});

test('each call sees live chat mutation and the tail path does not read historical prefixes', async t => {
    const { source } = await patched(t), baseline = depth(native), candidate = depth(source);
    const chat = [{}, {}, {}];
    for (const mutate of [() => {}, () => { chat[2].is_system = true; }, () => chat.push({}), () => chat.splice(1, 1), () => { chat[0].is_system = true; }]) {
        mutate();
        assert.equal(candidate(chat, 0, flag), baseline(chat, 0, {}));
    }
    for (const length of [100, 2000]) {
        let reads = 0;
        const messages = new Proxy(Array.from({ length }, () => ({})), { get(target, key, receiver) { if (/^\d+$/.test(String(key))) reads++; return Reflect.get(target, key, receiver); } });
        for (let id = length - 100; id < length; id++) candidate(messages, id, flag);
        assert.equal(reads, 5050);
        reads = 0;
        for (let id = length - 100; id < length; id++) baseline(messages, id, {});
        assert.equal(reads, length * 100);
    }
});

test('source drift and edited installed patches remain untouched', async t => {
    const { root, source } = await patched(t), file = path.join(root, 'public/script.js');
    const changed = source.replace('__tavernSprintChatDepth', '__otherChatDepth');
    await fs.writeFile(file, changed);
    await assert.rejects(api.removeChatDepthPatch(root), /modified/);
    assert.equal((await api.installChatDepthPatch(root)).supported, false);
    assert.equal(await fs.readFile(file, 'utf8'), changed);
    const incompatible = native.replace(original, original.replace('findIndex', 'findLastIndex'));
    await fs.writeFile(file, incompatible);
    assert.equal((await api.installChatDepthPatch(root)).supported, false);
    assert.equal(await fs.readFile(file, 'utf8'), incompatible);
});

function formatter(source) {
    const start = source.indexOf('export function messageFormatting(');
    const section = source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', '');
    const calls = [], chat = [{ mes: 'first' }, {}, {}, {}];
    const env = {
        chat, globalThis: flag, mesForShowdownParse: '', COMMENT_NAME_DEFAULT: 'comment', systemUserName: 'system',
        power_user: { reasoning: {}, allow_name2_display: true },
        regex_placement: { REASONING: 1, USER_INPUT: 2, SLASH_COMMAND: 3, AI_OUTPUT: 4 },
        substituteParams: value => value,
        MessageFormatter: {
            stage: { BEFORE_REGEX: 'beforeRegex', AFTER_REGEX: 'afterRegex', AFTER_MARKDOWN: 'afterMarkdown' },
            runStage(stage, text, metadata) {
                calls.push([stage, text, metadata]);
                if (stage === 'beforeRegex') chat[2].is_system = true;
                return `${text}[${stage}]`;
            },
        },
        getRegexedString(text, placement, options) { calls.push(['regex', text, placement, options]); return text; },
        converter: { makeHtml(text) { calls.push(['markdown', text]); return `<p>${text}</p>`; } },
        encodeStyleTags(text) { calls.push(['encode', text]); return text; },
        DOMPurify: { sanitize(text, options) { calls.push(['sanitize', text, options]); return text; } },
        decodeStyleTags(text, options) { calls.push(['decode', text, options]); return text; },
    };
    const run = new Function('env', `with (env) { ${section}; return messageFormatting; }`)(env);
    return { run, calls, env };
}

test('real formatter preserves hook order, per-call live depth, sanitizer options and public string results', async t => {
    const { source } = await patched(t);
    const nativeFormatter = formatter(native), optimizedFormatter = formatter(source);
    for (const item of [nativeFormatter, optimizedFormatter]) {
        assert.equal(typeof item.run('hello', 'character', false, false, 1, { MESSAGE_ALLOW_SYSTEM_UI: true }), 'string');
        item.run('reasoning', '', false, false, 1, {}, true);
        item.run('system', 'system', true, false, 3);
        item.run('', 'character', false, false, 1);
    }
    assert.deepEqual(optimizedFormatter.calls, nativeFormatter.calls);
    assert.deepEqual(optimizedFormatter.calls.filter(call => call[0] === 'regex').map(call => call[3].depth), [2, 1]);
    assert.deepEqual(optimizedFormatter.env.chat, nativeFormatter.env.chat);
    assert.equal(optimizedFormatter.env.mesForShowdownParse, nativeFormatter.env.mesForShowdownParse);
});
