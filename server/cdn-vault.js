import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { cdnError, validateCdnCredentials } from '../shared/cdn.js';
const AAD=Buffer.from('tavern-sprint:cdn-credentials:v1');
const failure=()=>cdnError('CDN 凭据存储不可用；请检查密钥备份与文件权限',503,'CDN_STORAGE_UNAVAILABLE');
export async function readCdnFile(file) {
    const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
        const stat=await handle.stat();
        if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size>128*1024)throw failure();
        return JSON.parse(await handle.readFile('utf8'));
    } finally {await handle.close();}
}
export function createCdnVault(dataRoot) {
    const directory=path.join(dataRoot,'_secrets'),file=path.join(directory,'tavern-sprint-cdn.key');
    async function key(create=false) {
        try {
            if(create)await fs.mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
            const stat=await fs.lstat(directory);
            if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw failure();
            if(create) {
                let handle,generated;
                try {handle=await fs.open(file,'wx',0o600);generated=randomBytes(32);await handle.writeFile(generated);await handle.sync();}
                catch(error){if(error.code!=='EEXIST')throw error;}
                finally {generated?.fill(0);await handle?.close();}
            }
            const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
            try {const info=await handle.stat();if(!info.isFile()||(info.mode&0o077)!==0||info.size!==32)throw failure();return await handle.readFile();}
            finally {await handle.close();}
        } catch {throw failure();}
    }
    async function encrypt(credentials,{hasEnvelope=false}={}) {
        const bytes=await key(!hasEnvelope);
        try {
            const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',bytes,iv,{authTagLength:16});cipher.setAAD(AAD);
            const ciphertext=Buffer.concat([cipher.update(JSON.stringify(credentials),'utf8'),cipher.final()]);
            return {version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
        } finally {bytes.fill(0);}
    }
    async function decrypt(envelope) {
        const bytes=await key();
        try {
            if(envelope?.version!==1||typeof envelope.iv!=='string'||typeof envelope.tag!=='string'||typeof envelope.ciphertext!=='string')throw failure();
            const iv=Buffer.from(envelope.iv,'base64'),tag=Buffer.from(envelope.tag,'base64');
            if(iv.length!==12||tag.length!==16||envelope.ciphertext.length>16384)throw failure();
            const decipher=createDecipheriv('aes-256-gcm',bytes,iv,{authTagLength:16});decipher.setAAD(AAD);decipher.setAuthTag(tag);
            const plain=Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext,'base64')),decipher.final()]);
            try{return validateCdnCredentials(JSON.parse(plain.toString('utf8')));}finally{plain.fill(0);}
        } catch {throw failure();} finally {bytes.fill(0);}
    }
    return {encrypt,decrypt};
}
