import { FEATURES } from '../shared/features.js';

const OWNERS = [
    { id: 'library', label: '柏宝库', items: [
        ['characters', '角色列表读取', '由 TavernSprint 读取角色列表，关闭柏宝库的角色读取加速。'],
        ['settings', '设置读取与保存', '设置、预设、快速回复的读取和设置保存一并切换。柏宝库的主题懒加载也会关闭，主题仍可使用。'],
    ] },
    { id: 'toolkit', label: '柏宝箱', items: [
        ['avatars', FEATURES.lazyAvatars.label, '延后加载屏外角色和 Persona 头像。'],
        ['rendering', FEATURES.chatRendering.label, '减少屏外绘制，保留消息数量。'],
        ['upload', '聊天上传压缩', '由 TavernSprint 压缩单聊和群聊的保存请求。'],
    ] },
];
const DEPENDENT_FEATURES = ['silencePreload', 'littleWhiteBoxPreload'];
const SAVE_ERROR = '无法保存优化设置，请检查连接后重试。';
const PLAN_CHANGED = '优化配置已变化，请核对后再确认。';
const SAVE_ERRORS = new Set([
    PLAN_CHANGED,
    '保存未完成，部分接管设置可能已保存。请在刷新前重试。',
    '当前页面无法确认酒馆设置已保存。请刷新后重试。',
    '当前账号已变化，请重新打开页面。',
]);

