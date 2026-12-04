import path from 'node:path';
import { Worker } from 'node:worker_threads';

const failure = code => Object.assign(new Error(code), { code, status: 503 });

/** One worker per service, shared across users; never one worker per card. */
export async function createCharacterSummaryWorker({ root, schedule }) {
    const worker = new Worker(new URL('./character-summary-worker-thread.js', import.meta.url), {
        workerData: { root: path.resolve(root) }, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const queue = [];
    let running, closed = false, sequence = 0, readyResolve, readyReject;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    function stop(error) {
        closed = true; readyReject(error);
        if (running) { running.cleanup(); running.reject(error); } running = undefined;
        for (const job of queue.splice(0)) { job.cleanup(); job.reject(error); }
    }
    function drain() {
        if (closed || running) return;
        if (!queue.length) { worker.unref(); return; }
        worker.ref();
        running = queue.shift();
        worker.postMessage({ sequence: running.sequence, id: running.id, directories: running.directories, shallow: running.shallow });
    }
    worker.on('message', message => {
        if (message.ready) { readyResolve(); return; }
        if (!running || running.sequence !== message.sequence) return;
        const job = running; running = undefined; job.cleanup();
        if (job.signal?.aborted) job.reject(job.signal.reason);
        else if (message.error) {
            const error = message.error.name === 'SyntaxError' ? new SyntaxError('Invalid character JSON') : failure(message.error.code || 'SUMMARY_READ_FAILED');
            error.nativeProjection = message.error.nativeProjection === true;
            job.reject(error);
        } else job.resolve(message.result);
        drain();
    });
    worker.on('error', error => stop(Object.assign(error, { code: 'SUMMARY_WORKER_FAILED' })));
    worker.on('exit', () => { if (!closed) stop(failure('SUMMARY_WORKER_EXITED')); });
    try { await ready; worker.unref(); } catch (error) { await worker.terminate(); throw error; }
    function enqueue(id, directories, { priority = false, signal, shallow }) {
        if (closed) return Promise.reject(failure('SUMMARY_WORKER_CLOSED'));
        if (signal?.aborted) return Promise.reject(signal.reason);
        if (queue.length >= 16) return Promise.reject(failure('SUMMARY_WORKER_BUSY'));
        return new Promise((resolve, reject) => {
            const cancel = () => {
                const index = queue.indexOf(job);
                // A running native projection cannot be interrupted. Keep its slot
                // until its reply, so cancellation cannot exceed the heavy budget.
                if (index < 0) return;
                queue.splice(index, 1); job.cleanup(); reject(signal.reason);
            };
            const job = { sequence: ++sequence, id, directories, shallow, signal, resolve, reject,
                cleanup: () => signal?.removeEventListener('abort', cancel) };
            signal?.addEventListener('abort', cancel, { once: true });
            if (priority) queue.unshift(job); else queue.push(job);
            drain();
        });
    }
    function read(id, directories, options) {
        if (typeof id !== 'string' || !id.endsWith('.png') || id === '.png' || /[\/\\\0]/.test(id)) return Promise.reject(failure('INVALID_CHARACTER_ID'));
        const task = () => enqueue(id, directories, options);
        return schedule ? schedule(task, { ...options, directories }) : task();
    }
    return {
        readSummary: (id, directories, options = {}) => read(id, directories, { ...options, shallow: true }),
        readCharacter: (id, directories, options = {}) => read(id, directories, { ...options, priority: true, shallow: false }),
        async dispose() { if (closed) return; stop(failure('SUMMARY_WORKER_CLOSED')); await worker.terminate(); },
    };
}
