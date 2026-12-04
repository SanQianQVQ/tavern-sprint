#!/usr/bin/env node
/** Measurement-only Node preload. Never install in a production server. */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';

let active = false;

function categoryFor(value, dataRoot) {
    if (typeof value === 'number') return null;
    const file = value instanceof URL ? fileURLToPath(value) : String(value);
    const relative = path.relative(dataRoot, path.resolve(file));
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return null;
    const parts = relative.split(path.sep);
    const categories = { characters: 'character', chats: 'chat', worlds: 'world', QuickReplies: 'quickReply', extensions: 'extension' };
    const folder = parts[0] === '_cache' ? undefined : parts[1];
    const category = folder?.endsWith(' Settings') ? 'preset' : categories[folder] || 'infrastructure';
    return { category, file: relative };
}

function byteLength(value, encoding) {
    return typeof value === 'string' ? Buffer.byteLength(value, encoding || 'utf8') : value?.byteLength || 0;
}

export async function installObserver({ dataRoot, sourceRoot, socketPath, intervalMs = 50 }) {
    if (!dataRoot || !path.isAbsolute(dataRoot)) throw new Error('An absolute dataRoot is required');
    if (sourceRoot && !path.isAbsolute(sourceRoot)) throw new Error('sourceRoot must be absolute');
    if (active) throw new Error('Only one observer may be installed per process');
    if (!Number.isFinite(intervalMs) || intervalMs < 10) throw new Error('intervalMs must be at least 10');
    active = true;
    let closed = false;
    let phase = 'startup';
    let started = performance.now();
    let pendingReads = 0;
    let reads = new Map();
    const descriptors = new Map();
    let readFileDepth = 0;
    let metadataOperations = {};
    const rememberDescriptor = (descriptor, file) => {
        const entry = { file: path.resolve(file instanceof URL ? fileURLToPath(file) : String(file)) };
        descriptors.set(descriptor, entry);
        return entry;
    };
    const forgetDescriptor = (descriptor, entry) => {
        if (descriptors.get(descriptor) === entry) descriptors.delete(descriptor);
    };
    const classify = value => {
        if (typeof value === 'number') value = descriptors.get(value)?.file;
        if (value === undefined) return null;
        const content = categoryFor(value, dataRoot);
        if (content || !sourceRoot) return content;
        const source = categoryFor(value, sourceRoot);
        return source ? { category: 'source', file: source.file } : null;
    };
    const recordMetadata = (value, method, failed = false) => {
        const target = classify(value);
        if (!target || closed) return;
        const row = metadataOperations[target.category] ||= {};
        const key = failed ? `${method}Failed` : method;
        row[key] = (row[key] || 0) + 1;
    };
    let memory;
    const restorers = [];
    const sampleMemory = () => {
        const current = process.memoryUsage();
        if (!memory) memory = { samples: 0, sampledPeakHeapUsedBytes: 0, sampledPeakRssBytes: 0, sampleIntervalMs: intervalMs };
        memory.samples++;
        memory.sampledPeakHeapUsedBytes = Math.max(memory.sampledPeakHeapUsedBytes, current.heapUsed);
        memory.sampledPeakRssBytes = Math.max(memory.sampledPeakRssBytes, current.rss);
        memory.currentHeapUsedBytes = current.heapUsed;
        memory.currentRssBytes = current.rss;
    };
    const begin = value => {
        const target = classify(value);
        if (!target || closed) return () => {};
        pendingReads++;
        let done = false;
        return (bytes = 0, error = false) => {
            if (done) return;
            done = true;
            pendingReads--;
            if (closed) return;
            const row = reads.get(target.category) || { operations: 0, files: new Set(), returnedBytes: 0, failedOperations: 0 };
            if (error) row.failedOperations++;
            else { row.operations++; row.files.add(target.file); row.returnedBytes += bytes; }
            reads.set(target.category, row);
        };
    };
    const replace = (object, key, makeWrapper) => {
        const original = object[key];
        object[key] = makeWrapper(original);
        restorers.push(() => { object[key] = original; });
    };
    for (const method of ['stat', 'lstat', 'readdir']) {
        replace(fs, method + 'Sync', original => function (file, ...args) {
            try { const value = original.call(this, file, ...args); recordMetadata(file, method); return value; }
            catch (error) { recordMetadata(file, method, true); throw error; }
        });
        replace(fs, method, original => function (file, ...args) {
            const callback = args.pop();
            return original.call(this, file, ...args, (error, value) => { recordMetadata(file, method, Boolean(error)); callback(error, value); });
        });
        replace(fs.promises, method, original => async function (file, ...args) {
            try { const value = await original.call(this, file, ...args); recordMetadata(file, method); return value; }
            catch (error) { recordMetadata(file, method, true); throw error; }
        });
    }
    const encodingOf = options => typeof options === 'string' ? options : options?.encoding;
    replace(fs, 'openSync', original => function (file, ...args) {
        const descriptor = original.call(this, file, ...args);
        rememberDescriptor(descriptor, file);
        return descriptor;
    });
    replace(fs, 'open', original => function (file, ...args) {
        if (typeof args.at(-1) !== 'function') return original.call(this, file, ...args);
        const callback = args.pop();
        return original.call(this, file, ...args, (error, descriptor) => {
            if (!error && !closed) rememberDescriptor(descriptor, file);
            callback(error, descriptor);
        });
    });
    replace(fs, 'readSync', original => function (descriptor, ...args) {
        // readFileSync may call this exported method internally. Its outer
        // operation already accounts for these bytes, including fd callers.
        const finish = readFileDepth ? () => {} : begin(descriptor);
        try { const count = original.call(this, descriptor, ...args); finish(count); return count; }
        catch (error) { finish(0, true); throw error; }
    });
    replace(fs, 'closeSync', original => function (descriptor) {
        const entry = descriptors.get(descriptor);
        try { return original.call(this, descriptor); }
        finally { forgetDescriptor(descriptor, entry); }
    });
    replace(fs, 'close', original => function (descriptor, callback) {
        if (typeof callback !== 'function') return original.apply(this, arguments);
        const entry = descriptors.get(descriptor);
        return original.call(this, descriptor, error => {
            if (!error) forgetDescriptor(descriptor, entry);
            callback(error);
        });
    });
    replace(fs, 'readFileSync', original => function (file, options) {
        const finish = begin(file);
        try { readFileDepth++; const data = original.apply(this, arguments); finish(byteLength(data, encodingOf(options))); return data; }
        catch (error) { finish(0, true); throw error; }
        finally { readFileDepth--; }
    });
    replace(fs, 'readFile', original => function (file, ...args) {
        const callback = args.pop();
        const finish = begin(file);
        try {
            return original.call(this, file, ...args, (error, data) => {
                finish(byteLength(data, encodingOf(args[0])), Boolean(error));
                callback(error, data);
            });
        } catch (error) { finish(0, true); throw error; }
    });
    replace(fs.promises, 'readFile', original => async function (file, options) {
        const finish = begin(file);
        try { const data = await original.apply(this, arguments); finish(byteLength(data, encodingOf(options))); return data; }
        catch (error) { finish(0, true); throw error; }
    });
    replace(fs, 'createReadStream', original => function (file, options) {
        const finish = begin(typeof options?.fd === 'number' ? options.fd : file);
        let stream;
        try { stream = original.apply(this, arguments); } catch (error) { finish(0, true); throw error; }
        stream.once('end', () => finish(stream.bytesRead));
        stream.once('close', () => finish(stream.bytesRead, Boolean(stream.errored)));
        return stream;
    });
    replace(fs.promises, 'open', original => async function (file, ...args) {
        const handle = await original.call(this, file, ...args);
        const descriptor = handle.fd;
        const entry = closed ? undefined : rememberDescriptor(descriptor, file);
        const closeHandle = handle.close;
        handle.close = async function (...closeArgs) {
            try { return await closeHandle.apply(this, closeArgs); }
            finally { forgetDescriptor(descriptor, entry); }
        };
        const stat = handle.stat;
        handle.stat = async function (...statArgs) {
            try { const value = await stat.apply(this, statArgs); recordMetadata(file, 'stat'); return value; }
            catch (error) { recordMetadata(file, 'stat', true); throw error; }
        };
        for (const method of ['read', 'readv', 'readFile']) {
            const read = handle[method];
            handle[method] = async function (...readArgs) {
                const finish = begin(file);
                try {
                    const result = await read.apply(this, readArgs);
                    finish(method === 'readFile' ? byteLength(result, encodingOf(readArgs[0])) : result.bytesRead);
                    return result;
                } catch (error) { finish(0, true); throw error; }
            };
        }
        return handle;
    });
    syncBuiltinESMExports();
    sampleMemory();
    const timer = setInterval(sampleMemory, intervalMs);
    timer.unref();
    const snapshot = () => {
        sampleMemory();
        return {
            schemaVersion: 1, phase, elapsedMs: performance.now() - started, pendingReads,
            reads: Object.fromEntries([...reads].map(([category, row]) => [category, {
                operations: row.operations, uniqueFiles: row.files.size, returnedBytes: row.returnedBytes, failedOperations: row.failedOperations,
            }])),
            metadataOperations: structuredClone(metadataOperations),
            memory: { ...memory },
        };
    };
    const reset = nextPhase => {
        if (pendingReads) throw new Error('Cannot reset while tracked reads are pending');
        if (typeof nextPhase !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(nextPhase)) throw new Error('Invalid phase label');
        reads = new Map(); metadataOperations = {}; memory = undefined; phase = nextPhase; started = performance.now();
        return snapshot();
    };
    let server;
    const close = async () => {
        if (closed) return;
        closed = true; clearInterval(timer);
        descriptors.clear();
        for (const restore of restorers.reverse()) restore();
        syncBuiltinESMExports(); active = false;
        if (server?.listening) await new Promise(resolve => server.close(resolve));
    };
    try {
        if (socketPath) {
            if (!path.isAbsolute(socketPath)) throw new Error('socketPath must be absolute');
            server = net.createServer(socket => {
                // A timed-out observer client must never take down the measured host.
                socket.on('error', () => socket.destroy());
                socket.setEncoding('utf8'); socket.setTimeout(3000, () => socket.destroy());
                let input = '', responded = false;
                socket.on('data', chunk => {
                    if (responded || socket.destroyed) return;
                    input += chunk;
                    if (input.length > 1024) return socket.destroy();
                    if (!input.includes('\n')) return;
                    responded = true;
                    let result;
                    try {
                        const request = JSON.parse(input.slice(0, input.indexOf('\n')));
                        if (!['snapshot', 'reset'].includes(request.command)) throw new Error('Unknown observer command');
                        result = request.command === 'reset' ? reset(request.phase) : snapshot();
                    } catch (error) { result = { error: error.message }; }
                    if (!socket.destroyed && !socket.writableEnded) socket.end(`${JSON.stringify(result)}\n`);
                });
            });
            await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
            fs.chmodSync(socketPath, 0o600);
            server.unref();
        }
        return { snapshot, reset, close };
    } catch (error) { await close(); throw error; }
}

