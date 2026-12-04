import path from 'node:path';
import { Worker } from 'node:worker_threads';

const failure = code => Object.assign(new Error(code), { code, status: 503 });

/** One worker per service, shared across users; never one worker per card. */
export async function createCharacterSummaryWorker({ root }) {
    const worker = new Worker(new URL('./character-summary-worker-thread.js', import.meta.url), {
        workerData: { root: path.resolve(root) }, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const queue = [];
    let running, closed = false, sequence = 0, readyResolve, readyReject;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    function stop(error) {
        closed = true; readyReject(error);
        running?.reject(error); running = undefined;
        for (const job of queue.splice(0)) job.reject(error);
    }
    function drain() {
        if (closed || running) return;
        if (!queue.length) { worker.unref(); return; }
        worker.ref();
        running = queue.shift();
        worker.postMessage({ sequence: running.sequence, id: running.id, directories: running.directories });
    }
    worker.on('message', message => {
        if (message.ready) { readyResolve(); return; }
        if (!running || running.sequence !== message.sequence) return;
        const job = running; running = undefined;
        if (message.error) {
            const error = message.error.name === 'SyntaxError' ? new SyntaxError('Invalid character JSON') : failure(message.error.code || 'SUMMARY_READ_FAILED');
            job.reject(error);
        } else job.resolve(message.result);
        drain();
    });
    worker.on('error', error => stop(Object.assign(error, { code: 'SUMMARY_WORKER_FAILED' })));
    worker.on('exit', () => { if (!closed) stop(failure('SUMMARY_WORKER_EXITED')); });
    try { await ready; worker.unref(); } catch (error) { await worker.terminate(); throw error; }
    return {
        readSummary(id, directories, { priority = false } = {}) {
            if (closed) return Promise.reject(failure('SUMMARY_WORKER_CLOSED'));
            if (typeof id !== 'string' || !id.endsWith('.png') || id === '.png' || /[\/\\\0]/.test(id)) return Promise.reject(failure('INVALID_CHARACTER_ID'));
            if (queue.length >= 16) return Promise.reject(failure('SUMMARY_WORKER_BUSY'));
            return new Promise((resolve, reject) => {
                const job = { sequence: ++sequence, id, directories, resolve, reject };
                if (priority) queue.unshift(job); else queue.push(job);
                drain();
            });
        },
        async dispose() { if (closed) return; stop(failure('SUMMARY_WORKER_CLOSED')); await worker.terminate(); },
    };
}
