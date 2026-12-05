import { getI18n } from './i18n.js';
import { readConsent, acceptConsent, acceptDeployment, suspendConsentWorker, stopConsentFeatures, hasCurrentConsent } from './consent.js';
import { createConsentUi } from './consent-ui.js';

export async function bootConsent({ globals = globalThis, document = globals.document, activate = () => import('./index.js'), read = readConsent, suspend = suspendConsentWorker } = {}) {
    const context = globals.SillyTavern.getContext();
    const i18n = getI18n(globals);
    globals.__tavernSprintConsentAccepted = false;
    let recovery, state, started = false, requiresReload = false, checkedStartup = false;
    const ui = createConsentUi({document,i18n,onRetry:check,onRecovery:async()=>{
        const {createRecoveryUi}=await import('./recovery.js');
        recovery ||= createRecoveryUi({document,i18n,fetchImpl:globals.fetch.bind(globals),getHeaders:()=>context.getRequestHeaders()});
        await recovery.open();
    },onRetryDeployment:async()=>{await acceptDeployment({state,context,fetchImpl:globals.fetch.bind(globals)});await check();},onReload:()=>globals.location.reload(),onAccept:async()=>{
        try { state = await acceptConsent({state,context,fetchImpl:globals.fetch.bind(globals)}); }
        catch (error) { ui.setState({recoveryAvailable:state.isAdmin === true,deploymentRequired:state.mode === 'server' && !state.deploymentAccepted && state.isAdmin === true});throw error; }
        // Native startup consumers have already chosen their providers. A fresh
        // navigation is the only boundary that can safely enable all features.
        return state;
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
                    ui.setState({recoveryAvailable:state.isAdmin === true,confirmed:true,reloadRequired:true,error:'确认已保存。请刷新页面后启用 TavernSprint。'});
                    ui.open();return;
                }
                globals.__tavernSprintConsent = state;
                globals.__tavernSprintConsentAccepted = true;
                started = true;ui.removeLauncher();await activate();return;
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
