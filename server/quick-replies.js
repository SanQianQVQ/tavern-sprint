import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFile } from './graph.js';

export const QR_FILE = 'public/scripts/extensions/quick-reply/index.js';
export const QR_ORIGINAL = "const loadSets = async () => {\n    const response = await fetch('/api/settings/get', {\n        method: 'POST',\n        headers: getRequestHeaders(),\n        body: JSON.stringify({}),\n    });\n\n    if (response.ok) {\n        const setList = (await response.json()).quickReplyPresets ?? [];";
export const QR_PREVIOUS = QR_ORIGINAL.replace("'/api/settings/get'", "'/api/plugins/tavern-sprint/quick-replies' /* TavernSprint quickReplyRead */");
export const QR_PATCHED = QR_PREVIOUS.replace('const response =', 'let response =').replace(
    '\n    if (response.ok) {',
    `
    if (response.status === 404 || response.status === 503) {
        response = await fetch('/api/settings/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({}),
        });
    }

    if (response.ok) {`,
);
export async function quickReplyAdapter(root) {
    try {
        const [consumer, settings] = await Promise.all([
            fs.readFile(path.join(root,QR_FILE),'utf8'),
            fs.readFile(path.join(root,'src/endpoints/settings.js'),'utf8'),
        ]);
        const compact = settings.replace(/\s+/g,'');
        const required = [
            "functionreadAndParseFromDirectory(directoryPath,fileExtension='.json')",
            '.readdirSync(directoryPath)', '.filter(x=>path.parse(x).ext==fileExtension)', '.sort()',
            "fs.readFileSync(path.join(directoryPath,item),'utf-8')",
            "parsedFiles.push(fileExtension=='.json'?JSON.parse(file):file)",
            'constquickReplyPresets=readAndParseFromDirectory(request.user.directories.quickreplies);',
        ];
        return {consumer, supported:required.every(anchor => compact.includes(anchor))};
    } catch (error) { if (error.code === 'ENOENT') return {consumer:'',supported:false}; throw error; }
}
export async function readQuickReplies(user) {
    const directory = user.directories.quickreplies;
    if (!directory) throw new Error('Quick Reply directory unavailable');
    // Match upstream filename ordering, case-sensitive .json selection and its
    // per-file parse/read failure behavior. Nothing persists between requests.
    const names = (await fs.readdir(directory)).filter(name => path.extname(name) === '.json').sort();
    const quickReplyPresets = [];
    for (const name of names) {
        try {
            const file = await safeFile(directory,name);
            if (file) quickReplyPresets.push(JSON.parse(await fs.readFile(file,'utf8')));
        } catch { /* Upstream skips individual unreadable or invalid presets. */ }
    }
    return {quickReplyPresets};
}
