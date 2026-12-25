// Injected once with the send action. Retain no text, prompts or DOM snapshots.
// A frame with a visible bounding box is a proxy for visibility, not a paint timestamp.
export function watchTranscript(key,base,prior) {
  const slot=Symbol.for('mw.eval.transcript');
  globalThis[slot]?.stop();
  if(typeof MutationObserver!=='function'||!document.body)return;
  const panel='[data-session-messages="true"]:not([aria-hidden="true"])';
  const stamps=new Map(),pending=new Map();
  let stopped=false,frame=null;
  const route=()=>location.hash.split('?')[0];
  const inside=node=>node?.closest(panel)&&!node.closest('[aria-hidden="true"]');
  const currentUser=()=>[...document.querySelectorAll(panel+' [data-message-role="user"][data-message-id]')]
    .filter(inside).at(-1)?.dataset.messageId;
  const stampKey=(path,user,id)=>JSON.stringify([path,user,id]);
  const visible=()=>{
    frame=null;
    const path=route(),user=currentUser();
    for(const [k,node] of pending){
      const a=node.closest('[data-message-role="assistant"]');
      if(!node.isConnected||!inside(node)||!a||stampKey(path,user,a.dataset.messageId)!==k)continue;
      const rect=node.getBoundingClientRect();
      const style=getComputedStyle(node);
      if(document.visibilityState==='visible'&&style.visibility==='visible'&&style.display!=='none'&&
        rect.width>0&&rect.height>0&&rect.bottom>0&&rect.top<innerHeight&&rect.right>0&&rect.left<innerWidth)
        stamps.get(k).visible_at??=Date.now();
    }
    pending.clear();
  };
  const observer=new MutationObserver(records=>{
    const path=route();
    if(!path.startsWith(base+'/'))return;
    // React may insert a whole transcript or only update a text node.
    const selector='[data-message-role="assistant"][data-message-id]';
    const candidates=new Set();
    for(const record of records){
      const parent=record.target.nodeType===1?record.target:record.target.parentElement;
      const a=parent?.closest(selector);
      if(a)candidates.add(a);
      for(const el of record.addedNodes){
        if(el.nodeType!==1)continue;
        if(el.matches(selector))candidates.add(el);
        else if(!a)for(const item of el.querySelectorAll(selector))candidates.add(item);
      }
    }
    if(!candidates.size)return;
    const user=currentUser();
    if(!user||prior.includes(user))return;
    for(const a of candidates){
      if(!inside(a)||stamps.size>=512)continue;
      const k=stampKey(path,user,a.dataset.messageId);
      if(stamps.get(k)?.visible_at)continue;
      const node=[...a.querySelectorAll('.markdown-content.prose')].find(n=>inside(n)&&n.textContent?.trim());
      if(!node)continue;
      if(!stamps.has(k))stamps.set(k,{dom_at:Date.now()});
      pending.set(k,node);
    }
    if(frame===null&&pending.size)frame=requestAnimationFrame(visible);
  });
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    observer.disconnect();
    clearTimeout(expiry);
    if(frame!==null)cancelAnimationFrame(frame);
    pending.clear();
    if(globalThis[slot]?.key===key)delete globalThis[slot];
  };
  const expiry=setTimeout(stop,35*60_000);
  globalThis[slot]={key,stop,read:(path,user,id)=>stamps.get(stampKey(path,user,id))};
  observer.observe(document.body,{subtree:true,childList:true,characterData:true});
}

export function readTranscriptStamp(key,route,user,id) {
  const watch=globalThis[Symbol.for('mw.eval.transcript')];
  if(watch?.key!==key||!key)return;
  const stamp=watch.read(route,user,id);
  if(stamp)return {...stamp,route,user,id};
}

export function retainTranscriptStamp(turn,stamp,route,assistantId) {
  if(!stamp||!assistantId||stamp.id!==assistantId||!turn.messageID||stamp.user!==turn.messageID||
    stamp.route!==route||!Number.isFinite(stamp.dom_at)||!(stamp.dom_at>=turn.submitted_at))return;
  const value={assistant_id:assistantId,user_id:turn.messageID,dom_at:stamp.dom_at};
  if(Number.isFinite(stamp.visible_at)&&stamp.visible_at>=stamp.dom_at)value.visible_at=stamp.visible_at;
  turn.transcript_timing=value;
}

// Keep a single synchronous read in flight after the soft deadline. No click,
// approval, change of route or resend is ever replayed through this path.
export async function retainedRead(turn,kind,read,{softMs=5000,hardMs=35000}={}) {
  const start=Date.now();
  let event;
  const timer=setTimeout(()=>{
    event={kind,started_at:start,soft_ms:softMs,status:'pending'};
    (turn.slow_dom_reads??=[]).push(event);
  },softMs);
  try{
    const result=await read(hardMs);
    if(event)event.status='returned';
    return result;
  }catch(error){
    if(event)event.status=error.code==='CDP_TIMEOUT'?'expired':'interrupted';
    throw error;
  }finally{
    clearTimeout(timer);
    if(event)event.elapsed_ms=Date.now()-start;
  }
}
