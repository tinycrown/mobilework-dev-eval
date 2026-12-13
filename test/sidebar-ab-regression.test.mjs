import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { expectedWorkspaces, leftSidebarState, withSidebarRestored } from '../src/sidebar-probe-checks.mjs';

test('sidebar A/B validates the full expected workspace inventory', () => {
  const items = [{ id: 'ws_b' }, { id: 'ws_a' }];
  assert.deepEqual(expectedWorkspaces({ items }, 2), ['ws_a', 'ws_b']);
  assert.deepEqual(expectedWorkspaces({ workspaces: items }), ['ws_a', 'ws_b']);
  for (const list of [[], [items[0]], [items[0], items[0]], [{}, items[1]]]) {
    assert.throws(() => expectedWorkspaces({ items: list }, 2), /工作区清单/);
  }
});

test('serialized left sidebar check rejects guide and ambiguous controls, ignores right panel', async () => {
  const left = { dataset: { state: 'expanded' } };
  const visible = { getClientRects: () => [1], closest: () => null };
  const toggle = { ...visible, getAttribute: () => null, contains: x => x === toggle,
    getBoundingClientRect: () => ({x:20,y:46,width:16,height:16}),
    click: () => { left.dataset.state = left.dataset.state === 'collapsed' ? 'expanded' : 'collapsed'; } };
  let dialogs = [visible], buttons = [toggle, toggle];
  const document = {
    elementFromPoint: x => x > 0 ? toggle : null,
    querySelector: () => null,
    querySelectorAll: selector => {
      if (selector === '[role="dialog"]') return dialogs;
      if (selector.includes('[data-side="left"]')) return [left];
      if (selector.includes('收起侧边栏') || selector.includes('展开侧边栏')) return buttons;
      throw Error('Unexpected selector ' + selector);
    },
  };
  const check = runInNewContext('(' + leftSidebarState + ')', { document, performance, setTimeout: queueMicrotask });
  await assert.rejects(check('collapsed'), /引导/);
  dialogs = [];
  await assert.rejects(check('collapsed'), /唯一可用/);
  assert.equal(await check(), 'expanded');
  buttons = [toggle];
  assert.equal(await check('collapsed'), 'collapsed');
  buttons = [{ ...toggle, getBoundingClientRect: () => ({x:-32,y:8,width:16,height:16}) }, toggle];
  assert.equal(await check('expanded'), 'expanded');
});

test('sidebar A/B requires successful restoration and preserves any original failure', async () => {
  const run = (sample, restore) => withSidebarRestored('expanded', sample, restore);
  assert.equal(await run(() => 8, initial => initial), 8);
  await assert.rejects(run(() => 8, () => 'collapsed'), /恢复后的左侧栏状态不匹配/);
  const first = Error('probe failed'), last = Error('restore failed');
  await assert.rejects(run(() => { throw first; }, () => { throw last; }), error => {
    assert.deepEqual(error.errors, [first, last]);
    return true;
  });
});
