import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const snapshot={isAdmin:true,server:{currentVersion:'0.1.18',state:'idle',updateAvailable:false},capabilities:{canCheck:true,canStage:true}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('recovery dialog checks and stages through recovery endpoints without starting the optimizer',async()=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>',{url:'https://st.test/'}),w=dom.window,calls=[];
    const ui=createRecoveryUi({document:w.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},getHeaders:()=>({'X-CSRF-Token':'token'}),fetchImpl:async(url,options)=>{
        calls.push({url,options});const state=url.endsWith('/stage')?'staged':'idle';
        return Response.json({...snapshot,server:{...snapshot.server,state,updateAvailable:!url.endsWith('/status')}});
    }});
    await ui.open();
    const check=w.document.querySelector('.ts-recovery-check'),stage=w.document.querySelector('.ts-recovery-stage');
    assert.equal(stage.disabled,true);check.click();await tick();assert.equal(stage.disabled,false);
    stage.click();await tick();assert.equal(stage.disabled,true);assert.match(w.document.querySelector('.ts-recovery-status').textContent,/重启酒馆/);
    assert.deepEqual(calls.map(c=>c.url),['/api/plugins/tavern-sprint/recovery/updates/status','/api/plugins/tavern-sprint/recovery/updates/check','/api/plugins/tavern-sprint/recovery/updates/stage']);
    assert.equal(calls[2].options.headers['X-CSRF-Token'],'token');assert.equal(calls[2].options.method,'POST');
    assert.equal(w[Symbol.for('tavern-sprint.runtime')],undefined);
    ui.dispose();dom.window.close();
});

test('legacy backend and request failures leave staging disabled and explain the actual dependency',async()=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    for(const response of [()=>Response.json({code:'DEPLOYMENT_RESTART_REQUIRED'},{status:503}),()=>new Response('',{status:404}),()=>Response.json({error:'<img src=x> disk full'},{status:500})]) {
        const dom=new JSDOM('<body></body>');
        const ui=createRecoveryUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},fetchImpl:async()=>response()});
        await ui.open();const error=dom.window.document.querySelector('.ts-recovery-error');
        assert.match(error.textContent,/不支持恢复更新|disk full/);assert.equal(error.querySelector('img'),null);
        assert.equal(dom.window.document.querySelector('.ts-recovery-stage').disabled,true);
        ui.dispose();dom.window.close();
    }
});

test('reopening after the recovery backend disappears clears stale staged success',async()=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>');let available=true;
    const ui=createRecoveryUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},fetchImpl:async()=>available
        ? Response.json({...snapshot,server:{...snapshot.server,state:'staged'}})
        : Response.json({code:'DEPLOYMENT_RESTART_REQUIRED'},{status:503})});
    await ui.open();assert.match(dom.window.document.querySelector('.ts-recovery-status').textContent,/重启酒馆/);
    available=false;await ui.open();
    assert.doesNotMatch(dom.window.document.querySelector('.ts-recovery-status').textContent,/已准备/);
    assert.equal(dom.window.document.querySelector('.ts-recovery-version').textContent,'—');
    assert.equal(dom.window.document.querySelector('.ts-recovery-stage').disabled,true);
    ui.dispose();dom.window.close();
});
