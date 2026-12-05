/** Owns opt-in navigation lifetimes; native formatting and DOM work remain synchronous. */
export function createChatRenderScheduler({ globals = globalThis, document = globals.document, onStateChange = () => {} } = {}) {
    let active = null;
    let sequence = 0;
    let disposed = false;
    let nativeCleanup = 0;
    let state = { loading: false, completed: 0, total: 0, navigation: 0, phase: 'idle', failed: false,
        stage: null, startedAt: null, stageStartedAt: null, stages: Object.freeze([]), historyTotal: null };
    const now = () => (globals.performance || globalThis.performance).now();
    function completedStage(at) {
        if (!state.loading || !state.stage) return state.stages;
        const elapsedMs = at - state.stageStartedAt;
        const previous = state.stages.find(stage => stage.id === state.stage);
        const finished = Object.freeze({ id: state.stage, elapsedMs: (previous?.elapsedMs || 0) + elapsedMs });
        return Object.freeze(previous
            ? state.stages.map(stage => stage === previous ? finished : stage)
            : [...state.stages, finished]);
    }
    function transition(stage) {
        const at = now();
        return { stage, stageStartedAt: at, stages: completedStage(at) };
    }
    const cancelled = new Error('Chat navigation superseded');
    const snapshot = () => ({ ...state, disposed });
    function publish(update) {
        state = { ...state, ...update };
        onStateChange(snapshot());
    }
    function blockMutation() {
        if (!state.loading || nativeCleanup > 0) return false;
        onStateChange({ ...state, blocked: true });
        return true;
    }
    function begin() {
        if (disposed) return null;
        const token = {
            revision: 0,
            phase: 'loading',
            overrideError: null,
            current: () => !disposed && active === token,
            isCancelled: error => error === cancelled,
            check() { if (!token.current()) throw cancelled; },
            async wait(promise) {
                try { return await promise; }
                finally { token.check(); }
            },
            async yield() {
                token.check();
                if (typeof globals.scheduler?.yield === 'function') await token.wait(globals.scheduler.yield());
                else await token.wait(new Promise(resolve => (globals.setTimeout || setTimeout)(resolve, 0)));
            },
            beginLoad() {
                token.check();
                if (token.phase === 'loading') return;
                token.revision++;
                token.phase = 'loading';
                token.overrideError = null;
                publish({ ...transition('character'), loading: true, completed: 0, total: 0, historyTotal: null, phase: 'loading' });
            },
            stage(id) {
                token.check();
                if (!state.loading || state.stage === id) return;
                publish(transition(id));
            },
            beginBuild(total, historyTotal = total) {
                token.check();
                token.revision++;
                token.phase = 'building';
                token.overrideError = null;
                publish({ ...transition('building'), loading: true, completed: 0, total, historyTotal, phase: 'building' });
            },
            progress(completed, total) {
                token.check();
                if (token.phase !== 'building') return;
                publish({ completed, total });
            },
            fail() {
                token.check();
                publish({ failed: true });
            },
            ready() {
                if (!token.current() || !state.loading) return;
                const stages = completedStage(now());
                token.phase = 'ready';
                publish({ loading: false, phase: 'ready', stages });
            },
            finish() {
                if (token.current() && state.loading) {
                    token.phase = 'idle';
                    publish({ loading: false, phase: 'idle' });
                }
            },
        };
        active = token;
        const startedAt = now();
        publish({ loading: true, completed: 0, total: 0, navigation: ++sequence, phase: 'loading', failed: false,
            stage: 'character', startedAt, stageStartedAt: startedAt, stages: Object.freeze([]), historyTotal: null });
        return token;
    }
    function cancel() {
        active = null;
        publish({ loading: false, phase: 'idle' });
    }
    function beginSynchronousRender() {
        if (!active || active.phase !== 'building') return null;
        active.revision++;
        active.overrideError = null;
        return active;
    }
    function endSynchronousRender(token, error = null) {
        if (!token?.current()) return;
        token.overrideError = error;
        if (error) { token.phase = 'idle'; publish({ loading: false, phase: 'idle' }); }
        else token.ready();
    }
    // The async entry guards also cover keyboard, slash-command and direct API paths.
    // Capture prevents UI handlers from changing generation state before those guards run.
    const mutationControls = '#send_but, #option_regenerate, #option_continue, #option_impersonate, #mes_continue, #mes_impersonate, #option_delete_mes, #dialogue_del_mes_ok, .mes_edit, .mes_edit_done, .mes_edit_cancel, .mes_edit_up, .mes_edit_down, .mes_edit_copy, .mes_edit_delete, .swipe_left, .swipe_right, .swipe_counter';
    function capture(event) {
        if (globals.__tavernSprintChatRenderBatch !== true || !state.loading || nativeCleanup > 0 || !event.target?.closest?.(mutationControls)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        blockMutation();
    }
    document?.addEventListener('click', capture, true);
    return {
        begin, cancel, snapshot, blockMutation, beginSynchronousRender, endSynchronousRender,
        currentNavigation: () => active,
        withNativeCleanup(action) {
            nativeCleanup++;
            try { return action(); }
            finally { nativeCleanup--; }
        },
        dispose() {
            disposed = true;
            active = null;
            document?.removeEventListener('click', capture, true);
            publish({ loading: false, phase: 'idle' });
        },
    };
}
