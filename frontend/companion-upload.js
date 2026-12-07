const HOOK = '__baiBaiToolkitSaveRequestGzipFetchPatched';

export function chatUploadCompanion({globals = globalThis, registry} = {}) {
    const hook = globals[HOOK];
    const installed = Boolean(hook || globals.__baiBaiToolkitExtensionInstalled
        || registry?.findExtension?.('ST-BaiBai-Tools')?.enabled);
    const available = hook?.wrappedFetch?.[HOOK] === true && typeof hook.originalFetch === 'function'
        && typeof hook.isEnabled === 'function';
    return {installed,available,hook};
}

export function createChatUploadOwnership(options) {
    let claimed, nativeEnabled;
    const suspended = () => false;
    function release() {
        if (claimed?.isEnabled === suspended) claimed.isEnabled = nativeEnabled;
        claimed = nativeEnabled = undefined;
    }
    return {
        release,
        sync(takeOver) {
            const {installed,available,hook} = chatUploadCompanion(options);
            if (!takeOver || !available || hook !== claimed) release();
            if (takeOver && available && hook.isEnabled !== suspended) {
                nativeEnabled = hook.isEnabled;
                claimed = hook;
                hook.isEnabled = suspended;
            }
            return {installed,available,owned:claimed === hook && Boolean(claimed)};
        },
    };
}
