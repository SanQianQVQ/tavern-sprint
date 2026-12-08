import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyFileTree } from '../server/offline-files.js';

const uploadAdapter = 'server/upload-compression-patch.js';
const acornVersion = '8.16.0';
const acornPackage = 'node_modules/acorn/package.json';
const acornEntry = 'node_modules/acorn/dist/acorn.mjs';

export async function termuxLockProbe(root, backendManifest) {
    const directory = path.join(root, '.tavern-sprint-updates');
    const {directory:bundle, helper:identity} = JSON.parse(await fs.readFile(path.join(directory, 'lock-dependencies.json'), 'utf8'));
    assert.match(bundle, /^lock-deps-[\w-]+$/);
    const helper = `native-lock/android-${process.arch}/flock`;
    const file = backendManifest.files[helper];
    assert.ok(file?.executable, 'Expected an executable Android helper in the backend ZIP');
    assert.equal(identity, file.sha256);
    await verifyFileTree(path.join(directory, bundle), {[helper]:file});
    const runner = path.join(directory, 'runner/server/update-lock.js');
    const reference = JSON.stringify(`../../${bundle}/${helper}`);
    assert.ok((await fs.readFile(runner, 'utf8')).includes(`const runnerLock = ${reference};`),
        'Expected the immutable runner to use the installed ZIP helper');
    const { acquireOfflineInstallLock } = await import(pathToFileURL(runner));
    return () => acquireOfflineInstallLock(root)();
}

async function hasAcorn(pair) {
    const {dependencies = {}} = JSON.parse(await fs.readFile(path.join(pair.backend, 'package.json'), 'utf8'));
    const patch = await import(pathToFileURL(path.join(pair.backend, uploadAdapter)));
    const declared = Object.hasOwn(dependencies, 'acorn');
    const adapter = typeof patch.raisedUploadParsersBefore === 'function';
    const files = Object.keys(pair.backendManifest.files).some(file => file.startsWith('node_modules/acorn/'));
    if (!declared && !adapter && !files) return false;
    assert.ok(adapter, 'Acorn requires the approved backend adapter');
    assert.equal(dependencies.acorn, acornVersion, 'Expected a pinned production Acorn dependency');
    for (const file of [acornPackage, acornEntry, 'node_modules/acorn/LICENSE']) {
        assert.ok(pair.backendManifest.files[file], 'Acorn must be part of the backend ZIP');
    }
    const pkg = JSON.parse(await fs.readFile(path.join(pair.backend, acornPackage), 'utf8'));
    assert.equal(pkg.version, acornVersion);
    assert.equal(pkg.license, 'MIT');
    return true;
}

export async function observeAcorn(pairs, scratch, backend) {
    const supported = new Set();
    for (const pair of pairs) if (await hasAcorn(pair)) supported.add(pair);
    if (!supported.size) return null;
    const trace = path.join(scratch, 'acorn.jsonl');
    const observer = path.join(scratch, 'acorn-observer.mjs');
    const expected = pathToFileURL(path.join(backend, acornEntry)).href;
    const adapter = pathToFileURL(path.join(backend, uploadAdapter)).href;
    await fs.writeFile(observer, `
        import { appendFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        const expected = ${JSON.stringify(expected)};
        const adapter = ${JSON.stringify(adapter)};
        const record = (kind, url) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({kind, url}) + '\\n');
        registerHooks({
            resolve(specifier, context, nextResolve) {
                const resolved = nextResolve(specifier, context);
                if (specifier === 'acorn' && context.parentURL === adapter) {
                    record('resolve', resolved.url);
                }
                return resolved;
            },
            load(url, context, nextLoad) {
                const loaded = nextLoad(url, context);
                if (url === expected) record('load', url);
                return loaded;
            },
        });
    `);
    const records = async () => (await fs.readFile(trace, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    return {
        supported,
        args: ['--import', pathToFileURL(observer).href],
        reset: () => fs.writeFile(trace, ''),
        stock: async () => assert.deepEqual(await records(), [], 'Stock 500 MiB must not load Acorn'),
        raised: async () => {
            const observed = await records();
            const resolutions = observed.filter(({kind}) => kind === 'resolve');
            assert.ok(resolutions.length, 'Expected the adapter to resolve Acorn');
            assert.ok(resolutions.every(({url}) => url === expected), 'The adapter must resolve Acorn from the backend ZIP, not the host');
            assert.ok(observed.some(({kind}) => kind === 'load'), 'Expected a real backend ZIP Acorn load');
        },
    };
}

export function raiseTermuxHostParsers(stock) {
    let raised = stock;
    for (const parser of [
        "bodyParser.json({ limit: '500mb' })",
        "bodyParser.urlencoded({ extended: true, limit: '500mb' })",
    ]) {
        assert.equal(raised.split(parser).length, 2);
        raised = raised.replace(parser, parser.replace('500mb', '1024mb'));
    }
    return raised;
}
