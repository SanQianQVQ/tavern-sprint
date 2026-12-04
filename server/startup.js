import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFile } from './graph.js';

// Native compression recognizes text/*; keep the NDJSON framing unchanged.
export const FRAME_CONTENT_TYPE='text/x-ndjson';

export async function* objectFrames(data,kind) {
    yield {type:'start',protocol:1,kind,shape:'object'};
    const arrays=Object.create(null); let fields=0,items=0;
    for(const [key,value] of Object.entries(data)) {
        fields++;
        if(Array.isArray(value)) {
            arrays[key]=value.length;
            yield {type:'array',key,length:value.length};
            for(let index=0;index<value.length;index++) { yield {type:'item',key,index,value:value[index]}; items++; }
        } else yield {type:'field',key,value};
    }
    yield {type:'end',fields,items,arrays};
}
export async function* characterFrames(req,module) {
    yield {type:'start',protocol:1,kind:'characters',shape:'array'};
    const files=await fs.readdir(req.user.directories.characters); let items=0;
    for(const file of files.filter(name=>name.endsWith('.png'))) {
        const value=await module.tavernSprintProcessCharacter(file,req.user.directories,{shallow:module.tavernSprintUseShallowCharacters});
        if(value.name) yield {type:'item',index:items++,value};
    }
    yield {type:'end',fields:0,items,arrays:{}};
}
export async function* quickReplyFrames(user) {
    yield {type:'start',protocol:1,kind:'quick-replies',shape:'object'};
    yield {type:'array',key:'quickReplyPresets',length:null};
    const directory=user.directories.quickreplies;
    const names=(await fs.readdir(directory)).filter(name=>path.extname(name)==='.json').sort();
    let items=0;
    for(const name of names) {
        let value;
        try { const file=await safeFile(directory,name); if(!file)continue; value=JSON.parse(await fs.readFile(file,'utf8')); }
        catch { continue; } // Same per-file read/parse tolerance as the native QR list.
        yield {type:'item',key:'quickReplyPresets',index:items++,value};
    }
    yield {type:'end',fields:1,items,arrays:{quickReplyPresets:items}};
}
function aborted() { return Object.assign(new Error('Startup stream disconnected'),{name:'AbortError'}); }
export async function writeFrames(response,frames) {
    let closed=response.destroyed;
    const onClose=()=>{closed=true;};
    let resumeDrain;
    // compression proxies .on('drain') to its codec stream but not .off().
    // One reusable listener avoids accumulating once-wrappers per frame.
    const onDrain=()=>resumeDrain?.();
    response.on('close',onClose);response.on('drain',onDrain);
    const iterator=frames[Symbol.asyncIterator]();
    try {
        while(true) {
            // Do not ask the generator to read another file after disconnect.
            if(closed || response.destroyed) throw aborted();
            const {value:frame,done}=await iterator.next();
            if(done)break;
            if(closed || response.destroyed) throw aborted();
            const line=JSON.stringify(frame)+'\n';
            if(!response.write(line)) await new Promise((resolve,reject)=>{
                const cleanup=()=>{resumeDrain=null;response.off('close',close);response.off('error',error);};
                const drain=()=>{cleanup();resolve();};
                const close=()=>{cleanup();reject(aborted());};
                const error=value=>{cleanup();reject(value);};
                resumeDrain=drain;response.once('close',close);response.once('error',error);
                if(response.destroyed)close();
            });
        }
        if(closed)throw aborted();
        response.end();
    } finally { response.off('close',onClose);response.off('drain',onDrain);resumeDrain=null;await iterator.return?.(); }
}
export function settingsHandlerFrom(router) {
    const routes=router?.stack?.filter(layer=>layer.route?.path==='/get' && layer.route.methods?.post);
    if(routes?.length!==1 || routes[0].route.stack?.length!==1) return null;
    return routes[0].route.stack[0].handle;
}
