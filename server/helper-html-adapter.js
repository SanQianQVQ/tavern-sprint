import { withoutSourceMapTrailer } from './helper-event-adapter.js';

export const HELPER_HTML_ADAPTER_VERSION = 'helper-html-2';
const MARKER = 'TavernSprint helper HTML';
const IDENTIFIER = '[A-Za-z_$][\\w$]*';
const css = String.raw`/min-height\s*:\s*[^;{}]*\d+(?:\.\d+)?vh/gi`;
const inline = String.raw`/style\s*=\s*(["'])[\s\S]*?min-height\s*:\s*[^;]*?\d+(?:\.\d+)?vh[\s\S]*?\1/gi`;
const assignment = String.raw`/(\.style\.minHeight\s*=\s*(["']))([\s\S]*?vh)(\2)/gi`;
const property = String.raw`/(setProperty\s*\(\s*(["'])min-height\2\s*,\s*(["']))([\s\S]*?vh)(\3\s*\))/gi`;
const patterns = [
    String.raw`/(\d+(?:\.\d+)?)vh\b/gi`,
    String.raw`/(min-height\s*:\s*)([^;{}]*?\d+(?:\.\d+)?vh)(?=\s*[;}])/gi`,
    String.raw`/(style\s*=\s*(["']))([^"'"]*?)(\2)/gi`,
    String.raw`/min-height\s*:\s*[^;]*vh/i`,
    String.raw`/(min-height\s*:\s*)([^;]*?\d+(?:\.\d+)?vh)/gi`,
    String.raw`/(\.style\.minHeight\s*=\s*(["']))([\s\S]*?)(\2)/gi`,
    String.raw`/\b\d+(?:\.\d+)?vh\b/i`,
    String.raw`/(setProperty\s*\(\s*(["'])min-height\2\s*,\s*(["']))([\s\S]*?)(\3\s*\))/gi`,
];
const tailShape = 'let v0=p0=>p0.replace(PATTERN0,(p0,v1)=>{let v2=parseFloat(v1);if(!isFinite(v2))return p0;let v3=`var(--TH-viewport-height)`;return v2===100?v3:`calc(${v3} * ${v2/100})`});return p0=p0.replace(PATTERN1,(p0,v1,v2)=>`${v1}${v0(v2)}`),p0=p0.replace(PATTERN2,(p0,v1,v2,v3,v4)=>PATTERN3.test(v3)?`${v1}${v3.replace(PATTERN4,(p0,v1,v2)=>`${v1}${v0(v2)}`)}${v4}`:p0),p0=p0.replace(PATTERN5,(p0,v1,v2,v3,v4)=>PATTERN6.test(v3)?`${v1}${v0(v3)}${v4}`:p0),p0=p0.replace(PATTERN7,(p0,v1,v2,v3,v4,v5)=>PATTERN6.test(v4)?`${v1}${v0(v4)}${v5}`:p0),p0';
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function verifyTail(tail, parameter) {
    let shape = tail;
    for (const [index, pattern] of patterns.entries()) shape = shape.replaceAll(pattern, `PATTERN${index}`);
    const reserved = new Set(['let','return','if','replace','test','parseFloat','isFinite','var','TH','viewport','height','calc','$',...patterns.map((_,index)=>`PATTERN${index}`)]);
    const locals = new Map([[parameter,'p0']]); let count = 0;
    shape = shape.replace(/[A-Za-z_$][\w$]*/g, name => {
        if (reserved.has(name)) return name;
        if (!locals.has(name)) locals.set(name, `v${count++}`);
        return locals.get(name);
    });
    if (shape !== tailShape) throw Error('Helper HTML conversion structure changed');
}

/** Change only the proven redundant detection work; retain all upstream conversions. */
export function adaptHelperHtml(source, { sourceMapRemoved = false } = {}) {
    try {
        if (source.includes(MARKER)) throw Error('Helper HTML preprocessing is already adapted');
        const moduleSource = sourceMapRemoved ? source : withoutSourceMapTrailer(source);
        const startPattern = new RegExp(`function (${IDENTIFIER})\\((${IDENTIFIER})\\)\\{let (${IDENTIFIER})=${escape(css)}\\.test\\(\\2\\),(${IDENTIFIER})=`,'g');
        const matches = [...moduleSource.matchAll(startPattern)];
        if (matches.length !== 1) throw Error('Helper HTML preprocessing is not uniquely recognized');
        const [start, name, parameter, cssName, inlineName] = matches[0];
        const offset = matches[0].index;
        const jsMatch = new RegExp(`^${escape(inline)}\\.test\\(${escape(parameter)}\\),(${IDENTIFIER})=`).exec(moduleSource.slice(offset + start.length));
        if (!jsMatch) throw Error('Helper inline viewport detection changed');
        const jsName = jsMatch[1];
        const head = `function ${name}(${parameter}){let ${cssName}=${css}.test(${parameter}),${inlineName}=${inline}.test(${parameter}),${jsName}=${assignment}.test(${parameter})||${property}.test(${parameter});if(!${cssName}&&!${inlineName}&&!${jsName})return ${parameter};`;
        if (!moduleSource.startsWith(head, offset)) throw Error('Helper viewport detection structure changed');
        const end = moduleSource.indexOf('}function ', offset + head.length);
        if (end === -1) throw Error('Helper HTML conversion boundary is not recognized');
        const caller = new RegExp(`^}function ${IDENTIFIER}\\((${IDENTIFIER}),${IDENTIFIER}\\)\\{return \\1=${escape(name)}\\(\\1\\),` + '`<!DOCTYPE html>');
        if (!caller.test(moduleSource.slice(end))) throw Error('Helper HTML producer call changed');
        verifyTail(moduleSource.slice(offset + head.length, end), parameter);
        const identifiers = new Set(moduleSource.slice(offset, end + 1).match(/[A-Za-z_$][\w$]*/g));
        // The injected flag must resolve to the actual global, not a parameter or
        // a later lexical declaration in this recognized function.
        if (identifiers.has('globalThis')) throw Error('Helper HTML conversion shadows the global flag binding');
        let diagnosticName = '__tavernSprintHtmlDiagnostics';
        while (identifiers.has(diagnosticName)) diagnosticName += '_';
        const gate = 'globalThis.__tavernSprintHelperHtml===true';
        const diagnostics = 'globalThis.__tavernSprintHelperHtmlState??={active:false,processed:0,fastReturns:0}';
        const prefix = `function ${name}(${parameter}){/* ${MARKER} */if(${gate}){const ${diagnosticName}=${diagnostics};${diagnosticName}.active=true;${diagnosticName}.processed++;if(!/vh/i.test(${parameter})||!/min-height|\\.style\\.minHeight/i.test(${parameter})){${diagnosticName}.fastReturns++;return ${parameter}}}let ${cssName}=${css}.test(${parameter}),${inlineName}=!(${gate}&&${cssName})&&${inline}.test(${parameter}),${jsName}=!(${gate}&&(${cssName}||${inlineName}))&&(${assignment}.test(${parameter})||${property}.test(${parameter}));if(!${cssName}&&!${inlineName}&&!${jsName})return ${parameter};`;
        return { supported:true, reason:'', source:moduleSource.slice(0,offset)+prefix+moduleSource.slice(offset+head.length), adapterVersion:HELPER_HTML_ADAPTER_VERSION };
    } catch (error) { return { supported:false, reason:error.message, source }; }
}
