import { getI18n, sourceText } from './i18n.js';

/** Presentation only: the runtime's full status remains available in the help text and JSON. */
export function compactStatus(status, t = sourceText) {
    const labels = { inactive:'未启用', active:'运行中', ready:'已就绪', pending:'等待就绪', unsaved:'尚未保存', reload:'待刷新', restart:'需重启', unavailable:'不可用', checking:'正在检测' };
    const tone = ['active','ready','external'].includes(status.state) ? 'running'
        : ['unsaved','reload','restart','warning','fallback'].includes(status.state) ? 'warning'
        : ['pending','checking','processing'].includes(status.state) ? 'processing'
        : ['unavailable','error','offline','auth','missing'].includes(status.state) ? 'error' : 'off';
    return { label: labels[status.state] ? t(labels[status.state]) : status.label || t('未知'), tone };
}

const MODULE_ICONS = {
    read:'<path d="M4 4h6l2 2 2-2h6v15h-6l-2 2-2-2H4zM12 6v15"/>',
    start:'<path d="m13 2-9 12h7l-1 8 10-13h-7z"/>',
    ui:'<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 22h8M12 18v4M3 8h18"/>',
    compat:'<path d="M9 4v5M15 4v5M6 9h12v3a6 6 0 0 1-12 0zM12 18v4"/>',
    zip:'<path d="M4 3h16v18H4zM12 3v4m0 3v4m0 3v4M9 10h6"/>',
    lab:'<path d="M9 3h6M10 3v7L4 20h16l-6-10V3M7 15h10"/>',
    cache:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
    lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V6a4 4 0 0 1 8 0v4M12 14v3"/>',
    net:'<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
};

/** Peer sections share the same keyboard model and never replace their draft-bearing DOM. */
export function createSectionNavigation({ container, panes, selected = panes[0]?.id, onSelect, variant = 'tabs', expanded = false, i18n = getI18n(container.ownerDocument.defaultView) }) {
    const document = container.ownerDocument;
    const nav = document.createElement('div'); nav.className = variant === 'cards' ? 'ts-module-nav' : variant === 'inline' ? 'ts-group-nav ts-inline-nav' : 'ts-group-nav'; nav.setAttribute('role','tablist'); nav.dataset.count = panes.length;
    const picker = variant === 'tabs' ? document.createElement('select') : null;
    if (picker) picker.className = 'text_pole ts-group-picker';
    i18n.bindAttribute(nav,'aria-label',()=>i18n.t('设置分组'));
    if (picker) i18n.bindAttribute(picker,'aria-label',()=>i18n.t('设置分组'));
    const buttons = panes.map(pane => {
        const button = document.createElement('button'); button.type = 'button'; button.id = `${pane.id}-tab`; button.setAttribute('role','tab'); button.setAttribute('aria-controls',pane.id);
        pane.element.id = pane.id;
        if (variant === 'cards') {
            const icon = document.createElementNS('http://www.w3.org/2000/svg','svg'); icon.setAttribute('viewBox','0 0 24 24'); icon.setAttribute('aria-hidden','true'); icon.setAttribute('class','ts-module-icon'); icon.innerHTML = MODULE_ICONS[pane.icon];
            const copy = document.createElement('span'); copy.className = 'ts-module-copy';
            const title = document.createElement('strong'), description = document.createElement('small');
            i18n.bindText(title,()=>i18n.t(pane.label)); i18n.bindText(description,()=>i18n.t(pane.description)); copy.append(title,description);
            const marker = document.createElement('span'); marker.className = 'ts-module-marker'; marker.setAttribute('aria-hidden','true');
            button.append(icon,copy,marker);
        } else i18n.bindText(button,()=>i18n.t(pane.label));
        if (picker) {
            const option = document.createElement('option'); option.value = pane.id; i18n.bindText(option,()=>i18n.t(pane.label)); picker.append(option);
        }
        button.addEventListener('click',()=>select(pane.id)); nav.append(button); return button;
    });
    let current;
    function select(id) {
        const index = panes.findIndex(pane=>pane.id === id);
        if (index < 0) return;
        for (const [i,pane] of panes.entries()) {
            pane.element.hidden = !expanded && i !== index;
            pane.element.setAttribute('role',expanded ? 'region' : 'tabpanel');
            pane.element.setAttribute('aria-label',i18n.t(pane.label));
            if (expanded) pane.element.removeAttribute('aria-labelledby');
            else pane.element.setAttribute('aria-labelledby',buttons[i].id);
            buttons[i].setAttribute('aria-selected',String(i === index)); buttons[i].tabIndex = i === index ? 0 : -1;
        }
        if (picker) picker.value = id;
        if (variant === 'cards') buttons.forEach((button,i)=>{button.querySelector('.ts-module-marker').textContent = i === index ? '●' : '›';});
        const changed = current !== id; current = id;
        if (changed) onSelect?.(id);
    }
    for (const [index,button] of buttons.entries()) button.addEventListener('keydown',event=>{
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault();
        const delta = (event.key === 'ArrowRight' ? 1 : -1) * (i18n.direction === 'rtl' ? -1 : 1);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + delta + buttons.length) % buttons.length;
        select(panes[next].id); buttons[next].focus();
    });
    picker?.addEventListener('change',()=>select(picker.value));
    container.prepend(nav,...(picker ? [picker] : []));
    nav.hidden = expanded; if (picker) picker.hidden = expanded;
    select(panes.some(pane=>pane.id === selected) ? selected : panes[0]?.id);
    const unsubscribeLanguage = i18n.subscribe(()=>select(current));
    return { buttons, get selected() { return current; }, select, setExpanded(value) { expanded = value; nav.hidden = value; if (picker) picker.hidden = value; select(current); }, dispose() { unsubscribeLanguage(); i18n.releaseTree(nav); nav.remove(); if (picker) { i18n.releaseTree(picker); picker.remove(); } } };
}

