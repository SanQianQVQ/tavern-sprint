import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const api = await import('../server/chat-render-patch.js').catch(() => ({}));
const runtime = await import('../frontend/chat-render-scheduler.js').catch(() => ({}));
const native = JSON.parse(gunzipSync(await fs.readFile(new URL('./fixtures/chat-render-native.json.gz', import.meta.url))));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const extract = (source, signature) => { const start = source.indexOf(signature); assert.ok(start >= 0, signature); return source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', ''); };

async function patched(t) {
    assert.equal(typeof api.installChatRenderPatch, 'function');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-render-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [file, source] of Object.entries(native)) { await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }); await fs.writeFile(path.join(root, file), source); }
    assert.equal((await api.installChatRenderPatch(root)).supported, true);
    return { root, source: await fs.readFile(path.join(root, 'public/script.js'), 'utf8') };
}

function scheduler(options = {}) {
    assert.equal(typeof runtime.createChatRenderScheduler, 'function');
    return runtime.createChatRenderScheduler({ globals: {}, document: null, ...options });
}

test('scheduler newest navigation owns readiness; stale continuations cannot commit', async () => {
    const states = [], control = scheduler({ onStateChange: state => states.push(state) });
    const a = control.begin(), gate = deferred(), pending = a.wait(gate.promise);
    const b = control.begin();
    gate.resolve('A');
    await assert.rejects(pending, error => a.isCancelled(error));
    a.finish();
    assert.equal(control.snapshot().loading, true);
    b.ready();
    assert.equal(control.snapshot().loading, false);
    assert.equal(control.blockMutation(), false);
    control.dispose();
});

test('exact source adapter installs and restores every real native consumer', async t => {
    const { root } = await patched(t);
    assert.equal((await api.chatRenderPatchStatus(root)).supported, true);
    assert.equal((await api.installChatRenderPatch(root)).supported, true);
    await api.removeChatRenderPatch(root);
    for (const [file, source] of Object.entries(native)) assert.equal(await fs.readFile(path.join(root, file), 'utf8'), source);
});

function chatEnvironment(source, control) {
    const requests = [], renders = [], events = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control },
        this_chid: 0, characters: [{ name: 'A', chat: 'chat-A', avatar: 'A.png' }, { name: 'B', chat: 'chat-B', avatar: 'B.png' }], chat: [], chat_metadata: {}, name2: '',
        unshallowCharacter: async () => {}, getRequestHeaders: () => ({}), ensureMessageMediaIsArray() {}, uuidv4: () => 'integrity',
        fetch: async (url, options) => { const request = { body: JSON.parse(options.body), gate: deferred() }; requests.push(request); return request.gate.promise; },
        saveChatConditional: async () => {}, loadItemizedPrompts: async () => {}, getCurrentChatId: () => env.characters[env.this_chid].chat,
        printMessages: async () => { renders.push({ character: env.characters[env.this_chid].name, messages: env.chat.map(x => x.mes) }); }, select_selected_character() {},
        event_types: { CHAT_CHANGED: 'changed', CHAT_LOADED: 'loaded', CHAT_CREATED: 'created', MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' },
        eventSource: { emit: async (...args) => { events.push(args); if (args[0] === 'changed') assert.equal(control.snapshot().loading, false); } },
        delay: () => new Promise(() => {}), debounce_timeout: { short: 1 }, console: { log() {} } };
    const api = new Function('env', `with(env){${extract(source, 'export async function getChat(')}\n${extract(source, 'async function tavernSprint_chat(')}\n${extract(source, 'async function getChatResult(')}\nreturn {getChat};}`)(env);
    return { env, api, requests, renders, events };
}
const response = who => ({ ok: true, json: async () => [{ chat_metadata: { integrity: who } }, { mes: who, is_user: true }] });

test('real getChat drops late responses and stale completion events without recovery rerender', async t => {
    const { source } = await patched(t), control = scheduler(), run = chatEnvironment(source, control);
    const a = run.api.getChat(); await tick(); run.env.this_chid = 1;
    const b = run.api.getChat(); await tick(); run.requests[1].gate.resolve(response('B')); await b;
    run.requests[0].gate.resolve(response('A')); await a;
    assert.deepEqual(run.renders, [{ character: 'B', messages: ['B'] }]);
    assert.equal(run.events.filter(x => x[0] === 'changed').length, 1);
    assert.equal(run.events.filter(x => x[0] === 'loaded').length, 1);
});

test('public redisplayChat retains synchronous rendering with no yield', async t => {
    const { source } = await patched(t);
    const body = extract(source, 'export async function redisplayChat(');
    assert.ok(body.includes('messages.map('));
    assert.ok(body.includes('chatElement.append(newMessageElements)'));
    assert.equal(/\bawait\b/.test(body), false);
});

function renderEnvironment(source, control) {
    const dom = [], formatted = [];
    const collection = { removeClass() { return this; }, filter() { return this; }, nextAll() { return this; }, addBack() { return this; }, remove() { dom.length = 0; return this; } };
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, chat: [{ mes: 'one' }, { mes: 'two' }, { mes: 'three' }],
        chatElement: { find: () => collection, append(nodes) { dom.push(...nodes); } },
        updateMessageElement(message, { messageId }) { formatted.push(message.mes); return [{ text: message.mes, messageId, classList: { add() {} } }]; },
        applyCharacterTagsToMessageDivs() {}, refreshSwipeButtons() {}, applyStylePins() {}, updateEditArrowClasses() {},
        lodash: { range: (start, end) => Array.from({ length: end - start }, (_, i) => start + i) }, performance, console: { info() {} } };
    const api = new Function('env', `with(env){${extract(source, 'export async function redisplayChat(')}\n${extract(source, 'async function tavernSprintRenderChat(')}\nreturn {redisplayChat,tavernSprintRenderChat};}`)(env);
    return { env, api, dom, formatted };
}
function yieldingScheduler() {
    const frames = [];
    const control = scheduler({ globals: { setTimeout: callback => frames.push(callback) } });
    const advance = async () => { assert.ok(frames.length, 'pending task boundary'); frames.shift()(); await tick(); };
    return { control, frames, advance };
}

