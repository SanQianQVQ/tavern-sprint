import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TERMS_VERSION } from '../shared/terms.js';
const load = () => import('../frontend/consent.js');
const accepted = {activation:{state:'active',requiresRestart:false},version:TERMS_VERSION,accepted:true,deploymentAccepted:true,scope:'alice'};
test('only exact current per-account server consent activates', async () => {
    const {readConsent}=await load();
    for (const [status,expected] of [[accepted,true],[{...accepted,version:'old'},false],[{...accepted,accepted:false},false],[{...accepted,deploymentAccepted:false},false]]) {
        const result=await readConsent({fetchImpl:async()=>Response.json(status),context:{extensionSettings:{}}});
        assert.equal(result.accepted,expected);
    }
});
test('frontend-only is established only by both endpoints being absent',async()=>{
    const {readConsent}=await load();
    const context={extensionSettings:{tavernSprint:{consent:{version:TERMS_VERSION,accepted:true,acceptedAt:new Date().toISOString()}}}};
    assert.equal((await readConsent({context,fetchImpl:async()=>new Response('',{status:404})})).accepted,true);
    for(const status of [200,401,503]) await assert.rejects(readConsent({context,fetchImpl:async url=>url.endsWith('/consent')?new Response('',{status:404}):Response.json({}, {status})}));
    assert.equal((await readConsent({context:{extensionSettings:{}},fetchImpl:async()=>new Response('',{status:404})})).accepted,false);
});
test('failed native persistence rolls back account consent and never enables',async()=>{
    const {acceptConsent}=await load(); const context={extensionSettings:{tavernSprint:{providers:{}}}};
    await assert.rejects(acceptConsent({state:{mode:'frontend'},context,saveNative:async()=>{throw Error('disk');}}),/disk/);
    assert.equal(context.extensionSettings.tavernSprint.consent,undefined);
    await acceptConsent({state:{mode:'frontend'},context,saveNative:async()=>{}});
    assert.equal(context.extensionSettings.tavernSprint.consent.version,TERMS_VERSION);
});
test('server confirmation cannot be replaced by local settings and stale response fails',async()=>{
    const {acceptConsent}=await load(); const context={extensionSettings:{},getRequestHeaders:()=>({'X-CSRF-Token':'token'})};
    await assert.rejects(acceptConsent({state:{mode:'server',...accepted},context,fetchImpl:async()=>Response.json({...accepted,accepted:false})}));
    const result=await acceptConsent({state:{mode:'server',...accepted},context,fetchImpl:async(_url,options)=>{assert.equal(options.headers['X-CSRF-Token'],'token');assert.deepEqual(JSON.parse(options.body),{version:TERMS_VERSION,accepted:true});return Response.json(accepted);}});
    assert.equal(result.accepted,true);
});
test('consent dialog starts unchecked, decline and Escape preserve native access, then can reopen',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');
    const dom=new JSDOM('<body><div id="extensions_settings2"></div></body>'); const {document,Event}=dom.window;
    let saved=0;const ui=createConsentUi({document,i18n:{t:value=>value,direction:'ltr',locale:'zh-CN'},onAccept:async()=>{saved++;}});
    ui.open();assert.equal(document.querySelector('.ts-consent-body a'),null);assert.equal(document.querySelector('.ts-consent-check').checked,false);assert.equal(document.querySelector('.ts-consent-accept').disabled,true);
    document.querySelector('.ts-consent-decline').click();assert.equal(saved,0);assert.equal(document.querySelector('dialog').hasAttribute('open'),false);
    document.querySelector('.ts-consent-reopen').click();assert.equal(document.querySelector('dialog').hasAttribute('open'),true);
    document.querySelector('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));assert.equal(saved,0);assert.equal(document.querySelector('dialog').hasAttribute('open'),false);
    dom.window.close();
});

