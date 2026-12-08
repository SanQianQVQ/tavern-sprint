import { UPDATE_ORIGIN, commandOptions, runCommand, runOfficialGit, updateError } from './update-common.js';

const REPOSITORY_API = 'https://api.github.com/repos/SanQianQVQ/tavern-sprint';
const RELEASES_URL = `${REPOSITORY_API}/releases?per_page=100`;
const RELEASE_TAG = /^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-(alpha|beta|rc)\.(0|[1-9][0-9]{0,8}))?$/;
const PREVIEW_RANK = { alpha: 0, beta: 1, rc: 2 };
const failure = (message, code) => Object.assign(updateError(message, 502), { code });

function parseTag(tag) {
    if (typeof tag !== 'string') return null;
    const match = RELEASE_TAG.exec(tag);
    if (!match || match[0] !== tag) return null;
    const [, major, minor, patch, phase, build] = match;
    return {
        channel: phase ? 'preview' : 'stable',
        order: [Number(major), Number(minor), Number(patch), phase ? PREVIEW_RANK[phase] : 3, Number(build ?? 0)],
    };
}

function compareOrder(a, b) {
    for (let index = 0; index < a.length; index++) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }
    return 0;
}

export function compareUpdateVersions(a, b) {
    const left = parseTag(`v${a}`), right = parseTag(`v${b}`);
    if (!left || !right) throw updateError('插件版本格式不支持通道更新');
    return compareOrder(left.order, right.order);
}

function parseRelease(record) {
    const parsed = parseTag(record?.tag_name);
    if (!parsed || record.draft !== false || record.prerelease !== (parsed.channel === 'preview')
        || !Number.isSafeInteger(record.id) || record.id <= 0
        || typeof record.published_at !== 'string' || !Number.isFinite(Date.parse(record.published_at))) return null;
    const tag = record.tag_name;
    return { release: { id: record.id, tag, version: tag.slice(1), channel: parsed.channel }, order: parsed.order };
}

const requestOptions = signal => ({ redirect: 'error', signal, headers: { Accept: 'application/vnd.github+json' } });

/** List official release candidates; a tag is not yet an authorized install target. */
async function releaseRecords(channel, { fetchImpl = globalThis.fetch, signal } = {}) {
    if (channel !== 'stable' && channel !== 'preview') throw updateError('更新通道无效', 400);
    const response = await fetchImpl(RELEASES_URL, requestOptions(signal));
    if (!response.ok) throw failure(`无法读取官方发布列表 (HTTP ${response.status})`, 'UPDATE_RELEASES_UNAVAILABLE');
    const records = await response.json().catch(error => {
        signal?.throwIfAborted();
        if (!(error instanceof SyntaxError)) throw error;
        throw failure('官方发布列表格式无效', 'UPDATE_RELEASES_INVALID');
    });
    if (!Array.isArray(records)) throw failure('官方发布列表格式无效', 'UPDATE_RELEASES_INVALID');
    return records.flatMap(record => {
        const candidate = parseRelease(record);
        return candidate?.release.channel === channel ? [{ ...candidate, record }] : [];
    }).sort((a, b) => compareOrder(b.order, a.order));
}

export async function discoverUpdateReleases(channel = 'stable', options) {
    return (await releaseRecords(channel, options)).map(({ release }) => release);
}

export const releaseChanged = () => Object.assign(updateError('该发布已撤回或提交已变化，请重新检查更新'), { code: 'UPDATE_RELEASE_CHANGED' });

export async function resolveUpdateTag(tag, cwd, { runner = runCommand, signal } = {}) {
    if (!parseTag(tag)) throw updateError('官方发布标签格式无效', 400);
    const ref = `refs/tags/${tag}`;
    const result = await runOfficialGit(['ls-remote', UPDATE_ORIGIN, ref, `${ref}^{}`], commandOptions(cwd, signal), runner);
    const refs = new Map(result.stdout.trim().split('\n').map(line => {
        const [commit, name] = line.trim().split(/\s+/);
        return [name, commit];
    }));
    const commit = refs.get(`${ref}^{}`) ?? refs.get(ref);
    if (!/^[a-f0-9]{40}$/.test(commit)) throw releaseChanged();
    return commit;
}

export async function verifyPublishedUpdateRelease(release, cwd, { runner, signal, fetchImpl = globalThis.fetch } = {}) {
    if (!Number.isSafeInteger(release?.id) || release.id <= 0 || !parseTag(release.tag) || !/^[a-f0-9]{40}$/.test(release.commit)) {
        throw updateError('暂存的发布记录无效');
    }
    const response = await fetchImpl(`${REPOSITORY_API}/releases/${release.id}`, requestOptions(signal));
    if (response.status === 404 || response.status === 410) throw releaseChanged();
    if (!response.ok) throw failure(`无法确认官方发布 (HTTP ${response.status})`, 'UPDATE_RELEASES_UNAVAILABLE');
    const published = parseRelease(await response.json())?.release;
    if (!published || ['id', 'tag', 'version', 'channel'].some(key => published[key] !== release[key])
        || await resolveUpdateTag(published.tag, cwd, { runner, signal }) !== release.commit) throw releaseChanged();
}