test('real private renderer yields between atomic messages, commits once and releases the gate', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    const token = control.begin(), pending = run.api.tavernSprintRenderChat({}, token);
    assert.deepEqual(run.formatted, []);
    await advance(); assert.deepEqual(run.formatted, ['one']); assert.equal(run.dom.length, 0);
    await advance(); assert.deepEqual(run.formatted, ['one', 'two']); assert.equal(run.dom.length, 0);
    await advance(); await pending;
    assert.deepEqual(run.dom.map(x => x.text), ['one', 'two', 'three']);
    assert.equal(control.snapshot().loading, false);
});

test('new navigation cancels an actual partially prepared history without appending old nodes', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    const a = control.begin(), pending = run.api.tavernSprintRenderChat({}, a);
    const rejection = assert.rejects(pending, error => a.isCancelled(error));
    await advance();
    const b = control.begin(); await advance(); await rejection;
    assert.deepEqual(run.formatted, ['one']); assert.equal(run.dom.length, 0);
    a.finish(); assert.equal(control.snapshot().loading, true); b.ready();
});

test('public synchronous redraw replaces the current build revision without replaying prepared hooks', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    const token = control.begin(), pending = run.api.tavernSprintRenderChat({}, token);
    await advance();
    run.env.chat[0].mes = 'new setting';
    const publicResult = run.api.redisplayChat();
    assert.deepEqual(run.dom.map(x => x.text), ['new setting', 'two', 'three'], 'DOM exists before awaiting the public promise');
    await publicResult; await advance(); await pending;
    assert.deepEqual(run.formatted, ['one', 'new setting', 'two', 'three']);
    assert.deepEqual(run.dom.map(x => x.text), ['new setting', 'two', 'three']);
});

test('synchronous redraw failures reach the navigation recovery path, never commit old prepared nodes', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    const token = control.begin(), pending = run.api.tavernSprintRenderChat({}, token);
    const failure = new Error('formatter failed');
    const rejection = assert.rejects(pending, failure);
    await advance(); run.env.updateMessageElement = () => { throw failure; };
    await assert.rejects(run.api.redisplayChat(), failure); await advance(); await rejection;
    assert.equal(run.dom.length, 0); assert.equal(control.snapshot().loading, false);
});

test('actual clearChat cannot clear a newer chat after its prompt save finishes', async t => {
    const { source } = await patched(t), control = scheduler(), gate = deferred();
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, chat: [{ mes: 'A' }],
        cancelDebouncedChatSave() {}, cancelDebouncedMetadataSave() {}, closeMessageEditor() {}, extension_prompts: {}, is_delete_mode: false,
        chatElement: { children: () => ({ remove() {} }) }, $: () => ({ length: 0 }), saveItemizedPrompts: () => gate.promise,
        getCurrentChatId: () => 'A', itemizedPrompts: [], console: { debug() {} } };
    const clear = new Function('env', `with(env){${extract(source, 'export async function clearChat(')};return clearChat;}`)(env);
    const pending = clear({ clearData: true }); const b = control.begin(); env.chat.splice(0, 1, { mes: 'B' });
    gate.resolve(); await pending; assert.equal(env.chat[0].mes, 'B'); assert.equal(control.snapshot().loading, true); b.ready();
});

test('actual itemized prompt loader does not publish stale prompts or its loaded event', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/itemized-prompts.js'), 'utf8');
    const control = scheduler(), gate = deferred(), events = [];
    const env = { itemizedPrompts: ['initial'], promptStorage: { getItem: () => gate.promise }, event_types: { ITEMIZED_PROMPTS_LOADED: 'loaded' }, eventSource: { emit: async (...args) => events.push(args) }, console };
    const load = new Function('env', `with(env){${extract(source, 'export async function loadItemizedPrompts(')};return loadItemizedPrompts;}`)(env);
    const a = control.begin(), pending = load('A', a); control.begin(); env.itemizedPrompts = ['B']; gate.resolve(['A']); await pending;
    assert.deepEqual(env.itemizedPrompts, ['B']); assert.deepEqual(events, []);
});

test('native async mutation entry is blocked before side effects while synchronous extension API stays native', async t => {
    const { source } = await patched(t), states = [], control = scheduler({ onStateChange: state => states.push(state) });
    const generate = new Function('globalThis', `${extract(source, 'export async function Generate(')};return Generate;`)({ __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control });
    const token = control.begin(); await generate('normal'); assert.equal(states.at(-1).blocked, true);
    assert.equal(extract(source, 'export function addOneMessage('), extract(native['public/script.js'], 'export function addOneMessage('));
    assert.equal(extract(source, 'export function updateMessageBlock('), extract(native['public/script.js'], 'export function updateMessageBlock('));
    token.ready();
});

test('group greeting await cannot append or announce a superseded group', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8');
    const control = scheduler(), gate = deferred(), events = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control },
        groups: [{ id: 'A', chat_id: 'a', members: ['A.png'] }], characters: [{ name: 'A', avatar: 'A.png' }], chat: [],
        validateGroup: async () => {}, unshallowGroupMembers: async () => {}, loadGroupChat: async () => [], uuidv4: () => 'id',
        loadItemizedPrompts: async () => {}, getCurrentChatId: () => 'a', chatElement: { find: () => ({ remove() {} }) },
        getFirstCharacterMessage: () => gate.promise, addOneMessage: () => events.push('append'), saveGroupChat: async () => {},
        updateChatMetadata() {}, select_group_chats() {}, event_types: { MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered', CHAT_CHANGED: 'changed', GROUP_CHAT_CREATED: 'created' },
        eventSource: { emit: async type => events.push(type) }, console };
    const getGroupChat = new Function('env', `with(env){${extract(source, 'export async function getGroupChat(')}\n${extract(source, 'async function tavernSprint_group_chat(')};return getGroupChat;}`)(env);
    const pending = getGroupChat('A'); await tick(); const b = control.begin(); env.chat.push({ mes: 'B' });
    gate.resolve({ mes: 'A greeting' }); await pending;
    assert.deepEqual(env.chat, [{ mes: 'B' }]); assert.deepEqual(events, []);
    assert.equal(control.snapshot().loading, true); b.ready();
});

