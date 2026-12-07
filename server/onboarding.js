import fs from 'node:fs/promises';
import path from 'node:path';
import { FEATURES } from '../shared/features.js';
import { extensionEntries, safeFile } from './graph.js';
import { atomicWrite } from './patch.js';
import { ASSET_LIMITS } from './static-assets.js';

const OFFER_FILE = 'tavern-sprint-onboarding.json';
const EXTENSIONS = {silencePreload:'Extension-Silence',littleWhiteBoxPreload:'LittleWhiteBox'};
const EXTENSION_PREFIX = '/scripts/extensions/third-party/';
const CHARACTER = ['characterCatalog','characterStreaming'];
const SETTINGS = ['settingsStreaming','quickReplyRead','presetLazy','quickReplyLazy','saveQueue'];
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, status, message = code) => Object.assign(new Error(message), {code,status});

async function discoverExtensions({root,user,settings,baseline,includeUser,features}) {
    const {entries} = await extensionEntries(root,user,settings,baseline,{includeUser});
    const publicRoot = path.join(root,'public',EXTENSION_PREFIX);
    const resolve = async relative => await safeFile(publicRoot,relative)
        || (includeUser ? safeFile(user.directories.extensions,relative) : null);
    async function preloadFile(relative) {
        const file = await resolve(relative);
        if (!file) return null;
        const {size} = await fs.stat(file);
        return size > 0 && size <= ASSET_LIMITS.maxFileBytes ? file : null;
    }
    async function littleWhiteBoxReady() {
        const file = await preloadFile('LittleWhiteBox/dist/manifest.json');
        if (!file) return false;
        let manifest;
        try { manifest = JSON.parse(await fs.readFile(file,'utf8')); }
        catch (error) { if (error instanceof SyntaxError) return false; throw error; }
        if (typeof manifest?.buildId !== 'string' || !manifest.buildId || !isRecord(manifest.entries)) return false;
        const chunks = Object.values(manifest.entries);
        if (!chunks.length) return false;
        for (const chunk of chunks) {
            if (typeof chunk?.file !== 'string' || !/\.m?js$/.test(chunk.file) || !await resolveDist(chunk.file)) return false;
            const styles = chunk.css ?? [];
            if (!Array.isArray(styles)) return false;
            for (const style of styles) {
                if (typeof style !== 'string' || !style.endsWith('.css') || !await resolveDist(style)) return false;
            }
        }
        return true;
    }
    function resolveDist(relative) {
        if (relative.includes('\\') || !relative.split('/').every(part => part && part !== '.' && part !== '..')) return null;
        return resolve(`LittleWhiteBox/dist/${relative}`);
    }
    const found = {};
    for (const feature of features) {
        const folder = EXTENSIONS[feature];
        const prefix = `${EXTENSION_PREFIX}${folder}/`;
        const entry = entries.find(url => url.startsWith(prefix));
        const pathname = entry && decodeURIComponent(new URL(entry,'http://localhost').pathname);
        const hasEntry = pathname && /\.m?js$/.test(pathname) && await resolve(pathname.slice(EXTENSION_PREFIX.length));
        found[feature] = Boolean(hasEntry && (feature === 'silencePreload' ? await preloadFile(`${folder}/silence.m4a`) : await littleWhiteBoxReady()));
    }
    return found;
}

