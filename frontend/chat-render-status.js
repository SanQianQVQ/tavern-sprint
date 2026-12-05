import { getI18n } from './i18n.js';
import { CHAT_PROGRESS_EVENT, CHAT_PROGRESS_STYLES, readChatProgressStyle } from './chat-progress-preference.js';

const STAGES = { character: '准备角色', reading: '读取聊天记录', extras: '读取附加记录', building: '准备消息', writing: '显示对话' };
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

/** One view per navigation; progress never adds work to the native loading path. */
export function createChatRenderStatus({ globals = globalThis, document = globals.document, i18n = getI18n(globals) } = {}) {
    let mode = readChatProgressStyle(globals);
    let state, node, refs, toast, successToast, chat, observer, previousInert;
    let showTimer, clockTimer, started = 0;
    let disposed = false, dismissed = false, shown = false, expanded = false;
    const styleId = 'tavern-sprint-chat-progress-style';
    if (!document.getElementById(styleId)) {
        const link = document.createElement('link');
        link.id = styleId; link.rel = 'stylesheet';
        link.href = new URL('./chat-render-status.css', import.meta.url).href;
        document.head.append(link);
    }
    function schedule(callback, delay) {
        // scheduler.yield continuations can starve ordinary timers during a cached load.
        // Run this small, throttled UI task between batches without inserting waits into the loader.
        if (globals.scheduler?.postTask) {
            const controller = new globals.AbortController();
            globals.scheduler.postTask(callback, { delay, priority: 'user-blocking', signal: controller.signal })
                .catch(error => { if (!controller.signal.aborted) throw error; });
            return () => controller.abort();
        }
        const timer = globals.setTimeout(callback, delay);
        return () => globals.clearTimeout(timer);
    }
    function clearTimers() {
        for (const timer of [showTimer, clockTimer]) timer?.();
        showTimer = clockTimer = undefined;
    }
    function positionOverlay() {
        if (!node || mode !== 'overlay') return;
        node.style.left = `${chat.offsetLeft}px`; node.style.top = `${chat.offsetTop}px`;
        node.style.width = `${chat.offsetWidth}px`; node.style.height = `${chat.offsetHeight}px`;
    }
    function remove() {
        observer?.disconnect(); observer = undefined;
        globals.removeEventListener('resize', positionOverlay);
        if (chat) { chat.inert = previousInert; chat = undefined; }
        if (!node) return;
        i18n.releaseTree(node);
        // Native toastr.remove can delete other focused notifications; clear animates globally.
        if (toast) toast.remove();
        node.remove(); node = toast = refs = undefined;
    }
    function removeSuccess() {
        successToast?.remove(); successToast = undefined;
    }
    function paint() {
        if (!node) return;
        const stage = state.stage || (state.phase === 'building' || state.total > 0 ? 'building' : 'character');
        const known = stage === 'building' && state.total > 0;
        const now = globals.performance.now();
        const completedStages = state.stages || [];
        const elapsedFor = id => completedStages.find(item => item.id === id)?.elapsedMs || 0;
        const stageMs = elapsedFor(stage) + Math.max(0, now - (state.stageStartedAt ?? started));
        const totalMs = Math.max(0, now - (state.startedAt ?? started));
        node.dir = i18n.direction;
        if (node.dataset.phase !== stage) node.dataset.phase = stage;
        setText(refs.heading, i18n.t('正在打开聊天'));
        setText(refs.message, i18n.t(STAGES[stage]));
        setText(refs.count, known ? `${state.completed}/${state.total}` : '');
        setText(refs.time, i18n.t('本阶段 {0} 秒 · 累计 {1} 秒', (stageMs / 1000).toFixed(2), (totalMs / 1000).toFixed(2)));
        const truncated = state.historyTotal > state.total && state.total > 0;
        refs.window.hidden = !truncated;
        if (truncated) setText(refs.window, i18n.t('本次显示 {0} 条 · 历史共 {1} 条', state.total.toLocaleString(i18n.locale), state.historyTotal.toLocaleString(i18n.locale)));
        const bar = refs.bar;
        if (bar.getAttribute('aria-label') !== i18n.t('准备消息')) bar.setAttribute('aria-label', i18n.t('准备消息'));
        if (known) {
            if (bar.getAttribute('aria-valuemax') !== String(state.total)) {
                bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(state.total));
            }
            if (bar.getAttribute('aria-valuenow') !== String(state.completed)) {
                bar.setAttribute('aria-valuenow', String(state.completed));
                refs.fill.style.width = `${state.completed / state.total * 100}%`;
            }
            const value = i18n.t('已准备 {0}/{1} 条消息', state.completed, state.total);
            if (bar.getAttribute('aria-valuetext') !== value) bar.setAttribute('aria-valuetext', value);
        } else if (bar.hasAttribute('aria-valuenow')) {
            for (const attribute of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext']) bar.removeAttribute(attribute);
            refs.fill.style.width = '';
        }
        setText(refs.summary, i18n.t('加载详情'));
        if (refs.close) refs.close.setAttribute('aria-label', i18n.t('收起提示'));
        // The closed list does not exist. Never format or rebuild hidden rows per message.
        if (expanded) for (const [id, row] of refs.rows) {
            const current = id === stage;
            const finished = completedStages.some(item => item.id === id);
            const status = current ? 'current' : finished ? 'complete' : 'pending';
            if (row.root.dataset.status !== status) row.root.dataset.status = status;
            setText(row.icon, current ? '◉' : finished ? '✓' : '○');
            setText(row.label, i18n.t(STAGES[id]));
            setText(row.value, current || finished ? i18n.t('{0} 秒', ((current ? stageMs : elapsedFor(id)) / 1000).toFixed(2)) : i18n.t('待处理'));
        }
    }
    function toggleDetails() {
        if (!refs) return;
        expanded = refs.details.open;
        if (expanded && !refs.rows.size) {
            for (const id of Object.keys(STAGES)) {
                const root = document.createElement('li');
                const icon = document.createElement('span'); icon.setAttribute('aria-hidden', 'true');
                const label = document.createElement('span');
                const value = document.createElement('bdi');
                root.append(icon, label, value); refs.list.append(root);
                refs.rows.set(id, { root, icon, label, value });
            }
        } else if (!expanded) { refs.list.replaceChildren(); refs.rows.clear(); }
        paint();
    }
    function tickClock() {
        clockTimer = schedule(() => {
            clockTimer = undefined;
            if (disposed || !node || !state?.loading) return;
            paint(); tickClock();
        }, 250);
    }
    function show() {
        showTimer = undefined;
        if (disposed || !state?.loading || dismissed || mode === 'off') return;
        const composer = document.querySelector('#send_form');
        const chatElement = document.querySelector('#chat');
        if (!composer || !chatElement) return;
        node = document.createElement('div');
        node.dataset.tavernSprintChatStatus = ''; node.dataset.mode = mode;
        node.setAttribute('role', 'status'); node.setAttribute('aria-live', 'polite');
        node.innerHTML = '<div class="ts-chat-progress-content"><div class="ts-chat-progress-heading"></div><div class="ts-chat-progress-row"><span class="ts-chat-progress-icon" aria-hidden="true"></span><span class="ts-chat-progress-message"></span><bdi class="ts-chat-progress-count" aria-hidden="true"></bdi></div><div class="ts-chat-progress-time" aria-live="off"></div><div class="ts-chat-progress-track" role="progressbar"><div></div></div><div class="ts-chat-progress-window"></div><details class="ts-chat-progress-details" aria-live="off"><summary></summary><ol></ol></details></div>';
        refs = {
            heading: node.querySelector('.ts-chat-progress-heading'), message: node.querySelector('.ts-chat-progress-message'),
            count: node.querySelector('.ts-chat-progress-count'), time: node.querySelector('.ts-chat-progress-time'),
            window: node.querySelector('.ts-chat-progress-window'), bar: node.querySelector('[role="progressbar"]'),
            fill: node.querySelector('.ts-chat-progress-track > div'), details: node.querySelector('details'),
            summary: node.querySelector('summary'), list: node.querySelector('ol'), rows: new Map(),
        };
        refs.details.open = expanded;
        refs.details.addEventListener('toggle', toggleDetails);
        if (mode === 'overlay') {
            chat = chatElement; previousInert = Boolean(chat.inert); chat.inert = true;
            chat.parentElement.append(node);
            positionOverlay();
            observer = new globals.ResizeObserver(positionOverlay); observer.observe(chat);
            globals.addEventListener('resize', positionOverlay);
        } else if (mode === 'toast') {
            const close = document.createElement('button'); close.type = 'button';
            close.className = 'ts-chat-progress-close'; close.textContent = '×'; refs.close = close;
            close.addEventListener('click', () => { dismissed = true; clearTimers(); remove(); });
            node.querySelector('.ts-chat-progress-row').append(close);
            toast = globals.toastr.info(node, undefined, { timeOut: 0, extendedTimeOut: 0, closeButton: false,
                escapeHtml: false, tapToDismiss: false, progressBar: false, preventDuplicates: false, positionClass: 'toast-top-center',
                showDuration: 0, hideDuration: 0 });
        } else composer.before(node);
        shown = true; toggleDetails(); tickClock();
    }
    function changeMode(event) {
        if (!Object.hasOwn(CHAT_PROGRESS_STYLES, event.detail)) return;
        mode = event.detail; clearTimers(); remove(); removeSuccess(); dismissed = false;
        if (state?.loading && mode !== 'off') {
            const delay = Math.max(0, 250 - (globals.performance.now() - started));
            if (shown || delay === 0) show();
            else showTimer = schedule(show, delay);
        }
    }
    globals.addEventListener(CHAT_PROGRESS_EVENT, changeMode);
    const unsubscribe = i18n.subscribe(paint);
    return {
        update(next) {
            if (disposed || (state?.navigation !== undefined && next.navigation < state.navigation)) return;
            if (next.blocked) globals.toastr?.info(i18n.t('消息就绪后即可执行此操作'), undefined, { preventDuplicates: true });
            const fresh = next.loading && (!state?.loading || next.navigation !== state.navigation);
            const reuse = fresh && node && state?.loading;
            const completed = mode === 'overlay' && state?.loading && !next.loading && next.phase === 'ready' && !next.failed;
            const elapsed = completed ? ((globals.performance.now() - (next.startedAt ?? started)) / 1000).toFixed(2) : undefined;
            state = next;
            if (fresh) {
                clearTimers(); removeSuccess(); dismissed = false; expanded = false; started = globals.performance.now();
                if (reuse) {
                    refs.details.open = false; refs.list.replaceChildren(); refs.rows.clear(); paint(); tickClock();
                } else { remove(); shown = false; if (mode !== 'off') showTimer = schedule(show, 250); }
            } else if (!next.loading) {
                clearTimers(); remove();
                if (completed) successToast = globals.toastr?.success(i18n.t('加载成功 · 本次用时 {0} 秒', elapsed), undefined, {
                    iconClass: 'toast-success', timeOut: 2500, extendedTimeOut: 500, escapeHtml: true,
                    progressBar: false, positionClass: 'toast-top-center', showDuration: 0, hideDuration: 0,
                });
            }
            // Native formatting reports every message. Only retain the latest snapshot;
            // the existing 250 ms display clock paints counts, phases and time together.
        },
        dispose() {
            disposed = true; clearTimers(); remove(); removeSuccess(); unsubscribe();
            globals.removeEventListener(CHAT_PROGRESS_EVENT, changeMode);
        },
    };
}
