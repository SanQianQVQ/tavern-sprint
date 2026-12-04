// This file is copied outside the plugin directory. It must use only Node built-ins:
// the plugin can be between directory renames when an interrupted update is recovered.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

async function start(pluginPath) {
    const root=process.cwd(),directory=path.join(root,'.tavern-sprint-updates');
    const lock=path.join(directory,'runtime.json');
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    try {
        const previous=JSON.parse(fs.readFileSync(lock,'utf8'));
        try {process.kill(previous.pid,0);throw new Error('已有酒馆进程运行，不能在运行中应用源码更新');}
        catch(error) {if(error.code!=='ESRCH')throw error;}
        fs.unlinkSync(lock);
    }catch(error){if(error.code!=='ENOENT')throw error;}
    fs.writeFileSync(lock,JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});
    process.once('exit',()=>{try{if(JSON.parse(fs.readFileSync(lock,'utf8')).pid===process.pid)fs.unlinkSync(lock);}catch{}});
    if(!fs.existsSync(path.join(directory,'pending.json'))&&!fs.existsSync(path.join(directory,'transaction.json')))return;
    try {
        const runner=fs.existsSync(path.join(directory,'runner'))?'runner':'runner-previous';
        execFileSync(process.execPath,[path.join(directory,runner,'apply-update.js'),root,pluginPath],{cwd:root,stdio:'inherit',timeout:5*60*1000,env:{...process.env,TAVERN_SPRINT_STARTUP_PID:String(process.pid)}});
    }catch(error){process.exitCode=1;throw error;}
}

export async function beforeServerStart(pluginPath) {
    try {await start(pluginPath);}catch(error){process.exitCode=1;throw error;}
}
