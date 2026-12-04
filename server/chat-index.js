import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';

const VERSION = 1;
function revision(stat) {
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}
function validIndex(value, signature, size) {
    const range = item => item && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.length)
        && item.start >= 0 && item.length >= 0 && item.start + item.length <= size;
    return value?.version === VERSION && value.signature === signature
        && Number.isSafeInteger(value.itemCounter) && value.itemCounter >= 0 && value.itemCounter <= size
        && range(value.first) && range(value.last);
}

/** Persistent line offsets, not chat bodies. A warm lookup reads at most two lines. */
export class ChatLineIndex {
    constructor(directory, { boundary = path.dirname(directory) } = {}) {
        this.directory = path.resolve(directory);
        this.boundary = path.resolve(boundary);
        this.pending = new Map();
        this.active = 0;
        this.queue = [];
        this.metrics = { builds: 0, hits: 0, scannedBytes: 0, rangeBytes: 0, peakActive: 0, cacheErrors: 0 };
    }

    async read(file) {
        file = path.resolve(file);
        let pending = this.pending.get(file);
        if (!pending) {
            pending = this.schedule(file);
            this.pending.set(file, pending);
        }
        try { return { ...await pending }; }
        finally { if (this.pending.get(file) === pending) this.pending.delete(file); }
    }

    async schedule(file) {
        if (this.active >= 4) await new Promise(resolve => this.queue.push(resolve));
        else this.active++;
        this.metrics.peakActive = Math.max(this.metrics.peakActive, this.active);
        try {
            for (let attempt = 0; ; attempt++) {
                try { return await this.readFile(file); }
                catch (error) { if (error.code !== 'EAGAIN' || attempt >= 2) throw error; }
            }
        } finally {
            const next = this.queue.shift();
            if (next) next();
            else this.active--;
        }
    }

    cacheError(error) {
        this.metrics.cacheErrors++;
        if (this.metrics.cacheErrors === 1) console.warn('TavernSprint chat index storage unavailable; reading chat directly:', error.code || error.message);
    }

    indexFile(file) {
        // Reversible path encoding keeps separate users/files distinct without a content hash.
        const key = Buffer.from(file).toString('base64url');
        return path.join(this.directory, ...key.match(/.{1,120}/g), 'lines.json');
    }

    async readFile(file) {
        const handle = await fs.open(file, 'r');
        try {
            const stat = await handle.stat({ bigint: true });
            if (!stat.isFile()) throw new Error('Chat index requires a regular file');
            const size = Number(stat.size);
            if (!Number.isSafeInteger(size)) throw new Error('Chat file exceeds safe offset range');
            const signature = revision(stat);
            const indexFile = this.indexFile(file);
            let index;
            try {
                await this.cacheDirectories(path.dirname(indexFile), false);
                const saved = await fs.open(indexFile, constants.O_RDONLY | constants.O_NOFOLLOW);
                try {
                    const info = await saved.stat();
                    if (info.isFile() && info.size < 4096) index = JSON.parse(await saved.readFile('utf8'));
                } finally { await saved.close(); }
            } catch (error) {
                if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) this.cacheError(error);
            }
            if (validIndex(index, signature, size)) this.metrics.hits++;
            else {
                index = await this.scan(handle, size, signature);
                if (revision(await handle.stat({ bigint: true })) !== signature) throw changed();
                try { await this.persist(indexFile, index); }
                catch (error) { this.cacheError(error); }
            }
            const firstLine = await this.readRange(handle, index.first);
            const lastLine = index.itemCounter === 1 ? firstLine : await this.readRange(handle, index.last);
            // A rename replaces the path while the descriptor still refers to the old inode.
            if (revision(await handle.stat({ bigint: true })) !== signature
                || revision(await fs.stat(file, { bigint: true })) !== signature) throw changed();
            return { firstLine, lastLine, itemCounter: index.itemCounter };
        } finally { await handle.close(); }
    }

    async scan(handle, size, signature) {
        const index = { version: VERSION, signature, itemCounter: 0, first: { start: 0, length: 0 }, last: { start: 0, length: 0 } };
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let position = 0, start = 0, previousCR = false;
        const line = end => {
            index.last = { start, length: end - start };
            if (index.itemCounter === 0) index.first = index.last;
            index.itemCounter++;
        };
        while (position < size) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
            if (!bytesRead) throw changed();
            this.metrics.scannedBytes += bytesRead;
            for (let i = 0; i < bytesRead; i++) {
                const byte = buffer[i], offset = position + i;
                if (previousCR && byte === 10) { start = offset + 1; previousCR = false; continue; }
                previousCR = false;
                if (byte === 10 || byte === 13) {
                    line(offset);
                    start = offset + 1;
                    previousCR = byte === 13;
                }
            }
            position += bytesRead;
        }
        if (start < size) line(size);
        this.metrics.builds++;
        return index;
    }

    async readRange(handle, range) {
        if (!range.length) return '';
        const buffer = Buffer.allocUnsafe(range.length);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, range.start + offset);
            if (!bytesRead) throw changed();
            offset += bytesRead;
            this.metrics.rangeBytes += bytesRead;
        }
        return buffer.toString('utf8');
    }

    async cacheDirectories(directory, create) {
        const relative = path.relative(this.boundary, directory);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Cache path outside user boundary');
        let current = this.boundary;
        for (const part of relative.split(path.sep).filter(Boolean)) {
            current = path.join(current, part);
            if (create) {
                try { await fs.mkdir(current, { mode: 0o700 }); }
                catch (error) { if (error.code !== 'EEXIST') throw error; }
            }
            if (!(await fs.lstat(current)).isDirectory()) throw new Error('Cache path must contain only real directories');
        }
    }

    async persist(file, index) {
        await this.cacheDirectories(path.dirname(file), true);
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
            await fs.writeFile(temporary, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
            await fs.rename(temporary, file);
        } finally { await fs.rm(temporary, { force: true }); }
    }
}

function changed() {
    return Object.assign(new Error('Chat changed while its index was being read; retry the request'), { code: 'EAGAIN' });
}
