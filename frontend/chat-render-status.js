import { getI18n } from './i18n.js';

/** A small status above the composer; never covers navigation or changes the draft. */
export function createChatRenderStatus({ globals = globalThis, document = globals.document, i18n = getI18n(globals) } = {}) {
    let node;
    let state;
    let disposed = false;
    function remove() {
        if (!node) return;
        i18n.releaseTree(node);
        node.remove();
        node = undefined;
    }
    return {
        update(next) {
            if (disposed) return;
            state = next;
            if (next.blocked) globals.toastr?.info(i18n.t('消息就绪后即可执行此操作'), undefined, { preventDuplicates: true });
            if (!next.loading) { remove(); return; }
            if (!node) {
                const composer = document?.querySelector('#send_form');
                if (!composer) return;
                node = document.createElement('div');
                node.dataset.tavernSprintChatStatus = '';
                node.dataset.tone = 'processing';
                node.setAttribute('role', 'status');
                node.setAttribute('aria-live', 'polite');
                // Early navigation can run before the settings extension's CSS is loaded.
                node.style.cssText = 'padding:.35rem .65rem;color:var(--ts-warning,#e6ad66);font-size:.9em;line-height:1.4;pointer-events:none;';
                composer.before(node);
            }
            i18n.bindText(node, () => state.total > 0
                ? i18n.t`已准备 ${state.completed}/${state.total} 条消息`
                : i18n.t('正在加载聊天历史…'));
        },
        dispose() { disposed = true; remove(); },
    };
}