test('real group history releases readiness before its original CHAT_CHANGED event', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8');
    const control = scheduler(), events = [], env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control },
        groups: [{ id: 'A', chat_id: 'a', members: ['A.png'] }], chat: [], validateGroup: async () => {}, unshallowGroupMembers: async () => {},
        loadGroupChat: async () => [{ chat_metadata: { tainted: true, integrity: 'id' } }, { mes: 'A' }],
        loadItemizedPrompts: async () => {}, getCurrentChatId: () => 'a', chatElement: { find: () => ({ remove() {} }) },
        printMessages: async token => { assert.equal(token.current(), true); events.push('print'); }, ensureMessageMediaIsArray() {}, updateChatMetadata() {},
        event_types: { CHAT_CHANGED: 'changed' }, eventSource: { emit: async type => { assert.equal(control.snapshot().loading, false); events.push(type); } }, console };
    const getGroupChat = new Function('env', `with(env){${extract(source, 'export async function getGroupChat(')}\n${extract(source, 'async function tavernSprint_group_chat(')};return getGroupChat;}`)(env);
    await getGroupChat('A'); assert.deepEqual(events, ['print', 'changed']);
});

test('getChat keeps native recovery for a real formatter failure but never repeats recovery for cancellation', async t => {
    const { source } = await patched(t), control = scheduler(), run = chatEnvironment(source, control);
    let prints = 0; run.env.printMessages = async () => { prints++; if (prints === 1) throw new Error('formatter failure'); };
    const pending = run.api.getChat(); await tick(); run.requests[0].gate.resolve(response('A')); await pending;
    assert.equal(prints, 2); assert.equal(run.events.filter(x => x[0] === 'changed').length, 1); assert.equal(control.snapshot().loading, false);
});

test('synchronous settings redraw during actual getChat yields one current completion event', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = chatEnvironment(source, control), renderer = renderEnvironment(source, control);
    renderer.env.chat = run.env.chat;
    run.env.printMessages = token => renderer.api.tavernSprintRenderChat({}, token);
    const pending = run.api.getChat(); await tick(); run.requests[0].gate.resolve({ ok: true, json: async () => [{ chat_metadata: { integrity: 'id' } }, { mes: 'one' }, { mes: 'two' }] });
    await tick(); await advance();
    run.env.chat[0].mes = 'settings redraw'; await renderer.api.redisplayChat(); await advance(); await pending;
    assert.deepEqual(renderer.dom.map(x => x.text), ['settings redraw', 'two']);
    assert.equal(run.events.filter(x => x[0] === 'changed').length, 1); assert.equal(run.events.filter(x => x[0] === 'loaded').length, 1);
});

test('settings without native redraw remain live per message without replaying hooks', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    let setting = 'old'; const effects = [];
    run.env.updateMessageElement = message => { effects.push(setting + ':' + message.mes); return [{ text: setting + ':' + message.mes, classList: { add() {} } }]; };
    const token = control.begin(), pending = run.api.tavernSprintRenderChat({}, token);
    await advance(); setting = 'new'; await advance(); await advance(); await pending;
    assert.deepEqual(effects, ['old:one', 'new:two', 'new:three']);
});

test('account disposal invalidates pending work; temporary cancellation permits a fresh navigation', async () => {
    const control = scheduler(), a = control.begin(); control.cancel(); assert.equal(a.current(), false);
    const b = control.begin(); assert.equal(b.current(), true); control.dispose();
    assert.equal(b.current(), false); assert.equal(control.snapshot().disposed, true); assert.equal(control.begin(), null);
});

test('nested startup/background/catalog/preset capabilities survive complete installation and repeated old-adapter inspection', async t => {
    const { root, source } = await patched(t);
    const modules = await Promise.all(['character-background-patch', 'character-catalog-patch', 'character-worker-patch', 'startup-read-ahead-patch', 'character-behavior-patch', 'preset-catalog-patch'].map(name => import(`../server/${name}.js`)));
    for (const m of modules) for (const [name, fn] of Object.entries(m)) if (/PatchStatus$/.test(name)) assert.equal((await fn(root)).supported, true, name);
    assert.equal((await modules[0].installCharacterBackgroundPatch(root)).supported, true);
    assert.equal((await modules[1].installCharacterCatalogPatch(root)).supported, true);
    assert.equal((await modules[5].installPresetCatalogPatches(root)).supported, true);
    assert.equal(await fs.readFile(path.join(root, 'public/script.js'), 'utf8'), source, 'legacy inspection/install preserves outer render adapter');
    assert.equal(api.normalizeChatRenderPatch(source, 'public/script.js'), native['public/script.js']);
});

test('tampered navigation consumer is unsupported and never silently normalized or overwritten', async t => {
    const { root, source } = await patched(t);
    const modified = source.replace('const tavernSprintNavigation = tavernSprintNormalizedParent', 'const tavernSprintNavigation = unexpectedParent');
    await fs.writeFile(path.join(root, 'public/script.js'), modified);
    assert.equal((await api.chatRenderPatchStatus(root)).supported, false);
    assert.equal((await api.installChatRenderPatch(root)).supported, false);
    await assert.rejects(api.removeChatRenderPatch(root));
    assert.equal(await fs.readFile(path.join(root, 'public/script.js'), 'utf8'), modified);
});

