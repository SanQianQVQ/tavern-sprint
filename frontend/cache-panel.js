import { getI18n } from './i18n.js';

const CATEGORY_LABELS = { worlds:'世界书', presets:'预设', extensions:'扩展资源', static:'静态资源', external:'外部资源', thumbnails:'缩略图' };
const RESOURCE_SOURCES = { all:'全部来源', character:'角色卡引用', page:'普通页面资源', shared:'共用资源', unknown:'来源未知' };
const PROVIDERS = {none:'不标记',cloudflare:'Cloudflare',aliyun:'Aliyun',edgeone:'EdgeOne',custom:'自定义'};
const SOURCE_LABELS = {default:'默认策略',category:'分类策略',item:'单项覆盖'};
export function formatCacheBytes(bytes) {
    if (!Number.isFinite(bytes)) return '尚未统计';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / 1048576).toFixed(1)} MiB`;
}

export function createCachePanel({ container, manager, toastr, signal, i18n = getI18n(container.ownerDocument.defaultView) }) {
    const document = container.ownerDocument;
    const t = i18n.t;
    const bytes = value => t(formatCacheBytes(value));
    const sizeText = value => value.unknownSizeEntries > 0 ? t`已知 ${bytes(value.knownBytes)} + ${value.unknownSizeEntries} 项大小不可读` : bytes(value.bytes);
    let epoch = 0, visible = false, reading, unsubscribeLanguage;
    const reloadCategories = new Map(), categoryViews = new Map(), drafts = new Map(), browserStates = new Map();
    let activeCategory, defaultPolicyOpen=false, thumbnailStats;
    const thumbnailStatus=()=>{if(!visible)return;thumbnailStats=document.defaultView.__tavernSprintAssetCache?.snapshot?.().thumbnails || thumbnailStats;i18n.refresh();};
    document.defaultView.addEventListener('tavern-sprint:thumbnail-cache-status',thumbnailStatus);
    signal?.addEventListener('abort',()=>document.defaultView.removeEventListener('tavern-sprint:thumbnail-cache-status',thumbnailStatus),{once:true});
    container.innerHTML = `<div class="ts-cache-inventory-toolbar"><span class="ts-cache-inventory-summary" role="status"></span><button type="button" class="menu_button ts-cache-reload">刷新目录</button></div><p class="ts-note">显示可读取正文的大小；不透明响应的大小不可读，不计为零。浏览器存储开销另计。CDN 标记仅用于整理，不代表缓存命中或公开共享。</p><div class="ts-cache-default"></div><div class="ts-cache-category-tabs" role="group"></div><div class="ts-cache-categories"></div><p class="ts-cache-inventory-status ts-note" role="status" aria-live="polite"></p>`;
    i18n.translateTree(container);
    const status = container.querySelector('.ts-cache-inventory-status');
    const categories = container.querySelector('.ts-cache-categories');
    function applyCounts(result) {
        i18n.bindText(container.querySelector('.ts-cache-inventory-summary'), () => t`${result.entries ?? '—'} 项 · ${sizeText(result)}`);
        for (const category of result.categories) {
            const row = [...categories.children].find(node => node.dataset.categoryId === category.id);
            const size = row?.querySelector('.ts-cache-category-summary .ts-cache-size');
            if (size) i18n.bindText(size, () => t`${category.entries ?? '—'} 项 · ${sizeText(category)}`);
        }
        const warning = container.querySelector('.ts-cache-default-warning');
        if (warning) { warning.hidden=!result.defaultPolicyPartial; i18n.bindText(warning, () => t('两个存储的默认策略未同步；下方显示正文缓存默认值，保存时分别报告结果。')); }
    }
    async function refreshCounts(token) {
        try { const result=await manager.summary({signal:reading?.signal}); if(current(token))applyCounts(result); }
        catch(failure) { if(current(token)&&failure.name!=='AbortError'){invalidateIdentity(failure);report(status,()=>t`目录统计更新失败：${failure.render ? failure.render() : t(failure.message)}`,'error');} }
    }
    const report = (node,message,tone='off') => { i18n.bindText(node,typeof message==='function'?message:()=>t(message));node.dataset.tone=tone; };
    function element(tag,className,text) { const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined){const content=document.createTextNode('');node.append(content);i18n.bindText(content,typeof text==='function'?text:()=>t(text));}return node; }
    function button(text,className,action) { const node=element('button',`menu_button ${className}`,text);node.type='button';node.addEventListener('click',action);return node; }
    function clearInventory() {
        for(const area of [categories,container.querySelector('.ts-cache-default'),container.querySelector('.ts-cache-category-tabs')]){i18n.releaseTree(area);area.replaceChildren();}
        i18n.bindText(container.querySelector('.ts-cache-inventory-summary'),()=> '');
        reloadCategories.clear();categoryViews.clear();
    }
    function forgetInventory() {
        close();clearInventory();drafts.clear();browserStates.clear();activeCategory=undefined;defaultPolicyOpen=false;
    }
    function rememberBrowser() {
        for(const [id,view] of categoryViews)browserStates.set(id,view.snapshot());
    }
    function invalidateIdentity(failure) {
        if(!/^(用户身份已变化|无法确认当前用户身份)/.test(failure.message))return false;
        forgetInventory();return true;
    }
    function error(node,error) {
        if(error.name==='AbortError')return;
        if(invalidateIdentity(error))node=status;
        report(node,error.render || error.message,'error');
        toastr?.error(error.render?error.render():t(error.message),'TavernSprint',{escapeHtml:true});
    }
    function current(token) { return visible && token===epoch && !signal?.aborted; }
    async function operation({area,target,action,patch,onSuccess,resourceLabel}) {
        if(action==='remove' && !document.defaultView.confirm(t('删除缓存：{0}？源文件不会被删除。',resourceLabel)))return;
        const controls=[...area.querySelectorAll('button,input,select')].map(control=>[control,control.disabled]);
        for (const [control] of controls) control.disabled=true;
        let feedback=area.querySelector(':scope > .ts-cache-operation-status'),reloaded=false;
        report(feedback,'处理中…','processing');
        const token=epoch;
        function feedbackTarget() {
            if(area.isConnected && !area.closest('.ts-cache-category')?.hidden)return feedback;
            const row=[...categories.querySelectorAll('.ts-cache-item')].find(item=>item.dataset.itemId===target.id && !item.closest('.ts-cache-category').hidden);
            return row?.querySelector(action==='setPolicy'?'.ts-cache-policy > .ts-cache-operation-status':':scope > .ts-cache-operation-status') || status;
        }
        try {
            const onProgress=action==='refresh' ? ({completed,total})=>{
                if(current(token))report(feedbackTarget(),()=>t`正在更新 ${completed}/${total} 项…`,'processing');
            } : undefined;
            const result=await manager[action]({target,...(patch?{patch}:{}),signal:reading?.signal,onProgress});
            if (!current(token)) return;
            const parts=[];
            if (result.removedEntries) parts.push(()=>t`已删除 ${result.removedEntries} 项 · ${sizeText({bytes:result.removedBytes,knownBytes:result.removedBytes,unknownSizeEntries:result.removedUnknownSizeEntries})}`);
            if (result.updatedEntries) parts.push(()=>t`已更新 ${result.updatedEntries} 项`);
            if (result.deferredEntries) parts.push(()=>t`${result.deferredEntries} 项由当前页面使用，刷新后删除`);
            if (result.requiresReload) parts.push(()=>t('刷新后使用新的资源'));
            await refreshCounts(token);
            if(!current(token))return;
            if(action==='setPolicy' && (result.policy || result.effectivePolicy) && !result.failures?.length)drafts.delete(JSON.stringify(target));
            if (result.removedEntries || result.updatedEntries || result.deferredEntries || result.policy || result.effectivePolicy) {
                const categoryId=target.level==='category' ? target.id : area.closest('.ts-cache-category')?.dataset.categoryId;
                reloaded=true;
                await Promise.all([...reloadCategories].filter(([id])=>target.level==='default' || id===categoryId).map(([,reload])=>reload()));
                if (!area.isConnected) {
                    feedback=feedbackTarget();
                }
            }
            if(!current(token))return;
            if (result.failures?.length && (result.removedEntries || result.updatedEntries)) await onSuccess?.(result);
            if (result.failures?.length) { const failure=new Error();failure.render=()=>[...parts.map(part=>part()),...result.failures.map(item=>t(item.message))].join(t('；'));throw failure; }
            const confirmed=action==='setPolicy' ? Boolean(result.policy || result.effectivePolicy) : action==='remove' ? result.removedEntries>0 && !result.deferredEntries : result.updatedEntries>0;
            if (action==='setPolicy' && confirmed) parts.unshift(()=>t('策略已保存'));
            const message=()=>parts.map(part=>part()).join(t('；')) || t('没有需要处理的缓存');
            report(feedbackTarget(),message,result.deferredEntries || result.requiresReload ? 'warning' : confirmed ? 'running' : 'off');
            if (confirmed) toastr?.success(message(),'TavernSprint',{escapeHtml:true});
            if (confirmed) await onSuccess?.(result);
        } catch (failure) { if(current(token))error(feedbackTarget(),failure); }
        finally { for(const [control,disabled] of controls)if(!reloaded || !control.closest('.ts-cache-pagination'))control.disabled=disabled; }
    }
    function policyForm(target,value,onSaved) {
        const form=element('section','ts-cache-policy');
        form.append(element('h4','',target.level==='default'?'默认缓存策略':target.level==='category'?'分类策略':'缓存策略与 CDN 标记'));
        const draftKey=JSON.stringify(target);
        const fields=element('div','ts-cache-policy-fields');form.append(fields);
        const effective=value.effectivePolicy || {}, own=value.policy || {};
        const isDefault=target.level==='default';
        const external=isDefault || target.level==='category' && target.id==='external' || value.categoryId==='external';
        function selectField(label,name,options) {
            const wrap=element('label','',label);const select=element('select','text_pole');select.name=name;
            for(const [key,text] of options) { const option=element('option','',text);option.value=key;select.append(option); }
            const source=effective.source?.[name];
            select.value=own[name] ?? (source===target.level || isDefault ? effective[name] : '') ?? '';
            wrap.append(select);fields.append(wrap);return select;
        }
        const inheritance=isDefault?[]:[['','继承上级']];
        const behavior=selectField('读取行为','behavior',[...inheritance,['cache','使用缓存'],['network-only','仅网络读取']]);
        const ttlLabel=element('label','','有效期（秒）');const ttl=element('input','text_pole');ttl.type='number';ttl.min='60';ttl.max='2592000';ttl.step='1';ttl.name='ttlSeconds';ttl.placeholder=isDefault?'86400':'留空继承';i18n.translateTree(ttl);
        const ownTtl=own.ttlMs ?? (effective.source?.ttlMs===target.level || isDefault ? effective.ttlMs : undefined);
        ttl.value=ownTtl===undefined?'':String(ownTtl/1000);ttl.required=isDefault;ttlLabel.append(ttl);fields.append(ttlLabel);
        let externalStrategy, externalRefresh;
        if (external) {
            externalStrategy=selectField('外链兼容请求刷新','externalStrategy',[...inheritance,['stale-while-revalidate','先用缓存，后台检查'],['network-first','网络优先，失败回退缓存']]);
            externalStrategy.parentElement.append(element('small','ts-note','不透明响应无法核验状态或远端登录变化，缓存优先可能复用旧版或失效内容；异常时请立即失效并改用网络优先。'));
            const refreshLabel=element('label','','自动检查间隔（秒）');externalRefresh=element('input','text_pole');externalRefresh.type='number';externalRefresh.min='60';externalRefresh.max='2592000';externalRefresh.step='1';externalRefresh.name='externalRefreshSeconds';externalRefresh.placeholder=isDefault?'600':'留空继承';i18n.translateTree(externalRefresh);
            const ownRefresh=own.externalRefreshMs ?? (effective.source?.externalRefreshMs===target.level || isDefault ? effective.externalRefreshMs : undefined);
            externalRefresh.value=ownRefresh===undefined?'':String(ownRefresh/1000);externalRefresh.required=isDefault;refreshLabel.append(externalRefresh);fields.append(refreshLabel);
            form.append(element('p','ts-note','仅控制外链兼容请求；自动检查当前已观察资源，不遍历旧库存。间隔不改变缓存有效期；公开可读资源仍遵循源站新鲜度。'));
        }
        const cdn=selectField('CDN 标记','cdnProvider',[...inheritance,...Object.entries(PROVIDERS)]);
        const customLabel=element('label','','自定义名称');const custom=element('input','text_pole');custom.name='customLabel';custom.maxLength=80;custom.value=own.customLabel ?? (effective.source?.customLabel===target.level || isDefault ? effective.customLabel : '') ?? '';custom.placeholder=isDefault?'可选':'留空继承';i18n.translateTree(custom);customLabel.append(custom);fields.append(customLabel);
        const draft=drafts.get(draftKey);
        if(draft)for(const field of fields.querySelectorAll('[name]'))field.value=draft[field.name];
        const remember=()=>drafts.set(draftKey,Object.fromEntries([...fields.querySelectorAll('[name]')].map(field=>[field.name,field.value])));
        fields.addEventListener('input',remember);fields.addEventListener('change',remember);
        const syncCustom=()=>{customLabel.hidden=cdn.value!=='custom';};cdn.addEventListener('change',syncCustom);syncCustom();
        const hint=element('p','ts-note',()=>t`有效期 1 分钟至 30 天。当前：${t(effective.behavior==='network-only'?'仅网络读取':'使用缓存')}，${effective.ttlMs===undefined?t('尚未读取'):t`${effective.ttlMs/1000} 秒`}（${t(SOURCE_LABELS[effective.source?.ttlMs] || '默认策略')}）。`);form.append(hint);
        const feedback=element('p','ts-cache-operation-status ts-note');feedback.setAttribute('role','status');
        const save=button('保存策略','ts-cache-policy-save',async()=>{
            if(!ttl.checkValidity()) { ttl.reportValidity(); return; }
            if(externalRefresh && !externalRefresh.checkValidity()) { externalRefresh.reportValidity(); return; }
            const patch={ttlMs:ttl.value===''?null:Number(ttl.value)*1000,behavior:behavior.value||null,cdnProvider:cdn.value||null,customLabel:custom.value.trim()||null};
            if(external) Object.assign(patch,{externalStrategy:externalStrategy.value||null,externalRefreshMs:externalRefresh.value===''?null:Number(externalRefresh.value)*1000});
            await operation({area:form,target,action:'setPolicy',patch,onSuccess:result=>{
                drafts.delete(draftKey);
                const resolved=result.effectivePolicy;
                if(resolved) i18n.bindText(hint,()=>t`当前：${t(resolved.behavior==='network-only'?'仅网络读取':'使用缓存')}，${resolved.ttlMs/1000} 秒（${t(SOURCE_LABELS[resolved.source?.ttlMs] || '默认策略')}）。有效期 1 分钟至 30 天。`);
                return onSaved?.();
            }});
        });
        const allowed=value.capabilities?.policy;
        if(allowed?.allowed===false) {save.disabled=true;form.append(element('p','ts-note',allowed.reason));}
        const footer=element('div','ts-cache-policy-actions');footer.append(save);
        form.append(footer,feedback);return form;
    }
    function itemRow(item) {
        const row=element('section','ts-cache-item');row.dataset.itemId=item.id;
        const summary=element('div','ts-cache-item-summary');summary.append(element('bdi','ts-cache-name',()=>item.label || item.path || item.id),element('span','ts-cache-size',()=>sizeText(item)));row.append(summary);
        if (item.categoryId === 'external') summary.append(element('span', 'ts-cache-source-kind ts-note', RESOURCE_SOURCES[item.sourceKind] || RESOURCE_SOURCES.unknown));
        const meta=element('dl','ts-cache-item-meta');
        const values=[['路径',item.path===undefined?undefined:()=>item.path],['存储',item.storage===undefined?undefined:()=>item.storage],['正文大小',()=>sizeText(item)],['保留版本',item.revisionCount],['有效期',()=>item.expiresAt?new Date(item.expiresAt).toLocaleString(i18n.locale):t('尚未统计')],['CDN 标记',PROVIDERS[item.effectivePolicy?.cdnProvider] || '不标记']];
        if(item.pinnedBytes)values.push(['当前页面使用',()=>bytes(item.pinnedBytes)]);
        for(const [label,value] of values)if(value!==undefined){const detail=element('dd','',value);if(label==='路径')detail.dir='ltr';meta.append(element('dt','',label),detail);}
        if (item.categoryId === 'external') {
            meta.append(element('dt', '', '已观察来源'), element('dd', '', () => {
                const sources = item.sources || [];
                return sources.length ? sources.map(source => source.kind === 'page' ? t('普通页面资源') : `${source.label || source.id} (${source.id})`).join(t('；')) + (item.sourcesTruncated ? t('；还有其他来源') : '') : t('来源未知');
            }));
        }
        row.append(meta);
        if(item.categoryId==='external')row.append(element('p','ts-note','单项操作会作用于整个资源 URL，包括其所有来源。'),element('p','ts-note','立即失效仅清理插件缓存，不会热替换已加载内容；必要时保存工作后强制刷新页面。'));
        if(['worlds','presets'].includes(item.categoryId))row.append(element('p','ts-note','私人正文不参与公共 CDN 缓存。'));
        const actions=element('div','ts-cache-item-actions');
        for(const [action,label] of [['refresh','更新'],['remove','删除']]){
            const capability=item.capabilities?.[action];
            const actionLabel=action==='remove' && item.categoryId==='external' ? '立即失效并删除' : label;
            const control=button(actionLabel,`ts-cache-${action}`,()=>operation({area:row,target:{level:'item',id:item.id},action,resourceLabel:item.label || item.path || item.id}));
            control.disabled=capability?.allowed!==true;control.title=capability?.reason || '';i18n.bindAttribute(control,'title',()=>t(capability?.reason || ''));actions.append(control);
            if(capability?.allowed===false && capability.reason)actions.append(element('span','ts-note',()=>t`${t(label)}：${t(capability.reason)}`));
        }
        const feedback=element('p','ts-cache-operation-status ts-note');feedback.setAttribute('role','status');
        const policy=policyForm({level:'item',id:item.id},item);
        policy.querySelector('.ts-cache-policy-actions').prepend(actions);
        row.append(policy,feedback);return row;
    }
    function categoryRow(category) {
        const saved=browserStates.get(category.id) || {};
        const section=element('section','ts-cache-category');section.dataset.categoryId=category.id;section.hidden=true;
        const workspace=element('div','ts-cache-workspace');
        const browser=element('div','ts-cache-browser-list');
        const inspector=element('aside','ts-cache-inspector');
        const summary=element('div','ts-cache-category-summary');
        summary.append(element('strong','ts-cache-name',CATEGORY_LABELS[category.id] || category.id),element('span','ts-cache-size',()=>t`${category.entries ?? '—'} 项 · ${sizeText(category)}`));
        const categoryPolicy = policyForm({level:'category',id:category.id},category);
        categoryPolicy.hidden=!saved.policyOpen;
        const policyButton=button('分类策略','ts-cache-category-policy-open',()=>{
            categoryPolicy.hidden=!categoryPolicy.hidden;
            policyButton.setAttribute('aria-expanded',String(!categoryPolicy.hidden));
        });
        policyButton.setAttribute('aria-expanded',String(!categoryPolicy.hidden));summary.append(policyButton);
        browser.append(summary);
        if(category.id==='thumbnails') {
            thumbnailStats=category.stats;
            browser.append(element('p','ts-thumbnail-stats',()=>thumbnailStats ? t`缓存命中 ${thumbnailStats.hits} 次 · 节省下载约 ${bytes(thumbnailStats.savedBytes)} · 联网读取 ${thumbnailStats.networkRequests} 次` : t('尚未统计')),
                element('p','ts-thumbnail-updates ts-note',()=>thumbnailStats ? t`保存后更新 ${thumbnailStats.refreshes} 次 · 更新未完成 ${thumbnailStats.refreshFailures} 次 · 原生读取 ${thumbnailStats.bypasses} 次` : ''),
                element('p','ts-note','命中表示该次缩略图未回源。节省下载按复用图片正文估算，不含响应头；缓存服务重启后统计清零。'));
        }
        const actions=element('div','ts-cache-item-actions ts-cache-category-actions');
        const feedback=element('p','ts-cache-operation-status ts-note');feedback.setAttribute('role','status');
        const rows=element('div','ts-cache-items');const navigation=element('div','ts-cache-pagination');
        const searchLabel=element('label','ts-cache-search-label');
        const search=element('input','text_pole ts-cache-search');search.type='search';
        i18n.bindAttribute(search,'placeholder',()=>t('搜索当前分类的名称或路径'));
        i18n.bindAttribute(search,'aria-label',()=>t('搜索当前分类的名称或路径'));
        searchLabel.append(search);
        let sourceKind=category.sourceTracking ? saved.sourceKind || 'all' : 'all',query=saved.query || '',selectedId=saved.selectedId || null;
        search.value=saved.search || '';
        const scopeAvailable=!saved.sourceKind || saved.sourceKind===sourceKind;
        const cursors=scopeAvailable ? saved.cursors?.slice() || [null] : [null];let page=scopeAvailable ? saved.page || 0 : 0,nextCursor=null,loaded=false,request=0,requestController,searchItems=null;
        const previous=button('上一页','ts-cache-previous',()=>void load(page-1));
        const next=button('下一页','ts-cache-next',()=>{cursors[page+1]=nextCursor;void load(page+1);});
        const pageLabel=element('span','ts-note');navigation.append(previous,pageLabel,next);
        const back=button('返回列表','ts-cache-back',()=>{workspace.classList.remove('is-inspecting');rows.querySelector('[aria-pressed="true"]')?.focus();});
        workspace.classList.toggle('is-inspecting',Boolean(saved.inspecting));
        const inspectorContent=element('div','ts-cache-inspector-content');
        inspector.append(back,inspectorContent);
        function showItem(item,inspect=false) {
            selectedId=item.id;
            for(const row of rows.children)row.setAttribute('aria-pressed',String(row.dataset.itemId===selectedId));
            i18n.releaseTree(inspectorContent);inspectorContent.replaceChildren(itemRow(item));
            if(inspect){workspace.classList.add('is-inspecting');back.focus();}
        }
        function render(items,total) {
            i18n.releaseTree(rows);rows.replaceChildren();
            for(const item of items){
                const row=button('', 'ts-cache-resource',()=>showItem(item,true));row.dataset.itemId=item.id;
                const name=element('span','ts-cache-resource-name');name.append(element('strong','ts-cache-name',()=>item.label || item.path || item.id));
                const policy=item.effectivePolicy;
                if(item.categoryId==='external')name.append(element('small','ts-cache-source-kind',RESOURCE_SOURCES[item.sourceKind] || RESOURCE_SOURCES.unknown));
                else name.append(element('small','',()=>`${t(SOURCE_LABELS[policy?.source?.ttlMs] || '默认策略')}${policy?.ttlMs ? ` · ${t('{0} 秒',policy.ttlMs/1000)}` : ''}`));
                row.append(name,element('span','ts-cache-size',()=>sizeText(item)));rows.append(row);
            }
            if(!items.length){rows.append(element('p','ts-note ts-cache-empty',query?'没有匹配的缓存资源':'此分类暂无缓存，使用相关内容后会出现在这里。'));i18n.releaseTree(inspectorContent);inspectorContent.replaceChildren(element('p','ts-note','选择资源查看详情'));selectedId=null;workspace.classList.remove('is-inspecting');}
            else showItem(items.find(item=>item.id===selectedId) || items[0]);
            previous.disabled=page===0;next.disabled=!nextCursor;
            i18n.bindText(pageLabel,()=>t`第 ${page+1} 页 · 共 ${total ?? category.entries ?? t('未知')} 项`);
        }
        async function load(requestedPage=page,recovered=false) {
            if(section.hidden || category.available===false)return;
            requestController?.abort();requestController=new AbortController();
            const requestSignal=AbortSignal.any([reading.signal,requestController.signal]);
            const token=epoch,turn=++request,needle=query.toLocaleLowerCase();
            previous.disabled=next.disabled=true;report(feedback,'正在读取缓存目录…','processing');
            const valid=()=>current(token)&&turn===request&&!section.hidden&&!requestSignal.aborted;
            try {
                let result;
                if(needle){
                    if(!searchItems){
                        const matches=[];let cursor=null;
                        do {
                            const batch=await manager.list({categoryId:category.id,cursor,limit:200,sourceKind,signal:requestSignal});
                            if(!valid())return;
                            matches.push(...batch.items.filter(item=>[item.label,item.path,item.id].some(value=>String(value ?? '').toLocaleLowerCase().includes(needle))));
                            cursor=batch.nextCursor;
                        } while(cursor);
                        searchItems=matches;
                    }else{
                        // Reusing metadata must still cross the manager's authenticated boundary.
                        await manager.list({categoryId:category.id,cursor:null,limit:1,sourceKind,signal:requestSignal});
                        if(!valid())return;
                    }
                    requestedPage=Math.min(requestedPage,Math.max(0,Math.ceil(searchItems.length/50)-1));
                    result={items:searchItems.slice(requestedPage*50,(requestedPage+1)*50),total:searchItems.length,nextCursor:(requestedPage+1)*50<searchItems.length?'search-next':null};
                }else result=await manager.list({categoryId:category.id,cursor:cursors[requestedPage],limit:50,sourceKind,signal:requestSignal});
                if(!valid())return;
                page=requestedPage;nextCursor=result.nextCursor;loaded=true;render(result.items,result.total);report(feedback,'');
            } catch(failure) {
                if(!valid())return;
                if(!recovered && failure.message.includes('inventory-changed')){cursors.splice(0,cursors.length,null);searchItems=null;return load(0,true);}
                loaded=false;previous.disabled=page===0;next.disabled=!nextCursor;error(feedback,failure);
            }
        }
        function reset() {
            cursors.splice(0,cursors.length,null);page=0;nextCursor=null;loaded=false;searchItems=null;
            previous.disabled=next.disabled=true;
            return section.hidden ? undefined : load(0);
        }
        function scopeChanged(){
            const filtered=sourceKind!=='all'||Boolean(query);
            actions.hidden=policyButton.hidden=filtered;
            if(filtered){categoryPolicy.hidden=true;policyButton.setAttribute('aria-expanded','false');}
            workspace.classList.remove('is-inspecting');void reset();
        }
        search.addEventListener('input',()=>{query=search.value.trim();scopeChanged();});
        reloadCategories.set(category.id,reset);
        for(const [action,label] of [['refresh','更新此分类'],['remove','删除此分类']]){
            const actionLabel=action==='remove' && category.id==='external' ? '立即失效并删除' : label;
            const control=button(actionLabel,`ts-cache-category-${action}`,()=>operation({area:section,target:{level:'category',id:category.id},action,resourceLabel:t(CATEGORY_LABELS[category.id] || category.id)}));
            const capability=category.capabilities?.[action];control.disabled=capability?.allowed===false;
            i18n.bindAttribute(control,'title',()=>t(capability?.reason || ''));actions.append(control);
        }
        if (category.id === 'external') {
            browser.append(element('p','ts-note','立即失效仅清理插件缓存，不会热替换已加载内容；必要时保存工作后强制刷新页面。'));
            if (category.sourceTracking) {
                const label=element('label','ts-cache-source-picker','已观察来源'),filter=element('select','text_pole ts-cache-source-filter');
                for (const [value,text] of Object.entries(RESOURCE_SOURCES)) {const option=element('option','',text);option.value=value;filter.append(option);}
                filter.value=sourceKind;
                filter.addEventListener('change',()=>{sourceKind=filter.value;scopeChanged();});
                label.append(filter);browser.append(label);
                browser.append(element('p','ts-note','按已加载的角色消息引用和可访问内嵌前端追踪；多角色或页面共用时标记为共用。未能追踪的请求及旧缓存显示来源未知，不代表完整调用链。'));
            } else browser.append(element('p','ts-note','资源缓存尚不支持来源筛选，请关闭本站所有页面后重新打开。'));
        }
        const filtered=sourceKind!=='all'||Boolean(query);
        actions.hidden=policyButton.hidden=filtered;
        if(filtered)categoryPolicy.hidden=true;
        browser.append(searchLabel,categoryPolicy,rows,navigation,actions);workspace.append(browser,inspector);section.append(workspace,feedback);
        if(category.available===false){browser.replaceChildren(summary,element('p','ts-note',category.reason || '当前不可用'));policyButton.hidden=true;inspector.hidden=true;}
        categoryViews.set(category.id,{
            snapshot(){return {sourceKind,query,search:search.value,selectedId,page,cursors:cursors.slice(),inspecting:workspace.classList.contains('is-inspecting'),policyOpen:!categoryPolicy.hidden};},
            async activate(){section.hidden=false;if(!loaded)await load();},
            deactivate(){section.hidden=true;request++;requestController?.abort();},
        });
        return section;
    }
    function revealSelectedCategory() {
        if(visible)container.querySelector('.ts-cache-category-tab[aria-pressed="true"]')?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    }
    async function selectCategory(id){
        activeCategory=id;
        for(const [key,view] of categoryViews)if(key!==id)view.deactivate();
        for(const control of container.querySelectorAll('.ts-cache-category-tab'))control.setAttribute('aria-pressed',String(control.dataset.category===id));
        revealSelectedCategory();
        await categoryViews.get(id)?.activate();
    }
    async function open() {
        if(signal?.aborted)return;
        visible=true;unsubscribeLanguage ||= i18n.subscribe(revealSelectedCategory);const token=++epoch;reading?.abort();reading=new AbortController();
        report(status,'正在读取缓存目录…','processing');
        rememberBrowser();clearInventory();
        try {
            const result=await manager.summary({signal:reading.signal});if(!current(token))return;
            const warning=element('p','ts-cache-default-warning ts-note');warning.dataset.tone='processing';
            i18n.releaseTree(container.querySelector('.ts-cache-default'));
            const defaultForm=policyForm({level:'default'},result);defaultForm.hidden=!defaultPolicyOpen;
            const defaultButton=button('默认缓存策略','ts-cache-default-open',()=>{defaultForm.hidden=!defaultForm.hidden;defaultPolicyOpen=!defaultForm.hidden;defaultButton.setAttribute('aria-expanded',String(!defaultForm.hidden));});defaultButton.setAttribute('aria-expanded',String(!defaultForm.hidden));
            container.querySelector('.ts-cache-default').replaceChildren(defaultButton,warning,defaultForm);
            reloadCategories.clear();categoryViews.clear();
            i18n.releaseTree(categories);
            categories.replaceChildren(...result.categories.map(categoryRow));
            const tabs=container.querySelector('.ts-cache-category-tabs');i18n.releaseTree(tabs);tabs.replaceChildren(...result.categories.map(category=>{const control=button(CATEGORY_LABELS[category.id] || category.id,'ts-cache-category-tab',()=>void selectCategory(category.id));control.dataset.category=category.id;return control;}));
            applyCounts(result);
            await selectCategory(result.categories.some(category=>category.id===activeCategory)?activeCategory:result.categories[0]?.id);
            if(!current(token))return;
            report(status,()=>(result.errors || []).map(item=>t(item.message || String(item))).join(t('；')),result.errors?.length?'error':'off');
        } catch(failure) {if(current(token))error(status,failure);}
    }
    function close() {visible=false;epoch++;reading?.abort();unsubscribeLanguage?.();unsubscribeLanguage=undefined;}
    container.querySelector('.ts-cache-reload').addEventListener('click',()=>void open());
    signal?.addEventListener('abort',forgetInventory,{once:true});
    return {open,close};
}