export function createOnboarding({root,consent,serialize,readUserJson,readProviders,writeProviders,status,userExtensionsEnabled,readTransfers,applyTransfers}) {
    const isOffered = async user => (await readUserJson(user,OFFER_FILE,null))?.offered === true;
    async function requireScope(user, scope) {
        const current = await consent.requireAccepted(user);
        if (scope !== current.scope) throw fail('ONBOARDING_SCOPE_CHANGED',409);
        return current.scope;
    }
    async function extensionState(user, current, features) {
        const available = feature => current.capabilities[feature]?.supported === true && !current.capabilities[feature].requiresRestart;
        const candidates = features.filter(feature => available('extensionPreload') && available(feature));
        const result = Object.fromEntries(features.map(feature => [feature,false]));
        if (!candidates.length) return result;
        const settings = await readUserJson(user,'settings.json',{});
        return {...result,...await discoverExtensions({root,user,settings,baseline:current.baseline,includeUser:userExtensionsEnabled(),features:candidates})};
    }

    const preview = (user,forApply) => serialize(user,async () => {
        const {scope} = await consent.requireAccepted(user);
        const offered = await isOffered(user);
        if (offered && !forApply) return {scope,offered};
        const [providers,current] = await Promise.all([readProviders(user),status()]);
        const capabilities = Object.fromEntries(Object.entries(current.capabilities).map(([feature,{supported,requiresRestart,background}]) =>
            [feature,{supported,requiresRestart:Boolean(requiresRestart),...(background === undefined ? {} : {background})}]));
        const extensions = await extensionState(user,current,Object.keys(EXTENSIONS));
        return {scope,offered,providers,capabilities,extensions,settingsSaveSupported:current.settingsSave?.supported === true,
            ...await readTransfers(user)};
    });

    const claim = (user,input) => serialize(user,async () => {
        await requireScope(user,input?.scope);
        if (await isOffered(user)) return {claimed:false};
        await atomicWrite(path.join(user.directories.root,OFFER_FILE),JSON.stringify({offered:true}));
        return {claimed:true};
    });

    const apply = (user,input) => serialize(user,async () => {
        const scope = await requireScope(user,input?.scope);
        const providers = await readProviders(user);
        const {expectedProviders,changes,transfers} = input;
        const names = Object.keys(providers);
        if (!isRecord(expectedProviders) || Object.keys(expectedProviders).length !== names.length ||
            names.some(name => !Object.hasOwn(expectedProviders,name) || expectedProviders[name] !== providers[name])) {
            throw fail('ONBOARDING_PROVIDERS_CHANGED',409);
        }
        const invalid = message => fail('ONBOARDING_INVALID_CHANGES',400,message);
        if (!isRecord(changes)) throw invalid('changes must be an object');
        if (transfers !== undefined && (!isRecord(transfers) || Object.entries(transfers)
            .some(([key,value]) => !['upload','download','takeOverChat'].includes(key) || typeof value !== 'boolean'))) {
            throw invalid('Invalid onboarding transfer selection');
        }
        const saveTransfers = transfers && Object.values(transfers).some(Boolean);
        const updates = Object.entries(changes);
        if (!updates.length) return {scope,providers,...(saveTransfers ? await applyTransfers(user,providers,transfers) : {})};
        const current = await status();
        const eligible = name => {
            const feature = FEATURES[name];
            const cap = current.capabilities[name];
            return !feature.experimental && (!feature.server || (cap?.supported === true && !cap.requiresRestart));
        };
        const next = {...providers,...changes};
        const settingsTavern = SETTINGS.some(name => next[name] === 'tavern' && eligible(name));
        const characterTavern = CHARACTER.find(name => next[name] === 'tavern' && eligible(name));
        for (const [name,provider] of updates) {
            if (!Object.hasOwn(FEATURES,name) || FEATURES[name].experimental || !FEATURES[name].providers.includes(provider)) {
                throw invalid('Unknown or experimental onboarding provider');
            }
            if (provider === 'native') {
                if (provider === providers[name] || !(CHARACTER.includes(name) && characterTavern ||
                    SETTINGS.includes(name) && providers[name] === 'baibaoku' && settingsTavern)) {
                    throw invalid('Native is only used to resolve a character or settings ownership conflict');
                }
            } else if (provider !== 'tavern' || provider === providers[name] || !eligible(name)) {
                throw invalid('Provider is unchanged or not supported for onboarding');
            }
        }
        const addedSettings = updates.some(([name,provider]) => SETTINGS.includes(name) && provider === 'tavern');
        const addedCharacter = updates.some(([name,provider]) => CHARACTER.includes(name) && provider === 'tavern');
        if ((addedSettings && SETTINGS.some(name => next[name] === 'baibaoku')) ||
            (addedCharacter && CHARACTER.every(name => next[name] !== 'native'))) {
            throw invalid('Onboarding cannot keep conflicting optimization providers');
        }
        if (changes.presetCache === 'tavern' && !(next.presetLazy === 'tavern' && eligible('presetLazy'))) {
            throw invalid('Preset caching requires lazy preset loading');
        }
        const requestedExtensions = updates.map(([name])=>name).filter(name=>Object.hasOwn(EXTENSIONS,name));
        if (requestedExtensions.length) {
            const extensions = await extensionState(user,current,requestedExtensions);
            if (requestedExtensions.some(name=>!extensions[name])) throw invalid('Required extension or preload resource is unavailable');
        }
        if (saveTransfers) return {scope,providers:next,...await applyTransfers(user,next,transfers)};
        await writeProviders(user,next);
        return {scope,providers:next};
    });
    return {preview,claim,apply};
}
