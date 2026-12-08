import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    PAIR_PENDING, PAIR_STATE, UPDATE_ORIGIN, ZIP_MIXED, ZIP_PAIR_VERSION, ZIP_UNSUPPORTED, commandOptions, gitRootEntry, inspectRepository, installStagedDependencies,
    readJson, runOfficialGit, updateError, updateFiles, writeJson,
} from './update-common.js';
import { readPairedAccountsEnabled, resolvePairedFrontend } from './update-pair-transaction.js';
import {
    compareUpdateVersions, discoverUpdateReleases, discoverZipUpdateReleases, readPublishedZipRelease, readUpdateCompatibility, resolveUpdateTag, verifyPublishedUpdateRelease,
} from './update-releases.js';

const defaultState = { channel: 'stable', release: null, state: 'idle' };
const remoteTimeout = 12_000;
const sameCompatibility = (a, b) => b?.pairProtocol === a.pairProtocol && b.dataEpoch === a.dataEpoch;
const channelChanged = () => updateError('目标版本已变化，请重新检查更新');
const versionChannel = version => version.includes('-') ? 'preview' : 'stable';
const requireAdmin = user => {
    if (user?.profile?.admin !== true) throw updateError('仅管理员可以切换更新通道或更新前后端', 403);
};

export function createPairUpdater(root, {
    directory, pluginRoot, packageVersion, runningBackendVersion, compatibility, runner, fetchImpl, signal, extensionTarget, checkPatch, isZipSource = () => false,
    accountsEnabled = () => readPairedAccountsEnabled(root),
    getDataRoot = () => globalThis.DATA_ROOT ?? path.join(root, 'data'),
}) {
    const pendingFile = path.join(directory, PAIR_PENDING);
    const stateFile = path.join(directory, PAIR_STATE);
    const legacyPending = path.join(directory, 'pending.json');
    const legacyJournal = path.join(directory, 'transaction.json');
    let scheduledCandidate = null, scheduledChecked = false;
    const state = () => readJson(stateFile, defaultState);
    const pending = () => readJson(pendingFile, null);
    const github = () => ({ runner, fetchImpl, signal: AbortSignal.any([signal, AbortSignal.timeout(remoteTimeout)]) });
    function requireReleaseProtocol() {
        if (compatibility?.pairProtocol !== 1 || !Number.isSafeInteger(compatibility.dataEpoch)) {
            throw updateError('当前版本尚不支持成对更新');
        }
    }
    async function status() {
        const [active, queued] = await Promise.all([state(), pending()]);
        const { channel, release, state: stateName, message } = active;
        const zip = isZipSource();
        const source = zip && release?.version !== packageVersion ? { channel: versionChannel(packageVersion), release: null } : { channel, release };
        return { ...source, state: queued ? 'staged' : stateName, message,
            ...(queued ? { pending: queued.release } : {}),
            ...(zip && !queued && active.failedBeforeSwap === true ? { failedBeforeSwap: true } : {}),
            ...(scheduledChecked && channel === 'stable' ? { candidate: scheduledCandidate } : {}) };
    }
    async function getTarget(user, input, { requireClean, scheduled = false, runningFrontendVersion }) {
        if (typeof input?.global !== 'boolean' || typeof input.extensionName !== 'string') throw updateError('前端扩展目录无效', 400);
        const running = runningFrontendVersion !== undefined;
        const configuredDataRoot = path.resolve(root, getDataRoot());
        const accounts = await accountsEnabled();
        const descriptor = { global: input.global, extensionName: input.extensionName };
        const frontend = await resolvePairedFrontend(root, descriptor, {
            dataRoot: configuredDataRoot, accountsEnabled: accounts,
            currentUserExtensions: running ? user.directories.extensions : undefined,
        });
        const dataRoot = await fs.realpath(configuredDataRoot);
        // The legacy target resolver is the authenticated path boundary. Scheduled
        // work may only reuse a target that a real administrator already installed.
        if (!scheduled && await extensionTarget(user, descriptor) !== frontend) {
            throw updateError('当前账号的前端目录不属于可更新的酒馆部署', 403);
        }
        const [serverGit, frontGit] = await Promise.all([gitRootEntry(pluginRoot), gitRootEntry(frontend)]);
        if (Boolean(serverGit) !== Boolean(frontGit)) throw updateError(ZIP_MIXED);
        const target = { descriptor, dataRoot, accounts, frontend };
        if (!serverGit) {
            const { readZipManifest } = await import('./update-zip-identity.js');
            const backendVersion = running ? runningBackendVersion : packageVersion;
            const [backend, front] = await Promise.all([
                readZipManifest(pluginRoot, { ...compatibility, component: 'backend', version: backendVersion }),
                readZipManifest(frontend, { ...compatibility, component: 'frontend', version: runningFrontendVersion }),
            ]);
            if (backend.tag !== front.tag || backend.commit !== front.commit
                || backend.host.node !== front.host.node || backend.host.sillyTavern !== front.host.sillyTavern) throw updateError(ZIP_MIXED);
            return { ...target, zip: { tag: backend.tag, version: backend.version, commit: backend.commit } };
        }
        if (running) return null;
        if (requireClean && (!serverGit.isDirectory() || !frontGit.isDirectory())) {
            throw updateError('需要独立的插件 Git 安装目录，不能直接更新链接工作树');
        }
        const [serverRepo, frontRepo] = await Promise.all([
            inspectRepository(pluginRoot, runner, signal, { requireClean }),
            inspectRepository(frontend, runner, signal, { requireClean }),
        ]);
        return { ...target, serverRepo, frontRepo };
    }
    async function readRunningZipIdentity(user, target, frontendVersion) {
        if (!isZipSource() || !runningBackendVersion || typeof frontendVersion !== 'string' || !frontendVersion
            || !user?.directories?.root || !user.directories.extensions
            || (target?.global === true && user.profile?.admin !== true)) return null;
        try {
            return (await getTarget(user, target, { runningFrontendVersion: frontendVersion }))?.zip ?? null;
        } catch {
            return null;
        }
    }
    async function available(channel, { active, releaseId, commit, zip } = {}) {
        if (channel !== 'stable' && channel !== 'preview') throw updateError('更新通道无效', 400);
        const records = zip ? await discoverZipUpdateReleases(channel, github()) : await discoverUpdateReleases(channel, github());
        const activeChannel = zip ? versionChannel(packageVersion) : active.channel;
        for (const release of records) {
            if (releaseId !== undefined && release.id !== releaseId) continue;
            // Returning to formal is deliberately allowed to lower the version.
            if (channel === activeChannel && compareUpdateVersions(release.version, packageVersion) < 0) break;
            const published = zip ? await readPublishedZipRelease(release, github()) : {
                release: { ...release, commit: await resolveUpdateTag(release.tag, directory, github()) },
            };
            if (commit !== undefined && published.release.commit !== commit) throw channelChanged();
            if (!sameCompatibility(compatibility, await readUpdateCompatibility(published.release.commit, github()))) continue;
            return published;
        }
        return null;
    }
    async function check(user, input) {
        requireReleaseProtocol();
        if (input?.channel === 'preview') requireAdmin(user);
        const active = await state();
        if (user?.profile?.admin !== true) {
            let installedCommit = active.release?.commit;
            if (isZipSource()) {
                const { readZipManifest } = await import('./update-zip-identity.js');
                installedCommit = (await readZipManifest(pluginRoot, { ...compatibility, component: 'backend', version: packageVersion })).commit;
            }
            const candidate = (await available(input?.channel, { active, zip: isZipSource() }))?.release ?? null;
            return { candidate, current: Boolean(candidate && candidate.commit === installedCommit) };
        }
        const target = await getTarget(user, input, { requireClean: false });
        const candidate = (await available(input?.channel, { active, zip: target.zip }))?.release ?? null;
        if (target.zip) return { candidate, current: Boolean(candidate && candidate.commit === target.zip.commit) };
        const current = Boolean(candidate && target.serverRepo.commit === candidate.commit && target.frontRepo.commit === candidate.commit);
        // A legacy installation has no recorded frontend target. Let the first
        // authenticated formal check register its verified installation for the
        // server scheduler, without changing the deployment channel.
        if (!await pending()) {
            if (current && (active.channel !== candidate.channel || active.release?.commit !== candidate.commit)) {
                // An administrator can have manually restored an official
                // pair; use the two verified checkouts rather than stale metadata.
                await writeJson(stateFile,{channel:candidate.channel,release:candidate,frontend:target.descriptor,state:'idle'});
            } else if (input.channel === 'stable' && active.channel === 'stable' && !active.frontend) {
                await writeJson(stateFile,{...active,frontend:target.descriptor});
            }
        }
        return { candidate, current };
    }
    async function prepare(user, input, { automatic = false, beforeQueue = async action => action() } = {}) {
        requireReleaseProtocol();
        if (!automatic) requireAdmin(user);
        if (!Number.isSafeInteger(input?.releaseId) || input.releaseId <= 0 || !/^[0-9a-f]{40}$/.test(input.commit)) {
            throw updateError('请先检查并确认要安装的发布版本', 400);
        }
        const patch = await checkPatch({ zip: isZipSource() });
        if (!patch.pairedSupported) throw updateError(patch.pairedReason || patch.reason || '前后端更新启动适配尚未安装');
        if (isZipSource() && !patch.zipSupported) throw updateError(patch.zipReason || ZIP_UNSUPPORTED);
        if (await pending() || await readJson(legacyPending, null) || await readJson(legacyJournal, null)) {
            throw updateError('已有暂存更新，请先完成或取消该更新');
        }
        const active = await state();
        if (automatic && (active.channel !== 'stable' || input.channel !== 'stable')) return;
        const first = await getTarget(user, input, { requireClean: true, scheduled: automatic });
        if (first.zip && automatic) return;
        if (first.zip && !patch.zipSupported && !(await checkPatch({ zip: true })).zipSupported) throw updateError(ZIP_UNSUPPORTED);
        const next = await available(input.channel, { active, releaseId: input.releaseId, commit: input.commit, zip: first.zip });
        if (!next) throw channelChanged();
        const { release } = next;
        if (first.zip ? first.zip.commit === release.commit
            : first.serverRepo.commit === release.commit && first.frontRepo.commit === release.commit) return;
        let serverStage = path.join(directory, `stage-${randomUUID()}`);
        let frontendStage = path.join(directory, `stage-${randomUUID()}`);
        try {
            const server = { pluginPath: path.relative(root, pluginRoot).split(path.sep).join('/'), stage: path.basename(serverStage) };
            const frontend = { ...first.descriptor, stage: path.basename(frontendStage) };
            const record = { release, dataRoot: first.dataRoot, accountsEnabled: first.accounts, server, frontend };
            if (first.zip) {
                const zip = await prepareZip(first, next, serverStage, frontendStage);
                Object.assign(server, zip.server);
                Object.assign(frontend, zip.frontend);
                Object.assign(record, { version: zip.version, runtime: zip.runtime });
            } else {
                await verifyPublishedUpdateRelease(release, directory, github());
                await stageGit(first, release, active, serverStage, frontendStage);
                Object.assign(record, { version: 1 });
                server.previousCommit = first.serverRepo.commit;
                frontend.previousCommit = first.frontRepo.commit;
            }
            const last = await getTarget(user, input, { requireClean: true, scheduled: automatic });
            if (last.frontend !== first.frontend || last.dataRoot !== first.dataRoot || last.accounts !== first.accounts
                || (first.zip ? first.zip.commit !== last.zip?.commit
                    : first.serverRepo.commit !== last.serverRepo?.commit || first.frontRepo.commit !== last.frontRepo?.commit)) {
                throw updateError('下载期间安装目录或版本发生了变化，请重新检查');
            }
            await beforeQueue(async () => {
                if (first.zip) {
                    const { validateZipTree } = await import('./update-zip-identity.js');
                    for (const [component, root, part] of [['backend', pluginRoot, server], ['frontend', first.frontend, frontend]]) {
                        await validateZipTree(root, { ...compatibility, component, commit: first.zip.commit, sha256: part.previousManifest }, { signal });
                    }
                }
                await writeJson(pendingFile, record);
                serverStage = null;
                frontendStage = null;
            });
        } finally {
            for (const stage of [serverStage, frontendStage]) if (stage) await fs.rm(stage, { recursive: true, force: true });
        }
    }
    async function stageGit(first, release, active, serverStage, frontendStage) {
        await runOfficialGit(['clone', '--no-checkout', '--single-branch', '--branch', release.tag, UPDATE_ORIGIN, serverStage],
            commandOptions(directory, signal), runner);
        const declared = (await runner('git', ['rev-parse', 'HEAD'], commandOptions(serverStage, signal))).stdout.trim();
        if (declared !== release.commit) throw channelChanged();
        await runner('git', ['checkout', '-B', 'main', release.commit], commandOptions(serverStage, signal));
        // A managed installation may change channels between divergent official
        // branches. An unknown local commit is never replaced by such a switch.
        for (const installed of new Set([first.serverRepo.commit, first.frontRepo.commit])) {
            if (installed === active.release?.commit) continue;
            try { await runner('git', ['merge-base', '--is-ancestor', installed, release.commit], commandOptions(serverStage, signal)); }
            catch (error) {
                if (error.code !== 1 && error.code !== 128) throw error;
                throw updateError('当前安装包含不在目标发布历史中的提交，请先备份并处理本地版本');
            }
        }
        const [pkg, manifest, marker] = await Promise.all([
            readJson(path.join(serverStage, 'package.json')),
            readJson(path.join(serverStage, 'manifest.json')),
            readJson(path.join(serverStage, 'server/update-release.json')),
        ]);
        if (pkg.name !== 'tavern-sprint' || pkg.version !== release.version || manifest.version !== release.version
            || !sameCompatibility(compatibility, marker)) throw updateError('暂存的前后端版本或兼容声明与发布不一致');
        await updateFiles(serverStage);
        for (const file of ['tools/uninstall.js', 'tools/prepare-startup.js', 'package-lock.json', 'frontend/consent-entry.js']) {
            await fs.access(path.join(serverStage, file));
        }
        await fs.cp(serverStage, frontendStage, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
        await installStagedDependencies(commandOptions(serverStage, signal), runner);
    }
    async function prepareZip(first, { release, assets }, serverStage, frontendStage) {
        const { prepareZipAsset } = await import('./update-zip-download.js');
        const { validateZipTree, zipRuntime } = await import('./update-zip-identity.js');
        const runtime = await zipRuntime(root);
        const previous = await readPublishedZipRelease(first.zip, github());
        const transport = { fetchImpl, signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60 * 1000)]) };
        const prepareComponent = async (component, installed, destination) => {
            const oldIdentity = { ...compatibility, component, version: first.zip.version, commit: first.zip.commit };
            const previousManifest = await prepareZipAsset(directory, previous.assets[component], oldIdentity, transport);
            await validateZipTree(installed, { ...oldIdentity, sha256: previousManifest }, transport);
            const newManifest = await prepareZipAsset(directory, assets[component],
                { ...compatibility, component, version: release.version, commit: release.commit }, { ...transport, destination, runtime });
            const { id, size, digest } = assets[component];
            return { previousCommit: first.zip.commit, previousManifest, newManifest, asset: { id, size, digest } };
        };
        const backend = await prepareComponent('backend', pluginRoot, serverStage);
        const frontend = await prepareComponent('frontend', first.frontend, frontendStage);
        const [pkg, manifest, marker] = await Promise.all([
            readJson(path.join(serverStage, 'package.json')),
            readJson(path.join(frontendStage, 'manifest.json')),
            readJson(path.join(serverStage, 'server/update-release.json')),
        ]);
        if (pkg?.name !== 'tavern-sprint' || pkg.version !== release.version || manifest?.version !== release.version
            || !sameCompatibility(compatibility, marker)) throw updateError('暂存的前后端版本或兼容声明与发布不一致');
        await updateFiles(serverStage);
        for (const file of ['tools/uninstall.js', 'tools/prepare-startup.js', 'server/index.js', 'server/update-zip-identity.js', 'package-lock.json']) {
            await fs.access(path.join(serverStage, file));
        }
        await fs.access(path.join(frontendStage, 'frontend/consent-entry.js'));
        return { version: ZIP_PAIR_VERSION, runtime, server: backend, frontend };
    }
    async function cancel(user) {
        requireAdmin(user);
        const queued = await pending();
        if (!queued) return;
        const stages = [queued.server?.stage, queued.frontend?.stage];
        if (stages.some(stage => typeof stage !== 'string' || !/^stage-[\w-]+$/.test(stage))) {
            throw updateError('暂存更新记录无效，请检查更新目录');
        }
        await fs.rm(pendingFile);
        for (const stage of stages) await fs.rm(path.join(directory, stage), { recursive: true, force: true });
    }
    async function checkScheduled() {
        if (isZipSource()) return null;
        const active = await state();
        if (!active.frontend || active.channel !== 'stable' || await pending()) return null;
        const candidate = (await available('stable', { active }))?.release;
        scheduledCandidate = candidate && candidate.commit !== active.release?.commit ? candidate : null;
        scheduledChecked = true;
        if (!scheduledCandidate || active.failedCommit === scheduledCandidate.commit) return null;
        return { ...active.frontend, channel: 'stable', releaseId: scheduledCandidate.id, commit: scheduledCandidate.commit };
    }
    return { status, pending, check, prepare, cancel, checkScheduled, readRunningZipIdentity };
}
