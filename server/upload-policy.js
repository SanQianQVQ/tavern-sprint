import { normalizeUploadPolicy, UPLOAD_LEVEL_LIMITS, UPLOAD_PRESETS } from '../shared/upload-compression.js';

const fail = (message,status=400) => Object.assign(new Error(message),{status});
export function validateUploadPolicy(input) {
    if (!input || !['native','gzip','br','zstd'].includes(input.mode) ||
        ![...Object.keys(UPLOAD_PRESETS),'custom'].includes(input.preset) ||
        typeof input.takeOverChat !== 'boolean' || (input.mode === 'native' && input.takeOverChat) ||
        Object.entries(UPLOAD_LEVEL_LIMITS).some(([codec,[min,max]]) => {
            const level = input.levels?.[codec];
            return !Number.isInteger(level) || level < min || level > max;
        })) throw fail('请选择有效的上传编码、档位和各编码的整数等级');
    return normalizeUploadPolicy(input);
}

export const recommendedUpload = () => normalizeUploadPolicy({
    mode:'gzip',preset:'balanced',levels:UPLOAD_PRESETS.balanced,takeOverChat:false,
});

export function onboardingUpload(current, input) {
    if (!input.upload && !input.takeOverChat) return;
    if (!current.clientSupported) throw fail('保存请求压缩暂不可用，请检查服务状态',409);
    const next = current.configured ? current.policy : input.upload ? recommendedUpload() : undefined;
    if (input.takeOverChat) {
        if (!next || next.mode === 'native') throw fail('请先开启 TavernSprint 上传压缩',409);
        return {...next,takeOverChat:true};
    }
    if (!current.configured) return next;
}
