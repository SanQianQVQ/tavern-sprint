const TEXT_LIMIT = 256 * 1024;
const FILE_LIMIT = 4 * 1024 * 1024;
const requestFields = ['prompt','input','messages','model','temperature','top_p','top_k','min_p','max_tokens','max_new_tokens','max_length','max_context_length','stream','stop','stop_sequence','seed','frequency_penalty','presence_penalty','repetition_penalty','chat_completion_source'];
const cardFields = ['name','description','personality','scenario','first_mes','mes_example','creator_notes','system_prompt','post_history_instructions','alternate_greetings','tags','creator','character_version'];
const messageFields = ['name','mes','is_user','is_system','send_date','swipes','swipe_id'];
function pick(value, keys) { return Object.fromEntries(keys.filter(key=>value?.[key] !== undefined).map(key=>[key,value[key]])); }
// Copy known fields only. Nested chat-completion messages allow text content, not attachments or headers.
function bounded(value, budget = {left:FILE_LIMIT,truncated:false}, depth = 0) {
    if (depth > 8 || budget.left <= 0) { budget.truncated = true; return null; }
    if (typeof value === 'string') { const limit=Math.min(TEXT_LIMIT,budget.left); const bytes=new TextEncoder().encode(value); const text=bytes.length>limit?new TextDecoder().decode(bytes.subarray(0,limit)):value; budget.left-=Math.min(bytes.length,limit); if(bytes.length>limit)budget.truncated=true; return text; }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || value === null) return value;
    if (Array.isArray(value)) {
        const output=[];for(const item of value.slice(0,2000)){ if(budget.left<=0)break; output.push(bounded(item,budget,depth+1)); }
        if(output.length<value.length)budget.truncated=true;return output;
    }
    if (value && typeof value === 'object') {
        const output={};
        for(const [key,item] of Object.entries(value)) {
            if (!['role','content','name','type','text',...requestFields,...cardFields,...messageFields].includes(key)) continue;
            output[key]=bounded(item,budget,depth+1);
        }
        return output;
    }
    return null;
}
function copy(value) { const budget={left:FILE_LIMIT,truncated:false}; const data=bounded(value,budget);return {data,truncated:budget.truncated}; }

/** Native generation hooks only: no fetch/console monkey patches, no retroactive body capture. */
export function createDebugContext({getContext,onReset = ()=>{},onChange = ()=>{}}) {
    const source = getContext?.()?.eventSource, types = getContext?.()?.eventTypes || {};
    let recording=false, entries=[], dropped=0, startedAt=null;
    const subscriptions=[];
    function setRecording(enabled) {
        for(const [event,handler] of subscriptions)source.removeListener(event,handler);
        subscriptions.length=0;recording=false;entries=[];dropped=0;startedAt=null;
        if(enabled && source?.on && source?.removeListener) {
            for(const name of ['GENERATE_AFTER_DATA','CHAT_COMPLETION_SETTINGS_READY']) {
                if(!types[name])continue;
                const handler=(payload,dryRun)=>{
                    if(dryRun === true)return;
                    const copied=copy(pick(payload,requestFields));
                    entries.push({time:new Date().toISOString(),event:name,payload:copied.data,truncated:copied.truncated});
                    // At most 10 records and 4 MiB of serialized payloads in memory.
                    while(entries.length>10 || new TextEncoder().encode(JSON.stringify(entries)).length>FILE_LIMIT) {entries.shift();dropped++;}
                    onChange();
                };
                source.on(types[name],handler);subscriptions.push([types[name],handler]);
            }
            recording=subscriptions.length>0;if(recording)startedAt=new Date().toISOString();
        }
        onChange();return recording;
    }
    const reset=()=>{setRecording(false);onReset();};
    if(source?.on && source?.removeListener && types.CHAT_CHANGED)source.on(types.CHAT_CHANGED,reset);
    return {
        setRecording, get count(){return entries.length;}, get recording(){return recording;},
        collect(options) {
            const context=getContext?.() || {}, files={};
            if(options.chat) {
                const messages=Array.isArray(context.chat)?context.chat:[];
                const copied=copy(messages.slice(0,2000).map(message=>pick(message,messageFields)));
                if(messages.length>2000)copied.truncated=true;
                files['chat.json']={messages:copied.data,totalMessages:messages.length,truncated:copied.truncated};
            }
            if(options.character) {
                const card=context.characters?.[context.characterId];
                const copied=copy({...pick(card,cardFields),...pick(card?.data,cardFields)});
                files['character.json']={available:Boolean(card),shallow:card?.shallow === true,card:copied.data,truncated:copied.truncated};
            }
            if(options.requests)files['requests.json']={recording,startedAt,dropped,entries:structuredClone(entries)};
            return files;
        },
        dispose(){setRecording(false);if(types.CHAT_CHANGED)source?.removeListener?.(types.CHAT_CHANGED,reset);},
    };
}
