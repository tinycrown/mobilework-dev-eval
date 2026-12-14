export function install(key, lifetimeMs) {
  if (document.hidden || location.hash.startsWith('#/login') ||
      document.querySelector('button[aria-label="停止"]') ||
      document.querySelector('[contenteditable=true][data-lexical-editor=true]')?.innerText.trim()) throw Error('QA window not ready');
  const events=[];
  const stamp=(kind,data={})=>events.push({at:performance.timeOrigin+performance.now(),kind,...data});
  const selector='[role="progressbar"][aria-valuetext]';
  let active=false, last=null, node;
  const scan=()=>{
    const bar=document.querySelector('[role="status"] '+selector+', [role="alert"] '+selector);
    node=bar;
    const label=bar?.getAttribute('aria-valuetext')||null;
    if (label===last) return;
    last=label;
    stamp(label?'step':'dismiss',{label:label?.slice(0,90)??null});
    if(!label)obs.disconnect();
  };
  const obs=new MutationObserver(changes=>{
    if (!active) return;
    for (const change of changes) {
      if (change.type==='attributes'||(node&&!node.isConnected) ||
          (!node && Array.from(change.addedNodes).some(n=>n.nodeType===1&&(n.matches(selector)||n.querySelector(selector))))) {
        scan();break;
      }
    }
  });
  const click=e=>{
    if (!e.target.closest?.('button[aria-label="运行任务"]')) return;
    active=true;
    stamp('click',{visible:!document.hidden});
    scan();
  };
  const route=()=>{if(active) stamp('route',{session:location.hash.includes('/session/')})};
  const visibility=()=>stamp('visibility',{visible:!document.hidden});
  obs.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-valuetext']});
  document.addEventListener('click',click,true);
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('hashchange',route);
  let timer;
  window[key]=()=>{
    clearTimeout(timer);
    obs.disconnect();
    document.removeEventListener('click',click,true);
    document.removeEventListener('visibilitychange',visibility);
    window.removeEventListener('hashchange',route);
    delete window[key];
    return events;
  };
  window[key].mark=phase=>stamp("phase",{phase});
  if(lifetimeMs)timer=setTimeout(window[key],lifetimeMs);
  return true;
}
