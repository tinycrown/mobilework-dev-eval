// Serialized into the QA renderer. Keep this function self-contained.
export async function leftSidebarState(desired = null) {
  const visible = el => el.getClientRects().length && !el.closest('[aria-hidden="true"],[data-closed]');
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
  if (document.hidden || dialogs.length || document.querySelector('mask[id^="home-guide-"]')) {
    throw Error('QA 窗口隐藏或存在引导、弹窗，请在可见的空闲会话页采样');
  }
  const selector = '[data-slot="sidebar"][data-side="left"][data-state]';
  const read = () => {
    const slots = document.querySelectorAll(selector);
    if (slots.length !== 1 || !['expanded', 'collapsed'].includes(slots[0].dataset.state)) {
      throw Error('无法唯一识别桌面左侧栏');
    }
    return slots[0].dataset.state;
  };
  const before = read();
  if (!desired || desired === before) return before;
  const buttons = desired === 'collapsed'
    ? 'button[aria-label="收起侧边栏"],button[aria-label="Collapse sidebar" i]'
    : 'button[aria-label="展开侧边栏"],button[aria-label="Expand sidebar" i]';
  // Collapsing translates the old header outside the viewport. Both it and
  // the new header still have a nonempty layout rect and the same aria-label.
  const choices = [...document.querySelectorAll(buttons)].filter(el => {
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!hit && el.contains(hit);
  });
  if (choices.length !== 1 || choices[0].disabled || choices[0].getAttribute('aria-disabled') === 'true') {
    throw Error('没有唯一可用的左侧栏切换按钮');
  }
  choices[0].click();
  const deadline = performance.now() + 2000;
  do {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (read() === desired) {
      // The desktop sidebar has a 200 ms width transition.
      await new Promise(resolve => setTimeout(resolve, 250));
      if (read() === desired) return desired;
    }
  } while (performance.now() < deadline);
  throw Error('左侧栏未切换到 ' + desired + '，请检查新手引导及窗口布局');
}

export function expectedWorkspaces(inventory, expectedCount) {
  const items = inventory?.items ?? inventory?.workspaces;
  const ids = Array.isArray(items) ? items.map(item => item?.id) : [];
  if (!ids.length || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length ||
      (expectedCount != null && ids.length !== expectedCount)) {
    throw Error(`工作区清单无效或数量不符，期望 ${expectedCount ?? '非空且唯一'}，实际 ${ids.length}`);
  }
  return ids.sort();
}

export async function withSidebarRestored(initial, run, restore) {
  let failure;
  try {
    return await run();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (await restore(initial) !== initial) throw Error('恢复后的左侧栏状态不匹配');
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], '侧栏探测与恢复均失败');
      throw error;
    }
  }
}
