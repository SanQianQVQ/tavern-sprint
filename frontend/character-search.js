import { getI18n } from './i18n.js';
const API = '/api/plugins/tavern-sprint/catalog/characters';
const BRIDGE = '__tavernSprintCharacterSearch';
function waitForIndex(signal) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
        const timer = setTimeout(finish, 500);
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
    });
}
function tagKey(tags) {
    return JSON.stringify([...tags].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Async preparation is limited to native display boundaries; results() stays synchronous. */
export function createCharacterSearch({
    globals = globalThis,
    translate: t = getI18n(globals).t,
    fetchImpl = globalThis.fetch,
    getTagsList,
    wait = waitForIndex,
    onError = error => globals.toastr?.error(error.message, t('角色搜索失败'), { escapeHtml: true }),
} = {}) {
    const failure = (message, fields = {}) => Object.assign(new Error(t`角色搜索：${t(message)}`), fields);
    let states = new WeakMap(), knownFilters = new WeakSet(), disposed = false, tagsModule;
    const active = new Set();
    const queryFor = filter => filter.getFilterData('search');
    const tagsFor = characters => characters.map(character => ({
        id: character.avatar,
        names: getTagsList(character.avatar).map(tag => tag.name == null ? '' : String(tag.name)),
    }));
    const sameIds = (state, characters) => characters.length === state.ids.size && characters.every(character => state.ids.has(character.avatar));
    const current = (state, filter, characters) => !disposed && states.get(filter.fuzzySearchCaches) === state
        && queryFor(filter) === state.query && sameIds(state, characters)
        && state.key === tagKey(tagsFor(characters));

    async function request(state, headers) {
        const signal = state.controller.signal, body = JSON.stringify({ query: state.query, tags: state.tags });
        let retries = 0;
        while (true) {
            signal.throwIfAborted();
            const response = await fetchImpl(`${API}/search`, { method: 'POST', headers, body, signal, cache: 'no-store' });
            if (response.status === 409 && retries++ === 0) {
                const payload = await response.json();
                if (payload.code === 'CATALOG_CHANGED' || payload.code === 'CHARACTER_CHANGED') continue;
                throw failure('目录已变化，请刷新角色列表后重试', { status: 409, code: payload.code });
            }
            if (!response.ok) throw failure(response.status === 409 ? '目录已变化，请刷新角色列表后重试' : [429, 503].includes(response.status) ? '搜索服务忙碌或暂不可用，请稍后重试' : response.status === 413 ? '当前标签目录超过搜索请求上限，请使用原生角色读取' : t`读取失败 (${response.status})`, { status: response.status });
            let payload = await response.json();
            signal.throwIfAborted();
            if (response.status === 202) {
                while (true) {
                    if (payload.state === 'ready') break;
                    if (payload.state !== 'building') throw failure('角色索引构建失败');
                    await wait(signal); signal.throwIfAborted();
                    const status = await fetchImpl(`${API}/status`, { headers, signal, cache: 'no-store' });
                    if (!status.ok) throw failure(t`索引读取失败 (${status.status})`, { status: status.status });
                    payload = await status.json(); signal.throwIfAborted();
                }
                continue;
            }
            if (typeof payload.generation !== 'string' || payload.query !== state.query || !Array.isArray(payload.items)) throw failure('响应结构不兼容');
            const ids = new Set();
            for (const item of payload.items) {
                if (!item || !state.ids.has(item.id) || ids.has(item.id) || typeof item.score !== 'number' || !Number.isFinite(item.score)) throw failure('响应包含无效角色或分数');
                ids.add(item.id);
            }
            return { items: payload.items, generation: payload.generation };
        }
    }
    async function run(state, filter, characters, headers) {
        active.add(state.controller);
        try {
            if (!getTagsList) {
                tagsModule ??= import('/scripts/tags.js');
                getTagsList = (await tagsModule).getTagsList;
            }
            state.controller.signal.throwIfAborted();
            state.tags = tagsFor(characters); state.key = tagKey(state.tags);
            if (!current(state, filter, characters)) return false;
            const { items, generation } = await request(state, headers);
            if (!current(state, filter, characters)) return false;
            state.items = items; state.generation = generation; state.ready = true;
            return true;
        } catch (error) {
            if (state.controller.signal.aborted || disposed || states.get(filter.fuzzySearchCaches) !== state) return false;
            onError(error); throw error;
        } finally { state.pending = false; active.delete(state.controller); }
    }
    return {
        snapshot: () => ({ active: !disposed }),
        prepare(filter, characters, fuzzy, headers) {
            if (disposed) return Promise.resolve(false);
            const query = queryFor(filter), cache = filter.fuzzySearchCaches, previous = states.get(cache);
            knownFilters.add(cache);
            if (!fuzzy || !query) {
                previous?.controller.abort(); states.delete(cache); return Promise.resolve(true);
            }
            if (previous?.pending && previous.query === query && sameIds(previous, characters)
                && (!getTagsList || !previous.key || previous.key === tagKey(tagsFor(characters)))) return previous.promise;
            previous?.controller.abort();
            const state = { query, controller: new AbortController(), ids: new Set(characters.map(character => character.avatar)), pending: true, ready: false };
            states.set(cache, state);
            state.promise = run(state, filter, characters, headers);
            return state.promise;
        },
        cancel(filter) {
            const cache = filter.fuzzySearchCaches;
            states.get(cache)?.controller.abort();
            states.delete(cache);
        },
        isCurrent(filter, characters, fuzzy) {
            if (disposed) return false;
            if (!fuzzy || !queryFor(filter)) return true;
            const state = states.get(filter.fuzzySearchCaches);
            return Boolean(state?.ready && current(state, filter, characters));
        },
        results(query, characters, cache) {
            // External callers without a prepared native filter keep the public
            // native shallow-data contract, rather than receiving a fake full card.
            if (!cache || disposed || !knownFilters.has(cache)) return null;
            const state = states.get(cache);
            if (!state?.ready || state.query !== query || !sameIds(state, characters)) throw failure('正文搜索尚未完成');
            const indices = new Map(characters.map((character, index) => [character.avatar, index]));
            return state.items.map(({ id, score }) => ({ item: characters[indices.get(id)], refIndex: indices.get(id), score }))
                .sort((a, b) => a.score - b.score || a.refIndex - b.refIndex);
        },
        dispose() {
            disposed = true;
            for (const controller of active) controller.abort();
            active.clear(); states = new WeakMap(); knownFilters = new WeakSet();
        },
    };
}

export function activateCharacterSearch(globals = globalThis, options = {}) {
    globals[BRIDGE]?.dispose();
    const bridge = createCharacterSearch({ globals, ...options });
    globals[BRIDGE] = bridge;
    return bridge;
}
export function deactivateCharacterSearch(globals = globalThis) {
    globals[BRIDGE]?.dispose();
    delete globals[BRIDGE];
}
