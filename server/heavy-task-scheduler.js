const failure = code => Object.assign(new Error(code), { code, status: code === 'HEAVY_TASK_QUEUE_FULL' ? 429 : 503 });

/** Shared admission for large bodies, not a worker pool. Active work owns its slot until it settles. */
export function createHeavyTaskScheduler({ concurrency = 1, maxQueued = 32, foregroundBurst = 4 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8
        || !Number.isInteger(maxQueued) || maxQueued < 0 || maxQueued > 256
        || !Number.isInteger(foregroundBurst) || foregroundBurst < 1) throw new RangeError('Invalid heavy task limits');
    const foreground = [], background = [], active = new Set();
    let closed = false, burst = 0;
    function drain() {
        while (!closed && active.size < concurrency && (foreground.length || background.length)) {
            const urgent = foreground.length && (!background.length || burst < foregroundBurst);
            const job = (urgent ? foreground : background).shift();
            burst = urgent ? burst + 1 : 0;
            job.cleanup();
            const running = Promise.resolve().then(() => { job.signal?.throwIfAborted(); return job.task(job.signal); });
            active.add(running);
            running.then(job.resolve, job.reject).finally(() => { active.delete(running); drain(); });
        }
    }
    return {
        run(task, { priority = false, signal } = {}) {
            if (closed) return Promise.reject(failure('HEAVY_TASKS_CLOSED'));
            if (signal?.aborted) return Promise.reject(signal.reason);
            if (active.size >= concurrency && foreground.length + background.length >= maxQueued) return Promise.reject(failure('HEAVY_TASK_QUEUE_FULL'));
            return new Promise((resolve, reject) => {
                const queue = priority ? foreground : background;
                const cancel = () => {
                    const index = queue.indexOf(job);
                    if (index < 0) return;
                    queue.splice(index, 1); job.cleanup(); reject(signal.reason);
                };
                const job = { task, signal, resolve, reject, cleanup: () => signal?.removeEventListener('abort', cancel) };
                signal?.addEventListener('abort', cancel, { once: true });
                queue.push(job); drain();
            });
        },
        snapshot: () => ({ active: active.size, foreground: foreground.length, background: background.length, concurrency, closed }),
        async dispose() {
            closed = true;
            for (const job of [...foreground.splice(0), ...background.splice(0)]) { job.cleanup(); job.reject(failure('HEAVY_TASKS_CLOSED')); }
            await Promise.allSettled([...active]);
        },
    };
}
