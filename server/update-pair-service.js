import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    PAIR_PENDING, PAIR_STATE, UPDATE_ORIGIN, commandOptions, inspectRepository, installStagedDependencies,
    readJson, runOfficialGit, updateError, updateFiles, writeJson,
} from './update-common.js';
import { readPairedAccountsEnabled, resolvePairedFrontend } from './update-pair-transaction.js';
import {
    compareUpdateVersions, discoverUpdateReleases, readUpdateCompatibility, resolveUpdateTag, verifyPublishedUpdateRelease,
} from './update-releases.js';

const defaultState = { channel: 'stable', release: null, state: 'idle' };
const remoteTimeout = 12_000;
const sameCompatibility = (a, b) => b?.pairProtocol === a.pairProtocol && b.dataEpoch === a.dataEpoch;
const channelChanged = () => updateError('目标版本已变化，请重新检查更新');
const requireAdmin = user => {
    if (user?.profile?.admin !== true) throw updateError('仅管理员可以切换更新通道或更新前后端', 403);
};

export function createPairUpdater(root, {
    directory, pluginRoot, packageVersion, compatibility, runner, fetchImpl, signal, extensionTarget, checkPatch,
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
        return { channel, release, state: queued ? 'staged' : stateName, message,
            ...(queued ? { pending: queued.release } : {}),
            ...(scheduledChecked && channel === 'stable' ? { candidate: scheduledCandidate } : {}) };
    }
    async function getTarget(user, input, { requireClean, scheduled = false }) {
        if (typeof input?.global !== 'boolean' || typeof input.extensionName !== 'string') throw updateError('前端扩展目录无效', 400);
        const configuredDataRoot = path.resolve(root, getDataRoot());
        const accounts = await accountsEnabled();
        const descriptor = { global: input.global, extensionName: input.extensionName };
        const frontend = await resolvePairedFrontend(root, descriptor, { dataRoot: configuredDataRoot, accountsEnabled: accounts });
        const dataRoot = await fs.realpath(configuredDataRoot);
        // The legacy target resolver is the authenticated path boundary. Scheduled
        // work may only reuse a target that a real administrator already installed.
        if (!scheduled && await extensionTarget(user, descriptor) !== frontend) {
            throw updateError('当前账号的前端目录不属于可更新的酒馆部署', 403);
        }
        const [serverRepo, frontRepo] = await Promise.all([
            inspectRepository(pluginRoot, runner, signal, { requireClean }),
            inspectRepository(frontend, runner, signal, { requireClean }),
        ]);
        if (requireClean) {
            for (const installed of [pluginRoot, frontend]) {
                if (!(await fs.lstat(path.join(installed, '.git'))).isDirectory()) {
                    throw updateError('需要独立的插件 Git 安装目录，不能直接更新链接工作树');
                }
            }
        }
        return { descriptor, dataRoot, accounts, frontend, serverRepo, frontRepo };
    }
    async function available(channel, { active, releaseId, commit } = {}) {
        if (channel !== 'stable' && channel !== 'preview') throw updateError('更新通道无效', 400);
        const records = await discoverUpdateReleases(channel, github());
        for (const release of records) {
            if (releaseId !== undefined && release.id !== releaseId) continue;
            // Returning to formal is deliberately allowed to lower the version.
            if (channel === active.channel && compareUpdateVersions(release.version, packageVersion) < 0) break;
            const pinned = await resolveUpdateTag(release.tag, directory, github());
            if (commit !== undefined && pinned !== commit) throw channelChanged();
            if (!sameCompatibility(compatibility, await readUpdateCompatibility(pinned, github()))) continue;
            return { ...release, commit: pinned };
        }
        return null;
    }
    async function check(user, input) {
        requireReleaseProtocol();
        if (input?.channel === 'preview') requireAdmin(user);
        const active = await state();
        const candidate = await available(input?.channel, { active });
        if (user?.profile?.admin !== true) return { candidate, current: Boolean(candidate && candidate.commit === active.release?.commit) };
        const target = await getTarget(user, input, { requireClean: false });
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
        const patch = await checkPatch();
        if (!patch.pairedSupported) throw updateError(patch.pairedReason || patch.reason || '前后端更新启动适配尚未安装');
        if (await pending() || await readJson(legacyPending, null) || await readJson(legacyJournal, null)) {
            throw updateError('已有暂存更新，请先完成或取消该更新');
        }
        const active = await state();
        if (automatic && (active.channel !== 'stable' || input.channel !== 'stable')) return;
        const first = await getTarget(user, input, { requireClean: true, scheduled: automatic });
        const release = await available(input.channel, { active, releaseId: input.releaseId, commit: input.commit });
        if (!release) throw channelChanged();
        if (first.serverRepo.commit === release.commit && first.frontRepo.commit === release.commit) return;
        await verifyPublishedUpdateRelease(release, directory, github());
        let serverStage = path.join(directory, `stage-${randomUUID()}`);
        let frontendStage = path.join(directory, `stage-${randomUUID()}`);
        try {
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
            const last = await getTarget(user, input, { requireClean: true, scheduled: automatic });
            if (last.serverRepo.commit !== first.serverRepo.commit || last.frontRepo.commit !== first.frontRepo.commit
                || last.frontend !== first.frontend || last.dataRoot !== first.dataRoot || last.accounts !== first.accounts) {
                throw updateError('下载期间安装目录或版本发生了变化，请重新检查');
            }
            await beforeQueue(async () => {
                await writeJson(pendingFile, {
                    version: 1, release, dataRoot: first.dataRoot, accountsEnabled: first.accounts,
                    server: { pluginPath: path.relative(root, pluginRoot).split(path.sep).join('/'),
                        stage: path.basename(serverStage), previousCommit: first.serverRepo.commit },
                    frontend: { ...first.descriptor, stage: path.basename(frontendStage), previousCommit: first.frontRepo.commit },
                });
                serverStage = null;
                frontendStage = null;
            });
        } finally {
            for (const stage of [serverStage, frontendStage]) if (stage) await fs.rm(stage, { recursive: true, force: true });
        }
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
        const active = await state();
        if (!active.frontend || active.channel !== 'stable' || await pending()) return null;
        const candidate = await available('stable', { active });
        scheduledCandidate = candidate && candidate.commit !== active.release?.commit ? candidate : null;
        scheduledChecked = true;
        if (!scheduledCandidate || active.failedCommit === scheduledCandidate.commit) return null;
        return { ...active.frontend, channel: 'stable', releaseId: scheduledCandidate.id, commit: scheduledCandidate.commit };
    }
    return { status, pending, check, prepare, cancel, checkScheduled };
}