export async function readUpdateReleaseNotes({ tag, commit, releaseId } = {}, { fetchImpl = globalThis.fetch, signal } = {}) {
    const id = typeof releaseId === 'string' ? Number(releaseId) : NaN;
    if (!parseTag(tag) || typeof commit !== 'string' || commit.length !== 40 || !/^[a-f0-9]{40}$/.test(commit)
        || (releaseId !== undefined && (String(id) !== releaseId || !Number.isSafeInteger(id) || id <= 0))) {
        throw updateError('官方发布身份无效', 400);
    }
    const timeout = AbortSignal.timeout(12_000);
    const options = requestOptions(signal ? AbortSignal.any([signal, timeout]) : timeout);
    const unavailable = () => failure('无法读取官方更新说明', 'UPDATE_RELEASES_UNAVAILABLE');
    try {
        const path = releaseId === undefined ? `tags/${tag}` : id;
        const response = await fetchImpl(`${REPOSITORY_API}/releases/${path}`, options);
        let body = null;
        if ([404, 410].includes(response.status)) {
            if (releaseId !== undefined) throw releaseChanged();
        } else {
            if (!response.ok) throw unavailable();
            const record = await response.json();
            const published = parseRelease(record)?.release;
            if (published?.tag !== tag || (releaseId !== undefined && published.id !== id)) throw releaseChanged();
            if (record.body !== null && typeof record.body !== 'string') throw unavailable();
            if (record.body?.trim()) body = record.body;
        }

        // Release target_commitish may be a branch. Resolve the tag itself before returning the body.
        const ref = encodeURIComponent(`refs/tags/${tag}`);
        const pinned = await fetchImpl(`${REPOSITORY_API}/commits/${ref}`, { ...options, headers: { Accept: 'application/vnd.github.sha' } });
        if ([404, 410].includes(pinned.status)) throw releaseChanged();
        if (!pinned.ok) throw unavailable();
        if ((await pinned.text()).trim() !== commit) throw releaseChanged();
        return { body };
    } catch (error) {
        if (error.code === 'UPDATE_RELEASE_CHANGED' || error.code === 'UPDATE_RELEASES_UNAVAILABLE') throw error;
        throw unavailable();
    }
}

export async function readUpdateCompatibility(commit, { fetchImpl = globalThis.fetch, signal } = {}) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw updateError('官方发布提交无效', 400);
    const response = await fetchImpl(`${REPOSITORY_API}/contents/server/update-release.json?ref=${commit}`, {
        ...requestOptions(signal), headers: { Accept: 'application/vnd.github.raw+json' },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw failure(`无法读取更新兼容性 (HTTP ${response.status})`, 'UPDATE_RELEASES_UNAVAILABLE');
    return response.json();
}

const ZIP_COMPONENTS = ['backend', 'frontend'];
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function zipAssets(record, tag) {
    if (!Array.isArray(record.assets)) return null;
    const assets = {};
    for (const component of ZIP_COMPONENTS) {
        const name = `tavern-sprint-${tag}-${component}.zip`;
        const matches = record.assets.filter(asset => asset?.name === name);
        const [asset] = matches;
        const url = `${UPDATE_ORIGIN.slice(0, -4)}/releases/download/${tag}/${name}`;
        if (matches.length !== 1 || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id <= 0
            || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !digestPattern.test(asset.digest)
            || asset.browser_download_url !== url) return null;
        assets[component] = { id: asset.id, size: asset.size, digest: asset.digest, url };
    }
    return assets;
}

async function resolveZipTag(tag, { fetchImpl = globalThis.fetch, signal }) {
    const get = async suffix => {
        const response = await fetchImpl(`${REPOSITORY_API}/git/${suffix}`, requestOptions(signal));
        if (!response.ok) throw releaseChanged();
        return response.json();
    };
    const ref = await get(`ref/tags/${tag}`);
    if (ref.ref !== `refs/tags/${tag}`) throw releaseChanged();
    let object = ref.object;
    for (let depth = 0; commitPattern.test(object?.sha) && depth < 8; depth++) {
        if (object.type === 'commit') return object.sha;
        if (object.type !== 'tag') break;
        const annotation = await get(`tags/${object.sha}`);
        if (annotation.sha !== object.sha) throw releaseChanged();
        object = annotation.object;
    }
    throw releaseChanged();
}

export async function discoverZipUpdateReleases(channel, options) {
    return (await releaseRecords(channel, options)).filter(({ release, record }) => zipAssets(record, release.tag))
        .map(({ release }) => release);
}

export async function readPublishedZipRelease({ id, tag, commit }, options = {}) {
    const { fetchImpl = globalThis.fetch, signal } = options;
    if (!parseTag(tag) || (id !== undefined && (!Number.isSafeInteger(id) || id <= 0))) throw releaseChanged();
    const response = await fetchImpl(`${REPOSITORY_API}/releases/${id ?? 'tags/' + tag}`, requestOptions(signal));
    if (response.status === 404 || response.status === 410) throw releaseChanged();
    if (!response.ok) throw failure(`无法确认官方发布 (HTTP ${response.status})`, 'UPDATE_RELEASES_UNAVAILABLE');
    const record = await response.json();
    const release = parseRelease(record)?.release;
    const assets = release && zipAssets(record, tag);
    if (!assets || release.tag !== tag || (id !== undefined && release.id !== id)) throw releaseChanged();
    const pinned = await resolveZipTag(tag, options);
    if (commit !== undefined && commit !== pinned) throw releaseChanged();
    return { release: { ...release, commit: pinned }, assets };
}
