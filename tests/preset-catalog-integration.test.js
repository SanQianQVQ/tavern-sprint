import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EntityCatalogRegistry, ENTITY_COLLECTIONS } from '../server/entity-catalog.js';
import { createEntityClient } from '../frontend/entity-catalog.js';
import { activatePresetCatalog, disposePresetCatalog } from '../frontend/preset-catalog.js';

test('real registry, paginated client and preset runtime skip bad JSON without blocking valid current presets',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'preset-native-pipeline-')),cacheRoot=await fs.mkdtemp(path.join(os.tmpdir(),'preset-native-cache-'));const user={directories:{root}};let registry=new EntityCatalogRegistry({cacheRoot});const catalogs=new Map();
 t.after(async()=>{disposePresetCatalog();delete globalThis.toastr;await registry.dispose();await fs.rm(root,{recursive:true,force:true});await fs.rm(cacheRoot,{recursive:true,force:true});});
 for(const {directory}of Object.values(ENTITY_COLLECTIONS)){user.directories[directory]=path.join(root,directory);await fs.mkdir(user.directories[directory]);}
 for(const [collection,spec]of Object.entries(ENTITY_COLLECTIONS)){if(collection==='quickreplies')continue;await fs.writeFile(path.join(user.directories[spec.directory],'Current.json'),JSON.stringify({name:'Current',temperature:0.4,activation_regex:'model-current',input_sequence:'[USER]',content:'saved system body'}));}
 await fs.writeFile(path.join(user.directories.novelAI_Settings,'<img src=x onerror=bad>.json'),'{invalid');
 const warnings=[];globalThis.toastr={warning:(...args)=>warnings.push(args)};
 const client=createEntityClient({getHeaders:()=>({}),wait:async()=>{await Promise.all([...catalogs.values()].map(c=>c.waitForIdle()));},fetchImpl:async(url,init)=>{
  const [collection,action]=url.split('/').slice(-2);let catalog=catalogs.get(collection);if(!catalog){catalog=await registry.forUser(user,collection);catalogs.set(collection,catalog);}const input=init.body?JSON.parse(init.body):{};
  if(action==='query'){const response=await catalog.query(input);return Response.json(response.body,{status:response.status});}if(action==='status')return Response.json(await catalog.status());return Response.json(await catalog.get(input));
 }});
 const data={tavernSprintLazyPresets:true,settings:JSON.stringify({oai_settings:{preset_settings_openai:'Current',temperature:0.91,extensions:{bb:'unsaved'}}})};const before=data.settings;await activatePresetCatalog(data,{client});assert.equal(data.settings,before);assert.equal(data.openai_settings[0].temperature,0.4);assert.ok(data.novelai_settings[0].__tavernSprintPreset);assert.equal(data.instruct[0].activation_regex,'model-current');assert.equal(warnings.length,1);assert.equal(warnings[0][2].escapeHtml,true);assert.match(warnings[0][0],/novelai.*1/);assert.deepEqual(data.novelai_setting_names,['Current']);
});
