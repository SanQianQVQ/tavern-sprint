/** Per-account HTTP failure metadata, bounded in memory and never read from terminal logs. */
export function createDebugLogs({now = Date.now} = {}) {
    const users = new Map();
    function prune() {
        const cutoff=now()-30*60*1000;
        for (const [key,value] of users) {
            if (value.updated < cutoff) users.delete(key);
            else value.entries=value.entries.filter(entry=>Date.parse(entry.time)>=cutoff);
        }
    }
    return {
        record(key, entry) {
            prune();
            if (!users.has(key)) {
                if (users.size >= 32) users.delete(users.keys().next().value);
                users.set(key,{entries:[],dropped:0,updated:now()});
            }
            const log = users.get(key); log.updated = now();
            log.entries.push({time:new Date(now()).toISOString(),method:entry.method,route:entry.route,status:entry.status});
            if (log.entries.length > 200) { log.entries.shift(); log.dropped++; }
        },
        snapshot(key) { prune(); const log = users.get(key); return {retentionMinutes:30,dropped:log?.dropped || 0,entries:structuredClone(log?.entries || [])}; },
    };
}

export function mountDebugRoutes(router, {version,activation,now = Date.now}) {
    const logs = createDebugLogs({now});
    router.use((req,res,next)=>{
        res.once('finish',()=>{
            if (res.statusCode < 400 || !req.user?.directories?.root) return;
            // Express route patterns are registered by the plugin, never request URLs/query strings.
            const route = typeof req.route?.path === 'string' ? req.route.path : 'unmatched';
            logs.record(req.user.directories.root,{route,method:['GET','POST','PUT','DELETE','HEAD','PATCH'].includes(req.method)?req.method:'OTHER',status:res.statusCode});
        });
        next();
    });
    router.get('/debug',(req,res)=>res.json({format:1,version,node:process.version,platform:process.platform,arch:process.arch,
        activation:activation().state,log:logs.snapshot(req.user.directories.root)}));
}