test('feature disabled keeps public printMessages on the native no-yield route', async t => {
    const { source } = await patched(t), control = scheduler(), run = renderEnvironment(source, control);
    run.env.globalThis.__tavernSprintChatRenderBatch = false;
    run.env.power_user = {}; run.env.scrollChatToBottom = () => {}; run.env.scrollOnMediaLoad = () => {};
    run.env.delay = () => new Promise(() => {}); run.env.debounce_timeout = { short: 1 };
    const print = new Function('env', `with(env){${extract(source, 'export async function redisplayChat(')}\n${extract(source, 'export async function printMessages(')};return printMessages;}`)(run.env);
    const pending = print(); assert.equal(run.dom.length, 3); await pending; assert.equal(control.snapshot().loading, false);
});

test('a stale new-chat intent cannot clear the current chat after its initial saving wait', async t => {
    const { source } = await patched(t), control = scheduler(), gate = deferred(), effects = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, selected_group: null, this_chid: '0', menu_type: 'character_edit',
        waitUntilCondition: () => gate.promise, debounce_timeout: { extended: 1 }, clearChat: async () => effects.push('clear'), isChatSaving: false };
    const open = new Function('env', `with(env){${extract(source, 'export async function doNewChat(')};return doNewChat;}`)(env);
    const pending = open(); const b = control.begin(); gate.resolve(); await pending;
    assert.deepEqual(effects, []); assert.equal(control.snapshot().loading, true); b.ready();
});

test('closing a chat is a newer intent and emits only after its clear is complete', async t => {
    const { source } = await patched(t), control = scheduler(), gate = deferred(), events = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, is_send_press: false, isChatSaving: false,
        waitUntilCondition: async () => {}, debounce_timeout: { extended: 1 }, clearChat: () => gate.promise,
        resetSelectedGroup() {}, setCharacterId() {}, setCharacterName() {}, setActiveCharacter() {}, setActiveGroup() {}, this_edit_mes_id: 0, chat_metadata: {}, selected_button: '',
        $: () => ({ children: () => ({ text() {} }) }), select_rm_characters() {}, getCurrentChatId: () => undefined,
        event_types: { CHAT_CHANGED: 'changed' }, eventSource: { emit: async type => { assert.equal(control.snapshot().loading, false); events.push(type); } } };
    const close = new Function('env', `with(env){${extract(source, 'export async function closeCurrentChat(')};return closeCurrentChat;}`)(env);
    const old = control.begin(), pending = close(); await tick(); assert.equal(old.current(), false); assert.deepEqual(events, []);
    gate.resolve(); assert.equal(await pending, true); assert.deepEqual(events, ['changed']);
});

test('assistant JSONL import treats its DOM event as an event, and drops a stale file read', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/chats.js'), 'utf8'), control = scheduler(), gate = deferred(), effects = [];
    const start = source.indexOf('        const importFile = async ('), end = source.indexOf('\n};', start) + '\n};'.length;
    assert.ok(start >= 0 && end > start);
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, fileInput: { files: [{}] }, getFileText: () => gate.promise,
        clearChat: async () => effects.push('clear'), chat: [], console, toastr: { error: () => effects.push('error') } };
    const importFile = new Function('env', `with(env){${source.slice(start, end)};return importFile;}`)(env);
    const pending = importFile({ type: 'change' }); const b = control.begin(); gate.resolve('{"mes":"A"}'); await pending;
    assert.deepEqual(effects, []); assert.equal(control.snapshot().loading, true); b.ready();
});

test('selecting the same loading character reuses its intent and rejected selection is a no-op', async t => {
    const { source } = await patched(t), control = scheduler(), seen = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, characters: [{}], this_chid: '0', selected_group: null, isChatSaving: false, is_group_generating: false,
        tavernSprint_select: async (...args) => seen.push(args) };
    const select = new Function('env', `with(env){${extract(source, 'export async function selectCharacterById(')};return selectCharacterById;}`)(env);
    const token = control.begin(); await select(0); assert.equal(token.current(), true); assert.equal(control.snapshot().loading, true); assert.equal(seen[0][2], token);
    await select(99); assert.equal(token.current(), true); assert.equal(control.snapshot().loading, true);
    env.isChatSaving = true; await select(0); assert.equal(token.current(), true); token.ready();
});

test('group file import retains its original group without cancelling ongoing history or refreshing another entity', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8'), control = scheduler(), gate = deferred(), effects = [];
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, selected_group: 'A', groups: [{ id: 'A', chats: [] }, { id: 'B', chats: [] }],
        getRequestHeaders: () => ({}), fetch: () => gate.promise, editGroup: async id => effects.push(['edit', id]), displayPastChats: async () => effects.push(['popup']) };
    const importFile = new Function('env', `with(env){${extract(source, 'export async function importGroupChat(')};return importGroupChat;}`)(env);
    const token = control.begin(), pending = importFile({}); assert.equal(token.current(), true);
    env.selected_group = 'B'; gate.resolve({ ok: true, json: async () => ({ res: 'imported' }) }); await pending;
    assert.deepEqual(env.groups[0].chats, ['imported']); assert.deepEqual(env.groups[1].chats, []); assert.deepEqual(effects, [['edit', 'A']]);
    assert.equal(token.current(), true); token.ready();
});

test('only a settled same-target menu skips its redundant transition', async t => {
    const { source } = await patched(t);
    for (const enabled of [true, false]) for (const active of [true, false]) {
        const menus = [{ id: 'rm_ch_create_block', style: { display: 'block', opacity: '1' } }, { id: 'rm_characters_block', style: { display: 'none', opacity: '0' } }];
        let transitions = 0;
        const $ = node => ({ toggle() {}, css(key, value) { node.style[key] = String(value); return this; }, transition(options) { transitions++; options.complete(); return this; } });
        $.queue = () => active ? ['inprogress'] : [];
        const fn = new Function('$', 'document', 'globalThis', 'animation_duration', 'animation_easing', `${extract(source, 'export function selectRightMenuWithAnimation(')};return selectRightMenuWithAnimation;`)($, { querySelectorAll: () => menus }, { __tavernSprintChatRenderBatch: enabled }, 100, 'ease');
        fn('rm_ch_create_block'); assert.equal(transitions, enabled && !active ? 0 : 1);
    }
});

