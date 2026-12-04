import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
const cdn = await import('../server/cdn.js').catch(() => ({}));
const schema = await import('../shared/cdn.js').catch(() => ({}));
const admin = {profile:{admin:true}}, user = {profile:{admin:false}};
const zone = 'a'.repeat(32);
const runtime=root=>({__tavernSprintCdn:{version:2,root,handle:null}});
async function fixture(t,options={}) {
    assert.equal(typeof cdn.createCdnService,'function');
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'sprint-cdn-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    await fs.mkdir(path.join(root,'public/css'),{recursive:true});await fs.writeFile(path.join(root,'public/script.js'),'public script');
    await fs.writeFile(path.join(root,'public/css/user.css'),'private css');
    const service=await cdn.createCdnService(root,{dataRoot:path.join(root,'data'),globals:runtime(root),...options});t.after(()=>service.dispose());
    return {root,service,dataRoot:path.join(root,'data')};
}
const config = {enabled:false,provider:'cloudflare',customName:'',publicOrigin:'https://tavern.example',publicPaths:['/script.js'],edgeTtl:3600,zoneId:zone};
test('CDN schema rejects unsafe origins paths TTL and unknown options',()=>{
    assert.equal(typeof schema.validateCdnConfig,'function');
    assert.deepEqual(schema.validateCdnConfig(config),config);
    for(const patch of [{publicOrigin:'http://localhost'},{publicOrigin:'https://host/path'},{publicOrigin:'https://user:pass@host'}, {publicOrigin:'https://host:444'}, {edgeTtl:59},{edgeTtl:2592001},{publicPaths:['/api/worlds/get']},{publicPaths:['/css/user.css']},{publicPaths:['/lib.js']},{publicPaths:['/scripts/%2e%2e/private.js']},{publicPaths:['/scripts/a.js?x=1']},{publicPaths:['/scripts/a\r\nx-header: true.js']},{headers:{authorization:'secret'}},{enabled:true}])assert.throws(()=>schema.validateCdnConfig({...config,...patch}));
    assert.equal(schema.validateCdnConfig({...config,edgeTtl:2592000}).edgeTtl,2592000);
    assert.equal(schema.validateCdnConfig({...config,enabled:true,sharedRiskAccepted:true}).enabled,true);
});
test('CDN administrator writes encrypt credentials and restart can use them without exposing them',async t=>{
    const calls=[];const fetch=async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify({success:true,result:{id:zone,name:'tavern.example',status:'active'}}));};
    const {root,service,dataRoot}=await fixture(t,{fetch});
    await assert.rejects(service.saveConfig(user,config),e=>e.status===403);
    await assert.rejects(service.saveCredentials(user,{authMode:'token',token:'private-test-token'}),e=>e.status===403);
    await service.saveConfig(admin,config);await service.saveCredentials(admin,{authMode:'token',token:'private-test-token'});
    const raw=await fs.readFile(path.join(dataRoot,'tavern-sprint-cdn.json'),'utf8');assert.ok(!raw.includes('private-test-token'));
    const stored=JSON.parse(raw);assert.equal(stored.credentials.version,1);assert.equal(Buffer.from(stored.credentials.iv,'base64').length,12);assert.equal(Buffer.from(stored.credentials.tag,'base64').length,16);
    assert.equal((await fs.stat(path.join(dataRoot,'_secrets/tavern-sprint-cdn.key'))).mode&0o777,0o600);
    assert.equal((await fs.stat(path.join(dataRoot,'_secrets'))).mode&0o777,0o700);
    const visible=JSON.stringify(await service.status(admin));for(const field of ['private-test-token','ciphertext','"iv"','"tag"'])assert.ok(!visible.includes(field));
    await service.dispose();const restored=await cdn.createCdnService(root,{dataRoot,fetch,globals:runtime(root)});t.after(()=>restored.dispose());
    assert.deepEqual((await restored.status(admin)).credentials,{configured:true,authMode:'token'});
    const result=await restored.verify(admin);assert.equal(result.accepted,true);assert.equal(calls[0].options.headers.Authorization,'Bearer private-test-token');
    await restored.saveCredentials(admin,{authMode:'globalKey',email:'owner@example.org',globalKey:'global-test-key'});
    await restored.verify(admin);assert.equal(calls[1].options.headers['X-Auth-Email'],'owner@example.org');assert.equal(calls[1].options.headers['X-Auth-Key'],'global-test-key');
    assert.ok(!JSON.stringify(await restored.status(user)).includes('owner@example.org'));
    await restored.deleteCredentials(admin);assert.equal((await restored.status(admin)).credentials.configured,false);
});
test('missing or corrupted encryption key fails closed and does not create a replacement',async t=>{
    const {root,service,dataRoot}=await fixture(t);await service.saveCredentials(admin,{authMode:'token',token:'private-test-token'});await service.dispose();
    const keyFile=path.join(dataRoot,'_secrets/tavern-sprint-cdn.key');await fs.unlink(keyFile);
    const restored=await cdn.createCdnService(root,{dataRoot});t.after(()=>restored.dispose());assert.ok((await restored.status(admin)).storageIssue);
    await assert.rejects(restored.saveCredentials(admin,{authMode:'token',token:'replacement'}));await assert.rejects(fs.stat(keyFile),e=>e.code==='ENOENT');
    await fs.writeFile(keyFile,Buffer.alloc(32),{mode:0o600});
    const corrupt=await cdn.createCdnService(root,{dataRoot});t.after(()=>corrupt.dispose());assert.ok((await corrupt.status(admin)).storageIssue);
    await assert.rejects(corrupt.verify(admin));
});
test('purge is explicit fixed-origin path-subset operation and does not require verification',async t=>{
    const calls=[];const fetch=async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify({success:true,result:{id:'operation'}}));};
    const {service}=await fixture(t,{fetch});await service.saveConfig(admin,config);await service.saveCredentials(admin,{authMode:'token',token:'secret'});assert.equal(calls.length,0);
    assert.equal((await service.status(admin)).capabilities.canPurge,true);
    await assert.rejects(service.purge(user,{paths:['/script.js']}),e=>e.status===403);
    for(const input of [{paths:['/else.js']},{paths:[]},{paths:['/script.js'],zoneId:'b'.repeat(32)},{purgeEverything:true},{paths:['https://evil.example/script.js']}])await assert.rejects(service.purge(admin,input),e=>e.status===400);
    assert.equal(calls.length,0);assert.equal((await service.purge(admin,{paths:['/script.js','/script.js']})).count,1);
    assert.equal(calls[0].url,`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`);assert.equal(calls[0].options.redirect,'error');assert.deepEqual(JSON.parse(calls[0].options.body),{files:['https://tavern.example/script.js']});
    await service.saveConfig(admin,{...config,provider:'aliyun'});assert.equal((await service.status(admin)).capabilities.canPurge,false);await assert.rejects(service.purge(admin,{paths:['/script.js']}),e=>e.status===409);
});
test('upstream denial and network exceptions never reflect credentials or raw response',async t=>{
    const {service}=await fixture(t,{fetch:async()=>new Response(JSON.stringify({success:false,errors:[{message:'secret-token'}]}),{status:403})});
    await service.saveConfig(admin,config);await service.saveCredentials(admin,{authMode:'token',token:'secret-token'});
    await assert.rejects(service.verify(admin),e=>e.status===502&&!e.message.includes('secret-token')&&e.code==='CDN_UPSTREAM_REJECTED');
    await assert.rejects(service.saveCredentials(admin,{authMode:'token',token:''}),e=>e.status===400);assert.equal((await service.status(admin)).credentials.configured,true);
});
test('invalid credential replacement, unsafe files and tampering preserve existing data',async t=>{
    const {root,service,dataRoot}=await fixture(t);await service.saveCredentials(admin,{authMode:'token',token:'original-secret'});
    await assert.rejects(service.saveCredentials(admin,{authMode:'token',globalKey:'wrong-mode'}),e=>e.status===400);
    const outside=path.join(root,'outside.js');await fs.writeFile(outside,'private');await fs.symlink(outside,path.join(root,'public/leak.js'));
    await assert.rejects(service.saveConfig(admin,{...config,publicPaths:['/leak.js']}),e=>e.status===400);
    await assert.rejects(service.saveConfig(admin,{...config,publicPaths:['/missing.js']}),e=>e.status===400);
    const file=path.join(dataRoot,'tavern-sprint-cdn.json'),stored=JSON.parse(await fs.readFile(file,'utf8'));stored.credentials.tag=Buffer.alloc(16).toString('base64');await fs.writeFile(file,JSON.stringify(stored));
    const tampered=await cdn.createCdnService(root,{dataRoot});t.after(()=>tampered.dispose());assert.ok(tampered.status(admin).storageIssue);await assert.rejects(tampered.saveCredentials(admin,{authMode:'token',token:'new-secret'}));
    await tampered.deleteCredentials(admin);assert.equal(tampered.status(admin).credentials.configured,false);
});
test('CDN routes require a signed-in user and sanitize all service failures',async()=>{
    assert.equal(typeof cdn.mountCdnRoutes,'function');
    const routes=new Map(),router={get:(url,fn)=>routes.set(`GET ${url}`,fn),post:(url,fn)=>routes.set(`POST ${url}`,fn)};
    cdn.mountCdnRoutes(router,{status:()=>({credentials:{configured:true,authMode:'token'}}),saveCredentials:()=>{throw new Error('raw-private-secret');}});
    const response=()=>({headers:{},statusCode:200,set(k,v){this.headers[k]=v;return this;},status(v){this.statusCode=v;return this;},sendStatus(v){this.statusCode=v;return this;},json(v){this.body=v;return this;}});
    let res=response();await routes.get('GET /cdn')({},res);assert.equal(res.statusCode,401);assert.equal(res.headers['CDN-Cache-Control'],'no-store');
    res=response();await routes.get('POST /cdn/credentials')({user:{directories:{root:'/signed-in'}},body:{}},res);assert.equal(res.statusCode,500);assert.ok(!JSON.stringify(res).includes('raw-private-secret'));
});

