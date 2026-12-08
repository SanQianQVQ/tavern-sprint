import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './patch.js';
import { privateDataScope } from './private-data.js';
import { TERMS_VERSION } from '../shared/terms.js';
import { FEATURES } from '../shared/features.js';

export const DEPLOYMENT_CONSENT_FILE = '.tavern-sprint-consent.json';
export const ACCOUNT_CONSENT_FILE = 'tavern-sprint-consent.json';
const fail = (code, status = 403) => Object.assign(new Error(code), {code, status});
async function readReceipt(file, strict = false) {
    let found = false;
    try {
        const stat = await fs.lstat(file);
        found = true;
        if (!stat.isFile() || stat.isSymbolicLink()) {
            if (strict) throw fail('DEPLOYMENT_CONSENT_RECORD_INVALID',500);
            return null;
        }
        const value = JSON.parse(await fs.readFile(file, 'utf8'));
        const current = value?.version === TERMS_VERSION;
        if (!strict && !current) return null;
        const accepted = value?.accepted === true && typeof value.acceptedAt === 'string' && Number.isFinite(Date.parse(value.acceptedAt));
        if (strict && (!accepted || typeof value.version !== 'string' || !value.version || (value.prepared !== undefined && typeof value.prepared !== 'boolean'))) {
            throw fail('DEPLOYMENT_CONSENT_RECORD_INVALID',500);
        }
        if (accepted && current) return value;
    } catch (error) {
        if (strict && (found || error.code !== 'ENOENT')) throw error;
    }
    return null;
}
const readConsent = async file => Boolean(await readReceipt(file));
export const deploymentAccepted = root => readConsent(path.join(root, DEPLOYMENT_CONSENT_FILE));
export const pairedDeploymentReceipt = root => readReceipt(path.join(root, DEPLOYMENT_CONSENT_FILE), true);
export async function deploymentPrepared(root) {
    const record = await readReceipt(path.join(root, DEPLOYMENT_CONSENT_FILE));
    return Boolean(record && record.prepared === true);
}
export async function markDeploymentPrepared(root) {
    const file = path.join(root, DEPLOYMENT_CONSENT_FILE);
    const record = await readReceipt(file);
    if (!record) throw fail('DEPLOYMENT_CONSENT_REQUIRED');
    if (record.prepared !== true) await atomicWrite(file, JSON.stringify({...record, prepared:true}, null, 2));
}
export async function acceptDeployment(root, version, {prepared = true} = {}) {
    if (version !== TERMS_VERSION) throw fail('TERMS_VERSION_MISMATCH', 409);
    await atomicWrite(path.join(root, DEPLOYMENT_CONSENT_FILE), JSON.stringify({version, accepted:true, acceptedAt:new Date().toISOString(), prepared}, null, 2));
}
export function createConsentService(root) {
    async function status(user) {
        if (!user?.directories?.root) throw fail('AUTHENTICATION_REQUIRED', 401);
        const deployed = await deploymentAccepted(root);
        return {version:TERMS_VERSION, accepted:deployed && await readConsent(path.join(user.directories.root, ACCOUNT_CONSENT_FILE)), deploymentAccepted:deployed, isAdmin:user.profile?.admin === true, scope:await privateDataScope(user)};
    }
    async function requireAccepted(user) {
        const current = await status(user);
        if (!current.accepted) throw fail(current.deploymentAccepted ? 'CONSENT_REQUIRED' : 'DEPLOYMENT_CONSENT_REQUIRED');
        return current;
    }
    async function accept(user, input) {
        if (input?.version !== TERMS_VERSION) throw fail('TERMS_VERSION_MISMATCH', 409);
        if (input.accepted !== true) throw fail('EXPLICIT_CONSENT_REQUIRED', 400);
        const current = await status(user);
        if (!current.deploymentAccepted) throw fail('DEPLOYMENT_CONSENT_REQUIRED', 409);
        await atomicWrite(path.join(user.directories.root, ACCOUNT_CONSENT_FILE), JSON.stringify({version:TERMS_VERSION, accepted:true, acceptedAt:new Date().toISOString()}, null, 2));
        return status(user);
    }
    async function acceptForDeployment(user, input) {
        if (user?.profile?.admin !== true) throw fail('DEPLOYMENT_ADMIN_REQUIRED');
        if (input?.version !== TERMS_VERSION) throw fail('TERMS_VERSION_MISMATCH', 409);
        if (input.accepted !== true) throw fail('EXPLICIT_CONSENT_REQUIRED', 400);
        await status(user);
        await acceptDeployment(root, input.version, {prepared:false});
    }
    return {status, accept, acceptForDeployment, requireAccepted};
}
export function nativeConfig(consent) {
    const reason = !consent.deploymentAccepted ? 'DEPLOYMENT_CONSENT_REQUIRED'
        : consent.activation?.state === 'restart-required' ? 'DEPLOYMENT_RESTART_REQUIRED'
            : consent.activation?.state === 'failed' ? 'DEPLOYMENT_PREPARATION_FAILED' : 'CONSENT_REQUIRED';
    return {providers:Object.fromEntries(Object.keys(FEATURES).map(key => [key, 'native'])),
        capabilities:Object.fromEntries(Object.keys(FEATURES).map(key => [key, {supported:false, reason}])),
        reasons:Object.fromEntries(Object.keys(FEATURES).map(key => [key, reason])),
        consent, privateData:{scope:consent.scope}, core:[], extensions:[], styles:[]};
}
