import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPeriodicWorkspaces, filterRemovableQaWorkspaces, promptAndCleanWorkspaces } from '../src/workspace-cleanup-prompt.mjs';

test('filterRemovableQaWorkspaces only selects local non-default QA workspaces', () => {
  const items = [
    { id: 'ws-default', name: 'QA 默认区', isDefault: true, workspaceType: 'local', path: '/a' },
    { id: 'ws-personal', name: '我的工作区', isDefault: false, workspaceType: 'local', path: '/b' },
    { id: 'ws-remote', name: 'QA 远程测试', isDefault: false, workspaceType: 'remote', path: '/c' },
    { id: 'ws-qa-1', name: 'QA SES-02', isDefault: false, workspaceType: 'local', path: '/d' },
    { id: 'ws-qa-2', name: 'QA History 01', isDefault: false, workspaceType: 'local', path: '/e' },
  ];
  const filtered = filterRemovableQaWorkspaces(items);
  assert.deepEqual(filtered.map(x => x.id), ['ws-qa-1', 'ws-qa-2']);
});

test('promptAndCleanWorkspaces skips prompt when no QA workspaces exist', async () => {
  let asked = false;
  const res = await promptAndCleanWorkspaces({
    client: {
      listQaWorkspaces: async () => ({ total: 1, qaWorkspaces: [] }),
      removeQaWorkspaces: async () => assert.fail('should not remove'),
    },
    isInteractive: true,
    ask: async () => { asked = true; return 'y'; },
    log: () => {},
  });
  assert.equal(asked, false);
  assert.equal(res.action, 'none');
});

test('promptAndCleanWorkspaces prompts interactively and cleans only on confirmation', async () => {
  const removedBatches = [];
  const qaWorkspaces = [
    { id: 'ws-qa-1', name: 'QA 01', path: '/tmp/1' },
    { id: 'ws-qa-2', name: 'QA 02', path: '/tmp/2' },
  ];
  const client = {
    listQaWorkspaces: async () => ({ total: 3, qaWorkspaces }),
    removeQaWorkspaces: async ids => {
      removedBatches.push(ids);
      return { removed: ids.length, failed: 0 };
    },
  };

  const kept = await promptAndCleanWorkspaces({
    client,
    isInteractive: true,
    ask: async () => '',
    log: () => {},
  });
  assert.equal(kept.action, 'kept');
  assert.equal(removedBatches.length, 0);

  const cleaned = await promptAndCleanWorkspaces({
    client,
    isInteractive: true,
    ask: async () => 'y',
    log: () => {},
  });
  assert.equal(cleaned.action, 'cleaned');
  assert.equal(cleaned.removed, 2);
  assert.deepEqual(removedBatches, [['ws-qa-1', 'ws-qa-2']]);
});

test('promptAndCleanWorkspaces respects CLI flags and non-interactive terminals', async () => {
  let removed = 0;
  const client = {
    listQaWorkspaces: async () => ({
      total: 5,
      qaWorkspaces: [{ id: 'ws-qa-1', name: 'QA 01', path: '/tmp/1' }],
    }),
    removeQaWorkspaces: async ids => {
      removed += ids.length;
      return { removed: ids.length, failed: 0 };
    },
  };

  const nonInteractive = await promptAndCleanWorkspaces({
    client,
    isInteractive: false,
    ask: async () => assert.fail('non-interactive must not prompt'),
    log: () => {},
  });
  assert.equal(nonInteractive.action, 'skipped-noninteractive');
  assert.equal(removed, 0);

  const forcedKeep = await promptAndCleanWorkspaces({
    client,
    config: { cleanWorkspaces: false },
    isInteractive: true,
    ask: async () => assert.fail('keep flag must not prompt'),
    log: () => {},
  });
  assert.equal(forcedKeep.action, 'skipped-by-flag');

  const forcedClean = await promptAndCleanWorkspaces({
    client,
    config: { cleanWorkspaces: true },
    isInteractive: false,
    ask: async () => assert.fail('clean flag must not prompt'),
    log: () => {},
  });
  assert.equal(forcedClean.action, 'cleaned');
  assert.equal(removed, 1);
});

test('cleanPeriodicWorkspaces removes QA workspaces, honors excludeIds, and isolates errors', async () => {
  const removedIds = [];
  const res = await cleanPeriodicWorkspaces({
    client: {
      listQaWorkspaces: async () => ({
        total: 4,
        qaWorkspaces: [
          { id: 'ws-qa-1', name: 'QA 01', path: '/a' },
          { id: 'ws-qa-2', name: 'QA 02', path: '/b' },
          { id: 'ws-qa-active', name: 'QA 03', path: '/c' },
        ],
      }),
      removeQaWorkspaces: async ids => {
        removedIds.push(...ids);
        return { removed: ids.length, failed: 0 };
      },
    },
    excludeIds: ['ws-qa-active'],
    completedDesktopCount: 10,
    interval: 10,
    log: () => {},
  });
  assert.equal(res.action, 'cleaned');
  assert.equal(res.removed, 2);
  assert.deepEqual(removedIds, ['ws-qa-1', 'ws-qa-2']);

  const failed = await cleanPeriodicWorkspaces({
    client: {
      listQaWorkspaces: async () => { throw Error('transient error'); },
      removeQaWorkspaces: async () => assert.fail('must not remove'),
    },
    completedDesktopCount: 20,
    interval: 10,
    log: () => {},
  });
  assert.equal(failed.action, 'list-failed');
});
