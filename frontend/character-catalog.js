import { reconcileCharacterOwnership } from './startup.js';
import { activateCharacterSearch, deactivateCharacterSearch } from './character-search.js';

const API = '/api/plugins/tavern-sprint';
const CATALOG = `${API}/catalog/characters`;

function catalogError(message, fields = {}) {
    return Object.assign(new Error(`角色目录：${message}`), fields);
}

function unavailable(response) {
    return response.status === 404 || response.status === 503;
}

function requireSuccess(response) {
    if (!response.ok) throw catalogError(`读取失败 (${response.status})`, { status: response.status });
}

function waitForIndex(signal) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
        const timer = setTimeout(finish, 500);
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        signal?.addEventListener('abort', abort, { once: true });
    });
}

/**
 * Read all native shallow summaries, never complete cards. The caller commits the
 * directory only after this promise resolves; native unshallowCharacter remains
 * responsible for loading a selected card through /api/characters/get.
 * Enabling characterCatalog explicitly opts into the native shallow contract.
 */
export async function readCharacterCatalog(init, {
    fetchImpl = globalThis.fetch,
    planPromise = globalThis.__tavernSprintPlan,
    globals = globalThis,
    onProgress = value => {
        if (typeof globals.dispatchEvent === 'function' && typeof globals.CustomEvent === 'function') {
            globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:character-catalog-progress', { detail: value }));
        }
    },
    wait = waitForIndex,
    background, activateSearch = true,
} = {}) {
    const lifetime = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
    const signal = init.signal || lifetime;
    const checkCurrent = () => { init.signal?.throwIfAborted(); lifetime?.throwIfAborted(); };
    const fallback = () => { checkCurrent(); deactivateCharacterSearch(globals); return null; };
    checkCurrent();
    let plan;
    if (planPromise) {
        try { plan = await planPromise; }
        catch (error) { if (error.status === 404 || error.status === 503) return fallback(); throw error; }
    } else {
        const headers = { 'X-TavernSprint-Runtime-Config': '1' };
        const scope = globals.__tavernSprintConsent?.scope;
        if (scope) headers['X-TavernSprint-Config-Scope'] = scope;
        const response = await fetchImpl(`${API}/config`, { cache: 'no-store', signal, headers });
        checkCurrent();
        if (unavailable(response)) { await response.body?.cancel(); return fallback(); }
        requireSuccess(response);
        plan = await response.json();
    }
    checkCurrent();
    await reconcileCharacterOwnership(plan, { ...init, signal }, { globals, fetchImpl });
    checkCurrent();
    if (plan?.providers?.characterCatalog !== 'tavern' || plan?.capabilities?.characterCatalog?.supported !== true) return fallback();

    if (background && plan.capabilities.characterCatalog.background === true) {
        const { readBackgroundCharacterCatalog } = await import('./character-background.js');
        checkCurrent();
        const result = await readBackgroundCharacterCatalog(init, { globals, fetchImpl, ...background });
        checkCurrent();
        if (result) return result;
    }

    const query = { limit: 50, cursor: null, sort: { field: 'id', direction: 'asc' }, search: { mode: 'name', text: '' }, filters: { fav: null } };
    let data = [], generation, total, restarts = 0;
    const ids = new Set(), cursors = new Set();
    while (true) {
        checkCurrent();
        const response = await fetchImpl(`${CATALOG}/query`, { ...init, method: 'POST', body: JSON.stringify(query), cache: 'no-store', redirect: 'error', signal });
        checkCurrent();
        if (response.status === 409) {
            const failure = await response.json();
            checkCurrent();
            if (failure.code !== 'CATALOG_CHANGED' || restarts++ >= 1) {
                throw catalogError('目录在读取期间持续变化，请重试', { status: 409, code: failure.code });
            }
            data = []; generation = undefined; total = undefined; query.cursor = null;
            ids.clear(); cursors.clear();
            continue;
        }
        requireSuccess(response);
        let payload = await response.json();
        checkCurrent();
        if (response.status === 202) {
            while (true) {
                if (payload.state !== 'building' && payload.state !== 'ready') throw catalogError('索引构建失败', { code: 'CATALOG_BUILD_FAILED' });
                onProgress(payload);
                checkCurrent();
                if (payload.state === 'ready') break;
                await wait(signal);
                checkCurrent();
                const status = await fetchImpl(`${CATALOG}/status`, { headers: init.headers, credentials: init.credentials, cache: 'no-store', signal });
                checkCurrent();
                requireSuccess(status);
                payload = await status.json();
                checkCurrent();
            }
            continue;
        }
        if (typeof payload.generation !== 'string' || !Number.isSafeInteger(payload.total) || payload.total < 0
            || !Array.isArray(payload.items) || (payload.nextCursor !== null && typeof payload.nextCursor !== 'string')) {
            throw catalogError('分页响应结构不兼容');
        }
        if (generation !== undefined && (generation !== payload.generation || total !== payload.total)) throw catalogError('分页快照不一致');
        generation = payload.generation; total = payload.total;
        for (const item of payload.items) {
            if (!item || typeof item.id !== 'string' || typeof item.revision !== 'string'
                || item.summary?.shallow !== true || item.summary.avatar !== item.id || ids.has(item.id)) {
                throw catalogError('角色摘要缺失或重复');
            }
            ids.add(item.id); data.push(item.summary);
        }
        if (data.length > total) throw catalogError('目录数量与分页结果不一致');
        if (payload.nextCursor === null) {
            if (data.length !== total) throw catalogError('目录分页未完整返回');
            checkCurrent();
            if (activateSearch) activateCharacterSearch(globals, { fetchImpl });
            return { response, data };
        }
        if (!payload.items.length || cursors.has(payload.nextCursor)) throw catalogError('分页游标未前进');
        cursors.add(payload.nextCursor);
        query.cursor = payload.nextCursor;
    }
}
