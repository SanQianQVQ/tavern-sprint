import { getI18n } from './i18n.js';
import { activateCharacterSearch } from './character-search.js';
const KEY = '__tavernSprintCharacterBackground';
const API = '/api/plugins/tavern-sprint/catalog/characters';
const validId = id => typeof id === 'string' && id.endsWith('.png') && !/[\/\\\0]/.test(id);

/** Establish the phase boundary before any extension initialization. */
export async function prepareCharacterBackground({ globals = globalThis } = {}) {
    if (globals[KEY]) return globals[KEY];
    const plan = await globals.__tavernSprintPlan?.catch(() => null);
    if (plan?.providers?.characterCatalog !== 'tavern' || plan?.capabilities?.characterCatalog?.supported !== true || plan.capabilities.characterCatalog.background !== true) return null;
    const controller = new AbortController(), deferred = [];
    let resolveReady, rejectReady;
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    ready.catch(() => {});
    const gate = {
        phase: 'preparing', complete: false, attached: false, extensionsDeferred: false, ready, controller,
        deferred, resolveReady, rejectReady, autoload: null, transactions: 0,
        async transaction(action) {
            controller.signal.throwIfAborted();
            gate.transactions++;
            try { return await action(); }
            finally { gate.transactions--; }
        },
        snapshot: () => ({ phase: gate.phase, complete: gate.complete, progress: gate.progress, inventoryCount: gate.inventory?.size ?? 0, loaded: gate.characters?.length ?? 0, error: gate.error, notice: gate.notice }),
        async finishStartup(loader) {
            if (!gate.complete) {
                await loader.hide();
                await gate.autoload;
                controller.signal.throwIfAborted();
                if (!gate.complete) {
                    gate.phase = 'interactive';
                    globals.dispatchEvent?.(new globals.CustomEvent('tavern-sprint:interactive', { detail: gate.snapshot() }));
                }
            }
            await ready;
            controller.signal.throwIfAborted();
            gate.extensionsDeferred = false;
            showProgress(gate, globals);
            try {
                for (const resume of deferred.splice(0)) await resume();
                controller.signal.throwIfAborted();
                gate.startupFinished = true;
                showProgress(gate, globals);
            } catch (error) {
                if (!controller.signal.aborted) { gate.error = error.message; showProgress(gate, globals); }
                throw error;
            }
        },
        dispose() { controller.abort(new DOMException('页面或账号已改变', 'AbortError')); rejectReady(controller.signal.reason); gate.cancelPending?.(controller.signal.reason); gate.panel?.remove(); gate.banner?.remove(); cleanup(); },
    };
    const originalFetch = globals.fetch;
    const watchedFetch = typeof originalFetch === 'function' ? async (input, init) => {
        const response = await originalFetch.call(globals, input, init);
        const url = new URL(typeof input === 'string' ? input : input.url, globals.location.href);
        if (url.origin === globals.location.origin && ['/api/users/login', '/api/users/logout'].includes(url.pathname) && response.ok) gate.dispose();
        return response;
    } : null;
    const cleanup = () => { unsubscribe(); globals.removeEventListener?.('pagehide', gate.dispose); if (watchedFetch && globals.fetch === watchedFetch) globals.fetch = originalFetch; };
    const i18n = getI18n(globals);
    const unsubscribe = i18n.subscribe(() => { gate.listVersion = null; if (gate.panel) showProgress(gate, globals); });
    void i18n.setLanguage(i18n.preference).catch(error => globals.console?.warn('[TavernSprint] Language pack unavailable', error));
    if (watchedFetch) globals.fetch = watchedFetch;
    globals.addEventListener?.('pagehide', gate.dispose, { once: true });
    globals[KEY] = gate;
    return gate;
}

export function deferCharacterExtensions(resume, { globals = globalThis } = {}) {
    const gate = globals[KEY];
    if (!gate || gate.complete) return false;
    gate.controller.signal.throwIfAborted();
    gate.extensionsDeferred = true; gate.deferred.push(resume);
    return true;
}

