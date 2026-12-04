import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { stripCharacterBehaviorConsumer } from './character-behavior-patch.js';

// Supported native implementations: changes to weights, matching or cache semantics require a new adapter.
const NATIVE_COMMON = `export function performFuzzySearch(type, data, keys, searchValue, fuzzySearchCaches = null) {
    // Check cache if provided
    if (fuzzySearchCaches) {
        const cache = fuzzySearchCaches[type];
        if (cache?.resultMap.has(searchValue)) {
            return cache.resultMap.get(searchValue);
        }
    }

    const fuse = new Fuse(data, {
        keys: keys,
        includeScore: true,
        ignoreLocation: true,
        useExtendedSearch: true,
        threshold: 0.2,
    });

    const results = fuse.search(searchValue);

    // Store in cache if provided
    if (fuzzySearchCaches) {
        fuzzySearchCaches[type].resultMap.set(searchValue, results);
    }
    return results;
}`;
const NATIVE_CHARACTERS = `export function fuzzySearchCharacters(searchValue, fuzzySearchCaches = null) {
    const keys = [
        { name: 'data.name', weight: 20 },
        { name: '#tags', weight: 10, getFn: (character) => getTagsList(character.avatar).map(x => x.name).join('||') },
        { name: 'data.description', weight: 3 },
        { name: 'data.mes_example', weight: 3 },
        { name: 'data.scenario', weight: 2 },
        { name: 'data.personality', weight: 2 },
        { name: 'data.first_mes', weight: 2 },
        { name: 'data.creator_notes', weight: 2 },
        { name: 'data.creator', weight: 1 },
        { name: 'data.tags', weight: 1 },
        { name: 'data.alternate_greetings', weight: 1 },
    ];

    return performFuzzySearch(fuzzySearchCategories.characters, characters, keys, searchValue, fuzzySearchCaches);
}`;

function failure(status, code) { return Object.assign(new Error(code), { status, code }); }
function requestTags(input) {
    if (!input || typeof input.query !== 'string' || !Array.isArray(input.tags)) throw failure(400, 'INVALID_CHARACTER_SEARCH');
    const tags = new Map();
    for (const entry of input.tags) {
        if (!entry || typeof entry.id !== 'string' || !Array.isArray(entry.names) || entry.names.some(name => typeof name !== 'string') || tags.has(entry.id)) {
            throw failure(400, 'INVALID_CHARACTER_SEARCH');
        }
        tags.set(entry.id, [...entry.names]);
    }
    return tags;
}

