const codecs = new Map();

function load(name) {
    if (!codecs.has(name)) {
        const codec = (async () => {
            if (name === 'gzip') {
                const { gzipSync } = await import('./vendor/fflate.js');
                return (bytes, level) => gzipSync(bytes, { level });
            }
            if (name === 'br') {
                const brotli = await import('./vendor/brotli-wasm/brotli_wasm.js');
                await brotli.default();
                return (bytes, quality) => brotli.compress(bytes, { quality });
            }
            const { Module, waitInitialized } = await import('./vendor/zstd-wasm/module.js');
            const { compress } = await import('./vendor/zstd-wasm/simple/compress.js');
            Module.init(new URL('./vendor/zstd-wasm/zstd.wasm', import.meta.url).href);
            await waitInitialized();
            return compress;
        })();
        codecs.set(name, codec);
    }
    return codecs.get(name);
}

self.onmessage = async ({ data: { id, name, bytes, level } }) => {
    try {
        const encode = await load(name);
        const result = encode(bytes, level);
        self.postMessage({ id, bytes: result }, [result.buffer]);
    } catch {
        // No request was sent; the main transport can try a supported fallback.
        self.postMessage({ id });
    }
};
