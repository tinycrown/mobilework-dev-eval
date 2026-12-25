import {setTimeout as sleep} from 'node:timers/promises';
import {evaluate} from './lib-cdp.mjs';

// The action is CSS hover-only in 1.3. Never bypass product hit testing or click here.
export function workspaceHitPoint(route,id) {
  if(location.hash.split('?')[0]!==route)return null;
  const item=document.getElementById(id);
  if(!item?.closest('[data-testid="workspace-scroll"]'))return null;
  const header=item.querySelector('[data-workspace-row-header]');
  if(!header)return null;
  header.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
  const {left,top,width,height}=header.getBoundingClientRect();
  const x=left+width/2,y=top+height/2;
  return width && height && header.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
}
export async function revealWorkspaceAction(client,signal,route,id) {
  signal.throwIfAborted();
  const point=await evaluate(client,'('+workspaceHitPoint+')('+JSON.stringify(route)+','+JSON.stringify(id)+')',{signal});
  if(!Number.isFinite(point?.x)||!Number.isFinite(point?.y))return false;
  await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y},{signal});
  await sleep(60,undefined,{signal});
  return true;
}

// Serialized for execution in the target route. Only an exact, unique, enabled option is selectable.
export function modelMenu(action,name) {
  const visible=e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden' &&
    !e.closest('[aria-hidden="true"]');
  const triggers=[...document.querySelectorAll('button[aria-expanded]')].filter(b=>visible(b)&&!b.disabled&&
    [b.getAttribute('aria-label'),b.title].some(v=>v===name||/^(自动|切换模型|更换模型|模型[：:]|GLM-|DeepSeek-)/i.test(v??'')));
  if(triggers.length!==1)return null;
  const trigger=triggers[0],open=trigger.getAttribute('aria-expanded')==='true';
  const selected=[trigger.getAttribute('aria-label'),trigger.title,trigger.innerText]
    .some(v=>v===name||v==='模型：'+name||v==='模型: '+name);
  const owner=trigger.getAttribute('aria-controls');
  const options=open?[...document.querySelectorAll('[role=listbox] [data-slot=command-item]')].filter(el=>
    visible(el)&&(!owner||document.getElementById(owner)?.contains(el))&&
    el.innerText.split('\n')[0].trim()===name&&el.getAttribute('aria-disabled')!=='true'&&
    (!el.hasAttribute('data-disabled')||el.getAttribute('data-disabled')==='false')):[];
  if(action==='select'){
    if(options.length!==1)return false;
    if(options[0].getAttribute('data-checked')!=='true')options[0].click();
    return true;
  }
  if((action==='open'&&!open)||(action==='close'&&open))trigger.click();
  return {selected,open,unique:options.length===1};
}

export function modelBinding(turn) {
  const selected=turn.model_control?.requested??null;
  const requested=turn.requested_model?.modelID??null;
  const actual=[...new Set((turn.steps??[]).map(s=>s.model).filter(Boolean))];
  const status=!selected?'default':!turn.model_control.verified_at||!actual.length||turn.steps.some(s=>!s.model)?'unverified':
    actual.length===1&&actual[0]===selected&&(!requested||requested===selected)?'matched':'mismatch';
  return {selected,requested,actual,status};
}

export async function chooseModel(name,{read,act,wait}) {
  const status=()=>read(modelMenu,'status',name);
  const before=await wait(status,'未找到唯一模型入口');
  if(!before.selected){
    if(before.open)throw Error('已有打开的模型菜单，未改变选择');
    try{
      await act(modelMenu,'open',name);
      await wait(async()=>(await status())?.unique,'未找到唯一可用模型 '+name);
      if(!await act(modelMenu,'select',name))throw Error('模型选项已变化');
    }finally{
      await act(modelMenu,'close',name);
    }
  }
  await wait(async()=>{const s=await status();return s?.selected&&!s.open;},'无法确认所选模型 '+name);
  return {requested:name,verified_at:Date.now(),changed:!before.selected};
}