export function createOnboardingUi({ document, i18n, onApply, onReload, onClose }) {
    const t = i18n.t;
    let active;

    function close() {
        active?.close();
    }

    function update(plan) {
        active?.update(plan);
    }

    function open(initialPlan) {
        close();
        const focusBefore = document.activeElement;
        const dialog = document.createElement('dialog');
        dialog.className = 'ts-onboarding-dialog';
        dialog.setAttribute('aria-labelledby', 'ts-onboarding-title');
        dialog.innerHTML = `
            <header><b>TavernSprint</b><span data-step hidden></span></header>
            <h2 id="ts-onboarding-title" tabindex="-1"></h2>
            <div class="ts-onboarding-content">
                <section data-view="offer" hidden>
                    <p data-intro></p>
                    <p class="ts-onboarding-muted" data-addons hidden></p>
                    <p class="ts-onboarding-muted" data-skipped hidden></p>
                    <p class="ts-onboarding-muted" data-transfers hidden></p>
                    <p class="ts-onboarding-detected" data-companions hidden></p>
                </section>
                <section data-view="ownership" hidden>
                    <p data-ownership-intro></p>
                    ${OWNERS.map(({ id, items }) => `
                        <fieldset data-owner="${id}" hidden>
                            <legend></legend>
                            ${items.map(([key]) => `
                                <label class="ts-onboarding-option" data-takeover="${key}" hidden>
                                    <input type="checkbox" value="${key}">
                                    <span><b></b><small data-detail></small><small data-unavailable hidden></small></span>
                                </label>`).join('')}
                        </fieldset>`).join('')}
                    <p class="ts-onboarding-muted" data-compression></p>
                </section>
                <section data-view="saved" hidden>
                    <p data-refresh-note></p>
                    <p class="ts-onboarding-muted" data-confirmed hidden></p>
                    <p class="ts-onboarding-muted" data-saved-addons hidden></p>
                </section>
                <p class="ts-onboarding-muted" data-empty hidden></p>
                <p class="ts-onboarding-muted" role="status"></p>
                <p class="ts-onboarding-error" role="alert"></p>
            </div>
            <footer>
                <button type="button" class="menu_button" data-action="secondary"></button>
                <button type="button" class="menu_button" data-action="primary"></button>
            </footer>`;
        const find = selector => dialog.querySelector(selector);
        const heading = find('h2');
        const content = find('.ts-onboarding-content');
        const primary = find('[data-action="primary"]');
        const secondary = find('[data-action="secondary"]');
        const groups = OWNERS.map(({ id, label, items }) => ({
            fieldset: find(`[data-owner="${id}"]`), label,
            items: items.map(([key, name, detail]) => {
                const row = find(`[data-takeover="${key}"]`);
                const check = row.querySelector('input');
                check.checked = initialPlan.takeovers.some(item => item.id === key && item.available);
                return { key, name, detail, row, check };
            }),
        }));
        const items = groups.flatMap(group => group.items);
        const views = [...dialog.querySelectorAll('[data-view]')];
        let plan = initialPlan, view = 'offer', busy = false, error = '', confirmed = [];

        const selected = () => items.filter(({ key, check }) => check.checked
            && plan.takeovers.some(item => item.id === key && item.available)).map(({ key }) => key);

        function setText(selector, value, optional = false) {
            const node = find(selector);
            node.textContent = value;
            if (optional) node.hidden = !value;
        }

        function render() {
            dialog.lang = i18n.locale;
            dialog.dir = i18n.direction;
            const formatter = new Intl.ListFormat(i18n.locale, { type: 'conjunction' });
            const list = values => formatter.format(values.map(value => t(value)));
            const owners = [];
            for (const { fieldset, label, items: ownerItems } of groups) {
                fieldset.querySelector('legend').textContent = t(label);
                for (const { key, name, detail, row, check } of ownerItems) {
                    const item = plan.takeovers.find(item => item.id === key);
                    row.hidden = !item;
                    check.disabled = busy || !item?.available;
                    row.querySelector('b').textContent = t(name);
                    row.querySelector('[data-detail]').textContent = t(detail);
                    const unavailable = row.querySelector('[data-unavailable]');
                    unavailable.textContent = t('当前不可用');
                    unavailable.hidden = !item || item.available;
                }
                fieldset.hidden = ownerItems.every(({ row }) => row.hidden);
                if (!fieldset.hidden) owners.push(label);
            }
            for (const panel of views) panel.hidden = panel.dataset.view !== view;
            const offer = view === 'offer';
            const saved = view === 'saved';
            const chosen = selected();
            const hasTakeovers = owners.length > 0;
            const hasOptimizations = plan.features.length > 0 || Object.values(plan.transfers || {}).some(Boolean);
            const canApply = hasOptimizations || chosen.length > 0;
            const empty = !hasOptimizations && !plan.takeovers.some(item => item.available);
            const included = list(DEPENDENT_FEATURES.filter(name => plan.features.includes(name)).map(name => FEATURES[name].label));
            const skipped = list(plan.skippedExtensions.map(name => FEATURES[name].label));
            setText('[data-step]', hasTakeovers && !saved ? (offer ? '1 / 2' : '2 / 2') : '', true);
            heading.textContent = t(saved ? '优化设置已保存' : offer ? '一键开启性能优化？' : '哪些功能交给 TavernSprint？');
            setText('[data-intro]', t('开启当前环境支持的常规优化。实验性功能保持原设置。'));
            setText('[data-addons]', included ? t('本次包含：{0}。', included) : '', true);
            setText('[data-skipped]', skipped ? t('当前不可用，本次跳过：{0}。', skipped) : '', true);
            setText('[data-transfers]', [
                ...(plan.transfers?.upload ? [t('上传：优先 Gzip 6。')] : []),
                ...(plan.transfers?.download ? [t('下载：Brotli 4，不支持时用 Gzip 6。')] :
                    plan.transportState?.compression ? [t('下载沿用管理员的全站设置。')] : []),
            ].join(' '), true);
            setText('[data-companions]', hasTakeovers ? t('已检测到{0}。下一步可选择由谁处理重叠功能。', list(owners)) : '', true);
            setText('[data-ownership-intro]', t('已勾选可接管的功能。取消不想接管的项目，确认后才会切换。'));
            setText('[data-compression]', owners.includes('柏宝箱')
                ? t('不接管聊天上传时，聊天继续沿用柏宝箱设置。') : '');
            setText('[data-refresh-note]', t('刷新页面后生效。请先保存正在编辑的内容。'));
            setText('[data-confirmed]', confirmed.length ? t('已选择接管：{0}。', list(items.filter(({ key }) => confirmed.includes(key)).map(({ name }) => name))) : '', true);
            setText('[data-saved-addons]', included ? t('本次包含：{0}。', included) : '', true);
            setText('[data-empty]', !saved && empty ? t('当前没有可开启的优化。') : '', true);
            setText('[role="status"]', busy ? t('正在保存优化设置…') : '');
            setText('[role="alert"]', error ? t(error) : '');
            primary.textContent = t(saved ? '刷新页面'
                : offer ? (hasTakeovers ? '选择接管项' : '开启优化')
                    : chosen.length || !hasOptimizations ? '开启优化并接管所选项' : '仅开启其他优化');
            primary.disabled = !saved && !(offer && hasTakeovers) && !canApply;
            primary.setAttribute('aria-disabled', String(busy || primary.disabled));
            secondary.textContent = t(saved ? '稍后刷新' : offer ? '保持当前设置' : '返回');
            secondary.disabled = busy;
        }

        function show(nextView) {
            view = nextView;
            render();
            content.scrollTop = 0;
            heading.focus();
        }

        function dismiss() {
            if (busy) return;
            close();
            onClose?.();
        }

        primary.addEventListener('click', async () => {
            if (busy || primary.disabled) return;
            if (view === 'saved') {
                close();
                onReload();
                return;
            }
            if (view === 'offer' && plan.takeovers.length) {
                show('ownership');
                return;
            }
            const submittedPlan = plan;
            const chosen = selected();
            busy = true;
            error = '';
            render();
            try {
                await onApply(chosen);
                if (active?.dialog !== dialog || plan !== submittedPlan) return;
                confirmed = chosen;
                view = 'saved';
            } catch (failure) {
                error ||= SAVE_ERRORS.has(failure?.message) ? failure.message : SAVE_ERROR;
            } finally {
                busy = false;
                if (active?.dialog === dialog) {
                    if (view === 'saved') show('saved');
                    else render();
                }
            }
        });
        secondary.addEventListener('click', () => {
            if (view === 'ownership') show('offer');
            else dismiss();
        });
        dialog.addEventListener('cancel', event => {
            event.preventDefault();
            dismiss();
        });
        dialog.addEventListener('change', render);
        const unsubscribe = i18n.subscribe(render);
        active = {
            dialog,
            close() {
                active = undefined;
                unsubscribe();
                dialog.close();
                dialog.remove();
                focusBefore?.focus();
            },
            update(nextPlan) {
                plan = nextPlan;
                for (const { check } of items) check.checked = false;
                confirmed = [];
                error = PLAN_CHANGED;
                show('offer');
            },
        };
        render();
        document.body.append(dialog);
        dialog.showModal();
        heading.focus();
    }

    return { open, close, update };
}
