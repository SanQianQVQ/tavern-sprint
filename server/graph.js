import fs from 'node:fs/promises';
import path from 'node:path';
import { init, parse } from 'es-module-lexer';

const ORIGIN = 'http://tavern-sprint.invalid';
const EXTENSION_PREFIX = '/scripts/extensions/';
function within(parent, child) { const relative = path.relative(parent, child); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); }
export async function safeFile(root, relative) {
    const candidate = path.resolve(root, relative);
    if (!within(path.resolve(root), candidate)) return null;
    try {
        const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(candidate)]);
        if (!within(realRoot, realFile)) return null;
        return (await fs.stat(realFile)).isFile() ? realFile : null;
    } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
/** Permanent compatibility decisions require ordinary files through ordinary ancestors. */
export async function verifiedSourceFiles(root, ...relatives) {
    try {
        const realRoot=await fs.realpath(root);
        const valid=await Promise.all(relatives.map(async relative=>{
            const file=path.resolve(realRoot,relative);
            return within(realRoot,file) && (await fs.realpath(file))===file && (await fs.lstat(file)).isFile();
        }));
        return valid.every(Boolean);
    } catch { return false; }
}
export function moduleUrl(specifier, base = '/') {
    if (typeof specifier !== 'string' || (!specifier.startsWith('.') && !specifier.startsWith('/')) || specifier.startsWith('//') || specifier.includes('\\')) return null;
    try {
        const url = new URL(specifier, ORIGIN + base);
        if (url.origin !== ORIGIN || /%2f|%5c|%00/i.test(url.pathname)) return null;
        decodeURIComponent(url.pathname);
        return url.pathname + url.search + url.hash;
    } catch { return null; }
}
export class ModuleAnalysis {
    cache = new Map();
    parses = 0;
    async read(file) {
        const stat = await fs.stat(file);
        // Bound one-file parser memory while supporting content-rich modules up to 8 MiB.
        // Larger bundles still retain their entry URL even when parsing is skipped.
        if (stat.size > 16 * 1024 * 1024) return { imports: [], bytes: stat.size };
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const existing = this.cache.get(file);
        if (existing?.stamp === stamp) return existing;
        await init;
        const source = await fs.readFile(file, 'utf8');
        let imports;
        try { imports = path.extname(file).toLowerCase()==='.css'
            ? [...source.replace(/\/\*[\s\S]*?\*\//g,'').matchAll(/@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)].map(match=>match[1])
            : parse(source)[0].filter(item => item.d === -1 && item.n).map(item => item.n); }
        catch { imports = []; }
        this.parses++;
        const result = {stamp, imports, bytes:stat.size};
        if (this.cache.size >= 2048) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(file, result);
        return result;
    }
}
export async function extensionEntries(root, user, settings, version, {includeUser = true} = {}) {
    const disabled = new Set(settings.extension_settings?.disabledExtensions || []);
    const manifests = new Map(), directories = new Map();
    const groups = [
        [path.join(root,'public/scripts/extensions'), ''],
        [path.join(root,'public/scripts/extensions/third-party'), 'third-party/'],
        ...(includeUser ? [[user.directories.extensions, 'third-party/']] : []),
    ];
    for (const [directory, prefix] of groups) {
        let folders;
        try { folders = await fs.readdir(directory, {withFileTypes:true}); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        for (const folder of folders) {
            if ((!folder.isDirectory() && !folder.isSymbolicLink()) || (!prefix && folder.name === 'third-party')) continue;
            const name = prefix + folder.name;
            if (disabled.has(name) || manifests.has(name)) continue;
            const file = await safeFile(directory, `${folder.name}/manifest.json`);
            if (!file) continue;
            try { manifests.set(name, JSON.parse(await fs.readFile(file,'utf8'))); directories.set(name,path.dirname(file)); }
            catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        }
    }
    const entries = [], styles = [], managementEntries = [];
    const allowed = new Set();
    for (const [name, manifest] of [...manifests].sort((a,b) => (Number(a[1].loading_order) || 0) - (Number(b[1].loading_order) || 0))) {
        // Extras modules and minimum client versions require browser-side negotiation.
        if ((Array.isArray(manifest.requires) && manifest.requires.length) || manifest.minimum_client_version) continue;
        if (Array.isArray(manifest.dependencies) && manifest.dependencies.some(dep => !manifests.has(dep) || disabled.has(dep))) continue;
        if (name.startsWith('third-party/') && manifest.auto_update && settings.currentVersion !== version) continue;
        const base = `${EXTENSION_PREFIX}${name}/`;
        if(typeof manifest.css==='string'&&manifest.css){const style=moduleUrl(`./${manifest.css}`,base);if(style&&new URL(style,ORIGIN).pathname.startsWith(base)){styles.push(style);allowed.add(name);}}
        if (typeof manifest.js !== 'string' || !manifest.js) continue;
        const url = moduleUrl(`./${manifest.js}`, base);
        if (!url || !new URL(url, ORIGIN).pathname.startsWith(base)) continue;
        allowed.add(name); entries.push(url);
        // Our consent entry imports management only after fresh authorization.
        // Preload that known dynamic boundary without executing it, then let the
        // normal graph walker discover its current static imports at native URLs.
        if (manifest.js === 'frontend/consent-entry.js') {
            const packageFile = await safeFile(directories.get(name),'package.json');
            if (packageFile) {
                try {
                    if (JSON.parse(await fs.readFile(packageFile,'utf8')).name === 'tavern-sprint') managementEntries.push(`${base}frontend/index.js`);
                } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
            }
        }
    }
    return {entries, styles, allowed, managementEntries};
}
export async function buildGraph({root, user, entries, allowed, analysis, byteBudget = Infinity, extensionOnly = false}) {
    const queue = [...entries]; const entrySet = new Set(entries); const seen = new Set();
    const result = []; let dependencyBytes = 0; let dependencyVisits = 0;
    // Every eligible startup entry is retained, even a large bundle. Budgets constrain
    // dependency exploration, not the number or size of extensions a user may install.
    // No default byte ceiling: a required static import is not optional because
    // another module already consumed two MiB of source text.
    for (let index = 0; index < queue.length; index++) {
        const url = queue[index];
        if (seen.has(url)) continue;
        seen.add(url);
        const isEntry = entrySet.has(url);
        if (!isEntry && dependencyVisits++ >= 2048) break;
        const pathname = decodeURIComponent(new URL(url, ORIGIN).pathname);
        // Core modules are needed before extensions can activate. Their separate plan
        // must not consume the extension-specific exploration budget a second time.
        if (extensionOnly && !pathname.startsWith(EXTENSION_PREFIX)) continue;
        let file;
        if (pathname.startsWith(EXTENSION_PREFIX)) {
            const parts = pathname.slice(EXTENSION_PREFIX.length).split('/');
            const name = parts[0] === 'third-party' ? parts.slice(0,2).join('/') : parts[0];
            // Static imports from the core are mandatory even when their files live
            // inside an extension directory (for example regex/engine.js).
            if (extensionOnly && !allowed.has(name)) continue;
            if (name.startsWith('third-party/')) {
                const relative = pathname.slice(`${EXTENSION_PREFIX}third-party/`.length);
                file = await safeFile(path.join(root,'public/scripts/extensions/third-party'), relative);
                if (!file) file = await safeFile(user.directories.extensions, relative);
            } else file = await safeFile(path.join(root,'public'), pathname.slice(1));
        } else file = await safeFile(path.join(root,'public'), pathname.slice(1));
        if (!file || !['.js','.mjs'].includes(path.extname(file))) continue;
        const data = await analysis.read(file);
        if (!isEntry && dependencyBytes + data.bytes > byteBudget) continue;
        if (!isEntry) dependencyBytes += data.bytes;
        result.push(url);
        for (const specifier of data.imports) {
            const dependency = moduleUrl(specifier, url);
            if (dependency) queue.push(dependency);
        }
    }
    return result;
}

/** CSS imports are downloaded as styles, never executed as JavaScript modules. */
export async function buildStyleGraph({root,user,entries,allowed,analysis}) {
    const queue=[...entries],seen=new Set(),result=[];
    for(let index=0;index<queue.length&&index<2048;index++) {
        const url=queue[index];if(seen.has(url))continue;seen.add(url);
        const pathname=decodeURIComponent(new URL(url,ORIGIN).pathname);
        if(!pathname.startsWith(EXTENSION_PREFIX)||path.extname(pathname).toLowerCase()!=='.css')continue;
        const parts=pathname.slice(EXTENSION_PREFIX.length).split('/');
        const name=parts[0]==='third-party'?parts.slice(0,2).join('/'):parts[0];
        if(!allowed.has(name))continue;
        const relative=pathname.slice(`${EXTENSION_PREFIX}third-party/`.length);
        const file=name.startsWith('third-party/')
            ? await safeFile(path.join(root,'public/scripts/extensions/third-party'),relative)||await safeFile(user.directories.extensions,relative)
            : await safeFile(path.join(root,'public'),pathname.slice(1));
        if(!file)continue;result.push(url);
        for(const specifier of (await analysis.read(file)).imports){const dependency=moduleUrl(specifier,url);if(dependency)queue.push(dependency);}
    }
    return result;
}
