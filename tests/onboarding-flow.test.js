import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { defaultProviders } from '../shared/features.js';

function setup(t, {offered=false, claimed=true, library=false}={}) {
    const dom = new JSDOM('<body></body>', {url:'https://st.test/'});
    t.after(() => dom.window.close());
    const globals = dom.window;
    const providers = Object.fromEntries(Object.keys(defaultProviders()).map(key=>[key,'native']));
    const status = {scope:'alice',offered,providers,capabilities:{activeApiStatus:{supported:true}},extensions:{}};
    const state = {requests:[], shown:0, updates:0};
    if (library) {
        Object.assign(globals,{Request,Response});
        for (const name of ['settingsStreaming','quickReplyRead','presetLazy','quickReplyLazy','saveQueue']) {
            status.capabilities[name]={supported:true};
        }
        state.fastConfig={settingsAccelerationEnabled:true,lazyThemeLoadingEnabled:true,characterListAccelerationEnabled:true,
            recentChatListAccelerationEnabled:false};
        state.bridge=globals.__baibaokuEarlyBridge={
            installed:true, settingsAccelerationEnabled:true,lazyThemeLoadingEnabled:true,
            setSettingsAccelerationEnabled(value) { this.settingsAccelerationEnabled=value; if (!value) this.lazyThemeLoadingEnabled=false; },
            setLazyThemeLoadingEnabled(value) { this.lazyThemeLoadingEnabled=value; },
        };
    }
    let handlers;
    globals.fetch = async (url, init) => {
        const endpoint = url.endsWith('/fast-config') ? 'fast-config' : url.split('/onboarding')[1];
        const body = init.body && JSON.parse(init.body);
        state.requests.push({endpoint, body});
        if (endpoint==='fast-config') {
            Object.assign(state.fastConfig,body);
            return Response.json({ok:true,data:state.fastConfig});
        }
        if (!endpoint || endpoint.startsWith('?')) return Response.json(status);
        if (endpoint === '/claim') return Response.json({claimed});
        if (endpoint === '/apply') {
            if (state.fail) return new Response(null,{status:500});
            return Response.json({scope:status.scope,providers:{...providers,...body.changes}});
        }
        assert.fail('unexpected request: '+url);
    };
    const open = async () => {
        const {offerOnboarding}=await import('../frontend/onboarding.js');
        await offerOnboarding({globals,scope:'alice',context:{getRequestHeaders:()=>({'Content-Type':'application/json'})},registry:{},
            createUi(options) {
                handlers=options;
                return {open(){state.shown++;}, update(){state.updates++;}, close(){}};
            },
        });
    };
    return {open, state, status, apply: (selected=[]) => handlers.onApply(selected)};
}

test('an account that was already offered, or lost the cross-tab claim, never shows the dialog', async t => {
    for (const options of [{offered:true},{claimed:false}]) {
        const flow=setup(t,options);
        await flow.open();
        assert.equal(flow.state.shown,0);
        assert.deepEqual(flow.state.requests.map(r=>r.endpoint),options.offered ? [''] : ['','/claim']);
    }
});

test('confirmation alone sends the provider delta; failed persistence can be retried', async t => {
    const {open,state,apply,status}=setup(t);
    await open();
    assert.equal(state.shown,1);
    assert.deepEqual(state.requests.map(r=>r.endpoint),['','/claim']);
    state.fail=true;
    await assert.rejects(apply(),/无法保存优化设置/);
    state.fail=false;
    await apply();
    assert.deepEqual(state.requests.at(-1).body,{scope:'alice',expectedProviders:status.providers,changes:{activeApiStatus:'tavern'}});
});

test('provider changes in another tab require another confirmation before saving', async t => {
    const {open,state,apply,status}=setup(t);
    await open();
    status.providers={...status.providers,heavyTaskBudget:'tavern'};
    await assert.rejects(apply(),/优化配置已变化/);
    assert.equal(state.updates,1);
    assert.ok(!state.requests.some(r=>r.endpoint==='/apply'));
    await apply();
    assert.deepEqual(state.requests.at(-1).body.expectedProviders,status.providers);
});

test('failed onboarding restores the selected BaiBaoKu settings on disk and in the live bridge', async t => {
    const {open,state,status,apply}=setup(t,{library:true});
    await open();
    assert.equal(state.shown,1);
    state.fail=true;
    await assert.rejects(apply(['settings']),/无法保存优化设置/);
    assert.deepEqual(state.fastConfig,{
        settingsAccelerationEnabled:true,lazyThemeLoadingEnabled:true,characterListAccelerationEnabled:true,
        recentChatListAccelerationEnabled:false,
    });
    assert.equal(state.bridge.settingsAccelerationEnabled,true);
    assert.equal(state.bridge.lazyThemeLoadingEnabled,true);
    assert.deepEqual(state.requests.filter(r=>r.endpoint==='fast-config' && r.body).map(r=>r.body),[
        {settingsAccelerationEnabled:false,lazyThemeLoadingEnabled:false},
        {settingsAccelerationEnabled:true,lazyThemeLoadingEnabled:true},
    ]);
    state.fail=false;
    await apply(['settings']);
    assert.equal(state.fastConfig.settingsAccelerationEnabled,false);
    assert.equal(state.fastConfig.lazyThemeLoadingEnabled,false);
    assert.equal(state.fastConfig.characterListAccelerationEnabled,true);
    assert.equal(status.providers.settingsStreaming,'native');
});
