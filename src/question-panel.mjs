// Serialized into the renderer. Caller must bind the pending question to the
// current tool call first: QuestionPanel does not expose request IDs in its DOM.
export function driveQuestionPanel({route,index,total,question,action,owner}) {
  if(!/^#\/workspace\/[^/?#]+\/session\/[^/?#]+$/.test(route) || location.hash.split('?')[0]!==route)
    return {status:'route-mismatch'};
  if(!Number.isInteger(index) || !Number.isInteger(total) || index<0 || index>=total)
    return {status:'page-mismatch'};
  if(!['select','send','verify-reject'].includes(action) || (action==='send' && question?.multiple!==true))
    return {status:'invalid-action'};
  if(typeof question?.question!=='string' || !question.question.trim())return {status:'question-mismatch'};
  const labels=Array.isArray(question.options) ? question.options.map(o=>o?.label) : [];
  if(!labels.length || labels.some(label=>typeof label!=='string' || !label.trim()) ||
    new Set(labels.map(label=>label.trim())).size!==labels.length)return {status:'options-mismatch'};

  const visible=el=>{
    if(!el || el.closest('[hidden],[inert],[aria-hidden="true"]') ||
      !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))return false;
    const box=el.getBoundingClientRect();
    return box.width>0 && box.height>0;
  };
  const all=(root,selector)=>[...root.querySelectorAll(selector)];
  if (owner && ((localStorage.getItem('mobilework.react.activeWorkspace') ?? localStorage.getItem('openwork.react.activeWorkspace'))!==owner.workspaceId ||
      all(document,'[data-session-messages="true"] [data-message-role="user"][data-message-id]').filter(visible).at(-1)?.dataset.messageId!==owner.userId))
    return {status:'route-mismatch'};
  if(all(document,'[data-permission-request-id],[data-sandbox-approval-id],[data-testid="sandbox-approval-panel"],[role="dialog"],dialog[open]').some(visible))
    return {status:'blocked'};
  const panels=all(document,'div[class*="--mw-question-panel-border"]').filter(visible);
  if(panels.length!==1)return {status:panels.length ? 'ambiguous' : 'not-ready'};
  const [panel]=panels;
  const [header,body]=panel.children;
  if(!header || !body || panel.children.length!==2)return {status:'not-ready'};
  const close=header.querySelector('button[aria-label="关闭"],button[aria-label="Close"]');
  const stop=body.querySelector('button[aria-label="停止本次任务"],button[aria-label="Stop this task"]');
  if(!visible(close) || !visible(stop) || close.disabled)return {status:'not-ready'};
  const prev=header.querySelector('button[aria-label="上一题"],button[aria-label="Previous"]');
  const next=header.querySelector('button[aria-label="下一题"],button[aria-label="Next"]');
  const page=prev?.nextElementSibling;
  if(total===1 ? prev || next : !visible(prev) || !visible(next) || !visible(page) ||
    page.nextElementSibling!==next || page.textContent.trim()!==String(index+1)+'/'+total ||
    prev.disabled!==(index===0) || next.disabled!==(index===total-1))return {status:'page-mismatch'};
  const title=header.querySelector(':scope > div:first-child > span');
  // The expanded title may contain a nested collapse button.
  if(!visible(title) || title.firstChild?.nodeValue!==question.question)return {status:'question-mismatch'};
  if(all(body,'input').some(input=>input.value!=='' || input===document.activeElement))return {status:'user-input'};

  const buttons=all(body,'button').filter(b=>b.querySelector(':scope > span:nth-child(2)'));
  if(buttons.length!==labels.length)return {status:'options-mismatch'};
  const checked=[];
  for(const [i,button] of buttons.entries()){
    const [prefix,label]=button.children;
    if(!visible(button) || !visible(label) || prefix.tagName!=='SPAN' || label.textContent!==labels[i])
      return {status:'options-mismatch'};
    // Hover styling is identical to selection. Only the first span's Check
    // icon represents a selected checkbox. Radio rows have a numeric prefix.
    if(question.multiple){
      if(prefix.textContent.trim())return {status:'options-mismatch'};
      if(prefix.querySelector('svg.lucide-check'))checked.push(i);
      else if(prefix.children.length)return {status:'options-mismatch'};
    }else if(prefix.children.length || prefix.textContent.trim()!==String(i+1))return {status:'options-mismatch'};
  }
  if(checked.some(i=>i!==0) || (action!=='send' && checked.length))return {status:'user-input'};
  // The close control commits a reply. The stop control aborts the whole task.
  if(action==='verify-reject')return {status:total===1 && index===0?'verified':'invalid-action'};
  let target=buttons[0];
  if(action==='send'){
    if(checked.length!==1)return {status:'not-ready'};
    const send=all(body,'span[aria-hidden="false"] > button').filter(b=>['发送','Send'].includes(b.textContent.trim()));
    if(send.length!==1)return {status:send.length ? 'ambiguous' : 'not-ready'};
    [target]=send;
  }
  if(!visible(target) || target.disabled || target.tabIndex<0 || target.closest('[aria-disabled="true"]'))
    return {status:'not-ready'};
  const box=target.getBoundingClientRect();
  if(!target.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)))return {status:'not-ready'};
  const clicked_at=Date.now();
  target.click();
  return {status:'clicked',clicked_at};
}