test('failed settings redraw is recovered by actual getChat once without committing its old candidate', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = chatEnvironment(source, control), renderer = renderEnvironment(source, control);
    renderer.env.chat = run.env.chat; run.env.printMessages = token => renderer.api.tavernSprintRenderChat({}, token);
    const pending = run.api.getChat(); await tick(); run.requests[0].gate.resolve({ ok: true, json: async () => [{ chat_metadata: { integrity: 'id' } }, { mes: 'one' }, { mes: 'two' }] });
    await tick(); await advance();
    const original = renderer.env.updateMessageElement, failure = new Error('sync redraw failed');
    renderer.env.updateMessageElement = () => { throw failure; }; await assert.rejects(renderer.api.redisplayChat(), failure); renderer.env.updateMessageElement = original;
    await advance(); await advance(); await advance(); await pending;
    assert.deepEqual(renderer.dom.map(x => x.text), ['one', 'two']); assert.equal(run.events.filter(x => x[0] === 'changed').length, 1);
});

test('navigation after a synchronous redraw cancels the old completion chain and leaves the new gate owned', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = chatEnvironment(source, control), renderer = renderEnvironment(source, control);
    renderer.env.chat = run.env.chat; run.env.printMessages = token => renderer.api.tavernSprintRenderChat({}, token);
    const a = run.api.getChat(); await tick(); run.requests[0].gate.resolve({ ok: true, json: async () => [{ chat_metadata: { integrity: 'id' } }, { mes: 'one' }, { mes: 'two' }] });
    await tick(); await advance(); await renderer.api.redisplayChat();
    run.env.this_chid = 1; const b = run.api.getChat(); await tick(); await advance(); await a;
    assert.equal(control.snapshot().loading, true); assert.equal(run.events.length, 0);
    run.requests[1].gate.resolve(response('B')); await tick(); await advance(); await b;
    assert.deepEqual(renderer.dom.map(x => x.text), ['B']); assert.equal(run.events.filter(x => x[0] === 'changed').length, 1);
});

test('native editor cleanup bypasses only its synchronous mutation guard, not later user actions', () => {
    const control = scheduler(), token = control.begin();
    control.withNativeCleanup(() => assert.equal(control.blockMutation(), false));
    assert.equal(control.blockMutation(), true); token.ready();
});


function navigationHarness(source, welcome, extra = {}){
 const frames=[],requests=[],dom=[],formatted=[],states=[];
 const control=runtime.createChatRenderScheduler({globals:{setTimeout:cb=>frames.push(cb)},document:null,onStateChange:s=>states.push(s)});
 const jq={removeClass(){return this;},filter(){return this;},nextAll(){return this;},addBack(){return this;},last(){return this;},remove(){dom.length=0;return this;},val(){return this;},length:0};
 const env={globalThis:{__tavernSprintChatRenderBatch:true,__tavernSprintChatRenderScheduler:control},this_chid:undefined,characters:[{name:'A',chat:'A-current',avatar:'A.png'}],chat:[],chat_metadata:{},name2:'',selected_group:null,is_group_generating:false,is_send_press:false,isChatSaving:false,selected_button:'',this_edit_mes_id:undefined,
 setCharacterId:id=>env.this_chid=id,setCharacterName:n=>env.name2=n,resetSelectedGroup(){env.selected_group=null;},cancelTtsPlay(){},unshallowCharacter:async()=>{},getRequestHeaders:()=>({}),ensureMessageMediaIsArray(){},uuidv4:()=> 'integrity',
 fetch:(url,options)=>{const gate=deferred();requests.push({url,body:JSON.parse(options.body),gate});return gate.promise;},
 deleteItemizedPromptForMessage(){},saveChatConditional:async()=>{},loadItemizedPrompts:async()=>{},getCurrentChatId:()=>env.characters[env.this_chid]?.chat,select_selected_character(){},
 event_types:{CHAT_CHANGED:'changed',CHAT_LOADED:'loaded',CHAT_CREATED:'created',MESSAGE_RECEIVED:'received',CHARACTER_MESSAGE_RENDERED:'rendered'},eventSource:{emit:async()=>{}},delay:()=>new Promise(()=>{}),debounce_timeout:{short:1},console:{log(){},info(){},debug(){}},
 chatElement:{find:()=>jq,append:n=>dom.push(...n),children:()=>jq},updateMessageElement:(m,{messageId})=>{formatted.push(m.mes);return [{text:m.mes,messageId,classList:{add(){}}}];},applyCharacterTagsToMessageDivs(){},refreshSwipeButtons(){},applyStylePins(){},updateEditArrowClasses(){},lodash:{range:(a,b)=>Array.from({length:b-a},(_,i)=>a+i)},performance,
 power_user:{chat_truncation:0},scrollChatToBottom(){},scrollOnMediaLoad(){},cancelDebouncedChatSave(){},cancelDebouncedMetadataSave(){},closeMessageEditor(){},extension_prompts:{},is_delete_mode:false,$:()=>jq,saveItemizedPrompts:async()=>{},itemizedPrompts:[],waitUntilCondition:async()=>{},createOrEditCharacter:async()=>{},CustomEvent:class{},setActiveCharacter(){},saveSettingsDebounced(){},toastr:{error:e=>{throw Error(e)}}};
 const sigs=['export async function getChat(','async function tavernSprint_chat(','async function getChatResult(','export async function redisplayChat(','async function tavernSprintRenderChat(','export async function printMessages(','export async function clearChat(','export async function deleteLastMessage(','export async function selectCharacterById(','async function tavernSprint_select(','export async function openCharacterChat(','async function tavernSprint_open_chat('];
 const names=['getChat','redisplayChat','printMessages','clearChat','selectCharacterById','openCharacterChat','openRecentCharacterChat','deleteLastMessage', ...(extra.names || [])];
 const api=new Function('env',`with(env){${sigs.map(sig=>extract(source,sig)).join('\n')}\n${extract(welcome,'async function openRecentCharacterChat(')}\n${(extra.sources || []).join('\n')};return {${names}};}`)(env);
 return {env,api,control,requests,dom,formatted,states,advance:async()=>{assert.ok(frames.length);frames.shift()();await tick();}};
}
const historyResponse = prefix => ({ ok: true, json: async () => [{ chat_metadata: { integrity: prefix } }, ...['one', 'two', 'three'].map(n => ({ mes: prefix + '-' + n, is_user: true }))] });

