import fs from 'node:fs';
import path from 'node:path';
import {validatePublicPath} from '../shared/cdn.js';

/** Called only by the native public express.static setHeaders callback. */
export function createCdnHeaderHandler(root,getConfig) {
    const publicRoot=path.join(fs.realpathSync(root),'public');
    return (req,res,file)=>{
        const config=getConfig();
        if(!config.enabled||!['GET','HEAD'].includes(req.method)||req.headers.authorization||req.headers.range||![200,304].includes(res.statusCode)||res.hasHeader('Set-Cookie'))return;
        if(/(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(String(res.getHeader('Cache-Control')||'')))return;
        if(String(res.getHeader('Vary')||'').split(',').some(value=>['*','cookie','authorization'].includes(value.trim().toLowerCase())))return;
        const url=req.originalUrl||req.url;
        if(!config.publicPaths.includes(url)||req.headers.host!==new URL(config.publicOrigin).host)return;
        try {
            validatePublicPath(url);
            const expected=path.join(publicRoot,url.slice(1));
            // Symlinks (including ancestor links) are never promoted to public data.
            if(fs.realpathSync(file)!==expected||fs.realpathSync(expected)!==expected||!fs.statSync(expected).isFile())return;
        } catch {return;}
        res.setHeader('Cache-Control',`public, max-age=0, s-maxage=${config.edgeTtl}, must-revalidate`);
        res.setHeader('CDN-Cache-Control',`public, max-age=${config.edgeTtl}`);
        res.setHeader('X-TavernSprint-CDN',config.provider);
        // cookie-session writes Set-Cookie from its later on-headers hook. Revoke
        // shared caching if that hook or another middleware adds identity state.
        const setHeader=res.setHeader;
        let revoked=false;
        res.setHeader=function(name,value) {
            const result=setHeader.call(this,name,value);
            if(this.hasHeader('Set-Cookie')||this.hasHeader('Content-Range')
                ||String(this.getHeader('Vary')||'').split(',').some(value=>['*','cookie','authorization'].includes(value.trim().toLowerCase()))
                ||/(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(String(this.getHeader('Cache-Control')||'')))revoked=true;
            if(revoked) {
                setHeader.call(this,'Cache-Control','private, no-store');
                setHeader.call(this,'CDN-Cache-Control','no-store');
                this.removeHeader('X-TavernSprint-CDN');
            }
            return result;
        };
    };
}
