import { consentFixture } from './helpers-consent.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createService } from '../server/index.js';

async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-plan-phases-'));
    const put=async(file,value)=>{
        const target=path.join(root,file);
        await fs.mkdir(path.dirname(target),{recursive:true});
        await fs.writeFile(target,value);
    };
    await put('package.json','{"version":"1.19.1"}');
    await put('public/index.html','<html><head></head><body><script type="module" src="script.js"></script></body></html>');
    await put('public/script.js','import "./core.js";');
    await put('public/core.js','export {};');
    await put('public/scripts/extensions.js','const url = `/scripts/extensions/${name}/${manifest.js}`; extension_settings.disabledExtensions.includes(name);');
    await put('users/a/extensions/one/manifest.json','{"js":"index.js"}');
    await put('users/a/extensions/one/index.js','export {};');
    await put('users/a/settings.json','{}');
    const user={directories:{root:path.join(root,'users/a'),extensions:path.join(root,'users/a/extensions')}};
    await consentFixture(root, [user.directories.root]);
    const service=await createService(root);
    t.after(async()=>{await service.dispose();await fs.rm(root,{recursive:true,force:true});});
    return {root,user,put,service};
}

test('core plan neither reads settings bodies nor analyzes optional extensions',async t=>{
    const {user,put,service}=await fixture(t);
    await put('users/a/settings.json','invalid JSON: optional settings are not a core dependency');
    const result=await service.plan(user,'core');
    assert.deepEqual(result.core,['/script.js','/core.js']);
    assert.deepEqual(result.extensions,[]);
    assert.equal(result.capabilities.corePreload.supported,true);
    assert.equal(service.analysis.parses,2);
    await assert.rejects(service.plan(user,'extensions'),SyntaxError);
});

test('extension plan skips core parsing and honors actual enabled extension settings',async t=>{
    const {user,put,service}=await fixture(t);
    const result=await service.plan(user,'extensions');
    assert.deepEqual(result.core,[]);
    assert.deepEqual(result.extensions,['/scripts/extensions/third-party/one/index.js']);
    assert.equal(service.analysis.parses,1);
    await put('users/a/settings.json','{"extension_settings":{"disabledExtensions":["third-party/one"]}}');
    assert.deepEqual((await service.plan(user,'extensions')).extensions,[]);
});

test('disabled extension preloading does not read optional settings even in the legacy combined plan',async t=>{
    const {user,put,service}=await fixture(t);
    await service.saveConfig(user,{providers:{extensionPreload:'native'}});
    await put('users/a/settings.json','invalid JSON');
    const plan=await service.plan(user);
    assert.deepEqual(plan.core,['/script.js','/core.js']);
    assert.deepEqual(plan.extensions,[]);
});