/** One service owns this coordinator across capability refreshes and users. */
export function createCharacterSearchCoordinator({ concurrency = 1, maxQueued = 8, maxConsumers = 32, maxEntries = 8, maxCacheBytes = 8 * 1024 * 1024, maxPendingBytes = 32 * 1024 * 1024 } = {}) {
    const jobs = new Map(), queue = [], cache = new Map(), running = new Set(), catalogIds = new WeakMap();
    let nextCatalogId = 0, active = 0, pendingBytes = 0, cacheBytes = 0, closed = false, engine, reader, epoch = 0;
    function settle(consumer, error, result) {
        consumer.signal?.removeEventListener('abort', consumer.abort);
        consumer.job.consumers.delete(consumer);
        if (error) consumer.reject(error); else consumer.resolve(result);
    }
    function retire(job, complete = false) {
        if (jobs.get(job.key) === job) jobs.delete(job.key);
        const index = queue.indexOf(job); if (index >= 0) queue.splice(index, 1);
        if (!job.retired && (!job.started || complete)) { pendingBytes -= job.bytes; job.retired = true; }
    }
    function cancel(job, error) {
        job.controller.abort(error); retire(job);
        for (const consumer of [...job.consumers]) settle(consumer, error);
    }
    function drain() {
        while (!closed && active < concurrency && queue.length) {
            const job = queue.shift(); active++; job.started = true;
            const task = Promise.resolve().then(() => {
                job.controller.signal.throwIfAborted();
                return job.compute(job.controller.signal, job.key);
            }).then(result => {
                retire(job);
                for (const consumer of [...job.consumers]) settle(consumer, null, result);
            }, error => {
                retire(job);
                for (const consumer of [...job.consumers]) settle(consumer, error);
            }).finally(() => { retire(job, true); active--; running.delete(task); drain(); });
            running.add(task);
        }
    }
    function invalidate(reason = failure(503, 'CHARACTER_SEARCH_RELOADED')) {
        epoch++; cache.clear(); cacheBytes = 0;
        for (const job of [...jobs.values()]) cancel(job, reason);
    }
    return {
        configure(Fuse, readCharacter) {
            if (engine && (engine !== Fuse || reader !== readCharacter)) invalidate();
            engine = Fuse; reader = readCharacter;
        },
        run(catalog, input, compute, { signal } = {}) {
            if (closed) return Promise.reject(failure(503, 'CHARACTER_SEARCH_CLOSED'));
            if (signal?.aborted) return Promise.reject(signal.reason);
            if (!catalogIds.has(catalog)) catalogIds.set(catalog, ++nextCatalogId);
            const key = JSON.stringify([catalogIds.get(catalog), input.query, [...input.tags].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)]);
            let job = jobs.get(key);
            if (!job) {
                const bytes = Buffer.byteLength(key);
                if (bytes > maxPendingBytes) return Promise.reject(failure(413, 'CHARACTER_SEARCH_TOO_LARGE'));
                if ((active >= concurrency && queue.length >= maxQueued) || pendingBytes + bytes > maxPendingBytes) return Promise.reject(failure(429, 'CHARACTER_SEARCH_BUSY'));
                job = { key, bytes, compute, controller: new AbortController(), consumers: new Set(), retired: false };
                jobs.set(key, job); queue.push(job); pendingBytes += bytes;
            }
            if (job.consumers.size >= maxConsumers) return Promise.reject(failure(429, 'CHARACTER_SEARCH_BUSY'));
            const result = new Promise((resolve, reject) => {
                const consumer = { job, signal, resolve, reject, abort: null };
                consumer.abort = () => {
                    settle(consumer, signal.reason);
                    if (!job.consumers.size) { cancel(job, signal.reason); drain(); }
                };
                job.consumers.add(consumer);
                signal?.addEventListener('abort', consumer.abort, { once: true });
            });
            drain(); return result;
        },
        cached(requestKey, generation) {
            const key = JSON.stringify([epoch, generation, requestKey]), entry = cache.get(key);
            if (!entry) return null;
            cache.delete(key); cache.set(key, entry); return entry.result;
        },
        remember(requestKey, generation, result) {
            const key = JSON.stringify([epoch, generation, requestKey]);
            const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(result.body));
            if (!maxEntries || bytes > maxCacheBytes) return result;
            const previous = cache.get(key); if (previous) { cacheBytes -= previous.bytes; cache.delete(key); }
            const immutable = Object.freeze({ status: result.status, body: Object.freeze({ ...result.body, items: Object.freeze(result.body.items.map(item => Object.freeze({ ...item }))) }) });
            cache.set(key, { bytes, result: immutable }); cacheBytes += bytes;
            while (cache.size > maxEntries || cacheBytes > maxCacheBytes) {
                const oldest = cache.keys().next().value; cacheBytes -= cache.get(oldest).bytes; cache.delete(oldest);
            }
            return immutable;
        },
        invalidate,
        dispose() {
            closed = true; invalidate(failure(503, 'CHARACTER_SEARCH_CLOSED'));
            return Promise.allSettled([...running]);
        },
    };
}

