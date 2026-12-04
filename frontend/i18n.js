/** Plugin-owned localization. Never changes SillyTavern's locale or translates user data. */
export const LANGUAGES = {
    en: 'English', 'zh-CN': '简体中文', 'zh-TW': '繁體中文', hi: 'हिन्दी',
    es: 'Español', ar: 'العربية', fr: 'Français', bn: 'বাংলা',
    pt: 'Português', id: 'Bahasa Indonesia', ur: 'اردو', ru: 'Русский',
};
const STORAGE_KEY = 'tavernSprint.language';
const INSTANCE_KEY = Symbol.for('tavernSprint.i18n');
function supportedLocale(value) {
    const locale = String(value || '').toLowerCase().replaceAll('_', '-');
    if (/^zh(?:-|$)/.test(locale)) {
        if (locale.includes('-hans')) return 'zh-CN';
        return /-(hant|tw|hk|mo)(-|$)/.test(locale) ? 'zh-TW' : 'zh-CN';
    }
    const language = locale.split('-')[0];
    return Object.hasOwn(LANGUAGES, language) ? language : null;
}
export function resolveLocale({ preference = 'auto', tavern, browser = [] } = {}) {
    if (preference !== 'auto' && supportedLocale(preference)) return supportedLocale(preference);
    if (supportedLocale(tavern)) return supportedLocale(tavern);
    return browser.map(supportedLocale).find(Boolean) || 'en';
}
export function sourceText(source, ...values) {
    return Array.isArray(source) ? source.reduce((text, part, index) => text + part + (index < values.length ? values[index] : ''), '') : source;
}
export function createI18n({ globals = globalThis, loadLocale = async locale => {
    const response = await globals.fetch(new URL(`./locales/${locale}.json`, import.meta.url));
    if (!response.ok) throw new Error(`Locale ${locale}: HTTP ${response.status}`);
    return response.json();
} } = {}) {
    const read = key => { try { return globals.localStorage?.getItem(key); } catch { return null; } };
    const dictionaries = new Map();
    const bindings = new Map();
    let preference = read(STORAGE_KEY) || 'auto', locale = 'en', dictionary = {}, english = {}, revision = 0;
    const listeners = new Set();
    const load = code => {
        if (!dictionaries.has(code)) dictionaries.set(code, Promise.resolve().then(() => loadLocale(code)).catch(error => { dictionaries.delete(code); throw error; }));
        return dictionaries.get(code);
    };
    function t(source, ...values) {
        const key = Array.isArray(source) ? source.map((part, index) => part + (index < values.length ? `{${index}}` : '')).join('') : source;
        if (typeof key !== 'string') return key ?? '';
        const template = locale === 'zh-CN' ? key : Object.hasOwn(dictionary, key) ? dictionary[key] : Object.hasOwn(english, key) ? english[key] : key;
        return template.replace(/\{(\d+)\}/g, (match, index) => index < values.length ? String(values[index]) : match);
    }
    const instance = {
        t,
        get locale() { return locale; },
        get preference() { return preference; },
        get direction() { return ['ar', 'ur'].includes(locale) ? 'rtl' : 'ltr'; },
        async setLanguage(next, { persist = false } = {}) {
            if (next !== 'auto' && !Object.hasOwn(LANGUAGES, next)) throw new RangeError('Unsupported plugin language');
            const request = ++revision;
            const target = resolveLocale({ preference: next, tavern: read('language'), browser: globals.navigator?.languages?.length ? [...globals.navigator.languages] : [globals.navigator?.language] });
            let fallback, selected;
            try { [fallback, selected] = await Promise.all([load('en'), target === 'zh-CN' ? {} : load(target)]); }
            catch (error) { if (request !== revision) return { applied: false, saved: false }; throw error; }
            if (request !== revision) return { applied: false, saved: false };
            english = fallback; dictionary = selected; locale = target; preference = next;
            let saved = true;
            if (persist) {
                try { if (!globals.localStorage) throw new Error('Storage unavailable'); globals.localStorage.setItem(STORAGE_KEY, next); }
                catch { saved = false; }
            }
            instance.refresh();
            for (const listener of listeners) listener();
            return { applied: true, saved };
        },
        bindText(node, render) {
            bindings.set(node, { render, attribute: null });
            node.textContent = render();
        },
        bindAttribute(element, attribute, render) {
            const record = { element, attribute, render };
            bindings.set(record, record);
            element.setAttribute(attribute, render());
        },
        translateTree(root) {
            const walker = root.ownerDocument.createTreeWalker(root, 4);
            while (walker.nextNode()) {
                const node = walker.currentNode, source = node.textContent;
                if (!source.trim()) continue;
                const leading = source.match(/^\s*/)[0], trailing = source.match(/\s*$/)[0];
                instance.bindText(node, () => leading + t(source.trim()) + trailing);
            }
            for (const element of [root, ...root.querySelectorAll('[title], [aria-label], [placeholder]')]) {
                for (const attribute of ['title', 'aria-label', 'placeholder']) {
                    if (!element.hasAttribute(attribute)) continue;
                    const source = element.getAttribute(attribute);
                    instance.bindAttribute(element, attribute, () => t(source));
                }
            }
        },
        releaseTree(root) {
            for (const [key, binding] of bindings) {
                const node = binding.element || key;
                if (node === root || root.contains(node)) bindings.delete(key);
            }
        },
        refresh() {
            for (const [key, binding] of bindings) {
                const node = binding.element || key;
                if (!node.isConnected) { bindings.delete(key); continue; }
                if (binding.attribute) node.setAttribute(binding.attribute, binding.render());
                else node.textContent = binding.render();
            }
        },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    };
    if (preference !== 'auto' && !Object.hasOwn(LANGUAGES, preference)) preference = 'auto';
    return instance;
}
export function getI18n(globals = globalThis) {
    return globals[INSTANCE_KEY] ||= createI18n({ globals });
}
