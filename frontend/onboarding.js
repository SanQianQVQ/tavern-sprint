const API = '/api/plugins/tavern-sprint/onboarding';
const SAVE_FAILED = '无法保存优化设置，请检查连接后重试。';
const STALE = '优化配置已变化，请核对后再确认。';
const PARTIAL = '保存未完成，部分接管设置可能已保存。请在刷新前重试。';
const ACCOUNT_CHANGED = '当前账号已变化，请重新打开页面。';

const LIBRARY_CONFIG = '/api/plugins/baibaoku/v1/fast-config';

async function captureLibraryTakeover(selected, {fetchImpl, headers, signal}) {
    const keys = [];
    if (selected.includes('characters')) keys.push('characterListAccelerationEnabled');
    if (selected.includes('settings')) keys.push('settingsAccelerationEnabled','lazyThemeLoadingEnabled');
    if (!keys.length) return;

    async function request(body) {
        signal.throwIfAborted();
        const response = await fetchImpl(LIBRARY_CONFIG, {
            method:body ? 'POST' : 'GET', headers, signal, cache:'no-store',
            ...(body && {body:JSON.stringify(body)}),
        });
        signal.throwIfAborted();
        if (!response.ok) throw new Error(SAVE_FAILED);
        const result = await response.json();
        signal.throwIfAborted();
        if (result?.ok !== true) throw new Error(SAVE_FAILED);
        return result.data;
    }

    const previous = await request();
    if (keys.some(key=>typeof previous?.[key] !== 'boolean')) throw new Error(SAVE_FAILED);
    const attempted = new Set();
    return {
        fetch(url, init) {
            // Reconciliation writes each selected unit separately; only undo units it reached.
            const body = JSON.parse(init.body);
            for (const key of keys) if (Object.hasOwn(body,key)) attempted.add(key);
            return fetchImpl(url,init);
        },
        async restore() {
            if (!attempted.size) return;
            const values = Object.fromEntries([...attempted].map(key=>[key,previous[key]]));
            const current = await request();
            if (Object.entries(values).every(([key,value])=>current?.[key] === value)) return;
            const restored = await request(values);
            if (Object.entries(values).some(([key,value])=>restored?.[key] !== value)) throw new Error(SAVE_FAILED);
        },
    };
}

