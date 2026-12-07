export async function runNative(stage, platform, arch, operation) {
    try {
        await operation();
    } catch (error) {
        const knownPlatform = ['linux', 'android', 'darwin', 'win32'].includes(platform) ? platform : 'unknown';
        const knownArch = ['x64', 'arm64'].includes(arch) ? arch : 'unknown';
        const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(error.code)
            ? error.code : 'ERR_NATIVE_OPERATION';
        console.error(`Native input: ${stage} ${knownPlatform}/${knownArch} ${code}`);
        if (process.env.GITHUB_ACTIONS !== 'true') console.error(error);
        process.exitCode = 1;
    }
}
