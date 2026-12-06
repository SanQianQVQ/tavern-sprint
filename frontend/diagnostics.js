import { createDebugExport } from './debug-panel.js';
import { getI18n } from './i18n.js';
import { formatCacheBytes } from './cache-panel.js';
import { iconMarkup } from './workbench.js';
import { mvuStatus, statusTone } from './config.js';

/** Read existing counters only; opening diagnostics must not start a disabled feature. */
export function createDiagnostics({ container, read, retryMvu, globals = globalThis, i18n = getI18n(globals), environment, log, getContext, signal }) {
    const document = container.ownerDocument;
    const t = i18n.t;
    container.innerHTML = `<div class="ts-diagnostic-head"><h3 id="ts-diagnostic-overview-title">概览</h3><button type="button" class="menu_button ts-icon-action ts-diagnostic-refresh">${iconMarkup('refresh')}</button></div><div class="ts-diagnostic-overview" role="region" aria-labelledby="ts-diagnostic-overview-title"></div><h3 class="ts-diagnostic-title" id="ts-diagnostic-features-title">功能接管</h3><div class="ts-diagnostic-features" role="region" aria-labelledby="ts-diagnostic-features-title"></div><div class="ts-diagnostic-head ts-diagnostic-json-head"><h3 id="ts-diagnostic-json-title">原始 JSON</h3><div class="ts-diagnostic-copy-actions"><span class="ts-diagnostic-copy-feedback" role="status"></span><button type="button" class="menu_button ts-icon-action ts-diagnostic-copy"></button></div></div><pre class="ts-diagnostic-json ts-metrics" role="region" aria-labelledby="ts-diagnostic-json-title"></pre>`;
    i18n.translateTree(container);
    const overview = container.querySelector('.ts-diagnostic-overview');
    const features = container.querySelector('.ts-diagnostic-features');
    const json = container.querySelector('.ts-diagnostic-json');
    const refreshButton = container.querySelector('.ts-diagnostic-refresh');
    const copyButton = container.querySelector('.ts-diagnostic-copy');
    const copyFeedback = container.querySelector('.ts-diagnostic-copy-feedback');
    i18n.bindAttribute(refreshButton,'aria-label',()=>t('刷新详情'));
    i18n.bindAttribute(refreshButton,'title',()=>t('刷新详情'));
    let copyState = 'idle', copyTimer, refreshTimer, refreshToast, disposed = false, retryErrorUrl;
    const timers = document.defaultView;
    let lastSnapshot;
    const debugExport = createDebugExport({container,read:()=>{refresh();return lastSnapshot;},environment,log,getContext,signal,globals,i18n});
    function showCopyState(state) {
        copyState = state;
        copyButton.dataset.copied = String(state === 'success');
        copyButton.innerHTML = iconMarkup(state === 'success' ? 'check' : 'copy');
        copyFeedback.dataset.tone = state === 'error' ? 'error' : 'success';
        i18n.bindText(copyFeedback,()=>copyState === 'error' ? t('复制失败，请手动选择文本复制') : copyState === 'success' ? t('已复制') : '');
    }
    i18n.bindAttribute(copyButton,'aria-label',()=>copyState === 'success' ? t('已复制') : t('复制 JSON'));
    i18n.bindAttribute(copyButton,'title',()=>copyState === 'success' ? t('已复制') : t('复制 JSON'));
    showCopyState('idle');
    async function copyJson() {
        timers.clearTimeout(copyTimer);
        copyButton.disabled = true;
        try {
            await globals.navigator.clipboard.writeText(json.textContent);
            if (!disposed) showCopyState('success');
        } catch {
            if (!disposed) showCopyState('error');
        } finally {
            if (!disposed) { copyButton.disabled = false; i18n.refresh(); }
        }
        if (!disposed && copyState === 'success') copyTimer = timers.setTimeout(()=>{ showCopyState('idle'); i18n.refresh(); },2500);
    }
    copyButton.addEventListener('click',copyJson);
    function section(title, rows, target=overview) {
        rows = rows.filter(([, value]) => value !== undefined);
        if (!rows.length) return;
        const block = document.createElement('section'); block.className = 'ts-diagnostic-section';
        if (title) {
            const heading = document.createElement('h4'); i18n.bindText(heading, () => t(title)); block.append(heading);
        }
        const list = document.createElement('dl');
        for (const [label, value, state] of rows) {
            if (value === undefined) continue;
            const term = document.createElement('dt'); i18n.bindText(term, () => t(label));
            const detail = document.createElement('dd'); i18n.bindText(detail, () => typeof value === 'function' ? value() : typeof value === 'boolean' ? t(value ? '是' : '否') : String(t(value)));
            if (state) detail.dataset.tone = state;
            list.append(term, detail);
        }
        block.append(list); target.append(block);
        return block;
    }
    function renderMvuResources(resources) {
        if (!resources.length) return;
        const block = document.createElement('section'); block.className = 'ts-diagnostic-section ts-mvu-resources';
        const heading = document.createElement('h4'); i18n.bindText(heading,()=>t('MVU 资源明细')); block.append(heading);
        const list = document.createElement('dl'); list.className = 'ts-mvu-warmup-list'; block.append(list); overview.append(block);
        const labels = {queued:'已安排',active:'进行中',completed:'已完成',failed:'失败',skipped:'已跳过',cancelled:'已取消'};
        const tones = {queued:'processing',active:'processing',completed:'running',failed:'error',skipped:'warning',cancelled:'off'};
        const blocked = {disposed:'本页未启用','budget-unknown':'下载结果尚未确认，请刷新页面后重试','page-byte-budget':'本页下载预算已用完，请刷新页面后重试','not-failed':'此资源当前无需重试'};
        for (const [index,resource] of resources.entries()) {
            const name = document.createElement('dt'); name.dir = 'ltr'; name.textContent = resource.url;
            const detail = document.createElement('dd'); detail.className = 'ts-mvu-resource'; detail.dataset.url = resource.url; detail.dataset.tone = tones[resource.status]; detail.tabIndex = -1;
            const summary = document.createElement('span');
            i18n.bindText(summary,()=>`${t(labels[resource.status] || resource.status)} · ${resource.bytes} B · ${resource.storage || '—'}${resource.error ? ` · ${resource.error}` : ''}`); detail.append(summary);
            const facts = document.createElement('div'); facts.className = 'ts-mvu-retry-details';
            if (resource.attempts !== undefined) {
                const attempts = document.createElement('span'); i18n.bindText(attempts,()=>t('尝试次数：{0}',resource.attempts)); facts.append(attempts);
            }
            if (resource.autoRetries !== undefined) {
                const retries = document.createElement('span'); i18n.bindText(retries,()=>t('自动重试次数：{0}/3',resource.autoRetries)); facts.append(retries);
            }
            if (resource.nextRetryAt) {
                const schedule = document.createElement('span'); schedule.className = 'ts-mvu-retry-time';
                i18n.bindText(schedule,()=>t('自动重试时间：{0}',new Date(resource.nextRetryAt).toLocaleString(i18n.locale))); facts.append(schedule);
            }
            detail.append(facts);
            if (resource.status === 'failed') {
                const button = document.createElement('button'); button.type = 'button'; button.className = 'menu_button ts-mvu-retry';
                button.disabled = !resource.canRetry || typeof retryMvu !== 'function';
                i18n.bindText(button,()=>t('重试')); i18n.bindAttribute(button,'aria-label',()=>t('重试资源：{0}',resource.url));
                if (button.disabled || retryErrorUrl === resource.url) {
                    const note = document.createElement('span'); note.className = 'ts-mvu-retry-note'; note.id = `ts-mvu-retry-note-${index}`;
                    const message = retryErrorUrl === resource.url ? '未能安排重试，请刷新详情后再试' : blocked[resource.retryBlockedReason] || '本页无法手动重试';
                    i18n.bindText(note,()=>t(message)); detail.append(note); button.setAttribute('aria-describedby',note.id);
                }
                button.addEventListener('click',()=>{
                    if (disposed || button.disabled) return;
                    button.disabled = true;
                    retryErrorUrl = retryMvu(resource.url) ? undefined : resource.url;
                    refresh();
                });
                detail.append(button);
            }
            list.append(name,detail);
        }
    }
    function render() {
        const focusedMvu = document.activeElement?.closest('.ts-mvu-resource')?.dataset.url;
        const value = read(); const runtime = value.runtime || {};
        const snapshots = {};
        for (const [name, key] of [['角色索引','__tavernSprintCharacterBackground'],['快速回复','__tavernSprintQuickReplies'],['私人正文缓存','__tavernSprintPrivateData'],['聊天历史分批加载','__tavernSprintChatRenderScheduler']]) {
            try { snapshots[name] = globals[key]?.snapshot?.(); }
            catch (error) { snapshots[name] = { error: error.message }; }
        }
        if (globals.__tavernSprintHelperHtmlState) snapshots['酒馆助手 HTML 预处理优化'] = { ...globals.__tavernSprintHelperHtmlState };
        if (globals.__tavernSprintHelperEventsState) snapshots['酒馆助手事件回收'] = { ...globals.__tavernSprintHelperEventsState };
        const startup = globals.__tavernSprintStartupParallel;
        i18n.releaseTree(overview);
        overview.replaceChildren();
        i18n.releaseTree(features);
        features.replaceChildren();
        section('当前页面', [['运行状态',runtime.active ? '运行中' : '已关闭',runtime.active ? 'running' : 'off'],['设置保存队列',runtime.pendingSaves],['读取请求进行中',runtime.inflightReads],['可复用预读取',runtime.prefetchedReads],['账号切换',runtime.identityChanging ? '处理中' : '无',runtime.identityChanging ? 'processing' : 'off']]);
        section(null, (value.features || []).filter(item=>item.id!=='thumbnailCache' || runtime.providers?.thumbnailCache==='tavern').map(item => [item.label,item.renderStatus || item.status.label,item.tone]),features);
        if(runtime.providers?.thumbnailCache==='tavern') {
            const stats=globals.__tavernSprintAssetCache?.snapshot?.().thumbnails;
            const block=section('缩略图本地缓存',stats ? [['插件缓存命中',stats.hits],['节省下载（估算）',()=>t(formatCacheBytes(stats.savedBytes))],['联网读取',stats.networkRequests],['保存后更新',stats.refreshes],['更新未完成',stats.refreshFailures],['原生读取',stats.bypasses]] : [['运行状态','尚未统计']]);
            if(stats)snapshots['缩略图本地缓存']=stats;
            const note=document.createElement('p');note.className='ts-note';i18n.bindText(note,()=>t('命中表示该次缩略图未回源。节省下载按复用图片正文估算，不含响应头；缓存服务重启后统计清零。'));block.append(note);
        }
        const metrics = runtime.metrics || {};
        section('本页累计计数', [['合并读取',metrics.readsCoalesced],['设置保存入队（非成功数）',metrics.savesQueued],['复用后台读取',metrics.backgroundReadsReused],['已设置懒加载提示的头像模板',metrics.avatarTemplates],['已回收预设排序实例',metrics.baibaiSortablesDestroyed]]);
        for (const [name, phase] of [['核心预加载',value.preload?.core],['扩展预加载',value.preload?.extensions],['启动并发预取',startup]]) {
            if (phase) section(name,[['已请求',phase.requested ?? phase.started],['已完成',phase.completed],['失败',phase.failed],['进行中',phase.active]]);
        }
        if (runtime.mvu) {
            const observation = runtime.mvu.observation;
            if (observation) {
                const sourceLabels = {
                    'http-cache':['HTTP 缓存命中','running','M5 12l4 4L19 6'],
                    'cache-storage':['插件缓存命中','running','M5 12l4 4L19 6'],
                    network:['已发生网络传输','processing','M12 4v16m-6-6 6 6 6-6'],
                    revalidated:['联网校验后复用','processing','M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5'],
                    unknown:['来源无法确认','off','M9 8a3 3 0 1 1 5 2c-2 1-2 2-2 4m0 4h.01'],
                    failed:['失败','error','M6 6l12 12M18 6 6 18'],
                };
                let loads;
                if (observation.loads.length) {
                    loads = document.createElement('section'); loads.className = 'ts-diagnostic-section'; overview.append(loads);
                    const heading = document.createElement('h4'); i18n.bindText(heading,()=>t('切卡后的 MVU 加载')); loads.append(heading);
                    const list = document.createElement('ul'); list.className = 'ts-mvu-load-list'; loads.append(list);
                    for (const load of observation.loads) {
                        const row = document.createElement('li'); row.className = 'ts-mvu-load-row';
                        const head = document.createElement('div'); head.className = 'ts-mvu-load-head';
                        const name = document.createElement('bdi'); name.className = 'ts-mvu-load-name';
                        const url = new URL(load.url);
                        name.textContent = url.pathname.split('/').filter(Boolean).pop() || url.hostname;
                        const [label,tone,path] = sourceLabels[load.source] || sourceLabels.unknown;
                        const source = document.createElement('span'); source.className = 'ts-mvu-load-source'; source.dataset.sourceTone = tone;
                        source.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
                        const sourceText = document.createElement('span'); i18n.bindText(sourceText,()=>t(label)); source.append(sourceText);
                        head.append(name,source);
                        const address = document.createElement('div'); address.className = 'ts-mvu-load-address'; address.dir = 'ltr'; address.textContent = load.url;
                        const facts = document.createElement('div'); facts.className = 'ts-mvu-load-facts';
                        const transfer = document.createElement('span'), duration = document.createElement('span'), prewarmed = document.createElement('span');
                        i18n.bindText(transfer,()=>load.transferBytes === null ? t('实际传输：未知') : t('实际传输：{0} B',load.transferBytes));
                        i18n.bindText(duration,()=>t('耗时：{0} ms',Math.round(load.duration)));
                        prewarmed.className = 'ts-mvu-load-prewarmed';
                        i18n.bindText(prewarmed,()=>t(load.prewarmed ? '加载前预热已完成' : '加载前预热未完成'));
                        facts.append(transfer,duration,prewarmed); row.append(head,address,facts); list.append(row);
                    }
                } else loads = section('切卡后的 MVU 加载', [['运行状态', observation.supported ? '尚未观察到实际加载' : '浏览器不支持加载观测']]);
                loads.classList.add('ts-mvu-resources','ts-mvu-loads');
                const notes = document.createElement('div'); notes.className = 'ts-mvu-load-notes';
                for (const text of ['仅观察可访问页面中的脚本；未记录不代表缓存命中。','加载前完成预热，不代表此次缓存命中由预热带来。']) {
                    const note = document.createElement('p'); note.className = 'ts-note'; i18n.bindText(note,()=>t(text)); notes.append(note);
                }
                loads.append(notes);
            }
            section('MVU 静态脚本预热', [['运行状态',()=>mvuStatus(runtime.mvu,t).label,statusTone(mvuStatus(runtime.mvu,t).state)],['存储',runtime.mvu.cacheMode === 'plugin' ? 'CacheStorage' : 'HTTP'],['脚本中发现的地址',runtime.mvu.discovered],['已安排',runtime.mvu.scheduled],['已完成',runtime.mvu.completed],['失败',runtime.mvu.failed],['已跳过',runtime.mvu.skipped],['进行中',runtime.mvu.active],['已读取字节',runtime.mvu.bytes]]);
            const note = document.createElement('p'); note.className = 'ts-note';
            i18n.bindText(note, () => t(runtime.mvu.cacheMode === 'plugin' ? '插件模式只有保存成功才计为完成；实际复用以切卡后的加载记录为准。' : '预热仅准备 HTTP 缓存；完成数和读取字节不代表节省的请求或流量。')); overview.append(note);
            renderMvuResources(runtime.mvu.resources || []);
        }
        const phaseLabels = { preparing:'正在准备', interactive:'可交互', indexing:'正在建立索引', complete:'已完成', error:'失败' };
        const fields = { '角色索引':[['阶段','phase'],['已完成','complete']], '快速回复':[['集合','sets'],['已读取集合','loadedSets'],['正文大小（字节）','bodyBytes'],['固定集合','pinnedSets'],['待保存集合','dirtySets']], '私人正文缓存':[['本页持久缓存命中','persistentHits'],['下载正文','downloadedBodies'],['版本检查','versionChecks'],['失效记录','invalidations']] };
        for (const [name, snapshot] of Object.entries(snapshots)) {
            if(name==='缩略图本地缓存')continue;
            if (!snapshot) continue;
            if (snapshot.error) { section(name, [['读取失败',snapshot.error,'error']]); continue; }
            if (name === '酒馆助手 HTML 预处理优化') {
                const enabled = globals.__tavernSprintHelperHtml === true;
                section(name, [['运行状态',!enabled ? '本页未启用' : snapshot.active ? '运行中' : '已就绪',!enabled ? 'off' : snapshot.active ? 'running' : 'processing'],['HTML 预处理次数',snapshot.processed],['无需转换的快速返回次数',snapshot.fastReturns]]);
                continue;
            }
            if (name === '酒馆助手事件回收') {
                section(name, [['运行状态',snapshot.active ? '运行中' : '已就绪',snapshot.active ? 'running' : 'off'],['事件注册次数',snapshot.registered],['事件解除次数',snapshot.released],['当前监听数',snapshot.activeListeners]]);
                continue;
            }
            if (name === '聊天历史分批加载') {
                const enabled = globals.__tavernSprintChatRenderBatch === true && !snapshot.disposed;
                section(name, [['运行状态',!enabled ? '本页未启用' : snapshot.loading ? '正在准备' : '已就绪',!enabled ? 'off' : snapshot.loading ? 'processing' : 'running'],['已完成',enabled ? ()=>t`已准备 ${snapshot.completed ?? 0}/${snapshot.total ?? 0} 条消息` : undefined]]);
                continue;
            }
            const rows = fields[name].map(([label,key])=>[label,key==='phase' ? (phaseLabels[snapshot[key]] || snapshot[key]) : snapshot[key]]);
            if (snapshot.progress) rows.push(['索引进度',()=>`${snapshot.progress.done ?? 0} / ${snapshot.progress.total ?? t('未知')}`]);
            if (snapshot.storageError) rows.push(['存储错误',snapshot.storageError,'error']);
            section(name,rows);
        }
        lastSnapshot = { ...value, snapshots, startup };
        json.textContent = JSON.stringify(lastSnapshot, null, 2);
        if (focusedMvu) {
            const row = [...overview.querySelectorAll('.ts-mvu-resource')].find(node=>node.dataset.url === focusedMvu);
            (row?.querySelector('button:not(:disabled)') || row)?.focus({preventScroll:true});
        }
    }
    let statsRead;
    function refresh() {
        render();
        if(lastSnapshot.runtime?.providers?.thumbnailCache==='tavern' && !statsRead && globals.__tavernSprintAssetCache?.snapshot?.().active) {
            statsRead=Promise.resolve(globals.__tavernSprintAssetCache.refreshStats?.()).then(()=>{if(!disposed)render();}).catch(()=>{}).finally(()=>{statsRead=undefined;});
        }
    }
    function clearRefreshFeedback() {
        timers.clearTimeout(refreshTimer);
        refreshButton.classList.remove('ts-refresh-feedback');
    }
    function manualRefresh() {
        clearRefreshFeedback();
        refreshToast?.remove();
        refreshButton.classList.add('ts-refresh-feedback');
        const options = { timeOut: 2500, extendedTimeOut: 500, escapeHtml: true, preventDuplicates: false };
        try {
            refresh();
        } catch {
            clearRefreshFeedback();
            refreshToast = globals.toastr?.error(t('运行详情刷新失败，请重试'), undefined, options);
            return;
        }
        refreshToast = globals.toastr?.success(t('运行详情已更新'), undefined, options);
        refreshTimer = timers.setTimeout(clearRefreshFeedback, 500);
    }
    refreshButton.addEventListener('click',manualRefresh);
    const changed = () => { if (container.isConnected && !container.closest('[hidden]')) render(); };
    const events = ['tavern-sprint:mvu-status','tavern-sprint:chat-render-status','tavern-sprint:thumbnail-cache-status'];
    for (const event of events) globals.addEventListener?.(event, changed);
    return { refresh, dispose() { disposed = true; debugExport.dispose(); timers.clearTimeout(copyTimer); clearRefreshFeedback(); refreshToast?.remove(); copyButton.removeEventListener('click',copyJson); refreshButton.removeEventListener('click',manualRefresh); for (const event of events) globals.removeEventListener?.(event, changed); i18n.releaseTree(container); } };
}
