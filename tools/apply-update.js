#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs/promises';
import { applyPendingUpdate } from '../server/update-transaction.js';
const root=process.argv[2];
if(!root)throw new Error('Usage: node tools/apply-update.js /absolute/path/to/SillyTavern [plugins/tavern-sprint]');
let runtime;
try {runtime=JSON.parse(await fs.readFile(path.join(root,'.tavern-sprint-updates/runtime.json'),'utf8'));}
catch(error){if(error.code!=='ENOENT')throw error;}
if(runtime) {
    let alive=true;try{process.kill(runtime.pid,0);}catch(error){if(error.code==='ESRCH')alive=false;else throw error;}
    if(alive && !(Number(process.env.TAVERN_SPRINT_STARTUP_PID)===runtime.pid&&process.ppid===runtime.pid))throw new Error('酒馆进程仍在运行，请先停止酒馆再应用更新');
}
const result=await applyPendingUpdate(path.resolve(root),{pluginRoot:process.argv[3]?path.resolve(root,process.argv[3]):undefined});
if(result.applied)console.log('[TavernSprint] 服务器更新已应用');
if(result.rolledBack)console.error('[TavernSprint] 更新失败，已恢复旧版本并继续启动');
