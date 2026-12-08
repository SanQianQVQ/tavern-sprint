import path from 'node:path';
import { pathToFileURL } from 'node:url';

const testFile = path.resolve('tests/update-locks.test.js');
const fileUrl = pathToFileURL(testFile).href;
const locations = [testFile, fileUrl].map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const caseFlag = process.platform === 'win32' ? 'i' : '';
const sourceFrame = new RegExp(
    `^    at (?:.*? \\()?(?:${locations.join('|')}):([1-9]\\d{0,8}):[1-9]\\d{0,8}\\)?$`,
    `m${caseFlag}`,
);
const codes = new Set([
    'EACCES', 'EAGAIN', 'EBADF', 'EBUSY', 'EINVAL', 'EIO', 'ENOENT', 'ENOSYS', 'ENOTDIR', 'EPERM',
    'ETIMEDOUT', 'EWOULDBLOCK', 'ERR_ASSERTION', 'ERR_DLOPEN_FAILED', 'ERR_IPC_CHANNEL_CLOSED',
    'ERR_MODULE_NOT_FOUND', 'ERR_TEST_FAILURE', 'MODULE_NOT_FOUND', 'UPDATE_LOCK_BUSY',
]);

function lineNumber(value) {
    return Number.isSafeInteger(value) && value > 0 && value < 1e9 ? value : 'unknown';
}

export default async function* lockReporter(source) {
    for await (const {type, data} of source) {
        if (type !== 'test:fail') continue;
        const file = typeof data.file === 'string' && caseFlag ? data.file.toLowerCase() : data.file;
        const knownFile = [testFile, fileUrl].some(value => (caseFlag ? value.toLowerCase() : value) === file);
        const testLine = knownFile ? lineNumber(data.line) : 'unknown';
        let sourceLine = 'unknown';
        let code = 'UNKNOWN';
        let error = data.details?.error;
        for (let depth = 0; error && depth < 5; depth++, error = error.cause) {
            if (sourceLine === 'unknown' && typeof error.stack === 'string') {
                const frame = sourceFrame.exec(error.stack);
                if (frame) sourceLine = lineNumber(Number(frame[1]));
            }
            if (codes.has(error.code) && (code === 'UNKNOWN' || code === 'ERR_TEST_FAILURE')) code = error.code;
        }
        yield `Native lock test failed: test=${testLine} source=${sourceLine} code=${code}\n`;
    }
    yield 'Native lock report complete\n';
}
