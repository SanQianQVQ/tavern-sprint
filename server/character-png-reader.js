/**
 * Native-compatible character metadata reading without per-byte strings or chunk
 * copies. Kept self-contained so the native parser adapter installs this same
 * implementation for foreground reads, not a second field/format mapping.
 */
export function createCharacterPngReader(fs) {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const blockSize = 64 * 1024;
    const table = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
        let value = i;
        for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        table[i] = value;
    }
    const invalid = message => { throw new Error(message); };
    function scan(size, range, decode, { onChunk, requireMetadata = true } = {}) {
        if (size < 8 || !range(0, 8).equals(signature)) invalid('Invalid .png file header');
        let position = 8, first = true, ended = false, chara, ccv3;
        while (position < size) {
            if (size - position < 8) invalid('.png file ended prematurely');
            const header = range(position, 8), length = header.readUInt32BE(0), type = header.toString('latin1', 4, 8);
            if (first && type !== 'IHDR') invalid('IHDR header missing');
            first = false;
            // The native extractor stops at IEND without inspecting its CRC or
            // any trailing bytes. Preserve that behavior.
            if (type === 'IEND') { ended = true; break; }
            if (length > size - position - 12) invalid('.png file ended prematurely');
            const dataStart = position + 8, dataEnd = dataStart + length;
            let checksum = -1, separator = -1, keyword = '', longKeyword = false;
            for (let offset = position + 4; offset < dataEnd;) {
                const bytes = range(offset, Math.min(blockSize, dataEnd - offset));
                for (let i = 0; i < bytes.length; i++) {
                    const value = bytes[i];
                    checksum = table[(checksum ^ value) & 255] ^ (checksum >>> 8);
                    if (type !== 'tEXt' || offset + i < dataStart) continue;
                    if (separator < 0) {
                        if (value === 0) separator = offset + i;
                        else if (keyword.length < 5) keyword += String.fromCharCode(value);
                        else longKeyword = true;
                    } else if (value === 0) invalid('Invalid NULL character found. 0x00 character is not permitted in tEXt content');
                }
                offset += bytes.length;
            }
            if ((checksum ^ -1) !== range(dataEnd, 4).readInt32BE(0)) invalid(`CRC values for ${type} header do not match, PNG file is likely corrupted`);
            if (type === 'tEXt' && !longKeyword) {
                const text = { start: separator < 0 ? dataEnd : separator + 1, end: dataEnd };
                if (keyword.toLowerCase() === 'ccv3' && !ccv3) ccv3 = text;
                if (keyword.toLowerCase() === 'chara' && !chara) chara = text;
            }
            onChunk?.({ type, keyword: longKeyword ? '' : keyword.toLowerCase(), offset: position, length: length + 12 });
            position = dataEnd + 4;
        }
        if (!ended) invalid('.png file ended prematurely: no IEND header was found');
        const selected = ccv3 || chara;
        if (!selected && requireMetadata) invalid('No PNG metadata.');
        return decode?.(selected.start, selected.end - selected.start);
    }
    function read(image) {
        const bytes = Buffer.isBuffer(image) ? image : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
        return scan(bytes.length, (offset, length) => bytes.subarray(offset, offset + length),
            (offset, length) => Buffer.from(bytes.toString('latin1', offset, offset + length), 'base64').toString('utf8'));
    }
    async function parse(file, format = 'png') {
        if (format !== 'png') invalid('Unsupported format');
        const descriptor = fs.openSync(file, 'r');
        try {
            const size = fs.fstatSync(descriptor).size, scratch = Buffer.allocUnsafe(blockSize);
            const readAt = (offset, bytes) => {
                let done = 0;
                while (done < bytes.length) {
                    const count = fs.readSync(descriptor, bytes, done, bytes.length - done, offset + done);
                    if (!count) invalid('.png file ended prematurely');
                    done += count;
                }
                return bytes;
            };
            return scan(size, (offset, length) => readAt(offset, scratch.subarray(0, length)), (offset, length) => {
                const encoded = readAt(offset, Buffer.allocUnsafe(length));
                return Buffer.from(encoded.toString('latin1'), 'base64').toString('utf8');
            });
        } finally { fs.closeSync(descriptor); }
    }
    function textChunk(keyword, text) {
        const encoded = Buffer.from(text, 'utf8').toString('base64');
        if (!encoded.length) invalid('Only Latin-1 characters are permitted in PNG tEXt chunks. You might want to consider base64 encoding and/or zEXt compression');
        const size = keyword.length + 1 + encoded.length, chunk = Buffer.allocUnsafe(size + 12);
        chunk.writeUInt32BE(size, 0); chunk.write('tEXt', 4, 'latin1');
        chunk.write(keyword, 8, 'latin1'); chunk[8 + keyword.length] = 0;
        chunk.write(encoded, 9 + keyword.length, 'latin1');
        let checksum = -1;
        for (let i = 4; i < chunk.length - 4; i++) checksum = table[(checksum ^ chunk[i]) & 255] ^ (checksum >>> 8);
        chunk.writeInt32BE(checksum ^ -1, chunk.length - 4);
        return chunk;
    }
    function write(image, data) {
        const bytes = Buffer.isBuffer(image) ? image : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
        const chunks = [signature];
        scan(bytes.length, (offset, length) => bytes.subarray(offset, offset + length), undefined, {
            requireMetadata: false,
            onChunk: ({ type, keyword, offset, length }) => {
                if (type !== 'tEXt' || (keyword !== 'chara' && keyword !== 'ccv3')) chunks.push(bytes.subarray(offset, offset + length));
            },
        });
        chunks.push(textChunk('chara', data));
        // Match the native writer, including its behavior for invalid JSON and
        // primitive/array JSON values. No field mapping or v3 truncation occurs.
        try {
            const v3 = JSON.parse(data); v3.spec = 'chara_card_v3'; v3.spec_version = '3.0';
            chunks.push(textChunk('ccv3', JSON.stringify(v3)));
        } catch { /* Native writes only chara when conversion fails. */ }
        chunks.push(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]));
        return Buffer.concat(chunks);
    }
    return { read, parse, write };
}

