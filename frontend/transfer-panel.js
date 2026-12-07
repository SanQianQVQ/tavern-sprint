import { normalizeUploadPolicy, UPLOAD_LEVEL_LIMITS } from '../shared/upload-compression.js';
import { browserUploadEncodings } from './upload-compression.js';

const names = {gzip:'Gzip',br:'Brotli',zstd:'Zstd'};
const uploadModes = {native:'跟随酒馆默认',gzip:'自动（优先 Gzip）',br:'优先 Brotli',zstd:'优先 Zstd'};
const downloadModes = {native:'跟随酒馆默认',off:'关闭源站压缩',auto:'自动协商 Brotli / Gzip',
    'auto-zstd':'自动 · 静态资源优先 Zstd',gzip:'仅 Gzip'};
const presets = {fast:'更快',balanced:'均衡（默认）',small:'更小',custom:'高级自定义'};
const options = values => Object.entries(values).map(([id,name])=>`<option value="${id}">${name}</option>`).join('');
const levels = (prefix,fields) => Object.entries(fields).map(([id,[min,max]])=>`
    <label for="ts-${prefix}-${id}">${names[id]} <small>${min}–${max}</small>
      <input id="ts-${prefix}-${id}" type="number" min="${min}" max="${max}" step="1" required>
    </label>`).join('');

export const transferPanelMarkup = `<section class="ts-compression" id="ts-compression"><h4>传输压缩</h4>
<div class="ts-transfer-directions">
  <section aria-labelledby="ts-upload-title"><header><h5 id="ts-upload-title">上传 · 保存请求</h5><span>当前账号</span></header>
    <p class="ts-note">发送聊天、群聊和酒馆设置时压缩。</p>
    <div class="ts-feature"><label for="ts-upload-mode">上传编码</label><select id="ts-upload-mode">${options(uploadModes)}</select></div>
    <div class="ts-feature"><label for="ts-upload-preset">压缩档位</label><select id="ts-upload-preset">${options(presets)}</select></div>
    <div class="ts-compression-levels" data-upload-levels>${levels('up',UPLOAD_LEVEL_LIMITS)}</div>
    <p class="ts-note" data-upload-status role="status"></p>
    <p class="ts-note">所选编码不可用时回退 Gzip。小请求或压缩后不更小，按原样发送。</p>
    <div class="ts-transfer-companion" hidden>
      <label class="checkbox_label"><input id="ts-upload-takeover" type="checkbox">接管柏宝箱的聊天上传压缩</label>
      <p class="ts-note" data-upload-companion></p>
    </div>
  </section>
  <section aria-labelledby="ts-download-title"><header><h5 id="ts-download-title">下载 · 响应压缩</h5><span>全站 · 管理员</span></header>
    <p class="ts-note">由酒馆服务端按浏览器支持的格式发送响应。</p>
    <div class="ts-feature"><label for="ts-compression-mode">全局响应压缩</label><select id="ts-compression-mode" class="ts-compression-mode">${options(downloadModes)}</select></div>
    <div class="ts-compression-levels">${levels('down',{gzip:[1,9],br:[0,11],zstd:[1,9]})}</div>
    <p class="ts-note ts-compression-status" role="status"></p>
    <p class="ts-note">Zstd 仅用于兼容的静态资源。反代或 CDN 可有自己的压缩策略。</p>
  </section>
</div></section>`;

