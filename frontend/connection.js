/** A small authenticated health probe; no background polling or capability scans. */
export function createConnectionMonitor({ fetchImpl = globalThis.fetch, onChange = () => {}, initial = { state: 'unknown' }, timeoutMs = 8000 } = {}) {
    let current = { ...initial }, pending, controller, closed = false;
    function publish(value) {
        current = value;
        if (!closed) onChange({ ...current });
        return { ...current };
    }
    return {
        snapshot: () => ({ ...current }),
        check({ maxAge = 0 } = {}) {
            if (closed) return Promise.resolve({ ...current });
            if (pending) return pending;
            if (maxAge && current.checkedAt && Date.now() - current.checkedAt < maxAge) return Promise.resolve({ ...current });
            controller = new AbortController();
            const signal = controller.signal;
            const timer = setTimeout(() => controller.abort(new DOMException('连接检测超时', 'TimeoutError')), timeoutMs);
            publish({ ...current, state: 'checking' });
            pending = (async () => {
                try {
                    const response = await fetchImpl('/api/plugins/tavern-sprint/health', { cache: 'no-store', signal });
                    signal.throwIfAborted();
                    const checkedAt = Date.now();
                    if (response.status === 401 || response.status === 403) return publish({ state: 'auth', checkedAt, message: '请先登录酒馆，再重新检测' });
                    if (response.status === 404) return publish({ state: 'missing', checkedAt, message: '未检测到服务端连接接口，请安装或升级服务器插件后重启酒馆' });
                    if (!response.ok) throw new Error(`服务器返回 ${response.status}`);
                    const value = await response.json();
                    signal.throwIfAborted();
                    if (value?.id !== 'tavern-sprint' || value.ready !== true || typeof value.version !== 'string') throw new Error('服务器未返回有效的 TavernSprint 状态');
                    return publish({ state: 'online', version: value.version, checkedAt, message: '' });
                } catch (error) {
                    if (closed) return { ...current };
                    return publish({ state: 'offline', checkedAt: Date.now(), message: error.name === 'TimeoutError' ? '连接检测超时，请检查服务器及网络后重试' : '无法连接服务器插件，请检查酒馆服务后重试' });
                } finally { clearTimeout(timer); }
            })().finally(() => { pending = undefined; });
            return pending;
        },
        dispose() { closed = true; controller?.abort(new DOMException('Connection monitor closed', 'AbortError')); },
    };
}
