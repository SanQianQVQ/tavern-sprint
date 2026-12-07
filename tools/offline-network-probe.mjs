import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';

// Use the same literal IP in both phases; DNS or a proxy cannot turn an
// already-unreachable destination into evidence of effective isolation.
const publicEndpoint = { host: '1.1.1.1', port: 443 };
const phase = process.argv[2];

async function connect(endpoint) {
    const socket = createConnection(endpoint);
    try {
        await new Promise((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
            socket.setTimeout(5000, () => reject(Object.assign(new Error('TCP connect timed out'), { code: 'ETIMEDOUT' })));
        });
    } finally {
        socket.destroy();
    }
}

try {
    if (phase === 'online') {
        await connect(publicEndpoint);
        console.log('Network probe: public TCP reachable');
    } else if (phase === 'isolated') {
        await assert.rejects(connect(publicEndpoint), { code: /^(EACCES|EPERM|ETIMEDOUT)$/ });
        const listener = createServer(client => client.end());
        try {
            listener.listen(0, '127.0.0.1');
            await once(listener, 'listening');
            await connect({ host: '127.0.0.1', port: listener.address().port });
        } finally {
            listener.close();
        }
        console.log('Network probe: public TCP blocked; loopback reachable');
    } else {
        throw new Error('Expected the online or isolated phase');
    }
} catch (error) {
    const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : 'FAILED';
    console.error(`Network probe: ${phase === 'online' || phase === 'isolated' ? phase : 'usage'} ${code}`);
    process.exitCode = 1;
}