test('accepted click saves but does not activate the running page',async()=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body><div id="extensions_settings2"></div></body>',{url:'https://st.test/'});
    const w=dom.window;let activated=0,posts=0;
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});
    w.SillyTavern={getContext:()=>({extensionSettings:{},getRequestHeaders:()=>({'Content-Type':'application/json'})})};
    w.fetch=async()=>{posts++;return Response.json(accepted);};
    await bootConsent({globals:w,read:async()=>({...accepted,accepted:false,mode:'server'}),suspend:async()=>({reloadRequired:false}),activate:async()=>{activated++;}});
    assert.equal(activated,0);const checkbox=w.document.querySelector('.ts-consent-check');checkbox.checked=true;checkbox.dispatchEvent(new w.Event('change'));
    w.document.querySelector('.ts-consent-accept').click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(posts,1);assert.equal(activated,0);assert.equal(w.__tavernSprintConsentAccepted,false);assert.equal(w.document.querySelector('.ts-consent-reload').hidden,false);
    dom.window.close();
});
test('bootstrap returns without user interaction and existing exact consent activates once',async()=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js'); const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'});const w=dom.window;let calls=0;
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});w.fetch=async()=>Response.json({});w.SillyTavern={getContext:()=>({extensionSettings:{}})};
    await bootConsent({globals:w,read:async()=>accepted,activate:async()=>{calls++;}});assert.equal(calls,1);assert.equal(w.__tavernSprintConsentAccepted,true);assert.equal(w.document.querySelector('dialog').open,false);
    dom.window.close();
});
test('retry after initial refusal requires reload even when another page accepted',async()=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window;let reads=0,activated=0;
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});w.fetch=async()=>Response.json({});w.SillyTavern={getContext:()=>({extensionSettings:{}})};
    await bootConsent({globals:w,read:async()=>{if(!reads++)throw Error('offline');return accepted;},suspend:async()=>({reloadRequired:false}),activate:async()=>{activated++;}});
    w.document.querySelector('.ts-consent-retry').click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(activated,0);assert.equal(w.document.querySelector('.ts-consent-reload').hidden,false);assert.equal(w.__tavernSprintConsentAccepted,false);dom.window.close();
});
test('verification failure stops existing plugin work without deleting private data',async()=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window;const calls=[];
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});w.fetch=async()=>Response.json({});w.SillyTavern={getContext:()=>({extensionSettings:{}})};
    w.__tavernSprintPrivateData={dispose:options=>calls.push(options)};w.__tavernSprintHelperHtml=true;
    await bootConsent({globals:w,read:async()=>{throw Error('offline');},suspend:async()=>({reloadRequired:false})});
    assert.deepEqual(calls,[undefined]);assert.equal(w.__tavernSprintHelperHtml,false);dom.window.close();
});
test('legacy worker retirement unregisters only TavernSprint and requires a reload',async()=>{
    const {suspendConsentWorker}=await load();let ours=0,other=0;
    const worker={scriptURL:'https://st.test/api/plugins/tavern-sprint/asset-worker.js',postMessage(_message,ports){ports[0].deliver({ok:true});}};
    const globals={location:{href:'https://st.test/'},MessageChannel:class{constructor(){this.port1={close(){}};this.port2={deliver:data=>this.port1.onmessage({data})};}},navigator:{serviceWorker:{controller:worker,getRegistrations:async()=>[{active:worker,unregister:async()=>{ours++;}},{active:{scriptURL:'https://st.test/other.js'},unregister:async()=>{other++;}}]}}};
    assert.deepEqual(await suspendConsentWorker(globals),{reloadRequired:true});assert.equal(ours,1);assert.equal(other,0);
    worker.postMessage=(_message,ports)=>ports[0].deliver({ok:true,consentVersion:TERMS_VERSION});
    assert.deepEqual(await suspendConsentWorker(globals),{reloadRequired:false});assert.equal(ours,1);
});
test('entry module never awaits the consent dialog or directly imports the optimizer',async()=>{
    const fs=await import('node:fs/promises');const source=await fs.readFile(new URL('../frontend/consent-entry.js',import.meta.url),'utf8');
    assert.equal(JSON.parse(await fs.readFile(new URL('../manifest.json',import.meta.url),'utf8')).js,'frontend/consent-entry.js');
    assert.match(source,/void bootConsent\(\)/);assert.doesNotMatch(source,/^\s*(?:const .*?=\s*)?await /m);assert.doesNotMatch(source,/from ['"]\.\/index\.js/);
});
test('frontend-only native save requires an observed successful persistence response',async()=>{
    const {saveNativeConsent}=await load();
    for(const successful of [true,false]) {
        const context={extensionSettings:{tavernSprint:{consent:{version:TERMS_VERSION,accepted:true}}}};
        const original=async()=>Response.json({result:successful?'ok':'error'});const globals={fetch:original,location:{origin:'https://st.test'},crypto};
        const invoke=()=>saveNativeConsent({context,globals,importNative:async()=>({saveSettings:async()=>globals.fetch('https://st.test/api/settings/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({extension_settings:context.extensionSettings})})})});
        if(successful)await invoke();else await assert.rejects(invoke());assert.equal(globals.fetch,original);
    }
});
test('native administrator confirms deployment before personal consent; partial success is retained honestly',async()=>{
    const {acceptConsent}=await load();const state={...accepted,accepted:false,deploymentAccepted:false,isAdmin:true,mode:'server'};
    const context={extensionSettings:{},getRequestHeaders:()=>({'X-CSRF-Token':'test'})};const calls=[];
    await assert.rejects(acceptConsent({state,context,fetchImpl:async url=>{calls.push(url);return url.endsWith('/deployment')?Response.json({...state,deploymentAccepted:true}):new Response('',{status:500});}}),/部署确认已保存/);
    assert.deepEqual(calls,['/api/plugins/tavern-sprint/consent/deployment','/api/plugins/tavern-sprint/consent']);assert.equal(state.deploymentAccepted,true);assert.equal(state.accepted,false);
    const retry=[];await acceptConsent({state,context,fetchImpl:async url=>{retry.push(url);return Response.json(accepted);}});assert.deepEqual(retry,['/api/plugins/tavern-sprint/consent']);
    await assert.rejects(acceptConsent({state:{...state,deploymentAccepted:false,isAdmin:false},context,fetchImpl:async()=>{throw Error('must not request');}}),/管理员尚未确认/);
});
test('deployment administrator must check both independent acknowledgments',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');const dom=new JSDOM('<body></body>'),{document,Event}=dom.window;
    const ui=createConsentUi({document,i18n:{t:value=>value,direction:'ltr',locale:'zh-CN'},onAccept:async()=>{}});ui.setState({deploymentRequired:true});ui.open();
    const deployment=document.querySelector('.ts-consent-deployment-check'),personal=document.querySelector('.ts-consent-check'),accept=document.querySelector('.ts-consent-accept');
    assert.ok(deployment);assert.equal(deployment.checked,false);assert.equal(personal.checked,false);personal.checked=true;personal.dispatchEvent(new Event('change'));assert.equal(accept.disabled,true);deployment.checked=true;deployment.dispatchEvent(new Event('change'));assert.equal(accept.disabled,false);dom.window.close();
});
test('explicit agreement is required on every opening and unchecking disables confirmation',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');
    const dom=new JSDOM('<body></body>'),{document,Event}=dom.window;
    let saves=0;
    const ui=createConsentUi({document,i18n:{t:value=>value,direction:'ltr',locale:'zh-CN'},onAccept:async()=>{saves++;}});
    ui.open();
    const check=document.querySelector('.ts-consent-check'),button=document.querySelector('.ts-consent-accept');
    assert.equal(document.querySelector('.ts-consent-personal span').textContent,'我已阅读并同意上述条款。');
    assert.equal(button.textContent,'确认');
    assert.equal(check.checked,false);assert.equal(button.disabled,true);
    button.dispatchEvent(new Event('click'));assert.equal(saves,0);
    check.click();assert.equal(button.disabled,false);
    check.click();assert.equal(button.disabled,true);
    button.dispatchEvent(new Event('click'));assert.equal(saves,0);
    check.click();document.querySelector('.ts-consent-decline').click();ui.open();
    assert.equal(check.checked,false);assert.equal(button.disabled,true);
    check.click();button.click();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(saves,1);dom.window.close();
});
test('dialog language defaults to automatic and can return to following Tavern or browser',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window;
    w.localStorage.setItem('language','zh-TW');
    const i18n=createI18n({globals:w,loadLocale:async()=>({})});await i18n.setLanguage('auto');
    const ui=createConsentUi({document:w.document,i18n,onAccept:async()=>{}});ui.open();
    const select=w.document.querySelector('.ts-consent-language');
    assert.equal(select.value,'auto');assert.equal(w.document.querySelector('dialog').lang,'zh-TW');
    assert.equal(w.document.querySelector('.ts-consent-language-label'),null);
    assert.equal(select.getAttribute('aria-label'),'插件语言');
    select.value='en';select.dispatchEvent(new w.Event('change'));await new Promise(resolve=>setImmediate(resolve));
    assert.equal(i18n.preference,'en');assert.equal(select.value,'en');
    select.value='auto';select.dispatchEvent(new w.Event('change'));await new Promise(resolve=>setImmediate(resolve));
    assert.equal(select.value,'auto');assert.equal(i18n.locale,'zh-TW');
    assert.equal(w.localStorage.getItem('tavernSprint.language'),'auto');
    dom.window.close();
});
test('persisted consent pending server restart is saved successfully but cannot activate',async()=>{
    const {hasCurrentConsent,readConsent,acceptConsent}=await load();const pending={...accepted,activation:{state:'restart-required',requiresRestart:true}};
    assert.equal(hasCurrentConsent(pending),false);assert.equal((await readConsent({fetchImpl:async()=>Response.json(pending),context:{}})).accepted,true);
    assert.equal((await acceptConsent({state:{...pending,mode:'server'},context:{getRequestHeaders:()=>({})},fetchImpl:async()=>Response.json(pending)})).accepted,true);
});
test('a failed deployment preparation can be retried by the same native administrator',async()=>{
    const {acceptDeployment}=await load();const state={...accepted,mode:'server',isAdmin:true,activation:{state:'failed',requiresRestart:false}};
    let calls=0;await acceptDeployment({state,context:{getRequestHeaders:()=>({'X-CSRF-Token':'test'})},fetchImpl:async(url,options)=>{calls++;assert.equal(url,'/api/plugins/tavern-sprint/consent/deployment');assert.equal(options.method,'POST');return Response.json({...state,activation:{state:'restart-required',requiresRestart:true}});}});
    assert.equal(calls,1);assert.equal(state.activation.state,'restart-required');
    await assert.rejects(acceptDeployment({state:{...state,isAdmin:false},context:{},fetchImpl:()=>assert.fail('non-admin request')}));
});

test('server installation does not treat frontend-only receipt as server account or deployment consent',async()=>{
    const {readConsent}=await load();
    const context={extensionSettings:{tavernSprint:{consent:{version:TERMS_VERSION,accepted:true,acceptedAt:new Date().toISOString()}}}};
    const state=await readConsent({context,fetchImpl:async()=>Response.json({...accepted,accepted:false,deploymentAccepted:false})});
    assert.equal(state.mode,'server');assert.equal(state.accepted,false);assert.equal(state.deploymentAccepted,false);
});

test('consent dialog displays activation failure detail as text and clears it after successful retry',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');
    const dom=new JSDOM('<body></body>'),{document}=dom.window;
    const reason='UPDATE_LOCK_BUSY: <img src=x onerror=alert(1)>';
    const ui=createConsentUi({document,i18n:{t:value=>value,direction:'ltr',locale:'zh-CN'},onAccept:async()=>({...accepted,isAdmin:true,activation:{state:'failed',reason}})});
    ui.open();document.querySelector('.ts-consent-check').click();document.querySelector('.ts-consent-accept').click();
    await new Promise(resolve=>setImmediate(resolve));
    const detail=document.querySelector('.ts-consent-reason');
    assert.equal(detail?.textContent,reason);assert.equal(detail.hidden,false);assert.equal(detail.querySelector('img'),null);
    assert.equal(document.querySelector('.ts-consent-deployment-retry').hidden,false);
    ui.setState({confirmed:true,reloadRequired:true});assert.equal(detail.hidden,true);assert.equal(detail.textContent,'');
    dom.window.close();
});

test('startup shows the returned activation reason without requiring another agreement',async()=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window;
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});
    w.SillyTavern={getContext:()=>({extensionSettings:{}})};w.fetch=async()=>Response.json({});
    await bootConsent({globals:w,read:async()=>({...accepted,mode:'server',isAdmin:true,activation:{state:'failed',reason:'EACCES: /host/source.js'}}),suspend:async()=>({reloadRequired:false}),activate:()=>assert.fail('must remain disabled')});
    assert.equal(w.document.querySelector('.ts-consent-reason')?.textContent,'EACCES: /host/source.js');
    assert.equal(w.document.querySelector('.ts-consent-accept').hidden,true);
    dom.window.close();
});

