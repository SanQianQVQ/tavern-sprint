import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const fail = (status, code) => Object.assign(new Error(code), { status, code });
const stamp = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const REVISION = 'X-TavernSprint-Revision';
const SCOPE = 'X-TavernSprint-Scope';
const MAX_BODY = 64 * 1024 * 1024;

export async function loadPrivateDataAdapter(root) {
    try {
        const source = await fs.readFile(path.join(root, 'src/endpoints/worldinfo.js'), 'utf8');
        if (!source.includes("import sanitize from 'sanitize-filename';")
            || !source.includes('const filename = sanitize(`${worldInfoName}.json`);')
            || !source.includes('const dummyObject = allowDummy ? { entries: {} } : null;')) {
            return { supported: false, reason: '世界书原生文件名或缺失文件处理尚未适配' };
        }
        const sanitize = createRequire(path.join(root, 'package.json'))('sanitize-filename');
        return { supported: true, reason: '', worldId: name => sanitize(`${name}.json`) };
    } catch (error) { return { supported: false, reason: error.code || error.message }; }
}

/** Opaque browser partition identity, not a digest of private document contents. */
export async function privateDataScope(user) {
    const root = await fs.realpath(user.directories.root);
    const stat = await fs.stat(root, { bigint: true });
    // Some filesystems report ctime as birthtime. Atomic settings saves change
    // the directory's ctime without replacing the directory or the account.
    return createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino), user.profile?.handle, user.profile?.created])).digest('hex');
}