test('Cloudflare local HTTP contract refuses redirects caps responses and aborts at 15 seconds',async t=>{
    let mode='ok',redirectHits=0,received;
    const server=http.createServer((req,res)=>{
        if(req.url==='/trap'){redirectHits++;res.end('{}');return;}
        const chunks=[];req.on('data',value=>chunks.push(value));req.on('end',()=>{
            received={url:req.url,method:req.method,headers:req.headers,body:Buffer.concat(chunks).toString()};
            if(mode==='redirect'){res.writeHead(302,{Location:'/trap'});res.end();return;}
            if(mode==='large'){res.end('a'.repeat(65537));return;}
            if(mode==='timeout')return;
            res.setHeader('Content-Type','application/json');res.end(JSON.stringify({success:true,result:{id:'accepted'}}));
        });
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
    const fetchLocal=(url,options)=>{
        assert.equal(new URL(url).origin,'https://api.cloudflare.com');
        return fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`,options);
    };
    const {service}=await fixture(t,{fetch:fetchLocal});await service.saveConfig(admin,config);await service.saveCredentials(admin,{authMode:'globalKey',email:'test@example.org',globalKey:'test-key'});
    await service.purge(admin,{paths:['/script.js']});assert.equal(received.method,'POST');assert.equal(received.headers['x-auth-key'],'test-key');assert.equal(received.headers['x-auth-email'],'test@example.org');assert.deepEqual(JSON.parse(received.body),{files:['https://tavern.example/script.js']});
    mode='redirect';await assert.rejects(service.purge(admin,{paths:['/script.js']}),e=>e.code==='CDN_CONNECTION_FAILED');assert.equal(redirectHits,0);
    mode='large';await assert.rejects(service.purge(admin,{paths:['/script.js']}),e=>e.code==='CDN_RESPONSE_INVALID');
    mode='timeout';const start=Date.now();await assert.rejects(service.purge(admin,{paths:['/script.js']}),e=>e.code==='CDN_CONNECTION_FAILED');assert.ok(Date.now()-start>=14000&&Date.now()-start<20000);
});
test('credential deletion remains available after missing key while unsanitized runtime blocks new secrets',async t=>{
    const {service,root,dataRoot}=await fixture(t);await service.saveCredentials(admin,{authMode:'token',token:'recovery-secret'});await service.dispose();
    await fs.unlink(path.join(dataRoot,'_secrets/tavern-sprint-cdn.key'));
    const restored=await cdn.createCdnService(root,{dataRoot});t.after(()=>restored.dispose());
    assert.equal(restored.status(admin).capabilities.canDeleteCredentials,true);assert.equal(restored.status(user).capabilities.canDeleteCredentials,false);
    await restored.deleteCredentials(admin);assert.equal(restored.status(admin).credentials.configured,false);
    assert.equal(restored.status(admin).capabilities.canSaveCredentials,false);
    await assert.rejects(restored.saveCredentials(admin,{authMode:'token',token:'replacement'}),error=>error.code==='CDN_RESTART_REQUIRED');
    await restored.dispose();assert.equal(restored.status(admin).capabilities.canDeleteCredentials,false);
});