test('public redraw during pending history fetch never opens the message write gate', async t => {
    const { root, source } = await patched(t), welcome = await fs.readFile(path.join(root, 'public/scripts/welcome-screen.js'), 'utf8');
    const run = navigationHarness(source, welcome); run.env.this_chid = 0;
    const pending = run.api.getChat(); await tick();
    await run.api.redisplayChat();
    assert.equal(run.control.snapshot().loading, true, 'empty/old DOM redraw cannot finish an unreceived history');
    run.requests[0].gate.resolve(historyResponse('history')); await tick(); await run.advance();
    assert.equal(run.control.snapshot().loading, true); assert.equal(run.control.blockMutation(), true);
    await run.api.deleteLastMessage(); assert.equal(run.env.chat.length, 3);
    await run.advance(); await run.advance(); await pending;
    assert.equal(run.env.chat.length, 3); assert.equal(run.dom.length, 3); assert.equal(run.control.snapshot().loading, false);
});

test('actual recent-character composite navigation closes its gate again for the second history', async t => {
    const { root, source } = await patched(t), welcome = await fs.readFile(path.join(root, 'public/scripts/welcome-screen.js'), 'utf8');
    const run = navigationHarness(source, welcome), completions = [];
    run.env.eventSource.emit = async type => { if (type === 'changed') completions.push(run.control.snapshot().loading); };
    const pending = run.api.openRecentCharacterChat('A.png', 'A-older'); await tick();
    run.requests[0].gate.resolve(historyResponse('current')); await tick(); await run.advance(); await run.advance(); await run.advance(); await tick();
    assert.equal(run.requests.length, 2); assert.equal(run.requests[1].body.file_name, 'A-older');
    assert.deepEqual(completions, [false], 'the first completed native event remains usable');
    assert.equal(run.control.snapshot().loading, true, 'same intent must become busy for the second clear/fetch');
    assert.equal(run.control.snapshot().completed, 0); assert.equal(run.dom.length, 0); assert.equal(run.control.blockMutation(), true);
    run.requests[1].gate.resolve(historyResponse('older')); await tick(); await run.advance();
    assert.equal(run.control.snapshot().loading, true); await run.api.deleteLastMessage(); assert.equal(run.env.chat.length, 3);
    await run.advance(); await run.advance(); await pending;
    assert.equal(run.dom.length, 3); assert.deepEqual(completions, [false, false]); assert.equal(run.control.snapshot().loading, false);
});

test('actual recent-group composite navigation reacquires the same stage gate for its second history', async t => {
    const { root, source } = await patched(t), welcome = await fs.readFile(path.join(root, 'public/scripts/welcome-screen.js'), 'utf8');
    const group = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8');
    const run = navigationHarness(source, welcome, { names: ['openRecentGroupChat'], sources: [
        ...['export async function getGroupChat(', 'async function tavernSprint_group_chat(', 'export async function openGroupById(', 'async function tavernSprint_open_group(', 'export async function openGroupChat(', 'async function tavernSprint_group_switch(', 'async function loadGroupChat('].map(sig => extract(group, sig)),
        extract(welcome, 'async function openRecentGroupChat('),
    ] });
    Object.assign(run.env, { groups: [{ id: 'A', chat_id: 'A-current', chats: ['A-current', 'A-older'], members: [] }], groupChatQueueOrder: null,
        select_group_chats() {}, setEditedMessageId() {}, updateChatMetadata() {}, validateGroup: async () => {}, unshallowGroupMembers: async () => {}, editGroup: async () => {}, setActiveGroup() {} });
    run.env.getCurrentChatId = () => run.env.groups.find(g => g.id === run.env.selected_group)?.chat_id;
    const completions = []; run.env.eventSource.emit = async type => { if (type === 'changed') completions.push(run.control.snapshot().loading); };
    const pending = run.api.openRecentGroupChat('A', 'A-older'); await tick();
    run.requests[0].gate.resolve(historyResponse('current')); await tick(); await run.advance(); await run.advance(); await run.advance(); await tick();
    assert.equal(run.requests[1].body.id, 'A-older'); assert.equal(run.control.snapshot().stage, 'reading'); assert.equal(run.control.snapshot().loading, true); assert.equal(run.control.snapshot().completed, 0);
    assert.deepEqual(completions, [false]); run.requests[1].gate.resolve(historyResponse('older')); await tick(); await run.advance();
    await run.api.deleteLastMessage(); assert.equal(run.env.chat.length, 3); await run.advance(); await run.advance(); await pending;
    assert.deepEqual(completions, [false, false]); assert.equal(run.control.snapshot().loading, false); assert.equal(run.dom.length, 3);
    assert.deepEqual(run.control.snapshot().stages.map(stage => stage.id), ['character', 'reading', 'extras', 'building', 'writing']);
});

