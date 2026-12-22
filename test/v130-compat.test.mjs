import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { rendererWorkspaceState } from '../src/dev-turn.mjs';
import { readRegistry } from '../src/workspace-refs.mjs';

test('rendererWorkspaceState supports both window.__mobilework (MW-V1.3.0) and window.__openwork', () => {
  const route = '#/workspace/ws_1/session';
  const slice = {
    baseUrl: 'http://127.0.0.1:39905',
    connected: true,
    tokenPresent: true,
    loading: false,
    selectedWorkspaceId: 'ws_1',
    selectedSessionId: null,
    workspaces: [{ id: 'ws_1', workspaceType: 'local', path: '/tmp/ws_1', loading: false }],
  };
  const evalState = (windowObj) => runInNewContext(
    `(${rendererWorkspaceState.toString()})("ws_1", "/tmp/ws_1", "http://127.0.0.1:39905", ${JSON.stringify(route)}, false, null)`,
    { window: windowObj, location: { hash: route }, URL },
  );
  const v130 = evalState({ __mobilework: { slice: () => slice } });
  assert.equal(v130.source, 'inspector');
  assert.equal(v130.connected, true);
  assert.equal(v130.workspaceMatches, true);
  assert.equal(v130.bound, true);

  const legacy = evalState({ __openwork: { slice: () => slice } });
  assert.equal(legacy.source, 'inspector');
  assert.equal(legacy.bound, true);

  const neither = evalState({});
  assert.equal(neither.source, 'network');
  assert.equal(neither.sameRoute, true);
});

test('readRegistry reads selectedWorkspaceId from window.__mobilework with fallback to window.__openwork', () => {
  const registry = { maxUnselectedWorkspaceSyncs: 1, syncs: new Map() };
  const evalReg = (windowObj) => runInNewContext(
    `(${readRegistry.toString()}).call(registry, "http://127.0.0.1:39905")`,
    { registry, window: windowObj, performance: { now: () => 10 }, Date, Map, Set, URL },
  );
  assert.equal(evalReg({ __mobilework: { slice: () => ({ selectedWorkspaceId: 'ws_new' }) } }).selected, 'ws_new');
  assert.equal(evalReg({ __openwork: { slice: () => ({ selectedWorkspaceId: 'ws_old' }) } }).selected, 'ws_old');
});