export function requestObservation(socketPath, request = { command: 'snapshot' }) {
    return new Promise((resolve, reject) => {
        const client = net.createConnection(socketPath);
        let output = '';
        client.setEncoding('utf8');
        client.setTimeout(5000, () => client.destroy(new Error('Observer request timed out')));
        client.once('connect', () => client.end(`${JSON.stringify(request)}\n`));
        client.on('data', chunk => { output += chunk; });
        client.once('error', reject);
        client.once('end', () => {
            try { const data = JSON.parse(output); if (data.error) throw new Error(data.error); resolve(data); }
            catch (error) { reject(error); }
        });
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const args = process.argv.slice(2);
    const socketPath = args[args.indexOf('--socket') + 1];
    if (!args.includes('--socket') || !socketPath) throw new Error('Usage: node observe-server.mjs --socket /absolute/metrics.sock [--reset phase]');
    const resetIndex = args.indexOf('--reset');
    console.log(JSON.stringify(await requestObservation(socketPath, resetIndex < 0 ? undefined : { command: 'reset', phase: args[resetIndex + 1] })));
} else if (process.env.TAVERN_OBSERVE_DATA_ROOT) {
    await installObserver({ dataRoot: process.env.TAVERN_OBSERVE_DATA_ROOT, sourceRoot: process.env.TAVERN_OBSERVE_SOURCE_ROOT, socketPath: process.env.TAVERN_OBSERVE_SOCKET });
}
