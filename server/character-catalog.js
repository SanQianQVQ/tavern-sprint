import fs from 'node:fs/promises';
import { watch, constants } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { requireTrustedCacheRoot, userIndexStorage } from './index-storage.js';

const SCHEMA=2;
const SORT_FIELDS=['id','name','date_added','create_date','date_last_chat','chat_size','data_size'];
const PAGE_BYTES=8*1024*1024;
function failure(status,code,message=code){return Object.assign(new Error(message),{status,code});}
function validId(id){return typeof id==='string' && id.endsWith('.png') && id!=='.png' && !id.includes('/') && !id.includes('\\') && !id.includes('\0');}
function stamp(stat){return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;}
function normalized(text){return String(text??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();}
function summaryName(id){return createHash('sha256').update(id).digest('hex')+'.json';}
export function normalizeCatalogQuery(input={}){
    if(!input || typeof input!=='object' || Array.isArray(input))throw failure(400,'INVALID_QUERY');
    const limit=input.limit??50,sort={field:input.sort?.field??'name',direction:input.sort?.direction??'asc'},search={mode:input.search?.mode??'name',text:input.search?.text??''},filters={fav:input.filters?.fav??null};
    if(!Number.isInteger(limit)||limit<1||limit>100||!SORT_FIELDS.includes(sort.field)||!['asc','desc'].includes(sort.direction)||search.mode!=='name'||typeof search.text!=='string'||![null,true,false].includes(filters.fav))throw failure(400,'INVALID_QUERY');
    if(input.cursor!==undefined && input.cursor!==null && typeof input.cursor!=='string')throw failure(400,'INVALID_CURSOR');
    return {limit,sort,search,filters,cursor:input.cursor??null};
}
/** A per-user persisted catalogue. Heavy summary fields live in one file per card. */
export class CharacterCatalog {
    constructor({cacheRoot,directories,readCharacter,readSummary,readFull,adapterRevision,watchDirectory=watch}){
        this.cacheRoot=requireTrustedCacheRoot(cacheRoot);
        this.directories=directories;this.readCharacter=readCharacter;this.readSummary=readSummary;this.readFull=readFull;this.pending=[];this.inventory=new Map();this.inventoryVersion=randomUUID();this.adapterRevision=adapterRevision;this.watchDirectory=watchDirectory;
        this.rows=new Map();this.unsavedSummaries=0;this.state='idle';this.generation=randomUUID();this.progress={done:0,total:0,failed:0};
        this.loaded=false;this.persisted=false;this.job=null;this.refreshing=null;this.error=null;this.snapshots=new Map();this.changedFiles=new Set();this.dirtyAll=true;this.watcher=null;this.watchFailed=false;this.disposed=false;
    }
    async initialize(){
        if(this.loaded)return;
        const storage=userIndexStorage(this.cacheRoot,this.directories.root);
        this.boundary=storage.root;this.cacheParts=[storage.key];
        const rootStat=await fs.lstat(this.boundary);this.rootIdentity=`${rootStat.dev}:${rootStat.ino}`;
        this.cache=storage.directory;this.manifest=path.join(this.cache,'manifest.json');
        await this.validateCache(true);
        let data;
        try{data=JSON.parse(await this.readCache('manifest.json'));}catch(error){if(error.code!=='ENOENT' && !(error instanceof SyntaxError))throw error;}
        if(data){
            if(data?.version===SCHEMA && data.adapterRevision===this.adapterRevision && Array.isArray(data.records) && typeof data.generation==='string'){
                for(const row of data.records)if(validId(row.id)&&typeof row.revision==='string'&&(row.status==='ready'||row.status==='invalid'&&['INVALID_CHARACTER','INVALID_CHARACTER_JSON'].includes(row.error)))this.rows.set(row.id,row);
                this.generation=data.generation;this.persisted=true;
            }
        }
        this.loaded=true;this.startWatching();
    }
    async validateCache(create=false){
        const root=await fs.lstat(this.boundary);
        if(!root.isDirectory() || root.isSymbolicLink() || `${root.dev}:${root.ino}`!==this.rootIdentity)throw failure(500,'UNSAFE_INDEX_DIRECTORY');
        let directory=this.boundary;
        for(const part of this.cacheParts){
            directory=path.join(directory,part);
            if(create){try{await fs.mkdir(directory,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}}
            const stat=await fs.lstat(directory);
            if(!stat.isDirectory() || stat.isSymbolicLink())throw failure(500,'UNSAFE_INDEX_DIRECTORY');
        }
    }
    async readCache(name){
        await this.validateCache();
        const file=await fs.open(path.join(this.cache,name),constants.O_RDONLY|constants.O_NOFOLLOW);
        try{await this.validateCache();return await file.readFile('utf8');}finally{await file.close();}
    }
    async writeCache(name,content){
        await this.validateCache();
        const destination=path.join(this.cache,name),temporary=`${destination}.${randomUUID()}.tmp`;
        let handle,failed;
        try{
            handle=await fs.open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
            await this.validateCache();
            await handle.writeFile(content);await handle.close();handle=null;
            await this.validateCache();await fs.rename(temporary,destination);
        }catch(error){failed=error;throw error;}
        finally{
            await handle?.close();
            try{await this.validateCache();await fs.rm(temporary,{force:true});}
            catch(error){if(!failed)throw error;} // Never clean up through a replaced parent.
        }
    }
    async deleteCache(name){
        await this.validateCache();await fs.rm(path.join(this.cache,name),{force:true});
    }
    startWatching(){
        try{
            this.watcher=this.watchDirectory(this.directories.characters,{persistent:false},(_event,name)=>{
                if(name && validId(String(name)))this.changedFiles.add(String(name));else this.dirtyAll=true;
            });
            this.watcher.on('error',()=>{this.watchFailed=true;this.dirtyAll=true;this.watcher?.close();});
            this.watcher.on('close',()=>{if(!this.disposed){this.watchFailed=true;this.dirtyAll=true;}});
        }catch{this.watchFailed=true;this.dirtyAll=true;}
    }
    async dispose(){
        if(this.disposing)return this.disposing;
        this.disposed=true;this.watcher?.close();
        this.disposing=(async()=>{
            await this.refreshing;
            await this.job;
            if(this.loaded && this.unsavedSummaries)await this.persist();
        })();
        return this.disposing;
    }
    async fileStamp(id){
        const file=path.join(this.directories.characters,id);
        try{
            const stat=await fs.lstat(file,{bigint:true});
            if(stat.isFile())return stamp(stat);
            if(!stat.isSymbolicLink())return null;
            const realRoot=await fs.realpath(this.directories.characters),realFile=await fs.realpath(file);
            const relative=path.relative(realRoot,realFile);
            if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))return null;
            const target=await fs.stat(realFile,{bigint:true});return target.isFile()?stamp(target):null;
        }catch(error){if(error.code==='ENOENT')return null;throw error;}
    }
    updateProgress(total){this.progress={total,done:this.rows.size,failed:[...this.rows.values()].filter(row=>row.status==='invalid').length};}
    markStale(id,revision,nextRevision,priority=false){
        if(this.rows.get(id)?.revision===revision)this.rows.delete(id);
        this.changedFiles.add(id);
        if(this.job && nextRevision && priority){
            const queued=this.pending.find(item=>item.id===id);
            if(queued){queued.revision=nextRevision;queued.priority=true;}
            else this.pending.unshift({id,revision:nextRevision,priority:true});
        }
        if(this.state!=='error')this.state='building';
        this.updateProgress(this.inventory.size);
    }
    async persist(){
        this.generation=randomUUID();
        await this.writeCache('manifest.json',JSON.stringify({version:SCHEMA,adapterRevision:this.adapterRevision,generation:this.generation,records:[...this.rows.values()]}));
        this.snapshots.clear();
        this.persisted=true;this.unsavedSummaries=0;
    }
    async refresh({retryFailed=false,full=true}={}){
        if(this.disposed)throw failure(503,'CATALOG_CLOSED');
        if(this.loaded)await this.validateCache();
        if(this.state==='error' && !retryFailed)return;
        if(this.refreshing){
            const alreadyFull=this.refreshFull;await this.refreshing;
            if(full && !alreadyFull && !this.job)return this.refresh({retryFailed,full});
            return;
        }
        if(this.job)return;
        this.refreshFull=full;this.refreshing=this.reconcile(full);
        try{await this.refreshing;}finally{this.refreshing=null;}
    }
    async reconcile(full){
        await this.initialize();
        const directoryStamp=stamp(await fs.stat(this.directories.characters,{bigint:true}));
        full=full || this.dirtyAll || this.watchFailed || directoryStamp!==this.directoryStamp;
        const pending=[...this.changedFiles];this.changedFiles.clear();this.dirtyAll=false;
        let ids;
        if(full)ids=(await fs.readdir(this.directories.characters)).filter(validId).sort();
        else ids=[...new Set([...pending,...[...this.inventory.keys()].filter(id=>!this.rows.has(id))])];
        const inventory=new Map(),dirty=[];
        for(const id of ids){
            const revision=await this.fileStamp(id);
            if(revision)inventory.set(id,revision);
            const row=this.rows.get(id);
            if(revision && (!row || row.revision!==revision))dirty.push({id,revision});
        }
        if(ids.some(id=>this.inventory.get(id)!==inventory.get(id)) || (full && this.inventory.size!==inventory.size))this.inventoryVersion=randomUUID();
        if(full)this.inventory=inventory;else for(const id of ids){if(inventory.has(id))this.inventory.set(id,inventory.get(id));else this.inventory.delete(id);}
        let changed=!this.persisted;
        const removed=full?[...this.rows.keys()].filter(id=>!inventory.has(id)):ids.filter(id=>!inventory.has(id)&&this.rows.has(id));
        for(const id of removed){await this.deleteCache(summaryName(id));this.rows.delete(id);changed=true;}
        for(const {id} of dirty)this.rows.delete(id);
        const total=this.inventory.size;
        this.directoryStamp=directoryStamp;this.updateProgress(total);this.error=null;
        if(dirty.length){
            this.state='building';this.pending=dirty;
            this.job=this.build(total).catch(error=>{this.state='error';this.error=`INDEX_BUILD_FAILED (${error.code||error.name})`;}).finally(()=>{this.job=null;});
        }else{
            if(changed)await this.persist();this.state='ready';
        }
    }
    async build(total){
        let sinceCheckpoint=0,lastCheckpoint=Date.now();
        while(this.pending.length && !this.disposed){
            const {id,revision,priority}=this.pending.shift();
            await this.validateCache();
            let summary,prepared,error;
            try{
                if(this.readSummary)prepared=await this.readSummary(id,this.directories,{priority});
                else summary=await this.readCharacter(id,this.directories,{shallow:true});
                if(!(prepared?.metadata?.name || summary?.name))throw failure(422,'INVALID_CHARACTER');
            }catch(cause){
                if(!(cause instanceof SyntaxError) && cause.code!=='INVALID_CHARACTER')throw cause;
                error=cause.code||'INVALID_CHARACTER_JSON';
            }
            const nextRevision=await this.fileStamp(id);
            if(nextRevision!==revision){this.markStale(id,revision,nextRevision,priority);await yieldTurn();continue;}
            if(error)this.rows.set(id,{id,revision,status:'invalid',error});
            else{
                const serialized=prepared?.serialized ?? JSON.stringify(summary);
                await this.writeCache(summaryName(id),serialized);
                // JSON decoding, native projection and serialization can run in the
                // bounded worker; the main thread retains only these small fields.
                const metadata=prepared?.metadata ?? {name:summary.name,fav:summary.fav,date_added:summary.date_added,create_date:summary.create_date,data_size:summary.data_size};
                this.rows.set(id,{id,revision,status:'ready',...metadata,summaryBytes:typeof serialized==='string'?Buffer.byteLength(serialized):serialized.byteLength});
            }
            this.unsavedSummaries++;this.updateProgress(total);sinceCheckpoint++;
            if(sinceCheckpoint>=16 || Date.now()-lastCheckpoint>=1000){await this.persist();sinceCheckpoint=0;lastCheckpoint=Date.now();}
            await yieldTurn();
        }
        await this.persist();this.state=this.pending.length?'paused':this.changedFiles.size||this.dirtyAll?'building':'ready';
    }
    async bootstrap({priorityIds=[],limit=12,offset=0,inventoryVersion,finalize=false}={}){
        if(!Array.isArray(priorityIds)||priorityIds.length>100||priorityIds.some(id=>!validId(id))||!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||(inventoryVersion!==undefined&&typeof inventoryVersion!=='string')||typeof finalize!=='boolean')throw failure(400,'INVALID_BOOTSTRAP');
        await this.refresh({retryFailed:true,full:finalize});
        const priorities=new Set(priorityIds);
        for(const item of this.pending)if(priorities.has(item.id))item.priority=true;
        const rank=new Map(priorityIds.map((id,index)=>[id,index]));
        this.pending.sort((a,b)=>Number(rank.has(b.id))-Number(rank.has(a.id)) || (rank.get(a.id)??0)-(rank.get(b.id)??0));
        const ready=[...this.rows.values()].filter(row=>row.status==='ready');
        const envelope=()=>({state:this.state,complete:this.state==='ready',generation:this.generation,progress:{...this.progress},inventoryVersion:this.inventoryVersion,...(inventoryVersion===this.inventoryVersion?{}:{inventory:[...this.inventory.keys()]}),readyCount:[...this.rows.values()].filter(row=>row.status==='ready').length,error:this.error,errors:[...this.rows.values()].filter(row=>row.status==='invalid').map(({id,error})=>({id,code:error}))});
        if(finalize)return {...envelope(),items:[],nextOffset:offset,...(this.state==='ready'?{manifest:ready.map(({id,revision})=>({id,revision}))}:{})};
        const page=ready.slice(offset,offset+limit),selected=new Map();
        for(const id of priorityIds){const row=this.rows.get(id);if(row?.status==='ready')selected.set(id,row);}
        for(const row of page)selected.set(row.id,row);
        const items=[],consumed=new Set();let bytes=0;
        for(const row of selected.values()){
            if(items.length && bytes+row.summaryBytes>PAGE_BYTES)break;
            let nextRevision=await this.fileStamp(row.id);
            if(nextRevision!==row.revision){this.markStale(row.id,row.revision,nextRevision,priorities.has(row.id));consumed.add(row.id);continue;}
            let summary;
            try{summary=JSON.parse(await this.readCache(summaryName(row.id)));if(typeof summary?.name!=='string'||summary.avatar!==row.id||summary.shallow!==true)throw new Error('invalid sidecar');}
            catch(error){if(error.code==='UNSAFE_INDEX_DIRECTORY')throw error;this.markStale(row.id,row.revision,nextRevision,priorities.has(row.id));consumed.add(row.id);continue;}
            Object.assign(summary,await this.chatStats(row.id));
            consumed.add(row.id);
            nextRevision=await this.fileStamp(row.id);
            if(nextRevision!==row.revision){this.markStale(row.id,row.revision,nextRevision,priorities.has(row.id));continue;}
            items.push({id:row.id,revision:row.revision,summary});bytes+=row.summaryBytes;
        }
        let nextOffset=offset;
        for(const row of page){if(!consumed.has(row.id))break;nextOffset++;}
        return {...envelope(),items,nextOffset};
    }
    async status(){
        await this.refresh();
        return {state:this.state,generation:this.generation,progress:{...this.progress},invalidationMode:this.watchFailed?'full-scan':'watch-hints',error:this.error,errors:[...this.rows.values()].filter(row=>row.status==='invalid').map(({id,error})=>({id,code:error}))};
    }
    async chatStats(id){
        const relative=id.replace('.png',''),directory=path.join(this.directories.chats,relative);
        let names;
        try{
            const realRoot=await fs.realpath(this.directories.chats),realDirectory=await fs.realpath(directory);
            const under=path.relative(realRoot,realDirectory);
            if(under==='..'||under.startsWith(`..${path.sep}`)||path.isAbsolute(under))throw failure(403,'UNSAFE_CHAT_DIRECTORY');
            names=await fs.readdir(directory);
        }catch(error){if(error.code==='ENOENT')return {chat_size:0,date_last_chat:0};throw error;}
        let chat_size=0,date_last_chat=0;
        for(const name of names){
            const file=await fs.realpath(path.join(directory,name));
            const relative=path.relative(await fs.realpath(directory),file);
            if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw failure(403,'UNSAFE_CHAT_FILE');
            const stat=await fs.stat(file);chat_size+=stat.size;date_last_chat=Math.max(date_last_chat,stat.mtimeMs);
        }
        return {chat_size,date_last_chat};
    }
    async createSnapshot(query,key){
        // Metadata rows are replaced, never mutated. Only the sorted arrays belong
        // to each query; sharing rows avoids retaining 32 copies of the catalogue.
        const rows=[...this.rows.values()].filter(row=>row.status==='ready' && normalized(row.name).includes(normalized(query.search.text)) && (query.filters.fav===null||Boolean(row.fav||row.fav==='true')===query.filters.fav));
        const chats=new Map();
        if(['chat_size','date_last_chat'].includes(query.sort.field))for(const row of rows)chats.set(row.id,await this.chatStats(row.id));
        const signature=chats.size?JSON.stringify([...chats]):null,previous=this.snapshots.get(key);
        const generation=signature===null?this.generation:previous?.base===this.generation && previous.signature===signature?previous.generation:`${this.generation}:${randomUUID()}`;
        rows.sort((left,right)=>{
            const field=query.sort.field,a=chats.get(left.id)?.[field]??left[field],b=chats.get(right.id)?.[field]??right[field];
            const difference=field==='id'?(a<b?-1:a>b?1:0):typeof a==='string'?a.localeCompare(b):Number(a??0)-Number(b??0);
            return (query.sort.direction==='asc'?difference:-difference)||(left.id<right.id?-1:left.id>right.id?1:0);
        });
        const snapshot={base:this.generation,generation,signature,rows,chats};
        this.snapshots.delete(key);this.snapshots.set(key,snapshot);
        if(this.snapshots.size>32)this.snapshots.delete(this.snapshots.keys().next().value);
        return snapshot;
    }
    async query(input={}){
        const query=normalizeCatalogQuery(input);
        const key=JSON.stringify({limit:query.limit,sort:query.sort,search:query.search,filters:query.filters});
        let cursor;
        if(query.cursor){
            try{cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString('utf8'));}catch{throw failure(400,'INVALID_CURSOR');}
            if(cursor.query!==key || !Number.isSafeInteger(cursor.offset)||cursor.offset<0)throw failure(400,'INVALID_CURSOR');
        }
        // Every new query reconciles current metadata. Cursor pages retain their
        // published ordering, while watcher hints and per-page fences detect edits.
        await this.refresh({retryFailed:true,full:!cursor});
        if(this.state!=='ready')return {status:this.state==='error'?500:202,body:await this.status()};
        let snapshot=cursor?this.snapshots.get(key):null;
        if(!snapshot){
            if(cursor && cursor.generation!==this.generation)throw failure(409,'CATALOG_CHANGED');
            snapshot=await this.createSnapshot(query,key);
        }
        if(snapshot.base!==this.generation || (cursor && cursor.generation!==snapshot.generation))throw failure(409,'CATALOG_CHANGED');
        const {generation,rows,chats}=snapshot,offset=cursor?.offset??0;
        if(offset>rows.length)throw failure(400,'INVALID_CURSOR');
        const items=[];let bytes=0;
        for(let index=offset;index<rows.length && items.length<query.limit;index++){
            const row=rows[index];if(items.length && bytes+row.summaryBytes>PAGE_BYTES)break;
            if(await this.fileStamp(row.id)!==row.revision)throw failure(409,'CATALOG_CHANGED');
            let summary;
            try{summary=JSON.parse(await this.readCache(summaryName(row.id)));if(!summary || typeof summary!=='object' || Array.isArray(summary) || typeof summary.name!=='string' || summary.avatar!==row.id)throw new Error('invalid sidecar');}
            catch(error){if(error.code==='UNSAFE_INDEX_DIRECTORY')throw error;this.rows.delete(row.id);await this.refresh();return {status:202,body:await this.status()};}
            Object.assign(summary,chats.get(row.id)||await this.chatStats(row.id));
            if(await this.fileStamp(row.id)!==row.revision)throw failure(409,'CATALOG_CHANGED');
            items.push({id:row.id,revision:row.revision,summary});bytes+=row.summaryBytes;
        }
        const next=offset+items.length;
        const nextCursor=next<rows.length?Buffer.from(JSON.stringify({generation,query:key,offset:next})).toString('base64url'):null;
        return {status:200,body:{generation,total:rows.length,items,nextCursor,failed:this.progress.failed}};
    }
    async searchSnapshot(){
        await this.refresh({retryFailed:true,full:true});
        if(this.state!=='ready')return {status:this.state==='error'?500:202,body:await this.status()};
        const items=[...this.rows.values()].filter(row=>row.status==='ready').map(({id,revision})=>({id,revision})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
        return {status:200,body:{generation:this.generation,items}};
    }
    async assertRevision(id,revision){
        if(!validId(id)||await this.fileStamp(id)!==revision)throw failure(409,'CHARACTER_CHANGED');
    }
    async assertGeneration(generation){
        // A completed full-catalog search gets a final metadata fence even if a
        // platform watcher has not delivered an edit notification yet.
        await this.refresh({full:true});
        if(this.state!=='ready'||this.generation!==generation)throw failure(409,'CATALOG_CHANGED');
    }
    async readSerialized(id,{signal}={}){
        signal?.throwIfAborted();
        if(this.disposed)throw failure(503,'CATALOG_CLOSED');
        if(!validId(id))throw failure(400,'INVALID_CHARACTER_ID');
        const revision=await this.fileStamp(id);if(!revision)throw failure(404,'CHARACTER_NOT_FOUND');
        const prepared=await this.readFull(id,this.directories,{signal});
        signal?.throwIfAborted();
        if(!prepared.metadata?.name)throw failure(422,'INVALID_CHARACTER');
        if(await this.fileStamp(id)!==revision)throw failure(409,'CHARACTER_CHANGED');
        return {revision,serialized:prepared.serialized};
    }
    async getSerialized(id,options){
        const {revision,serialized}=await this.readSerialized(id,options);
        return Buffer.concat([Buffer.from(`{"revision":${JSON.stringify(revision)},"character":`),serialized,Buffer.from('}')]);
    }
    async get(id){
        if(!validId(id))throw failure(400,'INVALID_CHARACTER_ID');
        const revision=await this.fileStamp(id);if(!revision)throw failure(404,'CHARACTER_NOT_FOUND');
        const character=await this.readCharacter(id,this.directories,{shallow:false});
        if(!character?.name)throw failure(422,'INVALID_CHARACTER');
        if(await this.fileStamp(id)!==revision)throw failure(409,'CHARACTER_CHANGED');
        return {revision,character};
    }
}
