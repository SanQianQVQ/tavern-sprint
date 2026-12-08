import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const ZERO = '0'.repeat(40);
const relevant = name => /^(?:frontend\/|server\/|shared\/|package(?:-lock)?\.json$|manifest\.json$|LICENSE$|NOTICE$|\.github\/workflows\/test\.yml$|tools\/(?:offline-|build-offline-packages\.|verify-offline-install\.|prepare-startup\.|uninstall\.|apply-update\.|check-public-files\.)|tests\/(?:offline-|update-locks))/.test(name);

const androidX64 = {runner:'ubuntu-24.04', platform:'android', arch:'x64'};
export function flockMatrix(scope) {
    return {include:scope === 'full' ? [
        {runner:'ubuntu-24.04', platform:'linux', arch:'x64'},
        {runner:'ubuntu-24.04-arm', platform:'linux', arch:'arm64'},
        androidX64,
        {runner:'ubuntu-24.04', platform:'android', arch:'arm64'},
    ] : [androidX64]};
}

export function termuxScope(event, ref, payload, cwd) {
    if (event === 'workflow_dispatch' || (event === 'push' && ref.startsWith('refs/tags/'))) return 'full';
    const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8', stdio:['ignore','pipe','ignore']}).trimEnd();
    const commit = raw => {
        if (typeof raw !== 'string' || !SHA.test(raw) || raw === ZERO) throw new Error('Invalid commit ID');
        if (git('rev-parse', '--verify', '--end-of-options', `${raw}^{commit}`) !== raw) throw new Error('Not a commit');
        return raw;
    };
    try {
        let before, after;
        if (event === 'pull_request') {
            const pr = payload.pull_request;
            after = commit(pr.head.sha);
            before = commit(git('merge-base', commit(pr.base.sha), after));
        } else if (event === 'push') {
            after = commit(payload.after);
            if (payload.before === ZERO) {
                const defaultRef = `refs/remotes/origin/${payload.repository.default_branch}`;
                git('check-ref-format', defaultRef);
                if (ref === `refs/heads/${payload.repository.default_branch}`) {
                    // A new default branch has no previous tree to compare.
                    return git('ls-tree', '-r', '--name-only', '-z', after).split('\0').some(relevant) ? 'fast' : 'unrelated';
                }
                const defaultHead = commit(git('rev-parse', '--verify', '--end-of-options', `${defaultRef}^{commit}`));
                before = commit(git('merge-base', defaultHead, after));
            } else before = commit(payload.before);
        } else return 'unknown';
        const paths = git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', before, after, '--').split('\0');
        return paths.some(relevant) ? 'fast' : 'unrelated';
    } catch {
        return 'unknown';
    }
}

export function termuxGate(scope, scopeResult, flock, packages, termux) {
    if (scopeResult !== 'success') return false;
    if (scope === 'unrelated') return [flock, packages, termux].every(result => result === 'skipped');
    return ['fast', 'full'].includes(scope) && [flock, packages, termux].every(result => result === 'success');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv[2] === 'check') {
        const { SCOPE, SCOPE_RESULT, FLOCK_RESULT, PACKAGES_RESULT, TERMUX_RESULT } = process.env;
        if (!termuxGate(SCOPE, SCOPE_RESULT, FLOCK_RESULT, PACKAGES_RESULT, TERMUX_RESULT)) {
            console.error('Termux scope could not be verified, or a required build or native test did not succeed.');
            process.exitCode = 1;
        } else {
            console.log(SCOPE === 'unrelated' ? 'No changes affecting the Android / Termux offline ZIP.'
                : 'Android / Termux offline ZIP verified on x86_64.');
        }
    } else {
        const payload = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
        const scope = termuxScope(process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF, payload);
        if (scope === 'unknown') {
            console.error('Could not determine Android / Termux scope from Git history.');
            process.exitCode = 1;
        } else {
            fs.appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope}\nflock-matrix=${JSON.stringify(flockMatrix(scope))}\n`);
        }
    }
}
