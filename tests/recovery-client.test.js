import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const snapshot={isAdmin:true,server:{currentVersion:'0.1.18',state:'idle',updateAvailable:false},capabilities:{canCheck:true,canStage:true}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const pairedRestartGuide='暂存更新不会改变当前正在运行的版本。请保存聊天后重启酒馆，再刷新页面。请在全过程中保持互联网连接。';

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
    assert.doesNotMatch(w.document.querySelector('.ts-recovery-dialog').textContent,/互联网/);
    assert.match(w.document.querySelector('.ts-recovery-description').textContent,/保留现有配置和授权/);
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

test('recovery distinguishes the running versions from a formal release staged for restart',async t=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>'),w=dom.window,calls=[];
    const release={channel:'stable',version:'0.1.32',id:12,commit:'a'.repeat(40)};
    const initializeStatus={...snapshot,pairedRecovery:true,server:{...snapshot.server,currentVersion:'0.1.31'},paired:{channel:'stable',state:'idle'},capabilities:{canCheck:true,canPair:true}};
    const ui=createRecoveryUi({
        document:w.document, i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},
        moduleUrl:'https://st.test/scripts/extensions/third-party/renamed/frontend/recovery.js',
        loadRegistry:async()=>({extensionTypes:{'third-party/renamed':'local'},getExtensionManifest:name=>name==='third-party/renamed'?{version:'0.1.30'}:null}),
        fetchImpl:async(url,request)=>{
            const endpoint=url.split('/recovery/updates/')[1];
            calls.push([endpoint,request.body?JSON.parse(request.body):null]);
            switch(endpoint) {
                case 'status': case 'pair/cancel': return Response.json(initializeStatus);
                case 'pair/check': return Response.json({candidate:release,current:false});
                case 'pair/prepare': return Response.json({...initializeStatus,paired:{state:'staged',pending:release}});
                default: assert.fail(`unexpected ${endpoint}`);
            }
        },
    });
    t.after(()=>{ui.dispose();w.close();});
    const find=selector=>w.document.querySelector(selector);
    await ui.open();
    assert.deepEqual(calls,[['status',null]]);
    assert.equal(find('.ts-recovery-frontend-version').textContent,'0.1.30');
    assert.equal(find('.ts-recovery-version').textContent,'0.1.31');
    assert.match(find('.ts-recovery-description').textContent,/保留现有配置和授权/);
    assert.equal(find('.ts-recovery-stage').hidden,true);
    find('.ts-recovery-check').click();await tick();
    assert.equal(find('.ts-recovery-target-version').textContent,'0.1.32');
    assert.equal(find('.ts-recovery-stage').disabled,false);
    find('.ts-recovery-stage').click();await tick();
    assert.equal(find('.ts-recovery-version').textContent,'0.1.31');
    assert.equal(find('.ts-recovery-target-version').textContent,'0.1.32');
    assert.match(find('.ts-recovery-dialog').textContent,/待重启/);
    assert.equal(find('.ts-recovery-next').textContent,pairedRestartGuide);
    assert.equal(find('.ts-recovery-check').disabled,true);
    const cancel=find('.ts-recovery-cancel');assert.equal(cancel.hidden,false);cancel.click();await tick();
    assert.equal(cancel.hidden,true);
    assert.equal(find('.ts-recovery-check').disabled,false);
    find('.ts-recovery-check').click();await tick();
    assert.equal(find('.ts-recovery-stage').hidden,false);
    assert.deepEqual(calls,[['status',null],['pair/check',{extensionName:'renamed',global:false,channel:'stable'}],['status',null],
        ['pair/prepare',{extensionName:'renamed',global:false,channel:'stable',releaseId:12,commit:release.commit}],['pair/cancel',{}],
        ['pair/check',{extensionName:'renamed',global:false,channel:'stable'}],['status',null]]);
});

test('an older paired server never gets the legacy recovery staging request',async t=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>'),calls=[];
    const ui=createRecoveryUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},fetchImpl:async url=>{
        calls.push(url);
        return Response.json({...snapshot,paired:{state:'idle',channel:'stable'}});
    }});
    t.after(()=>{ui.dispose();dom.window.close();});
    await ui.open();
    dom.window.document.querySelector('.ts-recovery-check').click();await tick();
    assert.equal(calls.length,1);
    assert.equal(dom.window.document.querySelector('.ts-recovery-stage').disabled,true);
    assert.match(dom.window.document.querySelector('.ts-recovery-error').textContent,/先升级服务端/);
});

