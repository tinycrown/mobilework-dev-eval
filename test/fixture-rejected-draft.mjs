import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {clearFailedDraft} from '../src/dev-turn.mjs';

export function rejectedDraft({prompt='original draft',restored=prompt,afterSelect,afterDelete,delay=false}={}){
  const workspaceId='ws_fixture',route='#/workspace/ws_fixture/session',actions=[];
  const row={workspaceId};
  const turn={prompt,submitted_at:101,desktop_submit_state:'not-submitted',
    desktop_rejection:{stage:'before-session-create',reason:'model-runtime-stalled'},
    draft_input:{route,started_empty:true,input_completed_at:100}};
  let overlayOpen=true,editorText=delay?'':restored,selected=false;
  const visible={getClientRects:()=>[{}],closest:()=>null};
  const controls=['retry','back-to-edit','issue-report'].map(action=>({...visible,
    getAttribute:()=>action,
    click(){actions.push(action);overlayOpen=false;if(delay)setTimeout(()=>{editorText=restored;},50);},
  }));
  const overlay={...visible,
    getAttribute:name=>name==='data-mw-first-send-terminal'?'before-create':'model-runtime-stalled',
    querySelectorAll:()=>controls};
  const editor={...visible,
    get innerText(){return editorText.replaceAll('\n','\n\n');},
    get textContent(){return editorText.replaceAll('\n','');},
    get childNodes(){
      return editorText.split('\n').map(textContent=>({nodeName:'P',textContent,
        childNodes:[textContent?{nodeName:'SPAN',hasAttribute:k=>k==='data-lexical-text'}:{nodeName:'BR'}]}));
    },
    querySelector:()=>null,contains:node=>node===editor,
    dispatchEvent({key}){
      actions.push(key);
      if(key==='a'){selected=true;afterSelect?.(turn);}
      if(key==='Delete'){editorText='';afterDelete?.(text=>{editorText=text;});}
    },
  };
  const range={selectNodeContents(){},toString:()=>editor.textContent};
  const dom={location:{hash:route},localStorage:{getItem:()=>workspaceId},navigator:{platform:'Linux'},
    KeyboardEvent:class {constructor(_,params){this.key=params.key;}},
    document:{activeElement:editor,querySelector:s=>s.startsWith('[contenteditable')?editor:null,
      querySelectorAll:s=>s.startsWith('[contenteditable')?[editor]:overlayOpen?[overlay]:[],
      createRange:()=>range,getSelection:()=>({rangeCount:+selected,anchorNode:editor,focusNode:editor,getRangeAt:()=>range})}};
  const client={async send(method,{expression}){
    assert.equal(method,'Runtime.evaluate');
    return {result:{value:runInNewContext(expression,dom)}};
  }};
  return {actions,editor,dom,client,turn,row,clear:()=>clearFailedDraft(client,row,turn,new Set([workspaceId]))};
}