export function installTheme({ panel, select, feedback, globals = globalThis, i18n = getI18n(globals) }) {
    const key = 'tavernSprint.theme';
    for (const [value,label] of [['host','跟随酒馆主题'],['orange','黑色与橙色']]) {
        const option = panel.ownerDocument.createElement('option'); option.value = value; i18n.bindText(option,()=>i18n.t(label)); select.append(option);
    }
    let theme = 'host';
    try { if (globals.localStorage?.getItem(key) === 'orange') theme = 'orange'; } catch { /* Host theme needs no storage. */ }
    function contrast() {
        const channels = globals.getComputedStyle(panel).color.match(/[\d.]+/g)?.map(Number);
        panel.dataset.surface = theme === 'host' && channels && channels[0]*.2126 + channels[1]*.7152 + channels[2]*.0722 < 128 ? 'light' : 'dark';
    }
    function apply(value) { theme = value; panel.dataset.theme = value; select.value = value; contrast(); }
    function change() {
        apply(select.value);
        try { globals.localStorage.setItem(key,theme); i18n.bindText(feedback,()=> ''); }
        catch { i18n.bindText(feedback,()=>i18n.t('主题设置未能保存；当前页面已应用。')); feedback.dataset.tone = 'warning'; }
    }
    select.addEventListener('change',change); apply(theme);
    const observer = new globals.MutationObserver(contrast);
    for (const node of [panel.ownerDocument.documentElement,panel.ownerDocument.body]) if (node) observer.observe(node,{attributes:true,attributeFilter:['style','class']});
    return { refresh:contrast, dispose() { observer.disconnect(); select.removeEventListener('change',change); } };
}


const ACTION_ICONS = {
    notes:MODULE_ICONS.read,
    refresh:'<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5"/>',
    copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    check:'<path d="m5 12 4 4L19 6"/>',
    frontend:'<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
    server:'<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/>',
};
export function iconMarkup(name) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${ACTION_ICONS[name]}</svg>`;
}

/** Layout is an immediate browser preference, independent of feature configuration saves. */
export function installLayout({ panel, select, feedback, onChange, globals = globalThis, i18n = getI18n(globals) }) {
    const key = 'tavernSprint.layout';
    select.replaceChildren();
    for (const [value,label] of [['cards','卡片布局'],['flat','页内平铺']]) {
        const option = panel.ownerDocument.createElement('option'); option.value = value;
        i18n.bindText(option,()=>i18n.t(label)); select.append(option);
    }
    let value = 'cards';
    try { if (globals.localStorage?.getItem(key) === 'flat') value = 'flat'; } catch { /* Defaults work without browser storage. */ }
    panel.dataset.layout = value; select.value = value;
    function change() {
        value = select.value; panel.dataset.layout = value;
        try { globals.localStorage.setItem(key,value); i18n.bindText(feedback,()=> ''); }
        catch { feedback.dataset.tone = 'warning'; i18n.bindText(feedback,()=>i18n.t('布局设置未能保存；当前页面已应用。')); }
        onChange?.(value);
    }
    select.addEventListener('change',change);
    return { get value() { return value; }, dispose() { select.removeEventListener('change',change); } };
}