test('failed deployment exposes administrator maintenance without requiring another agreement',async()=>{
    const {createConsentUi}=await import('../frontend/consent-ui.js');const dom=new JSDOM('<body></body>');let opened=0;
    const ui=createConsentUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN'},onRecovery:()=>{opened++;}});
    ui.setState({confirmed:true,disabled:true,recoveryAvailable:true});ui.open();
    const button=dom.window.document.querySelector('.ts-consent-recovery');assert.ok(button);assert.equal(button.hidden,false);assert.equal(button.disabled,false);
    button.click();assert.equal(opened,1);
    ui.setState({confirmed:true,recoveryAvailable:false});assert.equal(button.hidden,true);dom.window.close();
});

test('first active server consent offers onboarding after APP_READY without activating this page', async () => {
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'});
    const w=dom.window;
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});
    let appReady;
    w.SillyTavern={getContext:()=>({
        extensionSettings:{},getRequestHeaders:()=>({}),
        eventTypes:{APP_READY:'ready'},eventSource:{once(type,fn){assert.equal(type,'ready');appReady=fn;}},
    })};
    w.fetch=async()=>Response.json(accepted);
    let offered=0;
    let finish;
    const shown=new Promise(resolve=>{finish=resolve;});
    try {
        await bootConsent({globals:w,read:async()=>({...accepted,mode:'server',accepted:false}),suspend:async()=>({reloadRequired:false}),
            activate:()=>assert.fail('consent must not activate this page'),
            loadOnboarding:async()=>({offerOnboarding({scope,onShow}){
                offered++;assert.equal(scope,'alice');onShow();finish();return true;
            }}),
        });
        assert.equal(appReady,undefined);
        w.document.querySelector('.ts-consent-check').click();
        w.document.querySelector('.ts-consent-accept').click();
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(typeof appReady,'function');
        assert.equal(offered,0);
        assert.equal(w.document.querySelector('.ts-consent-reload').hidden,true);
        appReady();
        await shown;
        assert.equal(offered,1);
        assert.equal(w.document.querySelector('.ts-consent-dialog').hasAttribute('open'),false);
        assert.equal(w.__tavernSprintConsentAccepted,false);
    } finally { dom.window.close(); }
});

test('a fresh consent response with a different scope retires an already active page session', async t=>{
    const {bootConsent}=await import('../frontend/consent-bootstrap.js');
    const {createI18n}=await import('../frontend/i18n.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window;
    t.after(()=>w.close());
    w[Symbol.for('tavernSprint.i18n')]=createI18n({globals:w,loadLocale:async()=>({})});
    w.fetch=async()=>assert.fail('unexpected fetch');
    w.SillyTavern={getContext:()=>({extensionSettings:{}})};
    let account='alice',activations=0;
    await bootConsent({globals:w,read:async()=>({...accepted,scope:account,mode:'server'}),suspend:async()=>({reloadRequired:false}),activate:async()=>{activations++;}});
    assert.equal(activations,1);
    account='bob';
    w.document.querySelector('.ts-consent-retry').click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(activations,1);
    assert.equal(w[Symbol.for('tavern-sprint.extension-session')]?.signal.aborted,true);
    assert.match(w.document.body.textContent,/账号已变化/);
});