// Accept only the host metadata precedence/validation contract verified below.
const nativeReadContract = `export const read = (image) => {
    const chunks = extract(new Uint8Array(image));

    const textChunks = chunks.filter((chunk) => chunk.name === 'tEXt').map((chunk) => PNGtext.decode(chunk.data));

    if (textChunks.length === 0) {
        console.error('PNG metadata does not contain any text chunks.');
        throw new Error('No PNG metadata.');
    }

    const ccv3Index = textChunks.findIndex((chunk) => chunk.keyword.toLowerCase() === 'ccv3');

    if (ccv3Index > -1) {
        return Buffer.from(textChunks[ccv3Index].text, 'base64').toString('utf8');
    }

    const charaIndex = textChunks.findIndex((chunk) => chunk.keyword.toLowerCase() === 'chara');

    if (charaIndex > -1) {
        return Buffer.from(textChunks[charaIndex].text, 'base64').toString('utf8');
    }

    console.error('PNG metadata does not contain any character data.');
    throw new Error('No PNG metadata.');
};`;
export function supportsNativeCharacterPngParser(source) {
    return source.includes(nativeReadContract) && source.includes('const buffer = fs.readFileSync(cardUrl);\n            return read(buffer);');
}

const nativeWriteContract = `export const write = (image, data) => {
    const chunks = extract(new Uint8Array(image));
    const tEXtChunks = chunks.filter(chunk => chunk.name === 'tEXt');

    // Remove existing tEXt chunks
    for (const tEXtChunk of tEXtChunks) {
        const data = PNGtext.decode(tEXtChunk.data);
        if (data.keyword.toLowerCase() === 'chara' || data.keyword.toLowerCase() === 'ccv3') {
            chunks.splice(chunks.indexOf(tEXtChunk), 1);
        }
    }

    // Add new v2 chunk before the IEND chunk
    const base64EncodedData = Buffer.from(data, 'utf8').toString('base64');
    chunks.splice(-1, 0, PNGtext.encode('chara', base64EncodedData));

    // Try adding v3 chunk before the IEND chunk
    try {
        //change v2 format to v3
        const v3Data = JSON.parse(data);
        v3Data.spec = 'chara_card_v3';
        v3Data.spec_version = '3.0';

        const base64EncodedData = Buffer.from(JSON.stringify(v3Data), 'utf8').toString('base64');
        chunks.splice(-1, 0, PNGtext.encode('ccv3', base64EncodedData));
    } catch (error) {
        // Ignore errors when adding v3 chunk
    }

    const newBuffer = Buffer.from(encode(chunks));
    return newBuffer;
};`;
export function supportsNativeCharacterPngWriter(source) { return source.includes(nativeWriteContract); }