export async function offerOnboarding({
    globals = globalThis, document = globals.document, context, i18n, scope,
    onShow = () => {}, onDismiss, registry, loadRegistry = () => import('/scripts/extensions.js'),
    loadNative = () => import('/script.js'), createUi,
}) {
    const lifetime = new globals.AbortController();
    const { signal } = lifetime;
    const abort = () => lifetime.abort();
    globals.addEventListener('pagehide', abort, { once:true, signal });
    const runtimeSignal = globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal;
    if (runtimeSignal?.aborted) abort();
    else runtimeSignal?.addEventListener('abort', abort, { once:true, signal });

    const request = async (path, body) => {
        signal.throwIfAborted();
        const response = await globals.fetch(API + path, {
            method:body ? 'POST' : 'GET', headers:context.getRequestHeaders(), cache:'no-store', signal,
            ...(body && {body:JSON.stringify(body)}),
        });
        signal.throwIfAborted();
        if (!response.ok) {
            const problem = await response.json().catch(()=>null);
            signal.throwIfAborted();
            throw Object.assign(new Error(problem?.code === 'ONBOARDING_PARTIAL' ? PARTIAL : SAVE_FAILED), {status:response.status});
        }
        const result = await response.json();
        signal.throwIfAborted();
        return result;
    };

    const read = async (forApply = false) => {
        const snapshot = await request(forApply ? '?forApply=1' : '');
        if (snapshot.scope !== scope) throw new Error(ACCOUNT_CHANGED);
        return snapshot;
    };

    let ui;
    let shown = false;
    try {
        let snapshot = await read();
        if (snapshot.offered) return;
        const [{ buildOnboardingPlan, onboardingChanges, reconcileOnboardingTakeovers }, currentRegistry] = await Promise.all([
            import('./onboarding-choices.js'), registry ?? loadRegistry(),
        ]);
        registry = currentRegistry;
        const build = current => buildOnboardingPlan({...current, globals, document, registry});
        let plan = build(snapshot);
        if (!plan.features.length && !plan.takeovers.some(item => item.available)
            && !Object.values(plan.transfers).some(Boolean)) return;
        createUi ??= (await import('./onboarding-ui.js')).createOnboardingUi;
        if (!(await request('/claim', {scope})).claimed) return;

        ui = createUi({document, i18n, onReload:()=>globals.location.reload(), onClose:()=>{ abort(); onDismiss?.(); }, onApply:async selectedIds => {
            const fresh = await read(true);
            const nextPlan = build(fresh);
            if (Object.keys(snapshot.providers).some(key=>snapshot.providers[key] !== fresh.providers[key])
                || plan.fingerprint !== nextPlan.fingerprint) {
                snapshot = fresh;
                plan = nextPlan;
                ui.update(plan);
                throw new Error(STALE);
            }

            const changes = onboardingChanges(plan, selectedIds);
            const companionIds = selectedIds.filter(id=>id!=='upload');
            const transfers = {...plan.transfers,takeOverChat:selectedIds.includes('upload')};
            let confirmedSave;
            if (selectedIds.includes('avatars') || selectedIds.includes('rendering')) {
                const native = await loadNative();
                signal.throwIfAborted();
                if (typeof native.tavernSprintSaveSettingsConfirmed !== 'function') {
                    throw new Error('当前页面无法确认酒馆设置已保存。请刷新后重试。');
                }
                confirmedSave = native.tavernSprintSaveSettingsConfirmed;
            }

            let ownership;
            if (companionIds.length) {
                const { captureCompanionOwnership } = await import('./startup.js');
                signal.throwIfAborted();
                const selectedOwners = Object.assign({}, ...companionIds.map(id=>plan.takeoverTargets[id]));
                ownership = captureCompanionOwnership(selectedOwners, {globals});
            }
            const fetchImpl = globals.fetch.bind(globals);
            const library = await captureLibraryTakeover(companionIds,{fetchImpl,headers:context.getRequestHeaders(),signal});
            let nativeSaved = false;
            try {
                await reconcileOnboardingTakeovers(plan, companionIds, {
                    context, globals, signal, fetchImpl:library?.fetch ?? fetchImpl,
                    saveNative:confirmedSave && (async saveSignal => {
                        await confirmedSave(saveSignal);
                        nativeSaved = true;
                    }),
                });
                const saved = await request('/apply', {scope,expectedProviders:fresh.providers,changes,
                    ...(Object.values(transfers).some(Boolean) && {transfers})});
                if (saved.scope !== scope || Object.entries(changes).some(([key,value])=>saved.providers?.[key] !== value)
                    || (transfers.upload && (!saved.uploadCompression?.configured || saved.uploadCompression.policy?.mode === 'native'))
                    || (transfers.takeOverChat && !saved.uploadCompression?.policy?.takeOverChat)
                    || (transfers.download && !saved.compression?.configured)) {
                    throw new Error(SAVE_FAILED);
                }
                globals.dispatchEvent(new globals.CustomEvent('tavern-sprint:onboarding-saved', {detail:saved}));
            } catch (error) {
                if (signal.aborted) throw error;
                const restoreFailures = [];
                try {
                    ownership?.restore({signal});
                    if (nativeSaved) await confirmedSave(signal);
                } catch (restoreError) { restoreFailures.push(restoreError); }
                try { await library?.restore(); }
                catch (restoreError) { restoreFailures.push(restoreError); }
                if (restoreFailures.length) throw new Error(PARTIAL, {cause:new AggregateError([error,...restoreFailures])});
                if (error.status === 409) throw new Error(STALE, {cause:error});
                throw error;
            }
        }});
        signal.addEventListener('abort', ()=>ui.close(), {once:true});
        onShow();
        ui.open(plan);
        shown = true;
        return true;
    } catch (error) {
        // An older server has no onboarding route. Do not interfere with its existing consent flow.
        if (!signal.aborted && error.status !== 404) throw error;
    } finally {
        if (!shown) abort();
    }
}
