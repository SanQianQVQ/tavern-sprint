import { getI18n, sourceText } from './i18n.js';

/** Presentation only: the runtime's full status remains available in the help text and JSON. */
export function compactStatus(status, t = sourceText) {
    const labels = { inactive:'未启用', active:'运行中', ready:'已就绪', pending:'等待就绪', unsaved:'尚未保存', reload:'待刷新', restart:'需重启', unavailable:'不可用', checking:'正在检测' };
    const tone = ['active','ready','external'].includes(status.state) ? 'running'
        : ['unsaved','reload','restart'].includes(status.state) ? 'warning'
        : ['pending','checking','processing'].includes(status.state) ? 'processing'
        : ['unavailable','error','offline','auth','missing'].includes(status.state) ? 'error' : 'off';
    return { label: labels[status.state] ? t(labels[status.state]) : status.label || t('未知'), tone };
}

/** Peer sections share the same keyboard model and never replace their draft-bearing DOM. */
export function createSectionNavigation({ container, panes, selected = panes[0]?.id, onSelect, i18n = getI18n(container.ownerDocument.defaultView) }) {
    const document = container.ownerDocument;
    const nav = document.createElement('div'); nav.className = 'ts-group-nav'; nav.setAttribute('role','tablist');
    const picker = document.createElement('select'); picker.className = 'text_pole ts-group-picker';
    i18n.bindAttribute(nav,'aria-label',()=>i18n.t('设置分组'));
    i18n.bindAttribute(picker,'aria-label',()=>i18n.t('设置分组'));
    const buttons = panes.map(pane => {
        const button = document.createElement('button'); button.type = 'button'; button.id = `${pane.id}-tab`; button.setAttribute('role','tab'); button.setAttribute('aria-controls',pane.id);
        pane.element.id = pane.id; pane.element.setAttribute('role','tabpanel'); pane.element.setAttribute('aria-labelledby',button.id);
        i18n.bindText(button,()=>i18n.t(pane.label));
        const option = document.createElement('option'); option.value = pane.id; i18n.bindText(option,()=>i18n.t(pane.label)); picker.append(option);
        button.addEventListener('click',()=>select(pane.id)); nav.append(button); return button;
    });
    let current;
    function select(id) {
        const index = panes.findIndex(pane=>pane.id === id);
        if (index < 0) return;
        for (const [i,pane] of panes.entries()) { pane.element.hidden = i !== index; buttons[i].setAttribute('aria-selected',String(i === index)); buttons[i].tabIndex = i === index ? 0 : -1; }
        picker.value = id;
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
    picker.addEventListener('change',()=>select(picker.value));
    container.prepend(nav,picker);
    select(panes.some(pane=>pane.id === selected) ? selected : panes[0]?.id);
    return { buttons, get selected() { return current; }, select, dispose() { i18n.releaseTree(nav); i18n.releaseTree(picker); nav.remove(); picker.remove(); } };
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