test('permanent-assistant select-then-new-chat reacquires the stage gate without a new navigation token', async t => {
    const { root, source } = await patched(t), welcome = await fs.readFile(path.join(root, 'public/scripts/welcome-screen.js'), 'utf8');
    const run = navigationHarness(source, welcome, { names: ['openPermanentAssistantChat'], sources: [extract(welcome, 'export async function openPermanentAssistantChat('), extract(source, 'export async function doNewChat(')] });
    Object.assign(run.env, { menu_type: 'character_edit', getPermanentAssistantAvatar: () => 'A.png', neutralCharacterName: 'Assistant', humanizedDateTime: () => 'new-time',
        getCurrentChatDetails: () => ({ sessionName: run.env.characters[0].chat }), chat_file_for_del: null });
    const completions = []; run.env.eventSource.emit = async type => { if (type === 'changed') completions.push(run.control.snapshot().loading); };
    const pending = run.api.openPermanentAssistantChat(); await tick();
    run.requests[0].gate.resolve(historyResponse('current')); await tick(); await run.advance(); await run.advance(); await run.advance(); await tick();
    assert.equal(run.requests[1].body.file_name, 'A - new-time'); assert.equal(run.control.snapshot().loading, true); assert.equal(run.control.snapshot().completed, 0);
    assert.equal(run.control.snapshot().navigation, 1); assert.deepEqual(completions, [false]);
    run.requests[1].gate.resolve(historyResponse('new')); await tick(); await run.advance(); await run.advance(); await run.advance(); await pending;
    assert.deepEqual(completions, [false, false]); assert.equal(run.control.snapshot().loading, false);
});

test('finally cleanup without an explicit ready signal does not claim successful rendering',()=>{
    const control=scheduler();const token=control.begin();token.beginBuild(20);token.progress(10,20);token.finish();
    assert.equal(control.snapshot().loading,false);assert.equal(control.snapshot().phase,'idle');
});
test('synchronous redraw errors release loading without a ready state',()=>{
    const control=scheduler();const token=control.begin();token.beginBuild(20);
    const redraw=control.beginSynchronousRender();control.endSynchronousRender(redraw,Error('format failed'));
    assert.equal(control.snapshot().loading,false);assert.notEqual(control.snapshot().phase,'ready');
});

test('detailed stages use transition-only clocks and immutable actual completion durations', () => {
    let time = 10, reads = 0;
    const control = scheduler({ globals: { performance: { now() { reads++; return time; } } } });
    const token = control.begin();
    assert.equal(control.snapshot().stage, 'character');
    assert.equal(control.snapshot().startedAt, 10);
    time = 30; token.stage('reading');
    const reading = control.snapshot();
    time = 80; token.stage('extras');
    time = 100; token.beginBuild(2, 80);
    const clockReads = reads;
    token.progress(1, 2); token.progress(2, 2);
    assert.equal(reads, clockReads, 'no clock reads inside the message loop');
    assert.deepEqual(reading.stages, [{ id: 'character', elapsedMs: 20 }]);
    assert.ok(Object.isFrozen(reading.stages));
    assert.equal(control.snapshot().historyTotal, 80);
    time = 150; token.stage('writing');
    time = 160; token.ready();
    const completed = control.snapshot();
    assert.equal(completed.stageStartedAt, 150);
    assert.deepEqual(completed.stages, [
        { id: 'character', elapsedMs: 20 }, { id: 'reading', elapsedMs: 50 },
        { id: 'extras', elapsedMs: 20 }, { id: 'building', elapsedMs: 50 }, { id: 'writing', elapsedMs: 10 },
    ]);
    token.ready(); token.finish();
    assert.deepEqual(control.snapshot().stages, completed.stages);
    assert.equal(reads, clockReads + 2, 'duplicate ready/finish adds no timing work');
    const next = control.begin();
    assert.throws(() => token.stage('extras'), error => token.isCancelled(error));
    assert.deepEqual(control.snapshot().stages, []);
    next.finish();
    assert.deepEqual(control.snapshot().stages, [], 'aborted stage is never recorded as complete');
});

test('actual history pipeline reports fetch and JSON reading, extras, truncated build and atomic writing', async t => {
    const { root, source } = await patched(t), welcome = await fs.readFile(path.join(root, 'public/scripts/welcome-screen.js'), 'utf8');
    const run = navigationHarness(source, welcome), json = deferred(), extras = deferred(), boundaryStages = [];
    run.env.power_user.chat_truncation = 2;
    run.env.loadItemizedPrompts = () => { boundaryStages.push(run.control.snapshot().stage); return extras.promise; };
    const append = run.env.chatElement.append;
    run.env.chatElement.append = nodes => { if (Array.isArray(nodes)) boundaryStages.push(run.control.snapshot().stage); append(nodes); };
    run.env.applyStylePins = () => boundaryStages.push(run.control.snapshot().stage);
    const pending = run.api.selectCharacterById(0); await tick();
    assert.equal(run.control.snapshot().stage, 'reading');
    run.requests[0].gate.resolve({ ok: true, json: () => json.promise }); await tick();
    assert.equal(run.control.snapshot().stage, 'reading');
    json.resolve(await historyResponse('A').json()); await tick();
    assert.equal(run.control.snapshot().stage, 'extras'); extras.resolve(); await tick();
    assert.equal(run.control.snapshot().stage, 'building');
    assert.equal(run.control.snapshot().total, 2); assert.equal(run.control.snapshot().historyTotal, 3);
    await run.advance(); await run.advance(); await pending;
    assert.deepEqual(boundaryStages, ['extras', 'writing', 'writing']);
    assert.deepEqual(run.control.snapshot().stages.map(stage => stage.id), ['character', 'reading', 'extras', 'building', 'writing']);
    assert.equal(run.control.snapshot().phase, 'ready');
});

test('reopened native loads accumulate each actual stage without counting ready idle time', () => {
    let time = 10;
    const control = scheduler({ globals: { performance: { now: () => time } } });
    const token = control.begin();
    time = 20; token.beginBuild(1);
    time = 30; token.stage('writing');
    time = 40; token.ready();
    time = 100; token.beginLoad();
    assert.equal(control.snapshot().startedAt, 10);
    assert.equal(control.snapshot().stageStartedAt, 100);
    time = 110; token.stage('reading');
    time = 120; token.beginBuild(1);
    time = 130; token.stage('writing');
    time = 140; token.ready();
    assert.deepEqual(control.snapshot().stages, [
        { id: 'character', elapsedMs: 20 }, { id: 'building', elapsedMs: 20 },
        { id: 'writing', elapsedMs: 20 }, { id: 'reading', elapsedMs: 10 },
    ]);
    assert.equal(control.snapshot().navigation, 1);
});

