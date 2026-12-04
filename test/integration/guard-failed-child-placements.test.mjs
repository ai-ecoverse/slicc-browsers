import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bounded,
  foreignPlacement,
  measuredTree,
  recordRoute,
  releaseRoute,
  retireRoute,
} from './failed-child-placement.mjs';
import { documentNodes, sessionReceipts } from './failed-child-session.mjs';

const info = { targetId: 'T', type: 'page', url: 'https://page.test/' },
  root = { id: 'r', loaderId: 'L', url: info.url };
const until = () => performance.now() + 1000;
test('an attachment receipt cannot transfer to another requester, document or target', async () => {
  const sessions = new Map([
    ['A', 'alpha'],
    ['B', 'beta'],
  ]);
  let mode = 'ok',
    reads = 0,
    infos = 0;
  const client = {
    send: async (m) => {
      if (m === 'Target.getTargetInfo')
        return {
          targetInfo:
            mode === 'changed-info' && ++infos === 2
              ? { ...info, url: 'https://another.test/' }
              : info,
        };
      if (m === 'Page.getFrameTree') {
        reads++;
        return {
          frameTree: {
            frame:
              mode === 'empty'
                ? {}
                : mode === 'reloaded' && reads === 2
                  ? { ...root, loaderId: 'new' }
                  : root,
          },
        };
      }
      return {};
    },
  };
  const route = (p, s, release = () => s) =>
    recordRoute(client, sessions, 'T', p, sessions.get(p), { sessionId: s }, until(), release);
  assert.equal(await route('A', 'issued'), 'issued');
  assert.deepEqual(
    await releaseRoute(client, sessions, 'T', 'A', { sessionId: 'issued', unused: 1 }),
    { sessionId: 'issued' }
  );
  await assert.rejects(releaseRoute(client, sessions, 'T', 'B', { sessionId: 'issued' }));
  await assert.rejects(releaseRoute(client, sessions, 'T', 'A', { sessionId: 'absent' }));
  sessions.set('unrecorded', 'T');
  await assert.rejects(releaseRoute(client, sessions, 'T', 'A', { sessionId: 'unrecorded' }));
  await assert.rejects(route('B', 'issued'));
  assert.equal(sessions.get('issued'), 'T');
  await assert.rejects(
    route('A', 'issued', () => {
      throw Error('refused');
    })
  );
  assert.equal(sessions.get('issued'), 'T');
  retireRoute(sessions, 'issued');
  assert.equal(sessions.has('issued'), false);
  for (mode of ['empty', 'changed-info', 'reloaded']) {
    infos = 0;
    reads = 0;
    await assert.rejects(route('A', 'candidate'));
    assert.equal(sessions.has('candidate'), false);
  }
  const tab = { targetId: 'aggregate', type: 'tab', url: '' },
    tabClient = {
      send: async (m) => {
        assert.equal(m, 'Target.getTargetInfo');
        return { targetInfo: tab };
      },
    };
  assert.deepEqual(
    await recordRoute(
      tabClient,
      sessions,
      tab.targetId,
      'A',
      'alpha',
      { sessionId: 'tab-session' },
      until(),
      (c) => ({ sessionId: c.sessionId }),
      tab
    ),
    { sessionId: 'tab-session' }
  );
  assert.deepEqual(
    await releaseRoute(tabClient, sessions, tab.targetId, 'A', { sessionId: 'tab-session' }),
    { sessionId: 'tab-session' }
  );
  await assert.rejects(
    recordRoute(
      tabClient,
      sessions,
      tab.targetId,
      'A',
      'alpha',
      { sessionId: 'unauthorized' },
      until(),
      () => true
    )
  );
  mode = 'ok';
  await route('A', 'final-check');
  const newer = {
    send: async (method, params, sid) =>
      method === 'Page.getFrameTree'
        ? { frameTree: { frame: { ...root, loaderId: 'replacement' } } }
        : client.send(method, params, sid),
  };
  await assert.rejects(releaseRoute(newer, sessions, 'T', 'A', { sessionId: 'final-check' }));
  retireRoute(sessions, 'final-check');
  await assert.rejects(route('missing', 'candidate'));
  await assert.rejects(route('A', 'A'));
  await assert.rejects(route('A', undefined));
  let called = false;
  await assert.rejects(
    bounded(performance.now() - 1, () => {
      called = true;
    })
  );
  assert.equal(called, false);
});

