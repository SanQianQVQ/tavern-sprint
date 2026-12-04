#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { gzipSync, gunzipSync, brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const CODECS = [
    ...[1,4,6,9].map(level=>({codec:'gzip',level})),
    ...[4,5,6,8].map(level=>({codec:'br',level})),
];
const BASELINES = {gzip:6,br:4};
const RATES = [1250000,12500000];
function summary(values) {
    const sorted = [...values].sort((a,b)=>a-b), middle=Math.floor(sorted.length/2);
    return {median:sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2,min:sorted[0],max:sorted.at(-1)};
}
function measure(operation) {
    const cpu = process.cpuUsage(), start=performance.now();
    const value=operation();
    const wallMs=performance.now()-start, used=process.cpuUsage(cpu);
    return {value,wallMs,cpuMs:(used.user+used.system)/1000};
}
function compress(buffer,{codec,level}) {
    return codec==='gzip' ? gzipSync(buffer,{level}) : brotliCompressSync(buffer,{params:{[constants.BROTLI_PARAM_QUALITY]:level}});
}
function decompress(buffer,codec) { return codec==='gzip' ? gunzipSync(buffer) : brotliDecompressSync(buffer); }
export function benchmarkBuffer(label,buffer,runs=3) {
    if (!Number.isInteger(runs) || runs<3) throw new Error('Use at least 3 measured runs.');
    const results=CODECS.map(method=>({...method,samples:[]}));
    // One unmeasured pass per method avoids treating first-use setup as steady-state cost.
    for (const method of CODECS) {
        if (!decompress(compress(buffer,method),method.codec).equals(buffer)) throw new Error(`Warm-up round trip failed: ${label}`);
    }
    for(let run=0;run<runs;run++) {
        // Rotate order between repetitions; all compression calls remain serial.
        for(let index=0;index<results.length;index++) {
            const row=results[(index+run)%results.length];
            const encoded=measure(()=>compress(buffer,row));
            const decoded=measure(()=>decompress(encoded.value,row.codec));
            if (!decoded.value.equals(buffer)) throw new Error(`Round trip failed: ${label} ${row.codec}${row.level}`);
            row.bytes=encoded.value.length;
            row.samples.push({run:run+1,compressionCpuMs:encoded.cpuMs,compressionWallMs:encoded.wallMs,decompressionCpuMs:decoded.cpuMs,decompressionWallMs:decoded.wallMs,roundTripEqual:true});
        }
    }
    for(const row of results) {
        for(const metric of ['compressionCpuMs','compressionWallMs','decompressionCpuMs','decompressionWallMs']) row[metric]=summary(row.samples.map(sample=>sample[metric]));
        row.ratio=row.bytes/buffer.length;
    }
    for(const row of results) {
        const baseline=results.find(candidate=>candidate.codec===row.codec && candidate.level===BASELINES[row.codec]);
        row.byteSavingVsBaseline=baseline.bytes-row.bytes;
        row.extraCompressionWallMs=row.compressionWallMs.median-baseline.compressionWallMs.median;
        row.extraDecompressionWallMs=row.decompressionWallMs.median-baseline.decompressionWallMs.median;
        row.theoretical=RATES.map(bytesPerSecond=>{
            const transferSavingMs=row.byteSavingVsBaseline/bytesPerSecond*1000;
            return {
                bytesPerSecond,transferSavingMs,
                // Serial cost model only: actual HTTP streaming can overlap these costs.
                dynamicSerialSavingMs:transferSavingMs-row.extraCompressionWallMs-row.extraDecompressionWallMs,
                precompressedSerialSavingMs:transferSavingMs+baseline.compressionWallMs.median-row.extraDecompressionWallMs,
            };
        });
    }
    return {label,sourceBytes:buffer.length,results};
}
export async function runExperiment({inputs,runs=3,output}) {
    if (!Number.isInteger(runs) || runs<3) throw new Error('Use at least 3 measured runs.');
    if (!inputs?.length) throw new Error('Provide at least one --asset or --json input.');
    if (!output) throw new Error('Provide --output.');
    const report={metadata:{created:new Date().toISOString(),node:process.version,zlib:process.versions.zlib,brotli:process.versions.brotli,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model,runs,warmupsPerMethod:1,baselines:BASELINES,bytesPerSecond:RATES,model:'Serial encode + transfer + decode; no HTTP/streaming/TTFB claim. Precompressed model excludes cached artifact construction from request path.'},inputs:[]};
    for(const input of inputs) {
        const buffer=await fs.readFile(input.path);
        if(input.kind==='json') JSON.parse(buffer.toString('utf8'));
        report.inputs.push({...benchmarkBuffer(input.label,buffer,runs),kind:input.kind,filename:path.basename(input.path)});
    }
    await fs.mkdir(path.dirname(path.resolve(output)),{recursive:true});
    await fs.writeFile(output,JSON.stringify(report,null,2)+'\n');
    return report;
}
export function parseArgs(args) {
    const options={inputs:[],runs:3};
    for(let index=0;index<args.length;index+=2) {
        const flag=args[index],value=args[index+1];
        if(!value) throw new Error(`Missing value for ${flag}`);
        if(flag==='--asset' || flag==='--json') {
            const equals=value.indexOf('=');
            if(equals<=0 || equals===value.length-1) throw new Error(`${flag} requires label=path`);
            options.inputs.push({label:value.slice(0,equals),path:value.slice(equals+1),kind:flag==='--json'?'json':'static'});
        } else if(flag==='--runs') options.runs=Number(value);
        else if(flag==='--output') options.output=value;
        else throw new Error(`Unknown argument: ${flag}`);
    }
    return options;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    try {
        const result=await runExperiment(parseArgs(process.argv.slice(2)));
        for(const input of result.inputs) console.log(`${input.label}: ${input.sourceBytes} bytes, ${input.results.length} methods × ${result.metadata.runs} runs, all round trips equal`);
    } catch(error) { console.error(error.message); process.exitCode=1; }
}