export function installTransferPanel({panel,i18n,globals=globalThis,fetchImpl,getHeaders,getCompanion = () => ({})}) {
    const find = selector=>panel.querySelector(selector), t = i18n.t;
    const upload = find('#ts-upload-mode'), preset = find('#ts-upload-preset'), take = find('#ts-upload-takeover');
    const download = find('#ts-compression-mode');
    const levelNodes = prefix => Object.fromEntries(Object.keys(names).map(codec=>[codec,find(`#ts-${prefix}-${codec}`)]));
    const up = levelNodes('up'), down = levelNodes('down');
    let uploadState, downloadState, uploadDirty = false, downloadDirty = false;
    const text = (selector,value) => { find(selector).textContent = value; };

    function render() {
        const companion = getCompanion();
        const encodings = browserUploadEncodings(uploadState?.encodings,globals);
        const ready = uploadState?.clientSupported === true && encodings.includes('gzip');
        const native = upload.value === 'native';
        const custom = ready && !native && preset.value === 'custom';
        upload.disabled = !ready;
        preset.disabled = !ready || native;
        take.disabled = !ready || native || !companion.available;
        if (native) take.checked = false;
        find('[data-upload-levels]').hidden = !custom;
        for (const input of Object.values(up)) input.disabled = !custom;
        find('.ts-transfer-companion').hidden = !companion.installed;
        text('[data-upload-companion]', t(!companion.available ? '柏宝箱的聊天压缩接口不可接管。'
            : take.checked ? '由 TavernSprint 压缩单聊和群聊的保存请求。' : '聊天继续沿用柏宝箱设置；酒馆设置保存不受影响。'));
        const codec = upload.value;
        text('[data-upload-status]', !ready ? t(uploadState?.clientReason || '保存请求压缩暂不可用，请检查服务状态')
            : native ? t('沿用酒馆的上传设置。')
            : !encodings.includes(codec) ? (uploadState.requiresRestart && !uploadState.encodings?.includes(codec)
                ? t('请先重启酒馆服务器；当前回退 Gzip。') : t('{0} 不可用，回退 Gzip。', names[codec]))
            : t('符合条件时优先使用 {0}。', names[codec]));
        const admin = downloadState?.isAdmin && downloadState.supported;
        download.disabled = !admin;
        download.querySelector('[value="auto-zstd"]').disabled = !downloadState?.zstdSupported;
        down.gzip.disabled = !admin || !['gzip','auto','auto-zstd'].includes(download.value);
        down.br.disabled = !admin || !['auto','auto-zstd'].includes(download.value);
        down.zstd.disabled = !admin || !downloadState?.zstdSupported || download.value !== 'auto-zstd';
        down.zstd.closest('label').hidden = download.value !== 'auto-zstd';
        text('.ts-compression-status', !downloadState?.supported ? t(downloadState?.reason || '需要安装支持全局压缩的服务器插件。')
            : downloadDirty ? t('修改尚未保存')
            : [t('当前：{0}。', t(downloadModes[downloadState.active?.mode] || '跟随酒馆默认')),
                ...(admin ? [] : [t('仅管理员可以更改。')])].join(' '));
    }
    function set(state) {
        uploadState = state?.uploadCompression; downloadState = state?.compression;
        uploadDirty = downloadDirty = false;
        const policy = normalizeUploadPolicy(uploadState?.policy);
        upload.value = policy.mode; preset.value = policy.preset; take.checked = policy.takeOverChat;
        for (const [key,input] of Object.entries(up)) input.value = policy.levels[key];
        download.value = downloadState?.policy?.mode || 'native';
        down.gzip.value = downloadState?.policy?.gzipLevel ?? 6;
        down.br.value = downloadState?.policy?.brotliQuality ?? 4;
        down.zstd.value = downloadState?.policy?.zstdLevel ?? 6;
        render();
    }
    function desiredLevels(inputs, fallback) {
        return Object.fromEntries(Object.entries(inputs).map(([codec,input])=>{
            const level = input.valueAsNumber;
            if (!Number.isInteger(level) || level < Number(input.min) || level > Number(input.max)) {
                if (input.disabled) return [codec,fallback[codec]];
                throw new Error(t('请填写各编码范围内的整数等级。'));
            }
            return [codec,level];
        }));
    }
    function draft() {
        const value = {};
        if (uploadDirty) {
            value.upload = normalizeUploadPolicy({mode:upload.value,preset:preset.value,
                levels:desiredLevels(up,normalizeUploadPolicy(uploadState?.policy).levels),takeOverChat:take.checked});
        }
        if (downloadDirty) {
            const values = desiredLevels(down,{
                gzip:downloadState?.policy?.gzipLevel ?? 6,br:downloadState?.policy?.brotliQuality ?? 4,
                zstd:downloadState?.policy?.zstdLevel ?? 6,
            });
            value.download = {mode:download.value,gzipLevel:values.gzip,brotliQuality:values.br,
                ...(downloadState?.policy?.zstdLevel !== undefined && {zstdLevel:values.zstd})};
        }
        return value;
    }
    async function saveDownload(policy, signal) {
        const response = await fetchImpl('/api/plugins/tavern-sprint/compression',{method:'POST',headers:getHeaders(),body:JSON.stringify(policy),signal});
        const result = await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(t(result.error || '压缩策略保存失败'));
        if (Object.entries(policy).some(([name,value])=>result.policy?.[name] !== value || result.active?.[name] !== value)) {
            throw new Error(t('服务器尚未确认压缩策略已保存并生效'));
        }
        return result;
    }
    async function saveUpload(policy, signal) {
        const response = await fetchImpl('/api/plugins/tavern-sprint/upload-compression',{
            method:'POST',headers:getHeaders(),body:JSON.stringify(policy),signal,
        });
        const result = await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(t(result.error || '压缩策略保存失败'));
        if (!result.configured || result.policy?.mode !== policy.mode || result.policy?.preset !== policy.preset
            || result.policy?.takeOverChat !== policy.takeOverChat
            || Object.entries(policy.levels).some(([codec,level])=>result.policy?.levels?.[codec] !== level)) {
            throw new Error(t('服务器尚未确认压缩策略已保存并生效'));
        }
        return result;
    }
    for (const field of [upload,preset,take,...Object.values(up)]) field.addEventListener('change',()=>{uploadDirty=true;render();});
    for (const field of [download,...Object.values(down)]) field.addEventListener('change',()=>{downloadDirty=true;render();});
    const dispose = i18n.subscribe(render);
    return {set,render,draft,saveDownload,saveUpload,dispose};
}
