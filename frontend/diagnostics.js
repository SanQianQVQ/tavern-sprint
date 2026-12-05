import { getI18n } from './i18n.js';
import { createSectionNavigation } from './workbench.js';
import { mvuStatus } from './config.js';

/** Read existing counters only; opening diagnostics must not start a disabled feature. */
export function createDiagnostics({ container, read, globals = globalThis, i18n = getI18n(globals) }) {
    const document = container.ownerDocument;
    const t = i18n.t;
    container.innerHTML = `<div class="ts-diagnostic-actions"><button type="button" class="menu_button ts-diagnostic-refresh">刷新详情</button></div><div class="ts-diagnostic-overview"></div><div class="ts-diagnostic-features" hidden></div><pre class="ts-diagnostic-json ts-metrics" hidden></pre>`;
    i18n.translateTree(container);
    const overview = container.querySelector('.ts-diagnostic-overview');
    const features = container.querySelector('.ts-diagnostic-features');
    const json = container.querySelector('.ts-diagnostic-json');
    const navigation = createSectionNavigation({container,i18n,panes:[
        {id:'ts-diagnostic-overview',label:'概览',element:overview},
        {id:'ts-diagnostic-features',label:'功能接管',element:features},
        {id:'ts-diagnostic-json',label:'原始 JSON',element:json},
    ]});
    navigation.buttons.forEach((button,index)=>{button.dataset.diagnosticView=['overview','features','json'][index];});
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
    function refresh() {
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
        section(null, (value.features || []).map(item => [item.label,item.renderStatus || item.status.label,item.tone]),features);
        const metrics = runtime.metrics || {};
        section('本页累计计数', [['合并读取',metrics.readsCoalesced],['设置保存入队（非成功数）',metrics.savesQueued],['复用后台读取',metrics.backgroundReadsReused],['已设置懒加载提示的头像模板',metrics.avatarTemplates],['已回收预设排序实例',metrics.baibaiSortablesDestroyed]]);
        for (const [name, phase] of [['核心预加载',value.preload?.core],['扩展预加载',value.preload?.extensions],['启动并发预取',startup]]) {
            if (phase) section(name,[['已请求',phase.requested ?? phase.started],['已完成',phase.completed],['失败',phase.failed],['进行中',phase.active]]);
        }
        if (runtime.mvu) {
            const observation = runtime.mvu.observation;
            if (observation) {
                const sourceLabels = { 'http-cache':'HTTP 缓存命中', 'cache-storage':'插件缓存命中', network:'已发生网络传输', revalidated:'联网校验后复用', unknown:'来源无法确认', failed:'失败' };
                const rows = observation.loads.length ? observation.loads.map(load => [load.url, () => [
                    t(sourceLabels[load.source] || '来源无法确认'),
                    t(load.prewarmed ? '此前同址预热已完成' : '此前同址预热未完成'),
                    load.transferBytes === null ? '' : t('实际传输：{0} B', load.transferBytes),
                    t('耗时：{0} ms', Math.round(load.duration)),
                ].filter(Boolean).join(' · ')]) : [['运行状态', observation.supported ? '尚未观察到实际加载' : '浏览器不支持加载观测']];
                const loads = section('切卡后的 MVU 加载', rows); loads.classList.add('ts-mvu-resources','ts-mvu-loads');
                for (const term of loads.querySelectorAll('dt')) term.dir = 'ltr';
                const coverage = document.createElement('p'); coverage.className = 'ts-note';
                i18n.bindText(coverage, () => t('仅记录可访问页面中的脚本加载；无记录不代表命中。同址预热先完成，不证明缓存一定由本次预热产生。'));
                loads.append(coverage);
            }
            section('MVU 静态脚本预热', [['运行状态',()=>mvuStatus(runtime.mvu,t).label],['脚本中发现的地址',runtime.mvu.discovered],['已安排',runtime.mvu.scheduled],['已完成',runtime.mvu.completed],['失败',runtime.mvu.failed],['已跳过',runtime.mvu.skipped],['进行中',runtime.mvu.active],['已读取字节',runtime.mvu.bytes]]);
            const note = document.createElement('p'); note.className = 'ts-note';
            i18n.bindText(note, () => t('预热仅准备 HTTP 缓存；完成数和读取字节不代表节省的请求或流量。')); overview.append(note);
            const labels = {queued:'已安排',active:'进行中',completed:'已完成',failed:'失败',skipped:'已跳过',cancelled:'已取消'};
            const resources = section('MVU 资源明细', (runtime.mvu.resources || []).map(resource => [resource.url,()=>`${t(labels[resource.status] || resource.status)} · ${resource.bytes} B${resource.error ? ` · ${resource.error}` : ''}`]));
            resources?.classList.add('ts-mvu-resources');
            for (const term of resources?.querySelectorAll('dt') || []) term.dir = 'ltr';
        }
        const phaseLabels = { preparing:'正在准备', interactive:'可交互', indexing:'正在建立索引', complete:'已完成', error:'失败' };
        const fields = { '角色索引':[['阶段','phase'],['已完成','complete']], '快速回复':[['集合','sets'],['已读取集合','loadedSets'],['正文大小（字节）','bodyBytes'],['固定集合','pinnedSets'],['待保存集合','dirtySets']], '私人正文缓存':[['本页持久缓存命中','persistentHits'],['下载正文','downloadedBodies'],['版本检查','versionChecks'],['失效记录','invalidations']] };
        for (const [name, snapshot] of Object.entries(snapshots)) {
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
        json.textContent = JSON.stringify({ ...value, snapshots, startup }, null, 2);
    }
    container.querySelector('.ts-diagnostic-refresh').addEventListener('click',refresh);
    const changed = () => { if (container.isConnected && !container.closest('[hidden]')) refresh(); };
    const events = ['tavern-sprint:mvu-status','tavern-sprint:chat-render-status'];
    for (const event of events) globals.addEventListener?.(event, changed);
    return { refresh, dispose() { for (const event of events) globals.removeEventListener?.(event, changed); navigation.dispose(); i18n.releaseTree(container); } };
}