test('a foreign path rejects a changed target, absent loader, conflicting parent or uncertain intermediate frame', async () => {
  const child = {
      type: 'iframe',
      targetId: 'I',
      parentId: 'T',
      parentFrameId: 'r',
      url: 'https://frame.test/',
    },
    frame = { id: 'c', loaderId: 'C', parentId: 'r', url: child.url };
  let mode = 'ok';
  const send = async (m, p, s) => {
    switch (m) {
      case 'Target.attachToTarget':
        return { sessionId: p.targetId };
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame:
              s === 'T'
                ? root
                : mode === 'no-loader'
                  ? { ...frame, loaderId: '' }
                  : mode === 'wrong-parent'
                    ? { ...frame, parentId: 'elsewhere' }
                    : frame,
          },
        };
      case 'Target.getTargetInfo':
        return {
          targetInfo:
            p.targetId === 'T'
              ? info
              : mode === 'changed-parent'
                ? { ...child, parentId: 'elsewhere' }
                : child,
        };
      default:
        return {};
    }
  };
  const read = (c, options) => foreignPlacement(send, c, [info, c], until(), options);
  for (mode of ['no-loader', 'wrong-parent', 'changed-parent']) await assert.rejects(read(child));
  mode = 'ok';
  await assert.rejects(read(child, { isUnplaced: () => true }));
  await assert.rejects(read({ ...child, parentId: 'I' }));
  await assert.rejects(read({ ...child, type: 'other' }));
  assert.equal((await measuredTree(send, 'T', until())).frame.id, root.id);
  assert.equal((await read(child)).top.targetId, 'T');
});

function state() {
  const frames = [root, { id: 'c', parentId: 'r', loaderId: 'C', url: 'about:blank' }];
  const receipt = (f) => ({ sessionId: 'S', revision: 'rev', frameId: f.id, loaderId: f.loaderId });
  return {
    page: { frames, revision: 'rev' },
    placementKey: 'epoch',
    receipt,
    targetId: 'T',
    addressed: {
      frame: receipt(root),
      backendNodes: { 11: { ...receipt(root), backendNodeId: 11 } },
    },
  };
}
test('DOM ownership follows measured content documents and rejects duplicate backend identities', () => {
  const s = state();
  const n = {
    nodeId: 1,
    backendNodeId: 1,
    children: [
      {
        nodeId: 2,
        backendNodeId: 2,
        nodeName: 'IFRAME',
        frameId: 'c',
        contentDocument: { nodeId: 3, backendNodeId: 3 },
      },
      {
        nodeId: 4,
        backendNodeId: 4,
        nodeName: 'IFRAME',
        frameId: 'unknown',
        contentDocument: { nodeId: 5, backendNodeId: 5 },
      },
      { nodeId: 6, backendNodeId: 3 },
      { nodeId: 6, backendNodeId: 8 },
    ],
  };
  const { nodes, backendNodes } = documentNodes(n, s.page.frames, s.receipt);
  assert.equal(nodes[2].frameId, 'c');
  assert.equal(nodes[3].frameId, 'c');
  assert.equal(nodes[4], undefined);
  assert.equal(nodes[5], undefined);
  assert.equal(nodes[6], null);
  assert.equal(backendNodes[3], null);
  assert.equal(backendNodes[1].frameId, 'r');
});

test('a newly confined root world and resolved DOM node remain bound only to the current document', async () => {
  const created = (id, def) => ({
    sessionId: 'S',
    method: 'Runtime.executionContextCreated',
    params: {
      context: {
        id,
        uniqueId: 'u' + id,
        origin: 'https://page.test',
        auxData: { frameId: 'r', isDefault: def },
      },
    },
  });
  const runtime = {
      events: [created(1, true)],
      send: async () => ({ node: { backendNodeId: 11 } }),
    },
    h = sessionReceipts({ client: runtime }, async () => ({ targetInfo: info }));
  const before = state();
  await h.bind(before, 'Target.attachToTarget', { targetId: 'T' }, 'S');
  assert.deepEqual(before.addressed.targetInfo, info);
  runtime.events.push(created(7, false));
  const after = state();
  await h.bind(after, 'Page.createIsolatedWorld', { frameId: 'r' }, 'S');
  await h.save(
    after,
    'Page.createIsolatedWorld',
    { frameId: 'r' },
    { executionContextId: 7 },
    'S',
    before
  );
  const resolved = state();
  await h.bind(resolved, 'DOM.resolveNode', { executionContextId: 7 }, 'S');
  assert.equal(resolved.addressed.confinedWorld.uniqueId, 'u7');
  await h.save(
    resolved,
    'DOM.resolveNode',
    {},
    { object: { type: 'object', subtype: 'node', objectId: 'node' } },
    'S',
    before
  );
  assert.equal(resolved.addressed.objects.node.backendNodeId, 11);
  const ax = state();
  await h.bind(ax, 'Accessibility.getFullAXTree', { frameId: 'c' }, 'S');
  assert.equal(ax.addressed.frame.frameId, 'c');
  const named = state();
  await h.bind(named, 'Runtime.evaluate', { uniqueContextId: 'u7' }, 'S');
  assert.equal(named.addressed.realm.id, 7);
  runtime.events.push({ sessionId: 'S', method: 'Page.frameNavigated', params: { frame: root } });
  await h.bind(before, 'Runtime.evaluate', { contextId: 7 }, 'S');
  assert.equal(before.liveWorlds.length, 0);
});
