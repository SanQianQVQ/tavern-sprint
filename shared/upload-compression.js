const preset = (gzip, br, zstd) => Object.freeze({ gzip, br, zstd });
export const UPLOAD_PRESETS = Object.freeze({
    fast: preset(1, 1, 1),
    balanced: preset(6, 4, 3),
    small: preset(9, 6, 6),
});
export const UPLOAD_LEVEL_LIMITS = Object.freeze({
    gzip: Object.freeze([1, 9]),
    br: Object.freeze([0, 11]),
    zstd: Object.freeze([1, 9]),
});
export const UPLOAD_COMPRESSION_MAX_BYTES = 32 * 1024 * 1024;
export const UPLOAD_REJECTION_HEADER = 'X-TavernSprint-Upload-Rejected';
export const UPLOAD_REJECTION_UNSUPPORTED_ENCODING = 'unsupported-content-encoding';
export const UPLOAD_ENCODINGS = Object.freeze(['gzip', 'br', 'zstd']);
export const UPLOAD_SAVE_PATHS = Object.freeze(['/api/chats/save', '/api/chats/group/save', '/api/settings/save']);

export function normalizeUploadPolicy(policy) {
    const mode = UPLOAD_ENCODINGS.includes(policy?.mode) ? policy.mode : 'native';
    const requestedPreset = policy?.preset;
    const selected = requestedPreset === 'custom' || Object.hasOwn(UPLOAD_PRESETS, requestedPreset) ? requestedPreset : 'balanced';
    const levels = { ...UPLOAD_PRESETS.balanced };
    for (const name of UPLOAD_ENCODINGS) {
        const [min, max] = UPLOAD_LEVEL_LIMITS[name];
        const level = policy?.levels?.[name];
        if (Number.isInteger(level) && level >= min && level <= max) levels[name] = level;
    }
    return { mode, preset: selected, levels, takeOverChat: policy?.takeOverChat === true };
}
