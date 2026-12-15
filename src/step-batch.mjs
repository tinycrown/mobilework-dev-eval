import { setTimeout as delay } from 'node:timers/promises';

// Runs in the isolated renderer. Only the fixed command names below cross the bridge.
function pageProbe(command) {
  const all = (root,selector) => [...(root?.querySelectorAll(selector) || [])];
  const text = node => node?.innerText?.trim() || '';
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const button = (root,label) => all(root,'button').find(b => text(b) === label && visible(b));
  const checked = b => b?.getAttribute('aria-checked') === 'true';
  const cards = all(document,'article[data-automation-job-id]').filter(visible);
  const bar = document.querySelector('[data-testid="automation-batch-bar"]');
  const dialog = document.querySelector('[role="dialog"],[role="alertdialog"]');
  const header = document.querySelector('header');
  const boxes = cards.map(card => card.querySelector('[role="checkbox"]'));
  const enabled = cards.map(card => checked(card.querySelector('[role="switch"]')));
  const remove = button(bar,'删除');
  if (window.stepMutation) throw Error('页面尝试写入，夹具已拦截');
  if (command) {
    const commands = {
      manage:button(header,'批量管理'), first:boxes[enabled.indexOf(true)],
      all:button(bar,'全选'), exit:button(bar,'退出'), cancel:button(dialog,'取消'),
      prompt:remove
    };
    if (dialog && command !== 'cancel') throw Error('存在未关闭的对话框');
    if (command === 'prompt' && (boxes.filter(checked).length !== 1 || !checked(boxes[enabled.indexOf(true)])))
      throw Error('只允许查看选中一个启用任务时的确认提示');
    const target = commands[command];
    if (!visible(target) || target.disabled) throw Error('目标不可操作 ' + command);
    target.scrollIntoView({block:'nearest'});
    const rect = target.getBoundingClientRect();
    if (!target.contains(document.elementFromPoint(rect.x+rect.width/2, rect.y+rect.height/2)))
      throw Error('目标被遮挡 ' + command);
    target.click();
    return;
  }
  return {
    tab:text(header?.querySelector('[role="tab"][aria-selected="true"]')),
    jobs:cards.map(c => c.dataset.automationJobId), enabled, batch:visible(bar),
    bar:text(bar), below:!!bar && bar.getBoundingClientRect().top >= header.getBoundingClientRect().bottom,
    allChecked:checked(bar?.querySelector('[role="checkbox"]')),
    selected:boxes.filter(checked).length,
    deleteDisabled:remove?.disabled ?? null,
    deleteColor:remove && getComputedStyle(remove).backgroundColor,
    exit:!!button(bar,'退出'), selectAll:!!button(bar,'全选'),
    boxes:boxes.map((b,i) => {
      if (!visible(b)) return null;
      const r = b.getBoundingClientRect(), parent = cards[i].getBoundingClientRect();
      const radius = getComputedStyle(b).borderTopLeftRadius;
      return { width:r.width, height:r.height, radius, checked:checked(b),
        upperLeft:r.left < parent.left+parent.width/2 && r.top < parent.top+parent.height/2,
        round:r.width > 0 && r.width === r.height && parseFloat(radius) >= (radius.endsWith('%') ? 50 : r.width/2) };
    }),
    dialog:dialog ? { title:dialog.getAttribute('aria-label'),
      content:all(dialog,'span').filter(n=> !n.children.length && !n.closest('button')).map(text).join(''),
      cancel:!!button(dialog,'取消'), buttons:all(dialog,'button').map(text) } : null
  };
}

