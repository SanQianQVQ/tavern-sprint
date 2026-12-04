#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function parseArgs(args) {
    const options = { runs: 3, output: 'benchmark-results.json', label: 'unlabelled', conditions: 'local,constrained', chrome: process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome') };
    for (let i = 0; i < args.length; i += 2) {
        const key = args[i]?.replace(/^--/, '');
        if (!['url', 'runs', 'output', 'label', 'conditions', 'chrome', 'timeout-ms'].includes(key) || !args[i + 1]) throw new Error(`Unknown or incomplete argument: ${args[i]}`);
        options[key] = args[i + 1];
    }
    if (!options.url) throw new Error('Provide --url pointing to a synthetic SillyTavern sandbox.');
    const url = new URL(options.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP(S) URL without credentials.');
    options.timeoutMs = Number(options['timeout-ms'] ?? 180000);
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error('--timeout-ms must be a positive integer.');
    options.runs = Number(options.runs);
    if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error('--runs must be a positive integer.');
    options.conditions = options.conditions.split(',');
    if (options.conditions.some(x => !['local', 'constrained'].includes(x))) throw new Error('--conditions accepts local,constrained.');
    return options;
}

export function safePath(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return url.protocol;
    return url.pathname.replace(/^(\/(?:User%20Avatars|characters|backgrounds|chats|worlds))\/.*$/i, '$1/[asset]');
}

export function recordResponseChunk(item, event) {
    if (!item) return;
    item.receivedEncodedBytes = (item.receivedEncodedBytes || 0) + event.encodedDataLength;
    item.receivedDecodedBytes = (item.receivedDecodedBytes || 0) + event.dataLength;
}

export function transferredBytes(requests) {
    return requests.reduce((sum, item) => sum + (item.bytes ?? item.receivedEncodedBytes ?? 0), 0);
}

export function isReady(snapshot, previousTimeOrigin) {
    return snapshot?.timeOrigin !== previousTimeOrigin && Number.isFinite(snapshot?.appReady) && Number.isFinite(snapshot?.domReady);
}

export function measurementCoverage(condition, serviceWorker) {
    return { valid: !(condition === 'constrained' && serviceWorker), networkTotalsComplete: !serviceWorker,
        reason: serviceWorker ? '单页 CDP 不完整统计 Service Worker 请求，也不能保证其共享限速。请使用统一网络网关或 tc 限速，并从网关采集真实流量；本工具使用 --conditions local 记录页面耗时。' : '' };
}

export function summarize(results) {
    const groups = new Map();
    for (const result of results) {
        if (result.validMeasurement === false) continue;
        const key = `${result.condition}/${result.cache}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(result);
    }
    return [...groups].map(([key, rows]) => {
        const [condition, cache] = key.split('/');
        const summary = { condition, cache, runs: rows.length };
        for (const field of ['appReadyMs', 'domReadyMs', 'requestCount', 'transferredBytes', 'longestTaskMs', 'totalBlockingMs']) {
            const values = rows.map(row => row[field]).filter(Number.isFinite).sort((a, b) => a - b);
            if (!values.length) { summary[field] = null; continue; }
            const middle = Math.floor(values.length / 2);
            summary[field] = { median: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2, min: values[0], max: values.at(-1) };
        }
        return summary;
    });
}

// Dedicated profile and CDP pipe: never attaches to a user's browser or debugging port.
export async function launchBrowser(chrome) {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tavern-sprint-bench-'));
    const process = spawn(chrome, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-extensions', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--mute-audio', '--window-size=1440,1000', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    let serial = 0, buffer = '', stderr = '';
    const pending = new Map();
    const listeners = new Map();
    process.stderr.on('data', value => { stderr = (stderr + value).slice(-2000); });
    const fail = error => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); };
    process.on('error', fail);
    process.on('exit', code => fail(new Error(`Isolated Chrome exited (${code}): ${stderr}`)));
    process.stdio[4].setEncoding('utf8');
    process.stdio[4].on('data', value => {
        buffer += value;
        let end;
        while ((end = buffer.indexOf('\0')) >= 0) {
            const message = JSON.parse(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
            if (message.id) {
                const item = pending.get(message.id);
                if (!item) continue;
                clearTimeout(item.timer);
                pending.delete(message.id);
                message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
            } else for (const listener of listeners.get(message.method) || []) listener(message.params, message.sessionId);
        }
    });
    const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30000);
        pending.set(id, { resolve, reject, timer });
        process.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    try {
        const { targetInfos } = await command('Target.getTargets');
        const target = targetInfos.find(target => target.type === 'page');
        const { sessionId } = await command('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        return {
            send: (method, params) => command(method, params, sessionId),
            on(method, handler) { listeners.set(method, [handler]); },
            async close() {
                await command('Browser.close').catch(() => process.kill('SIGTERM'));
                if (process.exitCode === null) await Promise.race([new Promise(resolve => process.once('exit', resolve)), sleep(5000)]);
                await fs.rm(profile, { recursive: true, force: true });
            },
        };
    } catch (error) {
        process.kill('SIGTERM');
        await fs.rm(profile, { recursive: true, force: true });
        throw error;
    }
}

const instrumentation = `
performance.setResourceTimingBufferSize(5000);
window.__sprintBenchmark = { marks: {}, longTasks: [], lcp: [] };
const b = window.__sprintBenchmark;
const mark = name => { b.marks[name] ??= performance.now(); };
new MutationObserver(() => {
    const welcome = document.querySelector('#chat .welcomePanel');
    const composer = document.querySelector('#send_textarea');
    if (welcome && composer && composer.getBoundingClientRect().width > 0) mark('domReady');
}).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
new PerformanceObserver(list => list.getEntries().forEach(e => b.longTasks.push({ start: e.startTime, duration: e.duration }))).observe({type:'longtask', buffered:true});
new PerformanceObserver(list => list.getEntries().forEach(e => b.lcp.push({ start: e.startTime, size: e.size }))).observe({type:'largest-contentful-paint', buffered:true});
import('/scripts/events.js').then(({eventSource, event_types}) => {
    eventSource.on(event_types.APP_INITIALIZED, () => mark('appInitialized'));
    eventSource.on(event_types.APP_READY, () => mark('appReady'));
}).catch(() => { b.subscriptionError = true; });
`;

export async function runBenchmark(options) {
    const results = [];
    const output = path.resolve(options.output);
    await fs.mkdir(path.dirname(output), { recursive: true });
    const metadata = { label: options.label, target: new URL(options.url).origin, started: new Date().toISOString(), runsPerCondition: options.runs, browserMode: 'isolated headless Chrome, CDP pipe', readiness: 'SillyTavern APP_READY event and visible welcome/composer DOM', cold: 'fresh browser profile, cleared HTTP cache', warm: 'same profile reload, HTTP cache enabled', observation: 'five seconds after readiness; requests in this window include post-ready work', network: { local: { latencyMs: 0, downloadBytesPerSecond: -1, uploadBytesPerSecond: -1 }, constrained: { latencyMs: 80, downloadBytesPerSecond: 1250000, uploadBytesPerSecond: 625000 } } };
    for (const condition of options.conditions) for (let run = 1; run <= options.runs; run++) {
        const browser = await launchBrowser(options.chrome);
        try {
            await browser.send('Page.enable');
            await browser.send('Runtime.enable');
            await browser.send('Network.enable');
            await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: instrumentation });
            const network = metadata.network[condition];
            await browser.send('Network.emulateNetworkConditions', { offline: false, latency: network.latencyMs, downloadThroughput: network.downloadBytesPerSecond, uploadThroughput: network.uploadBytesPerSecond, connectionType: condition === 'local' ? 'ethernet' : 'cellular4g' });
            for (const cache of ['cold', 'warm']) {
                const requests = [], byId = new Map(), failures = [], exceptions = [];
                browser.on('Network.requestWillBeSent', event => {
                    const item = { path: safePath(event.request.url), method: event.request.method, type: event.type };
                    requests.push(item); byId.set(event.requestId, item);
                });
                browser.on('Network.responseReceived', event => {
                    const item = byId.get(event.requestId);
                    if (item) {
                        const headers = Object.fromEntries(Object.entries(event.response.headers).map(([name, value]) => [name.toLowerCase(), value]));
                        Object.assign(item, { status: event.response.status, diskCache: Boolean(event.response.fromDiskCache), serviceWorker: Boolean(event.response.fromServiceWorker), headers: Object.fromEntries(['content-encoding', 'cache-control', 'vary', 'etag', 'content-type'].filter(name => name in headers).map(name => [name, headers[name]])) });
                    }
                });
                browser.on('Network.dataReceived', event => recordResponseChunk(byId.get(event.requestId), event));
                browser.on('Network.loadingFinished', event => { const item = byId.get(event.requestId); if (item) item.bytes = event.encodedDataLength; });
                browser.on('Network.loadingFailed', event => failures.push({ path: byId.get(event.requestId)?.path, error: event.errorText, cancelled: Boolean(event.canceled) }));
                // Avoid recording exceptions' messages or payloads, which can contain chat content.
                browser.on('Runtime.exceptionThrown', event => exceptions.push({ line: event.exceptionDetails.lineNumber, path: event.exceptionDetails.url ? safePath(event.exceptionDetails.url) : null }));
                const previousDocument = (await browser.send('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true })).result.value;
                if (cache === 'cold') {
                    await browser.send('Network.clearBrowserCache');
                    await browser.send('Page.navigate', { url: options.url });
                } else await browser.send('Page.reload', { ignoreCache: false });
                const deadline = Date.now() + (options.timeoutMs ?? 180000);
                let ready = false;
                while (Date.now() < deadline) {
                    const { result } = await browser.send('Runtime.evaluate', { expression: '({timeOrigin:performance.timeOrigin,appReady:window.__sprintBenchmark?.marks.appReady,domReady:window.__sprintBenchmark?.marks.domReady})', returnByValue: true });
                    if (isReady(result.value, previousDocument)) { ready = true; break; }
                    await sleep(200);
                }
                if (!ready) throw new Error(`APP_READY/visible DOM timeout (${condition}/${cache}); request failures: ${JSON.stringify(failures)}`);
                await sleep(5000);
                const { result } = await browser.send('Runtime.evaluate', { expression: `({ serviceWorkerControlled:!!navigator.serviceWorker?.controller, marks: window.__sprintBenchmark.marks, longTasks: window.__sprintBenchmark.longTasks, lcp: window.__sprintBenchmark.lcp, navigation: performance.getEntriesByType('navigation').map(e => ({duration:e.duration, domContentLoaded:e.domContentLoadedEventEnd, load:e.loadEventEnd, ttfb:e.responseStart}))[0], paints: performance.getEntriesByType('paint').map(e => ({name:e.name,start:e.startTime})), resources: performance.getEntriesByType('resource').map(e => ({url:e.name, start:e.startTime, end:e.responseEnd, transferredBytes:e.transferSize, encodedBytes:e.encodedBodySize, decodedBytes:e.decodedBodySize})), visible:{welcome:!!document.querySelector('#chat .welcomePanel'), composer:!!document.querySelector('#send_textarea'), recentChats:document.querySelectorAll('#chat .recentChat').length}, viewport:{width:innerWidth,height:innerHeight}, userAgent:navigator.userAgent })`, returnByValue: true });
                const data = result.value;
                data.resources = data.resources.map(({ url, ...item }) => ({ path: safePath(url), ...item }));
                const coverage = measurementCoverage(condition, data.serviceWorkerControlled || requests.some(item => item.serviceWorker));
                const row = { validMeasurement:coverage.valid, measurementWarning:coverage.reason, pageRequestCount:requests.length, pageTransferredBytes:transferredBytes(requests), condition, run, cache, appReadyMs: data.marks.appReady, domReadyMs: data.marks.domReady, requestCount: coverage.networkTotalsComplete ? requests.length : null, transferredBytes: coverage.networkTotalsComplete ? transferredBytes(requests) : null, longestTaskMs: Math.max(0, ...data.longTasks.map(task => task.duration)), totalBlockingMs: data.longTasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0), ...data, requests, failures, exceptions };
                results.push(row);
                if (run === 1 && condition === 'local') {
                    const { data: png } = await browser.send('Page.captureScreenshot', { format: 'png' });
                    await fs.writeFile(output.replace(/\.json$/, '') + `-${cache}.png`, Buffer.from(png, 'base64'));
                }
                await fs.writeFile(output, JSON.stringify({ metadata, summary: summarize(results), results }, null, 2) + '\n');
                if (!coverage.valid) throw new Error(coverage.reason);
                console.log(JSON.stringify({ label: options.label, condition, run, cache, appReadyMs: Math.round(row.appReadyMs), requests: row.requestCount, bytes: row.transferredBytes, longestTaskMs: row.longestTaskMs, failures: failures.length, exceptions: exceptions.length }));
            }
        } finally { await browser.close(); }
    }
    return { metadata, summary: summarize(results), results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runBenchmark(parseArgs(process.argv.slice(2))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