export function createCharacterSearchAdapter(Fuse, readCharacter, { coordinator = createCharacterSearchCoordinator() } = {}) {
    coordinator.configure(Fuse, readCharacter);
    return {
        supported: true, reason: '',
        async search(catalog, input, { signal } = {}) {
            signal?.throwIfAborted();
            const tags = requestTags(input), query = input.query;
            if (!query) throw failure(400, 'EMPTY_CHARACTER_SEARCH');
            return coordinator.run(catalog, { query: query, tags }, async (signal, requestKey) => {
                const snapshot = await catalog.searchSnapshot();
                signal.throwIfAborted();
                if (snapshot.status !== 200) return snapshot;
                const { generation, items } = snapshot.body;
                if (tags.size !== items.length || items.some(item => !tags.has(item.id))) throw failure(409, 'CATALOG_CHANGED');
                const cached = coordinator.cached(requestKey, generation);
                if (cached) return cached;
                const keys = [
                    { name: 'data.name', weight: 20 },
                    { name: '#tags', weight: 10, getFn: character => tags.get(character.avatar).join('||') },
                    { name: 'data.description', weight: 3 },
                    { name: 'data.mes_example', weight: 3 },
                    { name: 'data.scenario', weight: 2 },
                    { name: 'data.personality', weight: 2 },
                    { name: 'data.first_mes', weight: 2 },
                    { name: 'data.creator_notes', weight: 2 },
                    { name: 'data.creator', weight: 1 },
                    { name: 'data.tags', weight: 1 },
                    { name: 'data.alternate_greetings', weight: 1 },
                ];
                const matches = [];
                for (const { id, revision } of items) {
                    signal?.throwIfAborted();
                    await catalog.assertRevision(id, revision);
                    // Only one full card and its Fuse index are retained at a time.
                    const character = await readCharacter(id, catalog.directories, { shallow: false, throwOnReadError: true });
                    signal?.throwIfAborted();
                    if (!character || character.avatar !== id || !character.name) throw failure(422, 'INVALID_CHARACTER');
                    const fuse = new Fuse([character], { keys, includeScore: true, ignoreLocation: true, useExtendedSearch: true, threshold: 0.2 });
                    const result = fuse.search(query);
                    if (result.length) matches.push({ id, score: result[0].score });
                    await catalog.assertRevision(id, revision);
                    await yieldTurn();
                }
                signal?.throwIfAborted();
                await catalog.assertGeneration(generation);
                // Snapshot order breaks equal-score ties. The browser remaps ties to
                // its current array order before passing results to native filters.
                matches.sort((a, b) => a.score - b.score);
                signal.throwIfAborted();
                return coordinator.remember(requestKey, generation, { status: 200, body: { generation, query: query, items: matches } });
            }, { signal });
        },
    };
}

export async function loadCharacterSearchAdapter(root, { readCharacter, coordinator } = {}) {
    try {
        if (typeof readCharacter !== 'function') throw new Error('原生角色正文读取器不可用');
        const [powerUser, lib] = await Promise.all([
            fs.readFile(path.join(root, 'public/scripts/power-user.js'), 'utf8'),
            fs.readFile(path.join(root, 'public/lib.js'), 'utf8'),
        ]);
        const source = stripCharacterBehaviorConsumer(powerUser, 'public/scripts/power-user.js');
        if (!source.includes(NATIVE_COMMON) || !source.includes(NATIVE_CHARACTERS) || !lib.includes("import Fuse from 'fuse.js';")) {
            throw new Error('原生 Fuse 字段、权重或搜索选项无法适配');
        }
        const require = createRequire(path.join(root, 'package.json'));
        const resolved = await fs.realpath(require.resolve('fuse.js'));
        const { default: Fuse } = await import(pathToFileURL(resolved).href);
        const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(resolved), '../package.json'), 'utf8'));
        if (Fuse.version !== manifest.version) return { supported: false, requiresRestart: true, reason: 'Fuse 已更新；请重启酒馆以加载同一搜索实现' };
        if (typeof Fuse !== 'function' || typeof Fuse.prototype.search !== 'function') throw new Error('原生 Fuse 实现不可用');
        return createCharacterSearchAdapter(Fuse, readCharacter, { coordinator });
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}
