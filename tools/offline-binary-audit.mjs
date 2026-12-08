const pathLeak = /[a-z]:[\\/][^\x00-\x1f]{1,1024}\.(?:pdb|cc|cpp|c|h)(?=\x00)|\/(?:Users|home|private\/tmp|__w|github\/workspace|tmp|workspace|builds?|usr\/src)\/[^\x00\r\n"' ]/i;

function hasAbsoluteCodeViewPath(bytes) {
    // The PE CodeView records point to a PDB even when the PDB is not shipped.
    for (const [signature, headerLength] of [['RSDS',24], ['NB10',16]]) {
        let record = bytes.indexOf(signature);
        while (record >= 0) {
            const first = record + headerLength;
            const end = bytes.indexOf(0, first);
            if (end >= first && /^(?:[a-z]:|[\\/]).*\.pdb$/i.test(bytes.toString('latin1', first, end))) {
                return true;
            }
            record = bytes.indexOf(signature, record + signature.length);
        }
    }
    return false;
}

export function binaryPathStrings(bytes) {
    return [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')];
}

export function containsBuildPath(bytes, strings, isNodeAddon) {
    // Check byte and UTF-16 path strings without printing their contents.
    return strings.some(text => pathLeak.test(text)) || (isNodeAddon && hasAbsoluteCodeViewPath(bytes));
}

export function addonBuildPathCode(strings) {
    const matches = new Set();
    for (const text of strings) {
        for (const [match] of text.matchAll(new RegExp(pathLeak, 'gi'))) {
            if (/[\\/]fs-ext\.cc$/i.test(match)) matches.add('FS_EXT_CC');
            else if (/[\\/]nan\.h$/i.test(match)) matches.add('NAN_H');
            else matches.add('OTHER');
        }
    }
    const kinds = ['FS_EXT_CC', 'NAN_H', 'OTHER'].filter(kind => matches.has(kind));
    return `ADDON_BUILD_PATH_${kinds.join('_') || 'OTHER'}`;
}
