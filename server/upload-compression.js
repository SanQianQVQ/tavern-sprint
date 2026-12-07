import { addAbortSignal, PassThrough, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import {
    UPLOAD_COMPRESSION_MAX_BYTES,
    UPLOAD_REJECTION_HEADER,
    UPLOAD_REJECTION_UNSUPPORTED_ENCODING,
    UPLOAD_SAVE_PATHS,
} from '../shared/upload-compression.js';

const SAVE_ROUTES = new Set(UPLOAD_SAVE_PATHS);
const EXTRA_ENCODINGS = new Set(['br', 'zstd']);
const UPLOAD_TIMEOUT_MS = 30_000;
const MAX_BYTES = UPLOAD_COMPRESSION_MAX_BYTES;

class UploadError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function invalidFrame() {
    return new UploadError(400, 'Invalid compressed upload');
}

function tooLarge() {
    return new UploadError(413, 'Compressed upload is too large');
}

// Native Node Zstd can finish successfully after consuming a truncated prefix.
// Check the single-frame envelope (RFC 8878 §3.1.1); zlib still validates the contents.
function validateZstdFrame(bytes) {
    if (bytes.length < 5 || bytes.readUInt32LE(0) !== 0xfd2fb528) throw invalidFrame();
    const descriptor = bytes[4];
    const sizeFlag = descriptor >> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3];
    const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][sizeFlag];
    let offset = 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    while (offset + 3 <= bytes.length) {
        const header = bytes.readUIntLE(offset, 3);
        const type = (header >> 1) & 3;
        if (type === 3) throw invalidFrame();
        offset += 3 + (type === 1 ? 1 : header >> 3);
        if (header & 1) {
            if (offset + (checksum ? 4 : 0) !== bytes.length) throw invalidFrame();
            return;
        }
    }
    throw invalidFrame();
}

async function readRequest(req, signal) {
    if (Number(req.headers['content-length']) > MAX_BYTES) throw tooLarge();
    // The raw request is not part of a destructive pipeline: keeping its
    // socket alive temporarily lets us return 408/413 instead of a reset.
    const input = addAbortSignal(signal, new PassThrough());
    const chunks = [];
    let bytes = 0;
    req.pipe(input);
    try {
        for await (const chunk of input) {
            bytes += chunk.length;
            if (bytes > MAX_BYTES) throw tooLarge();
            chunks.push(chunk);
        }
        if (!req.complete || !bytes) throw invalidFrame();
        return Buffer.concat(chunks, bytes);
    } finally {
        req.unpipe(input);
    }
}

async function inflateRequest(compressed, encoding, decoder, signal) {
    if (encoding === 'zstd') validateZstdFrame(compressed);
    let length = 0;
    const chunks = [];
    const stream = decoder();
    const sink = new Writable({
        write(chunk, _encoding, callback) {
            length += chunk.length;
            if (length > MAX_BYTES) return callback(tooLarge());
            chunks.push(chunk);
            callback();
        },
    });
    try {
        await pipeline(Readable.from([compressed]), stream, sink, { signal });
    } catch (error) {
        if (signal.aborted || error instanceof UploadError) throw error;
        throw invalidFrame();
    }
    if (stream.bytesWritten !== compressed.length) throw invalidFrame();
    return Buffer.concat(chunks, length);
}

function parseJson(json, bytes, req, res) {
    // Give the same native parser its usual headers and a distinct identity
    // stream; downstream keeps the original authenticated IncomingMessage.
    const input = Readable.from([bytes], { objectMode: false });
    input.headers = { 'content-type': req.headers['content-type'], 'content-length': String(bytes.length) };
    return new Promise((resolve, reject) => json(input, res, error => {
        if (error) return reject(new UploadError(error.status === 415 ? 415 : 400, 'Invalid JSON upload'));
        resolve(input.body);
    }));
}

async function readJson(req, res, json, encoding, decoder) {
    const controller = new AbortController();
    const abort = () => controller.abort(invalidFrame());
    const timeout = setTimeout(() => controller.abort(new UploadError(408, 'Compressed upload timed out')), UPLOAD_TIMEOUT_MS);
    timeout.unref();
    req.once('aborted', abort);
    req.once('error', abort);
    res.once('close', abort);
    try {
        controller.signal.throwIfAborted();
        const compressed = await readRequest(req, controller.signal);
        const bytes = await inflateRequest(compressed, encoding, decoder, controller.signal);
        controller.signal.throwIfAborted();
        return await parseJson(json, bytes, req, res);
    } catch (error) {
        throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
        clearTimeout(timeout);
        req.off('aborted', abort);
        req.off('error', abort);
        res.off('close', abort);
    }
}

function rejectUpload(req, res, status, error) {
    if (res.destroyed) return;
    // Do not read an unlimited remaining request body after a timeout/limit.
    if (!req.complete) res.set('Connection', 'close');
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json({ error });
}

export function createUploadCompressionHandler(json) {
    const decoders = new Map();
    if (typeof zlib.createZstdDecompress === 'function') {
        decoders.set('zstd', () => zlib.createZstdDecompress({
            params: { [zlib.constants.ZSTD_d_windowLogMax]: Math.log2(MAX_BYTES) },
        }));
    }
    decoders.set('br', () => zlib.createBrotliDecompress());
    const encodings = [...decoders.keys(), 'gzip'];
    const deferred = new WeakMap();

    function defer(req) {
        const encoding = req.headers['content-encoding']?.trim().toLowerCase();
        if (!EXTRA_ENCODINGS.has(encoding) || req.method !== 'POST' || !SAVE_ROUTES.has(req.path) || !req.is('application/json')) return false;
        deferred.set(req, encoding);
        return true;
    }

    function decode(req, res, next) {
        const encoding = deferred.get(req);
        if (!encoding) return next();
        deferred.delete(req);
        if (!req.user) return rejectUpload(req, res, 403, 'Login required');
        const decoder = decoders.get(encoding);
        if (!decoder) {
            res.set(UPLOAD_REJECTION_HEADER, UPLOAD_REJECTION_UNSUPPORTED_ENCODING);
            res.set('Accept-Encoding', [...encodings, 'identity'].join(', '));
            return rejectUpload(req, res, 415, 'Unsupported upload encoding');
        }

        readJson(req, res, json, encoding, decoder).then(body => {
            if (res.destroyed) return;
            req.body = body;
            req._body = true; // body-parser 1.x's native already-parsed flag.
            next();
        }, error => {
            const issue = error instanceof UploadError ? error : new UploadError(500, 'Could not decode upload');
            rejectUpload(req, res, issue.status, issue.message);
        });
    }

    return { encodings, defer, decode };
}