test('recovery observes committed operations after lost responses and another page staging first',async t=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>'),calls=[];
    const release={channel:'stable',version:'0.1.32',id:12,commit:'a'.repeat(40)};
    let pending;
    const ui=createRecoveryUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},
        moduleUrl:'https://st.test/scripts/extensions/third-party/renamed/frontend/recovery.js',
        loadRegistry:async()=>({extensionTypes:{'third-party/renamed':'local'}}),
        fetchImpl:async url=>{
            const action=url.split('/recovery/updates/')[1];
            calls.push(action);
            if (action==='pair/check') return Response.json({candidate:release,current:false});
            if (action==='pair/prepare' || action==='pair/cancel') {
                pending=action==='pair/prepare'?release:undefined;
                throw new TypeError('connection reset after the server wrote the update state');
            }
            assert.equal(action,'status');
            return Response.json({...snapshot,pairedRecovery:true,paired:{channel:'stable',state:pending?'staged':'idle',pending},capabilities:{canCheck:true,canPair:true}});
        }});
    t.after(()=>{ui.dispose();dom.window.close();});
    const find=selector=>dom.window.document.querySelector(selector);
    const check=find('.ts-recovery-check'),stage=find('.ts-recovery-stage'),cancel=find('.ts-recovery-cancel');
    await ui.open();
    check.click();await tick();stage.click();await tick();
    assert.equal(cancel.hidden,false);
    assert.equal(find('.ts-recovery-status strong').textContent,'待重启');
    assert.equal(find('.ts-recovery-error').hidden,true);
    cancel.click();await tick();
    assert.equal(cancel.hidden,true);
    assert.equal(check.disabled,false);
    assert.equal(find('.ts-recovery-error').hidden,true);
    pending=release; // Another administrator tab staged the same release.
    check.click();await tick();
    assert.equal(find('.ts-recovery-status strong').textContent,'待重启');
    assert.equal(cancel.hidden,false);
    assert.equal(stage.hidden,true);
    assert.deepEqual(calls,['status','pair/check','status','pair/prepare','status','pair/cancel','status','pair/check','status']);
});

test('recovery explains unavailable pair preparation without calling the candidate installable',async t=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>');
    const reason='酒馆需先安装更新启动适配';
    const ui=createRecoveryUi({document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},
        moduleUrl:'https://st.test/scripts/extensions/third-party/renamed/frontend/recovery.js',
        loadRegistry:async()=>({extensionTypes:{'third-party/renamed':'local'}}),
        fetchImpl:async url=>url.endsWith('/pair/check')
            ?Response.json({candidate:{channel:'stable',version:'0.1.32',id:12,commit:'a'.repeat(40)},current:false})
            :Response.json({...snapshot,pairedRecovery:true,paired:{channel:'stable',state:'idle'},capabilities:{canCheck:true,canPair:false,canPairReason:'',reason}}),
    });
    t.after(()=>{ui.dispose();dom.window.close();});
    const find=selector=>dom.window.document.querySelector(selector);
    await ui.open();
    find('.ts-recovery-check').click();await tick();
    assert.equal(find('.ts-recovery-error').textContent,reason);
    assert.equal(find('.ts-recovery-stage').hidden,true);
    assert.doesNotMatch(find('.ts-recovery-dialog').textContent,/可安装版本|将在下次重启时安装/);
});


test('ZIP recovery explains compatibility, online restart, and a restart that did not apply',async t=>{
    const {createRecoveryUi}=await import('../frontend/recovery.js');
    const dom=new JSDOM('<body></body>');
    const candidate={channel:'stable',version:'0.1.32',id:12,commit:'a'.repeat(40)};
    const message='前后端继续运行原版本。请查看服务器日志，联网后重新检查并暂存。';
    let paired={channel:'stable',state:'idle'};
    const status=()=>Response.json({...snapshot,pairedRecovery:true,paired,capabilities:{canCheck:true,canPair:true,canPairSchedule:false}});
    const ui=createRecoveryUi({
        document:dom.window.document,i18n:{t:v=>v,direction:'ltr',locale:'zh-CN',subscribe:()=>()=>{}},
        moduleUrl:'https://st.test/scripts/extensions/third-party/renamed/frontend/recovery.js',
        loadRegistry:async()=>({extensionTypes:{'third-party/renamed':'local'}}),
        fetchImpl:async url=>{
            if (url.endsWith('/pair/check')) return Response.json({candidate,current:false});
            if (url.endsWith('/pair/prepare')) paired={channel:'stable',state:'staged',pending:candidate};
            return status();
        },
    });
    t.after(()=>{ui.dispose();dom.window.close();});
    const find=selector=>dom.window.document.querySelector(selector);
    await ui.open();
    find('.ts-recovery-check').click();await tick();
    assert.equal(find('.ts-recovery-status strong').textContent,'发现版本');
    assert.match(find('.ts-recovery-next').textContent,/暂存时核对宿主和运行环境的兼容性/);
    find('.ts-recovery-stage').click();await tick();
    assert.equal(find('.ts-recovery-status strong').textContent,'待重启');
    assert.equal(find('.ts-recovery-next').textContent,pairedRestartGuide);
    paired={channel:'stable', state:'failed',failedBeforeSwap:true,message};
    await ui.open();
    assert.equal(find('.ts-recovery-status strong').textContent,'更新未应用');
    assert.equal(find('.ts-recovery-next').textContent,message);
    assert.equal(find('.ts-recovery-check').disabled,false);
});