function showProgress(gate, globals) {
    const i18n = getI18n(globals), t = i18n.t;
    const document = globals.document;
    if (!document) return;
    if (!gate.panel) {
        const panel = document.createElement('section'); panel.id = 'tavern-sprint-character-background';
        panel.style.cssText = 'padding:10px;margin:6px;border:1px solid currentColor;border-radius:6px;';
        const status = document.createElement('p'); status.setAttribute('role', 'status');
        const details = document.createElement('details'), title = document.createElement('summary'); title.textContent = t('按角色文件优先准备');
        const search = document.createElement('input'); search.className = 'text_pole'; search.style.width = '100%'; search.placeholder = t('搜索角色文件名'); search.setAttribute('aria-label', t('搜索尚未准备的角色文件'));
        const list = document.createElement('div'); details.append(title, search, list); panel.append(status, details);
        (document.querySelector('#right-nav-panel') || document.body).prepend(panel);
        gate.panel = panel; gate.statusText = status; gate.pendingList = list; gate.pendingSearch = search;
        search.addEventListener('input', () => showProgress(gate, globals));
    }
    if (!gate.banner && !gate.startupFinished) {
        const banner = document.createElement('div'); banner.id = 'tavern-sprint-character-status';
        banner.style.cssText = 'display:flex;align-items:center;gap:.6rem;flex:0 0 auto;padding:.55rem .8rem;border-bottom:1px solid var(--SmartThemeBorderColor,#485362);background:var(--SmartThemeBlurTintColor,#202732);color:var(--SmartThemeBodyColor,#d6dce6);font-size:.9em;line-height:1.4;';
        const text = document.createElement('span'); text.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere;';
        const button = document.createElement('button'); button.type = 'button'; button.className = 'menu_button'; button.textContent = t('查看进度');
        button.style.cssText = 'flex:0 0 auto;width:auto;margin:0;padding:.4rem .6rem;';
        button.setAttribute('aria-controls', 'tavern-sprint-character-background');
        for (const type of ['mousedown', 'touchstart']) button.addEventListener(type, event => event.stopPropagation());
        button.addEventListener('click', () => {
            const drawer = document.querySelector('#right-nav-panel');
            if (drawer?.classList.contains('closedDrawer')) {
                // Progress belongs to the directory, not the current card's editor.
                // The native selector hides the editor synchronously before the
                // drawer becomes visible, avoiding layout of an unrelated huge card.
                if (document.querySelector('#rm_characters_block')?.style.display === 'none') document.querySelector('#rm_button_characters')?.click();
                document.querySelector('#rightNavHolder .drawer-toggle')?.click();
            }
            gate.panel.querySelector('details').open = true;
            gate.pendingSearch.focus({ preventScroll: true });
        });
        banner.append(text, button);
        (document.querySelector('#sheld') || document.body).prepend(banner);
        gate.banner = banner; gate.bannerText = text;
    }
    gate.panel.lang = i18n.locale; gate.panel.dir = i18n.direction;
    gate.panel.querySelector('summary').textContent = t('按角色文件优先准备');
    gate.pendingSearch.placeholder = t('搜索角色文件名');
    gate.pendingSearch.setAttribute('aria-label', t('搜索尚未准备的角色文件'));
    if (gate.banner) {
        gate.banner.lang = i18n.locale; gate.banner.dir = i18n.direction;
        gate.banner.querySelector('button').textContent = t('查看进度');
    }
    const count = `${gate.progress?.done ?? 0}/${gate.progress?.total ?? '…'}`;
    gate.statusText.textContent = t(gate.error) || (gate.notice ? t`${t(gate.notice)}。` : '') + (gate.complete ? (gate.startupFinished ? t('角色目录已完整加载，扩展已启动。') : t('角色目录已完整加载，正在启动扩展。')) : t`后台准备角色 ${count}。当前已准备角色可以聊天；列表和搜索尚未完整，扩展将在目录完成后自动启动。`);
    if (gate.startupFinished) gate.banner?.remove();
    else if (gate.banner) {
        gate.banner.dataset.state = gate.error ? 'error' : 'building';
        const text = t(gate.error) || (gate.complete ? t('目录已就绪 · 正在启动扩展') : t`角色准备 ${count} · 扩展稍后自动启动`);
        if (gate.bannerText.textContent !== text) gate.bannerText.textContent = text;
    }
    const text = gate.pendingSearch.value.toLocaleLowerCase();
    const listVersion = `${gate.inventoryVersion}:${gate.listRevision}:${gate.complete}:${gate.attached}:${text}`;
    if (gate.listVersion === listVersion) return;
    gate.listVersion = listVersion;
    gate.pendingList.replaceChildren();
    if (gate.complete || !gate.ensure) return;
    let shown = 0;
    for (const id of gate.inventory ?? []) {
        if (gate.hasCharacter(id) || !id.toLocaleLowerCase().includes(text)) continue;
        if (shown++ === 50) break;
        const button = document.createElement('button'); button.type = 'button'; button.className = 'menu_button'; button.textContent = t`准备文件：${id}`;
        button.addEventListener('click', async () => {
            button.disabled = true;
            try { await gate.ensure([id]); await gate.hooks.open(id); }
            catch (error) { gate.statusText.textContent = error.message; }
            finally { button.disabled = false; }
        });
        gate.pendingList.append(button);
    }
}