export function createPrivateDataService({ worldId, entityCatalog, schedule, onBodyRead = () => {}, beforeBodyRead = async () => {} }) {
    const lifetime = new AbortController(), queue = [], jobs = new Set();
    let activeBodies = 0;
    async function runBody(task, signal, directories) {
        signal.throwIfAborted();
        if (activeBodies < 2) activeBodies++;
        else {
            if (queue.length >= 32) throw fail(429, 'WORLD_QUEUE_FULL');
            await new Promise((resolve, reject) => {
                const entry = { resolve, cleanup: () => signal.removeEventListener('abort', cancel) };
                const cancel = () => {
                    const index = queue.indexOf(entry);
                    if (index < 0) return;
                    queue.splice(index, 1); entry.cleanup(); reject(signal.reason);
                };
                queue.push(entry); signal.addEventListener('abort', cancel, { once: true });
            });
        }
        try { signal.throwIfAborted(); return await (schedule ? schedule(task, { signal, priority: true, directories }) : task()); }
        finally {
            const next = queue.shift();
            if (next) { next.cleanup(); next.resolve(); } else activeBodies--;
        }
    }
    async function checkScope(user, input) {
        const scope = await privateDataScope(user);
        if (input?.scope !== scope) throw fail(409, 'PRIVATE_CACHE_IDENTITY_CHANGED');
        if (input.cachedRevision !== undefined && typeof input.cachedRevision !== 'string') throw fail(400, 'INVALID_PRIVATE_REVISION');
        return scope;
    }
    async function locateWorld(user, name) {
        if (typeof name !== 'string' || !name || name.length > 1024) throw fail(400, 'INVALID_WORLD_NAME');
        if (typeof worldId !== 'function') throw fail(503, 'WORLD_CACHE_UNSUPPORTED');
        const suppliedRoot = path.resolve(user.directories.root);
        const root = await fs.realpath(suppliedRoot);
        const relative = path.relative(suppliedRoot, path.resolve(user.directories.worlds));
        const directory = path.join(root, relative);
        if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw fail(403, 'UNSAFE_WORLD_PATH');
        const folder = await fs.lstat(directory);
        if (!folder.isDirectory() || folder.isSymbolicLink() || await fs.realpath(directory) !== directory) throw fail(403, 'UNSAFE_WORLD_PATH');
        const id = worldId(name);
        if (!id || path.basename(id) !== id || id.includes('\\') || id.includes('\0')) throw fail(400, 'INVALID_WORLD_NAME');
        const target = path.join(directory, id);
        let stat;
        try { stat = await fs.lstat(target, { bigint: true }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return { directory, target, revision: null }; }
        if (!stat.isFile() || stat.isSymbolicLink()) throw fail(403, 'UNSAFE_WORLD_PATH');
        return { directory, target, stat, folderIdentity: `${folder.dev}:${folder.ino}`, revision: stamp(stat) };
    }
    async function versions(user, input, { signal } = {}) {
        const scope = await checkScope(user, input);
        if (!Array.isArray(input.names) || input.names.length > 512 || input.names.some(name => typeof name !== 'string')) throw fail(400, 'INVALID_WORLD_NAMES');
        const result = new Array(input.names.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(8, input.names.length) }, async () => {
            while (next < input.names.length) {
                const index = next++;
                signal?.throwIfAborted();
                result[index] = { name: input.names[index], revision: (await locateWorld(user, input.names[index])).revision };
            }
        }));
        return { scope, text: JSON.stringify({ versions: result }) };
    }
    async function worldRead(user, input, signal, admitted = false) {
        signal.throwIfAborted();
        const scope = await checkScope(user, input);
        const { directory, target, stat, folderIdentity, revision } = await locateWorld(user, input.name);
        if (revision === null) return { scope, revision: null, text: '{"entries":{}}' };
        signal?.throwIfAborted();
        if (input.cachedRevision === revision) return { scope, revision, unchanged: true };
        if (stat.size > BigInt(MAX_BODY)) return { scope, bypass: true };
        // Revision-only hits do not wait behind large body parsing. Recheck after
        // admission so a queued request does not read a superseded file revision.
        if (!admitted) return runBody(() => worldRead(user, input, signal, true), signal, user.directories);
        const validFolder = async () => {
            const current = await fs.lstat(directory);
            if (!current.isDirectory() || current.isSymbolicLink() || `${current.dev}:${current.ino}` !== folderIdentity || await fs.realpath(directory) !== directory) throw fail(403, 'UNSAFE_WORLD_PATH');
        };
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            await validFolder();
            if (stamp(await handle.stat({ bigint: true })) !== revision) throw fail(409, 'WORLD_CHANGED');
            signal.throwIfAborted();
            await beforeBodyRead({ signal, bytes: Number(stat.size) });
            signal.throwIfAborted();
            // The file may grow while open. Never let readFile follow that growth
            // beyond the inspected size or the cache's single-body budget.
            const buffer = Buffer.alloc(Number(stat.size));
            let offset = 0;
            while (offset < buffer.length) {
                signal.throwIfAborted();
                const { bytesRead } = await handle.read(buffer, offset, Math.min(256 * 1024, buffer.length - offset), offset);
                if (!bytesRead) throw fail(409, 'WORLD_CHANGED');
                offset += bytesRead;
            }
            const text = buffer.toString('utf8');
            const current = await fs.lstat(target, { bigint: true });
            if (stamp(current) !== revision || stamp(await handle.stat({ bigint: true })) !== revision
                || await fs.realpath(directory) !== directory) throw fail(409, 'WORLD_CHANGED');
            await validFolder();
            signal?.throwIfAborted();
            onBodyRead(Buffer.byteLength(text));
            return { scope, revision, text: JSON.stringify(JSON.parse(text)) };
        } finally { await handle.close(); }
    }
    async function entity(user, input, { signal } = {}) {
        const scope = await checkScope(user, input);
        if (input.collection === 'quickreplies') throw fail(400, 'INVALID_PRESET_COLLECTION');
        const catalog = await entityCatalog(user, input.collection);
        const current = await catalog.revision({ id: input.id, revision: input.revision });
        signal?.throwIfAborted();
        if (input.cachedRevision === current.revision) return { scope, revision: current.revision, unchanged: true };
        const payload = await catalog.get({ id: input.id, revision: current.revision }, { signal });
        return { scope, revision: payload.revision, text: JSON.stringify(payload) };
    }
    function world(user, input, { signal } = {}) {
        const combined = AbortSignal.any(signal ? [signal, lifetime.signal] : [lifetime.signal]);
        const job = worldRead(user, input, combined); jobs.add(job);
        job.then(() => jobs.delete(job), () => jobs.delete(job)); return job;
    }
    return { world, entity, versions, async dispose() {
        lifetime.abort(new DOMException('Private data service closed', 'AbortError'));
        await Promise.allSettled([...jobs]);
    } };
}

export function mountPrivateDataRoutes(router, { service, getConfig }) {
    for (const kind of ['world', 'entity', 'versions']) router.post(`/private-data/${kind}`, async (req, res) => {
        const controller = new AbortController();
        const abort = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', abort); req.once?.('aborted', abort);
        try {
            const config = await getConfig(req.user);
            const feature = kind === 'entity' ? 'presetCache' : 'worldCache';
            if (config.providers[feature] !== 'tavern' || config.capabilities[feature]?.supported !== true) throw fail(503, 'PRIVATE_CACHE_DISABLED');
            if (req.aborted || res.destroyed) controller.abort();
            const result = await service[kind](req.user, req.body, { signal: controller.signal });
            if (res.destroyed) return;
            if (await privateDataScope(req.user) !== result.scope) throw fail(409, 'PRIVATE_CACHE_IDENTITY_CHANGED');
            res.set('Cache-Control', 'private, no-store'); res.set(SCOPE, result.scope);
            if (result.bypass) { res.set('X-TavernSprint-Bypass', 'body-limit'); return res.status(204).end(); }
            if (result.revision) res.set(REVISION, result.revision);
            if (result.unchanged) return res.status(204).end();
            return res.type('application/json').send(result.text);
        } catch (error) {
            if (!res.destroyed) res.status(error.status || 500).json({ code: error.code || 'PRIVATE_CACHE_FAILED' });
        } finally { res.off('close', abort); req.off?.('aborted', abort); }
    });
}