const normalize = text => text.replace(/\s/g,'').replaceAll('?','？');
function isMuted(color) {
  const rgb = color?.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1).map(Number);
  return rgb && Math.max(...rgb)-Math.min(...rgb) <= 25;
}
export async function runBatchSteps(row, {evaluate, capture}) {
  const probe = (command = null) => evaluate('(' + pageProbe.toString() + ')(' + JSON.stringify(command) + ')');
  const wait = async (predicate, label) => {
    const end = Date.now()+4000;
    do {
      const state = await probe();
      if (predicate(state)) return state;
      await delay(50);
    } while (Date.now() < end);
    throw Error('页面未达到预期状态 ' + label);
  };
  const result = { ...row, status:'blocked', execution:'blocked', checks:[], startedAt:new Date().toISOString(),
    stepsResult:row.plan.map(step => ({...step,status:'not_run',observations:[],assertions:[]})) };
  let current;
  try {
    const initial = await wait(s => s.jobs.length && s.tab === '定时任务','定时任务列表就绪');
    result.preflight = initial;
    if (initial.batch || initial.jobs.length !== 3 || new Set(initial.jobs).size !== 3 ||
        !initial.jobs.every(id => /^qa-[012]$/.test(id)) || !initial.enabled.includes(true))
      throw Error('隔离任务列表或启用状态不符合前置条件');
    const check = (label, passed, kind='功能') => {
      const item = {step:current.n, label, kind, passed:!!passed};
      current.assertions.push(item);
      result.checks.push(item);
    };
    const record = async (name, screenshot=false) => {
      await delay(100);
      const state = await probe();
      const image = screenshot ? await capture(current.n + '-' + name + '.png') : null;
      current.observations.push({name, state, image});
      return state;
    };
    const countIs = (s,n) => s.selected === n && normalize(s.bar).includes('已选'+n+'项') &&
      s.allChecked === (n === initial.jobs.length) && s.deleteDisabled === (n === 0);
    const click = async key => { await probe(key); await delay(60); };
    const ensureClear = async () => {
      const state = await probe();
      if (state.selected === initial.jobs.length) await click('all');
      else if (state.selected === 1 && state.boxes[state.enabled.indexOf(true)]?.checked) await click('first');
      if ((await probe()).selected) throw Error('无法清空勾选');
    };
    for (current of result.stepsResult) {
      current.startedAt = new Date().toISOString();
      current.status = 'running';
      switch (current.action) {
        case 'enter': {
          await click('manage');
          const s = await record('batch',true);
          check('批量栏位于工具条下方，显示全选、已选数量、删除、退出',s.batch && s.below && s.selectAll && s.exit && countIs(s,0));
          check('每张任务卡左上角均有勾选框',s.boxes.length === initial.jobs.length && s.boxes.every(b => b?.upperLeft));
          if (current.expected.includes('圆形')) check('勾选框为圆形',s.boxes.length && s.boxes.every(b=>b?.round),'外观');
          break;
        }
        case 'selectOne': {
          await click('first');
          const one = await record('one',true);
          check('单选启用任务并更新数量与删除状态',countIs(one,1) && one.boxes[one.enabled.indexOf(true)]?.checked);
          break;
        }
        case 'select':
        case 'selectAll': {
          const empty = await record('before-all');
          if (!empty.selected) check('零选中时删除不可点击', countIs(empty,0));
          if (current.action === 'select') {
            await click('first');
            const one = await record('one',true);
            check('单选一项，数量与删除状态联动',countIs(one,1) && one.boxes[one.enabled.indexOf(true)]?.checked);
            if (current.expected.includes('置灰')) check('禁用时删除按钮为灰色且与可点击时颜色不同',
              isMuted(empty.deleteColor) && empty.deleteColor !== one.deleteColor,'外观');
          }
          await click('all');
          const all = await record('all',true);
          check('全选覆盖全部任务，数量与勾选一致', countIs(all,initial.jobs.length) && all.boxes.every(b=>b?.checked));
          break;
        }
        case 'deletePrompt': {
          if (current.text.includes('勾选')) {
            await ensureClear();
            await click('first');
          }
          const one = await record('enabled');
          check('只选中一个启用的任务',countIs(one,1) && one.boxes[one.enabled.indexOf(true)]?.checked);
          await click('prompt');
          await wait(s=>s.dialog,'删除确认框');
          const {dialog} = await record('confirm',true);
          check('展示二次确认，可取消',dialog.cancel && dialog.buttons.some(t => /确认|确定|删除/.test(t)));
          const expected = current.expected.split(/[：:]/)[1];
          if (expected) {
            check('提示包含任务数、永久删除和停止后续运行',
              /删除选中的1个任务？/.test(normalize(dialog.content)) && /永久删除.*停止.*后续运行/.test(dialog.content));
            check('确认框文案与用例逐字一致（忽略空白与数量占位）',
              normalize(dialog.content) === normalize(expected).replace(/[xX]/,'1'),'文案');
          }
          await click('cancel');
          await wait(s=>!s.dialog,'取消删除');
          const after = await record('cancel');
          check('取消后任务列表未变',after.batch && after.jobs.join() === initial.jobs.join());
          break;
        }
        case 'exit': {
          for (const key of (current.text.includes('批量管理') || current.expected.includes('批量管理')) ? ['exit','manage'] : ['exit']) {
            if (!(await probe()).selected) await click('first');
            const before = await probe();
            await click(key);
            const out = await record('exit-'+key,true);
            await click('manage');
            const reentry = await record('reentry-'+key);
            check((key === 'exit'?'退出':'再次点击批量管理')+'后清空勾选',
              before.selected>0 && !out.batch && !out.boxes.some(Boolean) && reentry.batch && countIs(reentry,0));
          }
          await click('exit');
          break;
        }
        default: throw Error('未注册动作');
      }
      current.status = current.assertions.every(a=>a.passed) ? 'passed':'failed';
      current.endedAt = new Date().toISOString();
    }
    result.execution = 'completed';
    result.status = result.checks.length && result.checks.every(a=>a.passed) ? 'passed':'failed';
  } catch (error) {
    result.error = error.message;
    if (current) {
      current.status = 'blocked';
      current.endedAt = new Date().toISOString();
    }
    result.failureImage = await capture('blocked.png').catch(()=>null);
  }
  result.endedAt = new Date().toISOString();
  return result;
}
