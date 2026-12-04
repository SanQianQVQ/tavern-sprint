import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {loadEntityProjectionAdapter} from '../server/entity-projection.js';

const source = `import sanitize from 'sanitize-filename';
router.post('/save', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    writeFileAtomicSync(filename, JSON.stringify(request.body, null, 4), 'utf8');

    return response.sendStatus(200);
});

router.post('/delete', (request, response) => {
    if (!request.body || !request.body.name) {
        return response.sendStatus(400);
    }

    const filename = path.join(request.user.directories.quickreplies, sanitize(\`\${request.body.name}.json\`));
    if (fs.existsSync(filename)) {
        fs.unlinkSync(filename);
    }

    return response.sendStatus(200);
});`;
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'entity-projection-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.mkdir(path.join(root,'src/endpoints'),{recursive:true});await fs.mkdir(path.join(root,'node_modules/sanitize-filename'),{recursive:true});
 await fs.writeFile(path.join(root,'package.json'),'{}');await fs.writeFile(path.join(root,'src/endpoints/quick-replies.js'),source);
 await fs.writeFile(path.join(root,'node_modules/sanitize-filename/index.js'),`module.exports = input => 'native:' + input;`);
 return root;
}
test('projection uses the host sanitizer and rejects changed native save/delete semantics',async t=>{
 const root=await fixture(t),adapter=await loadEntityProjectionAdapter(root);
 assert.equal(adapter.supported,true);assert.equal(adapter.qrSaveId('a/b'),'native:a/b.json');assert.equal(typeof adapter.revision,'string');
 await fs.writeFile(path.join(root,'src/endpoints/quick-replies.js'),source.replaceAll('sanitize(`${request.body.name}.json`)','sanitize(request.body.name) + ".json"'));
 assert.equal((await loadEntityProjectionAdapter(root)).supported,false);
});
test('a loaded sanitizer changed on disk requires restart rather than reusing stale projection metadata',async t=>{
 const root=await fixture(t);assert.equal((await loadEntityProjectionAdapter(root)).supported,true);
 await fs.writeFile(path.join(root,'node_modules/sanitize-filename/index.js'),`module.exports = input => 'changed:' + input;`);
 const result=await loadEntityProjectionAdapter(root);assert.equal(result.supported,false);assert.equal(result.requiresRestart,true);
});
test('actual ST sanitizer agrees for reserved names, separators and multibyte truncation',{skip:!process.env.SILLYTAVERN_ROOT},async()=>{
 const root=process.env.SILLYTAVERN_ROOT,adapter=await loadEntityProjectionAdapter(root);assert.equal(adapter.supported,true,adapter.reason);
 const native=createRequire(path.join(root,'package.json'))('sanitize-filename');
 for(const name of ['a/b','CON','a:b?c','你好'.repeat(150),'trailing. ','x',''])assert.equal(adapter.qrSaveId(name),native(`${name}.json`));
});