/** Returns only genuine summaries. The native consumer explicitly attaches the partial phase. */
export async function readBackgroundCharacterCatalog(init, { globals = globalThis, fetchImpl = globals.fetch, currentAvatar } = {}) {
    const t = getI18n(globals).t;
    const failure = message => new Error(t`角色后台索引：${t(message)}`);
    const gate = globals[KEY];
    if (!gate || gate.complete) return null;
    const signal = gate.controller.signal;
    const check = () => { signal.throwIfAborted(); init.signal?.throwIfAborted(); if (gate.terminalError) throw gate.terminalError; };
    // Before attachment these are the first real cards. Afterwards only revisions
    // and array indices are retained, never a second set of summary objects.
    const initial = new Map(), revisions = new Map(), indices = new Map();
    const pending = new Set(validId(currentAvatar) ? [currentAvatar] : []), waiters = new Set();
    let indexedLength = 0, offset = 0, last, wake;
    const rebuildIndices = () => {
        indices.clear();
        gate.characters?.forEach((character, index) => indices.set(character.avatar, index));
        indexedLength = gate.characters?.length ?? 0;
    };
    const lookup = id => {
        if (!gate.characters) return initial.get(id);
        if (indexedLength !== gate.characters.length) rebuildIndices();
        let index = indices.get(id);
        if (index !== undefined && gate.characters[index]?.avatar !== id) { rebuildIndices(); index = indices.get(id); }
        return index === undefined ? undefined : gate.characters[index];
    };
    gate.hasCharacter = id => Boolean(lookup(id));
    gate.charactersChanged = rebuildIndices;
    gate.characterReplaced = (index, avatar) => { indices.set(avatar, index); };
    gate.listRevision = 0;
    const pause = () => new Promise((resolve, reject) => {
        check();
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); wake = undefined; resolve(); };
        const aborted = () => { clearTimeout(timer); wake = undefined; reject(signal.reason); };
        const timer = setTimeout(done, 250); wake = done; signal.addEventListener('abort', aborted, { once: true });
    });
    function receive(payload) {
        if (!payload || (payload.inventory !== undefined && (!Array.isArray(payload.inventory) || payload.inventory.some(id => !validId(id)))) || typeof payload.inventoryVersion !== 'string' || !Array.isArray(payload.items) || !Number.isSafeInteger(payload.nextOffset) || typeof payload.complete !== 'boolean' || !Number.isSafeInteger(payload.readyCount) || payload.readyCount < 0) throw failure('不兼容的后台目录响应');
        if (payload.state === 'error') throw failure(payload.error || '构建失败，请重试');
        if (payload.inventoryVersion !== gate.inventoryVersion) {
            if (!payload.inventory) throw failure('角色清单版本缺失');
            const previousInventory = gate.inventory;
            gate.inventory = new Set(payload.inventory); gate.inventoryVersion = payload.inventoryVersion;
            // A queued priority is a request, not proof that the file still exists.
            // Retire deleted requests so they cannot prevent final confirmation.
            for (const id of pending) if (!gate.inventory.has(id)) pending.delete(id);
            if (previousInventory?.has(currentAvatar) && !gate.inventory.has(currentAvatar) && !lookup(currentAvatar)) gate.notice = '当前角色已移除';
        }
        gate.progress = payload.progress; offset = payload.nextOffset;
        let changed = 0;
        for (const item of payload.items) {
            if (!validId(item?.id) || typeof item.revision !== 'string' || item.summary?.avatar !== item.id || item.summary.shallow !== true || typeof item.summary.name !== 'string') throw failure('角色摘要不完整');
            const current = lookup(item.id);
            if (!current || revisions.get(item.id) !== item.revision) {
                if (!gate.characters) initial.set(item.id, item.summary);
                else if (!current) {
                    indices.set(item.id, gate.characters.length);
                    gate.characters.push(gate.hooks.normalize(item.summary)); indexedLength++;
                } else if (current.shallow) {
                    // Every native write goes through the same sanitizer, including
                    // an existing shallow card. A native hydrated card stays intact.
                    Object.assign(current, gate.hooks.normalize(item.summary));
                }
                changed++;
            }
            revisions.set(item.id, item.revision); pending.delete(item.id);
        }
        if (changed) gate.listRevision++;
        gate.invalid = new Set(payload.errors?.map(item => item.id) ?? []);
        for (const id of gate.invalid) pending.delete(id);
        last = payload;
        return changed;
    }
    async function request(finalize = false) {
        check();
        // Keep early interaction responsive; drain an already-built index in fewer pages.
        const limit = !finalize && last?.complete ? 100 : 12;
        const response = await fetchImpl(`${API}/bootstrap`, { ...init, method: 'POST', body: JSON.stringify({ priorityIds: [...pending].slice(0, 100), limit, offset, inventoryVersion: gate.inventoryVersion, finalize }), signal, cache: 'no-store', redirect: 'error' });
        check(); if (!response.ok) throw failure(t`读取失败 (${response.status})`);
        const payload = await response.json(); check(); const changed = receive(payload);
        return { response, changed };
    }
    let response;
    do {
        ({ response } = await request()); showProgress(gate, globals);
        if (validId(currentAvatar) && gate.inventory.has(currentAvatar) && !initial.has(currentAvatar) && !gate.invalid.has(currentAvatar)) await pause();
        else if (!initial.size && !last.complete) await pause();
        else break;
    } while (true);
    gate.ensure = async ids => {
        check();
        const wanted = [...new Set(ids)];
        const checkRemoved = () => {
            if (wanted.some(id => validId(id) && !gate.inventory.has(id))) throw failure('角色已移除，未修改群成员列表');
        };
        checkRemoved();
        // Legacy name-based members still need the complete native conversion.
        if (wanted.some(id => !validId(id) && !lookup(id))) {
            await gate.ready; check(); checkRemoved(); return;
        }
        const earlier = [...pending]; pending.clear();
        for (const id of wanted) if (!lookup(id)) pending.add(id);
        for (const id of earlier) pending.add(id);
        wake?.();
        while (wanted.some(id => !lookup(id))) {
            check(); checkRemoved();
            if (wanted.some(id => gate.invalid.has(id))) throw failure('群成员或所选角色卡无法读取，未修改成员列表');
            if (gate.complete) return;
            await new Promise((resolve, reject) => { check(); waiters.add({ resolve, reject }); });
        }
        check(); checkRemoved();
    };
    const settleWaiters = error => { for (const waiter of waiters) error ? waiter.reject(error) : waiter.resolve(); waiters.clear(); };
    gate.cancelPending = settleWaiters;
    gate.attach = async hooks => {
        check(); gate.hooks = hooks; gate.characters = hooks.characters; rebuildIndices(); initial.clear();
        gate.attached = true; gate.phase = 'indexing'; showProgress(gate, globals);
        const run = async () => {
            while (true) {
                if (last.complete && offset >= last.readyCount && !pending.size) {
                    await request(true); check(); settleWaiters();
                    if (last.manifest) {
                        if (!Array.isArray(last.manifest) || last.manifest.some(item => !validId(item.id) || typeof item.revision !== 'string')) throw failure('最终角色清单不兼容');
                        for (const item of last.manifest) if (!lookup(item.id) || revisions.get(item.id) !== item.revision) pending.add(item.id);
                        if (!pending.size) {
                            await hooks.commitComplete(last.manifest.map(item => item.id)); check(); rebuildIndices();
                            break;
                        }
                    }
                }
                const { changed } = await request(); check(); settleWaiters(); showProgress(gate, globals);
                if (changed) await hooks.render(); check();
                if (!last.complete) await pause();
            }
            activateCharacterSearch(globals, { fetchImpl });
            gate.complete = true; gate.phase = 'complete'; revisions.clear(); settleWaiters(); showProgress(gate, globals);
            await hooks.render(true); check(); gate.resolveReady();
        };
        run().catch(error => {
            gate.terminalError = error; gate.error = error.message; gate.phase = 'error';
            settleWaiters(error); gate.rejectReady(error);
            if (!signal.aborted) showProgress(gate, globals);
        });
    };
    return { response, data: [...initial.values()], background: gate };
}
