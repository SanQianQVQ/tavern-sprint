#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './benchmark.mjs';

export function summarizeFrames(intervals) {
    const sorted = [...intervals].sort((a, b) => a - b);
    const quantile = q => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? null;
    return { frames: intervals.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95), maxMs: sorted.at(-1) ?? null, over33Ms: intervals.filter(ms => ms > 33).length, over50Ms: intervals.filter(ms => ms > 50).length };
}

/** Only use the deterministic large profile; this command edits and restores one synthetic message. */
export async function benchmarkChat({ url, output, label = 'unlabelled', chrome = process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome') }) {
    if (!url || !output) throw new Error('Provide --url and --output for the large synthetic sandbox.');
    const browser = await launchBrowser(chrome);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const evaluate = async expression => {
        const response = await browser.send('Runtime.evaluate', { expression: `(async()=>(${expression}))()`, returnByValue: true, awaitPromise: true });
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
        return response.result.value;
    };
    try {
        await browser.send('Page.enable'); await browser.send('Runtime.enable');
        await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `import('/scripts/events.js').then(({eventSource,event_types})=>eventSource.on(event_types.APP_READY,()=>window.__sprintChatReady=true));` });
        await browser.send('Page.navigate', { url });
        let ready = false;
        for (let i = 0; i < 900; i++) { if (await evaluate('Boolean(window.__sprintChatReady)')) { ready = true; break; } await sleep(200); }
        if (!ready) throw new Error('APP_READY timeout');
        const opening = await evaluate(`(async()=>{
            const context=SillyTavern.getContext();
            const id=context.characters.findIndex(character=>character.name==='Sprint Character 000');
            if(id<0)throw Error('Large synthetic fixture character missing');
            window.__sprintOriginalChat=context.characters[id].chat;
            const start=performance.now();
            await context.selectCharacterById(id,{switchMenu:false});
            await context.openCharacterChat('Sprint Long Chat');
            const app=await import('/script.js');
            await app.showMoreMessages(2000);
            const end=performance.now();
            const count=document.querySelectorAll('#chat > .mes').length;
            if(SillyTavern.getContext().chat.length!==2000||count!==2000)throw Error('Expected complete 2000-message DOM');
            return {openAndExpandMs:end-start,chatMessages:SillyTavern.getContext().chat.length,domMessages:count,syntheticExtensions:window.__sprintSyntheticExtensions?.length||0,chatRendering:getComputedStyle(document.querySelector('#chat > .mes')).contentVisibility};
        })()`);
        await sleep(1000);
        const scrollRuns = [];
        for (let run = 1; run <= 3; run++) {
            const result = await evaluate(`new Promise(resolve=>{
                const chat=document.querySelector('#chat');chat.scrollTop=0;
                const intervals=[],longTasks=[];let previous,start;
                const observer=new PerformanceObserver(list=>list.getEntries().forEach(e=>longTasks.push({start:e.startTime,duration:e.duration})));
                observer.observe({type:'longtask'});
                requestAnimationFrame(function frame(now){
                    start??=now;if(previous!==undefined)intervals.push(now-previous);previous=now;
                    chat.scrollTop=Math.min(chat.scrollHeight-chat.clientHeight,(now-start)*2.4);
                    if(now-start<8000)requestAnimationFrame(frame);else{observer.disconnect();resolve({intervals,longTasks,durationMs:now-start,scrollTop:chat.scrollTop,scrollHeight:chat.scrollHeight,viewportHeight:chat.clientHeight});}
                });
            })`);
            scrollRuns.push({ run, ...result, frameStats: summarizeFrames(result.intervals), longestTaskMs: Math.max(0, ...result.longTasks.map(task => task.duration)) });
        }
        const interactions = await evaluate(`(async()=>{
            const chat=document.querySelector('#chat');chat.scrollTop=chat.scrollHeight;
            await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
            const reachedBottom=Math.abs(chat.scrollHeight-chat.clientHeight-chat.scrollTop)<3;
            const distant=document.querySelector('#chat > .mes[mesid="1777"]');
            const beforeRect=distant.getBoundingClientRect(),chatRect=chat.getBoundingClientRect();
            const offscreenBeforeFind=beforeRect.bottom<chatRect.top||beforeRect.top>chatRect.bottom;
            const skippedBeforeFind=typeof distant.checkVisibility==='function'?!distant.checkVisibility({contentVisibilityAuto:true}):null;
            const foundFromOffscreen=window.find('SPRINT_0_1777',false,false,true,false,false,false);
            const selectedMessage=window.getSelection()?.anchorNode?.parentElement?.closest('.mes')?.getAttribute('mesid');
            if(!offscreenBeforeFind||!foundFromOffscreen||selectedMessage!=='1777')throw Error('Offscreen browser text find failed');
            // Chrome window.find selects text but does not promise scrolling this nested container.
            distant.scrollIntoView({block:'center'});
            let lastTop,stableFrames=0,visibleAfterJump=false;
            for(let frame=0;frame<120;frame++) {
                await new Promise(requestAnimationFrame);
                const rect=distant.getBoundingClientRect();
                const visible=rect.bottom>chatRect.top&&rect.top<chatRect.bottom;
                stableFrames=visible&&Math.abs(rect.top-lastTop)<0.5?stableFrames+1:0;
                lastTop=rect.top;
                if(stableFrames>=3){visibleAfterJump=true;break;}
            }
            if(!visibleAfterJump)throw Error('Offscreen message jump did not stabilize');
            const target=document.querySelector('#chat > .mes[mesid="999"]');
            target.scrollIntoView({block:'center'});await new Promise(requestAnimationFrame);
            const textFound=target.textContent.includes('SPRINT_0_999');
            const foundWithBrowser=window.find('SPRINT_0_999',false,false,true,false,false,false);
            const context=SillyTavern.getContext();
            const original=context.chat[999].mes;
            if(!original.includes('SPRINT_0_999'))throw Error('Synthetic message marker missing; refusing edit');
            window.__sprintOriginalMessage=original;
            target.querySelector('.mes_edit').click();
            return {reachedBottom,offscreenBeforeFind,skippedBeforeFind,foundFromOffscreen,selectedMessage,visibleAfterJump,textFound,foundWithBrowser,domMessages:document.querySelectorAll('#chat > .mes').length};
        })()`);
        for (let i = 0; i < 100 && !(await evaluate('Boolean(document.querySelector("#curEditTextarea"))')); i++) await sleep(50);
        await evaluate(`(()=>{const field=document.querySelector('#curEditTextarea');if(!field)throw Error('Editor did not open');field.value=window.__sprintOriginalMessage+' SPRINT_EDIT_VERIFIED';field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#chat > .mes[mesid="999"] .mes_edit_done').click();})()`);
        let saved = false;
        for (let i = 0; i < 100; i++) { if (await evaluate(`!document.querySelector('#curEditTextarea') && SillyTavern.getContext().chat[999].mes.endsWith('SPRINT_EDIT_VERIFIED')`)) { saved = true; break; } await sleep(100); }
        if (!saved) throw new Error('Edit did not finish');
        const persisted = await evaluate(`(async()=>{const context=SillyTavern.getContext();await context.saveChat();const response=await fetch('/api/chats/get',{method:'POST',headers:context.getRequestHeaders(),body:JSON.stringify({ch_name:'Sprint Character 000',file_name:'Sprint Long Chat',avatar_url:context.characters[context.characterId].avatar})});if(!response.ok)throw Error('Chat readback failed');const lines=await response.json();return lines.some(message=>message.mes?.endsWith('SPRINT_EDIT_VERIFIED'));})()`);
        if (!persisted) throw new Error('Edited message not persisted');
        const { data } = await browser.send('Page.captureScreenshot', { format: 'png' });
        await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
        await fs.writeFile(output.replace(/\.json$/, '') + '.png', Buffer.from(data, 'base64'));
        await evaluate(`(async()=>{const context=SillyTavern.getContext();context.chat[999].mes=window.__sprintOriginalMessage;await context.saveChat();delete window.__sprintOriginalMessage;await context.openCharacterChat(window.__sprintOriginalChat);delete window.__sprintOriginalChat;})()`);
        const result = { metadata: { label, target: new URL(url).origin, started: new Date().toISOString(), scrollSpeedPixelsPerSecond: 2400, scrollDurationMs: 8000, scrollRuns: 3, description: 'Real upstream 2000-message chat; expand complete DOM, fixed-speed rAF scrolling, browser text find, edit/save/readback/restore. No LLM.' }, opening, scrollRuns, interactions: { ...interactions, editedAndPersisted: persisted, restoredOriginalMessage: true } };
        await fs.writeFile(output, JSON.stringify(result, null, 2) + '\n');
        console.log(JSON.stringify({ opening, frames: scrollRuns.map(run => run.frameStats), interactions: result.interactions }));
        return result;
    } finally {
        try {
            await evaluate(`(async()=>{
                if (!globalThis.SillyTavern) return;
                const context=SillyTavern.getContext();
                if (window.__sprintOriginalMessage && context.chat[999]?.mes?.includes('SPRINT_0_999')) {
                    context.chat[999].mes=window.__sprintOriginalMessage;await context.saveChat();
                }
                if (window.__sprintOriginalChat) await context.openCharacterChat(window.__sprintOriginalChat);
            })()`);
        } finally { await browser.close(); }
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const options = {};
    for (let i = 2; i < process.argv.length; i += 2) {
        const key = process.argv[i].replace(/^--/, '');
        if (!['url', 'output', 'label', 'chrome'].includes(key) || !process.argv[i + 1]) throw new Error('Usage: --url URL --output FILE [--label NAME] [--chrome PATH]');
        options[key] = process.argv[i + 1];
    }
    benchmarkChat(options).catch(error => { console.error(error.message); process.exitCode = 1; });
}
