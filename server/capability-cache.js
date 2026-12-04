import fs from 'node:fs/promises';

async function identity(file) {
    try {
        const [link, target] = await Promise.all([fs.lstat(file,{bigint:true}),fs.stat(file,{bigint:true})]);
        return [link,target].map(stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`).join('/');
    } catch (error) { if (error.code==='ENOENT') return 'missing'; throw error; }
}

/** Cache a source-derived capability result, never user configuration. */
export class CapabilityCache {
    constructor(files,evaluate) { this.files=files;this.evaluate=evaluate;this.pending=null;this.signature=null; }
    async metadata() { return (await Promise.all(this.files.map(identity))).join('|'); }
    async get() {
        if (!this.pending) this.pending=this.check().finally(()=>{this.pending=null;});
        return structuredClone(await this.pending);
    }
    async check() {
        for(let attempt=0;attempt<3;attempt++) {
            const before=await this.metadata();
            if(before===this.signature)return this.value;
            const value=await this.evaluate();
            if(before!==await this.metadata())continue;
            this.signature=before;this.value=value;return value;
        }
        throw Object.assign(new Error('Source files changed during capability evaluation'),{status:503});
    }
}