test('disabled or unauthorized history loading adds no progress work to the native route', async t => {
    const { source } = await patched(t);
    for (const enabled of [false, undefined]) {
        let reads = 0;
        const states = [], control = scheduler({ globals: { performance: { now() { reads++; return 1; } } }, onStateChange: state => states.push(state) });
        const run = chatEnvironment(source, control);
        run.env.globalThis.__tavernSprintChatRenderBatch = enabled;
        const pending = run.api.getChat(); await tick();
        run.requests[0].gate.resolve(response('native')); await pending;
        assert.deepEqual(run.renders, [{ character: 'A', messages: ['native'] }]);
        assert.equal(reads, 0); assert.deepEqual(states, []);
    }
});

test('empty native history finishes only the actual building and writing work', async t => {
    const { source } = await patched(t), { control, advance } = yieldingScheduler(), run = renderEnvironment(source, control);
    run.env.chat = [];
    const token = control.begin(), pending = run.api.tavernSprintRenderChat({}, token);
    await advance(); await pending;
    assert.equal(control.snapshot().historyTotal, 0);
    assert.deepEqual(control.snapshot().stages.map(stage => stage.id), ['character', 'building', 'writing']);
    assert.equal(control.snapshot().phase, 'ready');
});

test('empty-chat initialization and slow native save are excluded from history reading time', async t => {
    const { source } = await patched(t), save = deferred();
    let time = 10;
    const control = scheduler({ globals: { performance: { now: () => time } } }), run = chatEnvironment(source, control);
    run.env.getFirstMessage = () => ({ mes: 'greeting' });
    run.env.saveChatConditional = () => save.promise;
    const pending = run.api.getChat(); await tick();
    time = 30; run.requests[0].gate.resolve({ ok: true, json: async () => [] }); await tick();
    assert.equal(control.snapshot().stage, 'character', 'native initialization/save is no longer reading');
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'reading').elapsedMs, 20);
    time = 1030; save.resolve(); await pending;
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'reading').elapsedMs, 20);
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'character').elapsedMs, 1000);
});

test('group JSON parsing closes reading before native group metadata initialization', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8');
    const json = deferred();
    let time = 10;
    const control = scheduler({ globals: { performance: { now: () => time } } }), token = control.begin();
    const env = { fetch: async () => ({ ok: true, json: () => json.promise }), getRequestHeaders: () => ({}) };
    const load = new Function('env', `with(env){${extract(source, 'async function loadGroupChat(')};return loadGroupChat;}`)(env);
    const pending = load('group', token); await tick();
    assert.equal(control.snapshot().stage, 'reading');
    time = 30; json.resolve([]); assert.deepEqual(await pending, []);
    assert.equal(control.snapshot().stage, 'character');
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'reading').elapsedMs, 20);
    token.finish();
});

test('JSONL import closes reading after parsing before native clear and prompt save', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/chats.js'), 'utf8');
    const file = deferred(), clear = deferred();
    let time = 10;
    const control = scheduler({ globals: { performance: { now: () => time } } });
    const start = source.indexOf('        const importFile = async ('), end = source.indexOf('\n};', start) + '\n};'.length;
    const env = { globalThis: { __tavernSprintChatRenderBatch: true, __tavernSprintChatRenderScheduler: control }, fileInput: { files: [{}] }, getFileText: () => file.promise,
        clearChat: () => clear.promise, chat: [], updateChatMetadata() {}, printMessages: async () => {},
        system_message_types: { ASSISTANT_NOTE: 'assistant' }, getSystemMessageByType: () => ({ mes: 'note' }), console, toastr: { error: () => assert.fail('valid JSONL import') } };
    const importFile = new Function('env', `with(env){${source.slice(start, end)};return importFile;}`)(env);
    const pending = importFile(); time = 30; file.resolve('{"chat_metadata":{}}\n{"mes":"hello"}'); await tick();
    assert.equal(control.snapshot().stage, 'character');
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'reading').elapsedMs, 20);
    time = 1030; clear.resolve(); await pending;
    assert.equal(control.snapshot().stages.find(stage => stage.id === 'reading').elapsedMs, 20);
});

test('failed chat reads keep native fallback ready but do not report successful navigation', async t => {
    const { source } = await patched(t);
    for (const failure of ['http', 'network', 'json']) {
        const control = scheduler(), run = chatEnvironment(source, control);
        run.env.chat.push({ mes: 'native fallback', is_user: true });
        run.env.fetch = async () => {
            if (failure === 'network') throw Error('network failed');
            return { ok: failure !== 'http', json: async () => { throw Error('invalid JSON'); } };
        };
        await run.api.getChat();
        assert.equal(run.renders.length, 1, failure);
        assert.equal(control.snapshot().phase, 'ready', failure);
        assert.equal(control.snapshot().failed, true, failure);
        run.env.fetch = async () => response('recovered');
        await run.api.getChat();
        assert.equal(control.snapshot().failed, false);
    }
});

test('group read fallback distinguishes failed responses from valid new chats', async t => {
    const { root } = await patched(t), source = await fs.readFile(path.join(root, 'public/scripts/group-chats.js'), 'utf8');
    for (const [result, failed] of [[{ ok: false }, true], [{ ok: true, json: async () => ({ error: 'invalid' }) }, true], [{ ok: true, json: async () => [] }, false]]) {
        const control = scheduler(), token = control.begin();
        const env = { fetch: async () => result, getRequestHeaders: () => ({}) };
        const load = new Function('env', `with(env){${extract(source, 'async function loadGroupChat(')};return loadGroupChat;}`)(env);
        assert.deepEqual(await load('group-a', token), []);
        token.beginBuild(1); token.ready();
        assert.equal(control.snapshot().failed, failed);
        assert.equal(control.snapshot().phase, 'ready');
    }
});
