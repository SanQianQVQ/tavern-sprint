// Real opt-in extension consumer used by DOM and browser acceptance tests.
const context = SillyTavern.getContext();
const api = globalThis.tavernSprintInit;
const container = document.createElement('section');
container.id = 'ts-cooperative-fixture';
const button = document.createElement('button');
button.type = 'button'; button.textContent = 'Open cooperative settings';
const settings = document.createElement('div');
container.append(button, settings);
document.querySelector('#extensions_settings2').append(container);
let mounts = 0, controller, history;
function mount({ signal } = {}) {
    signal?.throwIfAborted();
    mounts++;
    const label = document.createElement('label'); label.textContent = 'Fixture enabled';
    const input = document.createElement('input'); input.type = 'checkbox'; input.checked = true;
    label.append(input); settings.append(label);
    return () => settings.replaceChildren();
}
function enhance(node, { signal } = {}) {
    signal?.throwIfAborted();
    if (node.isConnected) node.dataset.cooperativeEnhanced = 'true';
}
const panel = api?.version === 1 ? api.registerPanel({ id: 'cooperative-fixture/settings', mount }) : null;
if (!panel) mount();
button.addEventListener('click', () => panel?.open().catch(error => { settings.textContent = error.message; }));
function renderHistory() {
    controller?.abort(); controller = new AbortController();
    const items = [...document.querySelectorAll('#chat .mes_text')];
    if (api?.version === 1) {
        history = api.runBatch({ id: 'cooperative-fixture/history', items, run: enhance, signal: controller.signal });
    } else items.forEach(node => enhance(node));
}
// Essential new-message and chat lifecycle listeners are always installed eagerly.
function newMessage() { enhance(document.querySelector('#chat .mes:last-child .mes_text')); }
context.eventSource.on(context.eventTypes.CHAT_CHANGED, renderHistory);
context.eventSource.on(context.eventTypes.CHARACTER_MESSAGE_RENDERED, newMessage);
renderHistory();
globalThis.__tavernSprintInitFixture = {
    panel,
    snapshot: () => ({ mounts, history: history?.snapshot() }),
    async settled() { await history?.done; },
    dispose() {
        controller?.abort(); panel?.dispose(); container.remove();
        context.eventSource.removeListener(context.eventTypes.CHAT_CHANGED, renderHistory);
        context.eventSource.removeListener(context.eventTypes.CHARACTER_MESSAGE_RENDERED, newMessage);
    },
};
