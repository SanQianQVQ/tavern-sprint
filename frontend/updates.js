const API = '/api/plugins/tavern-sprint/updates';

export function extensionUpdateTarget(moduleUrl, registry) {
    const match = new URL(moduleUrl).pathname.match(/^\/scripts\/extensions\/third-party\/([^/]+)\/frontend\/(?:index|recovery)\.js$/);
    if (!match) return null;
    const name = decodeURIComponent(match[1]);
    if (!name || /[\\/]/.test(name)) return null;
    const type = registry.extensionTypes?.[`third-party/${name}`];
    return ['local', 'global'].includes(type) ? { extensionName: name, global: type === 'global' } : null;
}

function officialRemote(value) {
    return typeof value === 'string' && /^(?:https:\/\/github\.com\/|git@github\.com:)sanqianqvq\/tavern-sprint(?:\.git)?\/?$/i.test(value);
}

export function createUpdateClient({ target, api = API, fetchImpl = globalThis.fetch, getHeaders = () => ({}), getFrontendCapabilities = () => null, signal } = {}) {
    async function request(url, body, requestSignal = signal) {
        requestSignal?.throwIfAborted();
        const response = await fetchImpl(url, {
            method: body === undefined ? 'GET' : 'POST', cache: 'no-store', signal: requestSignal,
            headers: getHeaders(), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        requestSignal?.throwIfAborted();
        if (!response.ok) {
            const failure = await response.json().catch(() => null);
            throw Object.assign(new Error(typeof failure?.error === 'string' ? failure.error : `更新操作失败 (${response.status})${response.status === 403 ? '，需要管理员权限' : ''}`), { status: response.status, ...(typeof failure?.code === 'string' ? { code: failure.code } : {}) });
        }
        const result = await response.json();
        requestSignal?.throwIfAborted();
        return result;
    }
    function availability() { return getFrontendCapabilities(); }
    function requireAvailable(action) {
        const capability = availability();
        if (capability?.[action] === false) throw Object.assign(new Error(capability.reason || '前端更新当前不可用，请检查服务器运行环境'), { code: 'FRONTEND_UPDATE_UNAVAILABLE' });
    }
    async function checkFrontend() {
        requireAvailable('canCheck');
        if (!target) throw new Error('无法确认前端安装目录，请通过酒馆扩展管理器检查更新');
        const result = await request(`${api}/frontend/check`, target);
        if (result.originVerified !== true || !officialRemote(result.remoteUrl) || result.currentBranchName !== 'main' || !result.currentCommitHash) {
            throw new Error('前端不是官方仓库的 main 分支 Git 安装，请通过原安装方式更新');
        }
        if (typeof result.isUpToDate !== 'boolean') throw new Error('酒馆未返回有效的更新检查结果');
        return result;
    }
    async function updateFrontend({ canContinue = () => true } = {}) {
        requireAvailable('canUpdate');
        const before = await checkFrontend();
        if (before.isUpToDate || !canContinue()) return before;
        const updated = await request(`${api}/frontend/update`, target);
        if (updated.originVerified !== true || !officialRemote(updated.remoteUrl) || !updated.shortCommitHash) throw new Error('酒馆未确认前端更新结果');
        const after = await checkFrontend();
        if (!after.isUpToDate || !after.currentCommitHash.startsWith(updated.shortCommitHash)) throw new Error('前端更新后的版本尚未确认，请重试检查');
        return { ...after, updated: true };
    }
    function pairReleaseRequest(channel, release = {}) {
        if (!target) throw new Error('无法确认前端安装目录，请通过酒馆扩展管理器检查更新');
        return { ...target, channel, ...release };
    }
    return {
        target, checkFrontend, updateFrontend,
        serverStatus: () => request(`${api}/status`),
        runningZipIdentity: (frontendVersion, requestSignal) =>
            request(`${api}/pair/running-zip-identity`, { ...target, frontendVersion }, requestSignal),
        releaseNotes: ({ role, tag, commit, id }, requestSignal) => {
            const query = new URLSearchParams({ role, tag, commit });
            if (id !== undefined) query.set('releaseId', id);
            return request(`${api}/release-notes?${query}`, undefined, requestSignal);
        },
        checkServer: () => request(`${api}/check`, {}),
        stageServer: () => request(`${api}/stage`, {}),
        savePolicy: policy => request(`${api}/policy`, policy),
        checkPair: async channel => request(`${api}/pair/check`, pairReleaseRequest(channel)),
        preparePair: async ({ channel, id, commit }) => request(`${api}/pair/prepare`, pairReleaseRequest(channel, { releaseId: id, commit })),
        cancelPair: () => request(`${api}/pair/cancel`, {}),
        async automatic(policy, canContinue = () => policy.checkEnabled && policy.autoUpdate) {
            if (!policy?.checkEnabled) return null;
            const capability = availability();
            if (capability?.canCheck === false) return { unavailable: true, reason: capability.reason };
            const result = await checkFrontend();
            if (!result.isUpToDate && policy.autoUpdate && canContinue()) {
                const updated = await updateFrontend({ canContinue });
                return { ...updated, installed: updated.updated === true };
            }
            return result;
        },
    };
}

/** APP_READY can precede slow QR startup; background checks wait for its full lifecycle. */
export async function waitForUpdateReadiness({ globals = globalThis, registry = {}, signal } = {}) {
    signal?.throwIfAborted();
    const lifecycle = globals.__tavernSprintQuickReplyLifecycle;
    if (!lifecycle) return registry.findExtension?.('quick-reply')?.enabled !== true;
    if (lifecycle.snapshot?.().closed) return false;
    if (typeof lifecycle.whenReady !== 'function') return lifecycle.snapshot?.().ready === true;
    return new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
        signal?.addEventListener('abort', abort, { once: true });
        Promise.resolve(lifecycle.whenReady()).then(value => {
            signal?.removeEventListener('abort', abort);
            if (signal?.aborted) reject(signal.reason); else resolve(value === true);
        }, error => { signal?.removeEventListener('abort', abort); reject(error); });
    });
}
