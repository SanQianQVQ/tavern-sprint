import { createExperimentalSourcePatch } from './experimental-source-patch.js';

const marker = 'TavernSprint Markdown span scan';
const original = `        for (var i = 0; i < globals.gHtmlSpans.length; ++i) {
            var repText = globals.gHtmlSpans[i],
                // limiter to prevent infinite loop (assume 10 as limit for recurse)
                limit = 0;

            while (/¨C(\\d+)C/.test(repText)) {
                var num = RegExp.$1;
                repText = repText.replace('¨C' + num + 'C', globals.gHtmlSpans[num]);
                if (limit === 10000) {
                    console.error('maximum nesting of 10000 spans reached!!!');
                    break;
                }
                ++limit;
            }
            text = text.replace('¨C' + i + 'C', repText);
        }`;
const batchedLoop = original.replace('            while', () => `            // Preserve the original Proxy/getter read. Complete tags without recursive
            // markers or replacement dollars cannot create markers across text boundaries.
            if (typeof repText === 'string' && repText.startsWith('<') && repText.endsWith('>') && !repText.includes('¨C') && !repText.includes('$')) {
                tavernSprintSpans.set('¨C' + i + 'C', repText);
                continue;
            }
            // Special replacements can introduce earlier markers or inspect the current text.
            tavernSprintFlush();

            while`);
const replacement = `        // ${marker}: batch only independent spans already read by the native loop.
        if (globalThis.__tavernSprintMarkdownSpanScan === true) {
            const tavernSprintSpans = new Map();
            const tavernSprintFlush = () => {
                if (!tavernSprintSpans.size) return;
                const parts = [];
                let copied = 0;
                let search = 0;
                for (;;) {
                    const start = text.indexOf('¨C', search);
                    if (start === -1) break;
                    const end = text.indexOf('C', start + 2);
                    if (end === -1) break;
                    const placeholder = text.slice(start, end + 1);
                    if (tavernSprintSpans.has(placeholder)) {
                        parts.push(text.slice(copied, start), tavernSprintSpans.get(placeholder));
                        // Like the native string replacement, restore only the first occurrence.
                        tavernSprintSpans.delete(placeholder);
                        copied = end + 1;
                        search = copied;
                    } else {
                        search = start + 2;
                    }
                }
                parts.push(text.slice(copied));
                text = parts.join('');
                // An ensuing native replacement must not revive a processed placeholder.
                tavernSprintSpans.clear();
            };
${batchedLoop.replace(/^/gm, '    ')}
            tavernSprintFlush();
        } else {
${original.replace(/^/gm, '    ')}
        }`;
const patches = [{ file: 'public/scripts/util/showdown-patch.js', records: [{ original, replacement }] }];
const adapter = createExperimentalSourcePatch({ marker, record: '.tavern-sprint-markdown-span-patch.json', label: 'Markdown 行内 HTML 还原优化', patches });
export const MARKDOWN_SPAN_PATCH_FILES = patches.map(patch => patch.file);
export const installMarkdownSpanPatch = adapter.install;
export const markdownSpanPatchStatus = adapter.status;
export const removeMarkdownSpanPatch = adapter.remove;
