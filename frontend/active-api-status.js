/** Page-local status ownership. Context may contain credentials; never persist or report it. */
export function beginStatusCheck({ read, snapshot, signal, state, owner }) {
    const unchanged = () => {
        const current = read();
        return current.length === snapshot.length && current.every((value, index) => value === snapshot[index]);
    };
    if (signal.aborted || state.owner !== owner || !unchanged()) return false;
    state.token?.cancel();
    const controller = new AbortController();
    const cancel = () => {
        controller.abort();
        signal.removeEventListener('abort', cancel);
    };
    signal.addEventListener('abort', cancel, { once: true });
    const token = {
        signal: controller.signal,
        current: () => !controller.signal.aborted && state.owner === owner && unchanged(),
        cancel,
        finish() {
            signal.removeEventListener('abort', cancel);
            if (state.token === token) state.token = null;
        },
    };
    state.token = token;
    return token;
}
