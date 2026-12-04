/** Page-local status ownership. Context may contain credentials; never persist or report it. */
export function beginStatusCheck({ read, snapshot, signal, state, owner }) {
    const unchanged = () => {
        const current = read();
        return current.length === snapshot.length && current.every((value, index) => value === snapshot[index]);
    };
    if (signal.aborted || state.owner !== owner || !unchanged()) return false;
    state.token?.cancel();
    const controller = new AbortController();
    let listening = true;
    const detach = () => {
        if (!listening) return;
        signal.removeEventListener('abort', cancel);
        listening = false;
    };
    const cancel = () => {
        controller.abort();
        detach();
        state.loading?.release(owner);
    };
    signal.addEventListener('abort', cancel, { once: true });
    const token = {
        signal: controller.signal,
        current: () => !controller.signal.aborted && state.owner === owner && unchanged(),
        cancel,
        claimLoading(stop) {
            const loading = {
                owner,
                release(candidate) {
                    if (state.owner !== candidate || loading.owner !== candidate || state.loading !== loading) return;
                    state.loading = null;
                    stop();
                },
            };
            state.loading = loading;
        },
        completeLoading() {
            if (state.owner === owner && state.loading?.owner === owner) state.loading = null;
        },
        finish() {
            detach();
            state.loading?.release(owner);
            if (state.token === token) state.token = null;
        },
    };
    state.token = token;
    return token;
}
