import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, patchFailure } from './patch.js';

/** Exact source adapters: validate the complete set before touching any consumer. */
export function createExperimentalSourcePatch({ marker, record, label, patches }) {
    async function read(root, patch) {
        const file = path.join(root, patch.file), stat = await fs.lstat(file);
        if (!stat.isFile()) throw new Error(`${patch.file} is not a regular file`);
        const source = await fs.readFile(file, 'utf8');
        let normalized = source;
        if (source.includes(marker)) {
            for (const change of patch.records) {
                if (normalized.split(change.replacement).length !== 2) throw new Error(`${label} patch modified; inspect before removal`);
                normalized = normalized.replace(change.replacement, () => change.original);
            }
            if (normalized.includes(marker)) throw new Error(`${label} patch modified; inspect before removal`);
        }
        return { file, stat, source, normalized, patch };
    }
    const compatible = ({ normalized, patch }) => patch.records.every(change => normalized.split(change.original).length === 2);
    return {
        async status(root) {
            try {
                const consumers = await Promise.all(patches.map(patch => read(root, patch)));
                const supported = consumers.every(value => value.source !== value.normalized && compatible(value));
                return { supported, reason: supported ? '' : `${label}适配尚未完整安装，或源码结构不兼容` };
            } catch (error) { return { supported: false, reason: `${label}: ${error.code || error.message}` }; }
        },
        async install(root) {
            try {
                const consumers = await Promise.all(patches.map(patch => read(root, patch)));
                if (!consumers.every(compatible)) return { supported: false, failureKind: 'incompatible', reason: `${label}源码结构不兼容` };
                if (consumers.every(value => value.source !== value.normalized)) return { supported: true, reason: '' };
                await atomicWrite(path.join(root, record), JSON.stringify({ version: 1, patches, status: 'prepared' }, null, 2));
                for (const value of consumers) {
                    if (value.source !== value.normalized) continue;
                    let updated = value.normalized;
                    for (const change of value.patch.records) updated = updated.replace(change.original, () => change.replacement);
                    await atomicWrite(value.file, updated, value.stat.mode);
                }
                await atomicWrite(path.join(root, record), JSON.stringify({ version: 1, patches, status: 'installed' }, null, 2));
                return { supported: true, reason: '' };
            } catch (error) { return { supported: false, ...patchFailure(error), reason: `${label}: ${error.code || error.message}` }; }
        },
        async remove(root) {
            const consumers = await Promise.all(patches.map(patch => read(root, patch).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })));
            for (const value of consumers.filter(Boolean)) if (value.source !== value.normalized) await atomicWrite(value.file, value.normalized, value.stat.mode);
            await fs.rm(path.join(root, record), { force: true });
        },
    };
}
