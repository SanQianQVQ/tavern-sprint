#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const root=process.argv[2];
if(!root)throw new Error('Usage: node tools/apply-update.js /absolute/path/to/SillyTavern [plugins/tavern-sprint]');
// Load native locking code outside the plugin directory that this operation replaces.
const directory=path.resolve(root,'.tavern-sprint-updates');
const runner=fs.existsSync(path.join(directory,'runner'))?'runner':'runner-previous';
const {applyPendingUpdate,applyBeforeServerStart}=await import(pathToFileURL(path.join(directory,runner,'server/update-transaction.js')).href);
// A freshly pulled CLI must not delegate to a legacy runner that lacks the
// shared runtime/update gate. Preparation is the protocol upgrade boundary.
if(typeof applyBeforeServerStart!=='function')throw new Error('更新器仍为旧版 PID 锁；请停服后运行 prepare-startup，再应用更新');
const result=await applyPendingUpdate(path.resolve(root),{pluginRoot:process.argv[3]?path.resolve(root,process.argv[3]):undefined});
if(result.applied)console.log('[TavernSprint] 服务器更新已应用');
if(result.rolledBack)console.error('[TavernSprint] 更新失败，已恢复旧版本并继续启动');
