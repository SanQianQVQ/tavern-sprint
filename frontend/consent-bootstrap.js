import { getI18n } from './i18n.js';
import { readConsent, acceptConsent, acceptDeployment, suspendConsentWorker, stopConsentFeatures, hasCurrentConsent } from './consent.js';
import { createConsentUi, offerCocktailCompatibilityNotice } from './consent-ui.js';

export async function bootConsent({ globals = globalThis, document = globals.document, activate = () => import('./index.js'), read = readConsent, suspend = suspendConsentWorker, loadOnboarding = () => import('./onboarding.js'), loadRegistry = () => import('/scripts/extensions.js'), loadUser = () => import('/scripts/user.js') } = {}) {
    const context = globals.SillyTavern.getContext();
    const i18n = getI18n(globals);
    globals.__tavernSprintConsentAccepted = false;
    let recovery, state, started = false, requiresReload = false, checkedStartup = false, scheduledScope;
    const awaitingOnboarding = '确认已保存。正在检查可开启的优化…';
    function showSavedConsent() {
        ui.setState({recoveryAvailable:state.isAdmin === true,confirmed:true,reloadRequired:true,error:'确认已保存。请刷新页面后启用 TavernSprint。'});
    }
    function afterAppReady(task) {
        const readyEvent = context.eventTypes?.APP_READY;
        if (!readyEvent || !context.eventSource?.once) return false;
        // APP_READY replays for late subscribers. Keep optional UI out of host initialization.
        context.eventSource.once(readyEvent, () => {
            const run = () => { void Promise.resolve().then(task).catch(error => globals.console.warn('[TavernSprint]',error)); };
            if (typeof globals.requestIdleCallback === 'function') globals.requestIdleCallback(run, {timeout:1500});
            else globals.setTimeout(run, 0);
        });
        return true;
    }

    function scheduleOnboarding(onNoOffer, onDismiss) {
        if (state?.mode !== 'server' || !hasCurrentConsent(state) || scheduledScope === state.scope) return false;
        const scope = state.scope;
        const scheduled = afterAppReady(async () => {
            if (state?.scope !== scope || !hasCurrentConsent(state)) return;
            let shown = false;
            try {
                const { offerOnboarding } = await loadOnboarding();
                if (state?.scope !== scope || !hasCurrentConsent(state)) return;
                shown = await offerOnboarding({globals, document, context, i18n, scope, onShow:()=>ui.close(), onDismiss});
            } finally {
                if (!shown && state?.scope === scope && hasCurrentConsent(state)) onNoOffer?.();
            }
        });
        if (scheduled) scheduledScope = scope;
        return scheduled;
    }

    const ui = createConsentUi({document,i18n,onRetry:check,onRecovery:async()=>{
        const {createRecoveryUi}=await import('./recovery.js');
        recovery ||= createRecoveryUi({document,i18n,fetchImpl:globals.fetch.bind(globals),getHeaders:()=>context.getRequestHeaders()});
        await recovery.open();
    },onRetryDeployment:async()=>{await acceptDeployment({state,context,fetchImpl:globals.fetch.bind(globals)});await check();},onReload:()=>globals.location.reload(),onAccept:async()=>{
        try { state = await acceptConsent({state,context,fetchImpl:globals.fetch.bind(globals)}); }
        catch (error) { ui.setState({recoveryAvailable:state.isAdmin === true,deploymentRequired:state.mode === 'server' && !state.deploymentAccepted && state.isAdmin === true});throw error; }
        // Native startup consumers have already chosen their providers. A fresh
        // navigation is the only boundary that can safely enable all features.
        return {...state,onboardingPending:scheduleOnboarding(showSavedConsent)};
    }});
    globals.__tavernSprintShowTerms = () => { ui.setState({confirmed:started,recoveryAvailable:state?.isAdmin === true});ui.open(); };
    async function check() {
        try {
            await i18n.setLanguage(i18n.preference);
            if (!checkedStartup) {
                checkedStartup = true;
                if (globals.__tavernSprintPlan) requiresReload ||= !hasCurrentConsent((await globals.__tavernSprintPlan.catch(() => null))?.consent);
            }
            state = await read({context,fetchImpl:globals.fetch.bind(globals)});
            if (state.accepted) {
                if (state.mode === 'server' && state.activation?.state !== 'active') {
                    requiresReload = true;
                    await stopConsentFeatures(globals);await suspend(globals);
                    ui.setState({recoveryAvailable:state.isAdmin === true,reason:state.activation?.reason,confirmed:true,disabled:true,reloadRequired:true,retryDeployment:state.isAdmin === true && state.activation?.state === 'failed',error:state.activation?.requiresRestart ? '确认已保存。请先重启酒馆服务器，再刷新页面启用 TavernSprint。' : '部署尚未启用。请管理员检查服务器状态后重试。'});
                    ui.open();return;
                }
                if (requiresReload) {
                    if (scheduleOnboarding(showSavedConsent)) {
                        ui.setState({recoveryAvailable:state.isAdmin === true,confirmed:true,error:awaitingOnboarding});
                    } else showSavedConsent();
                    ui.open();return;
                }
                const consent = state;
                globals.__tavernSprintConsent = consent;
                globals.__tavernSprintConsentAccepted = true;
                started = true;ui.removeLauncher();
                const activation = Promise.resolve(activate());
                const afterWelcome = () => {
                    void activation.then(() => offerCocktailCompatibilityNotice({
                        globals, document, i18n, consent, loadRegistry, loadUser,
                        signal:globals[Symbol.for('tavern-sprint.runtime')]?.configurationSignal,
                        isCurrent:()=>globals.__tavernSprintConsent === consent && globals.__tavernSprintConsentAccepted === true,
                    })).catch(error => globals.console.warn('[TavernSprint]',error));
                };
                if (consent.mode === 'server') scheduleOnboarding(afterWelcome, afterWelcome);
                else afterAppReady(afterWelcome);
                await activation;
                return;
            }
            requiresReload = true;
            await stopConsentFeatures(globals);
            const retirement = await suspend(globals);
            const error = retirement.reloadRequired ? '旧版资源缓存仍控制本页。请刷新页面以停止旧版接管，再阅读并确认条款。'
                : state.mode === 'server' && !state.deploymentAccepted ? state.isAdmin === true ? '管理员请分别确认全站部署与本人使用；两项均不会默认勾选。' : '管理员尚未确认部署条款，请联系管理员后重试。' : '';
            ui.setState({recoveryAvailable:state.isAdmin === true,reason:state.activation?.state === 'failed' ? state.activation.reason : '',error:state.activation?.state === 'failed' ? '部署尚未启用。请管理员检查服务器状态后重试。' : error,retryDeployment:state.isAdmin === true && state.activation?.state === 'failed',disabled:retirement.reloadRequired || state.mode === 'server' && !state.deploymentAccepted && state.isAdmin !== true,reloadRequired:retirement.reloadRequired,deploymentRequired:state.mode === 'server' && !state.deploymentAccepted && state.isAdmin === true});
        } catch (error) {
            requiresReload = true;
            await stopConsentFeatures(globals);
            const retirement = await suspend(globals).catch(()=>({reloadRequired:true}));
            ui.setState({error:error.message,disabled:true,reloadRequired:retirement.reloadRequired});
        }
        ui.open();
    }
    await check();
    return ui;
}
