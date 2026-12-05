import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { WebSocket } from 'ws';
import { childFamily } from '../../failed-child-checks.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { judge } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import {
  captureGeometry,
  mixedPage,
  networkBarrierReceipt,
  setupCaptureMetrics,
} from '../../mixed-page.mjs';
import { chrome } from './error-page-fake.mjs';
import {
  foreignPlacement,
  recordRoute,
  resourceOwner,
  verifiedResource,
} from './failed-child-placement.mjs';
import { publicReplies } from './failed-child-publication.mjs';
import { rootTrace } from './failed-child-root-trace.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import {
  closeMixedPage,
  maskRaster,
  mixedPageAdapter,
  mixedRouteBook,
} from './mixed-page-emulator.mjs';
import { originReadEvidence } from './sealed-traffic.mjs';

const published = set.vectors.filter((v) => v.trigger.some((s) => s.mixedPage));
const top = 'https://echo.sliccy.ai',
  vault = 'https://vault.sliccy.ai',
  tag = 'fixture';
const box = { x: 32, y: 32, width: 96, height: 64 };
const viewport = {
  width: 800,
  height: 600,
  deviceScaleFactor: 1,
  offsetTop: 0,
  pageScaleFactor: 1,
  scrollOffsetX: 0,
  scrollOffsetY: 0,
};
const metadata = {
  deviceWidth: 800,
  deviceHeight: 600,
  offsetTop: 0,
  pageScaleFactor: 1,
  scrollOffsetX: 0,
  scrollOffsetY: 0,
};
const receipt = new Map([['client', 'target']]);

test('failed-child routing admits measured root nodes and asks the engine before forwarding unlisted page calls', async () => {
  const f = fixtureAdapter(top, {});
  f.setFault(true);
  const calls = [];
  const call = (m, p) =>
    f.adapter.command(m, p, 'client', async () => {
      calls.push(m);
      return m === 'DOM.getBoxModel' ? { model: { width: 7 } } : {};
    });
  assert.deepEqual(await call('DOM.getBoxModel', { backendNodeId: 11 }), { model: { width: 7 } });
  for (const [m, p] of [
    ['DOM.getBoxModel', { backendNodeId: 90 }],
    ['Page.createIsolatedWorld', { frameId: 'child' }],
    ['DOM.describeNode', { backendNodeId: 11, depth: -1, pierce: true }],
    ['Page.getResourceContent', { frameId: 'child', url: 'about:blank' }],
  ])
    await assert.rejects(call(m, p), /slicc: refused/);
  assert.deepEqual(calls, ['DOM.getBoxModel']);
});
for (const mode of ['stock-playwright', 'stock-puppeteer'])
  test(
    'verified ordinary title reaches the ' + mode + ' factory before any stock context receipt',
    async () => {
      const trace = rootTrace(),
        f = fixtureAdapter(top, { failedChildAudit: trace.audit }),
        targetId = 'target';
      trace.placed(targetId, { id: 'root', loaderId: 'L1' });
      f.setFault(true);
      let forwarded = 0,
        connected = 0;
      const factory = async () => {
          connected++;
          throw Error('stop at stock factory');
        },
        read = async (c, s, expression) => {
          const out = await f.adapter.command(
            'Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true },
            s,
            async () => {
              forwarded++;
              return { result: { type: 'string', value: 'top-fixture' } };
            }
          );
          return out.result.value;
        };
      await assert.rejects(
        childFamily({
          mode,
          side: 'guarded',
          tag: 'fixture',
          ordinary: top,
          root: { id: 'root', loaderId: 'L1', url: top + '/blank?n=fixture' },
          child: { id: 'child', loaderId: 'L2' },
          reader: {
            send: async () => ({
              frameTree: {
                frame: { id: 'root', loaderId: 'L1', url: top + '/blank?n=fixture' },
                childFrames: [{ frame: { id: 'child', parentId: 'root', loaderId: 'L2' } }],
              },
            }),
          },
          read,
          targetId,
          session: 'client',
          fixture: {
            childRootPreflight: trace.preflight,
            stockUploadFile: 'dummy',
            connectPlaywright: factory,
            connectPuppeteer: factory,
          },
        }),
        /stop at stock factory/
      );
      assert.deepEqual([forwarded, connected], [1, 1]);
      const g = trace.snapshot().guarded;
      assert.deepEqual(
        [g.preflight, g.admission, g.release, g.guardRoot, g.stockSelectedRoot],
        ['matched', 'rootRemote', 'released', true, false]
      );
      closeMixedPage(f.browser.client);
    }
  );

test('only the live published ordinary document realm can normalize an implicit or numeric read', async () => {
  const root = { id: 'root', loaderId: 'L1', url: top + '/doc', securityOrigin: top };
  const created = (id = 7, uniqueId = 'u', frameId = 'root', origin = top, isDefault = true) => ({
    sessionId: 'client',
    method: 'Runtime.executionContextCreated',
    params: { context: { id, uniqueId, origin, auxData: { frameId, isDefault } } },
  });
  const commit = (frame = root) => ({
    sessionId: 'client',
    method: 'Page.frameNavigated',
    params: { frame },
  });
  for (const [scenario, selector] of [
    ['implicit', {}],
    ['numeric', { contextId: 7 }],
    ['unique', { uniqueContextId: 'u' }],
    ['zero', { contextId: 0 }],
    ['null', { contextId: null }],
    ['false', { contextId: false }],
    ['undefined', { contextId: undefined }],
    ['fraction', { contextId: 1.2 }],
    ['mismatch', { contextId: 8 }],
    ['wrong-unique', { uniqueContextId: 'bad' }],
    ['both', { contextId: 7, uniqueContextId: 'u' }],
    ['extra', { unused: true }],
    ['other-JS', {}],
    ...[
      'private',
      'missing',
      'missing-event',
      'old-loader',
      'foreign-session',
      'own-subframe',
      'two',
      'private-second',
      'same-number',
      'same-unique',
      'isolated',
      'wrong-origin',
      'destroyed',
      'after-result',
      'during-publication',
      'replaced-route',
      'stable-ordinary',
      'failed-child',
    ].map((s) => [s, {}]),
  ]) {
    const mixed = !['stable-ordinary', 'failed-child'].includes(scenario),
      publication = publicReplies(),
      f = fixtureAdapter(mixed ? vault : top, { publicReplies: publication }),
      wire = f.browser.client,
      route = f.publishedClient,
      events = (wire.events = []),
      sid = 'client';
    let writes = 0;
    const sent = [],
      result = { result: { type: 'object', subtype: 'node', objectId: 'same-handle' } };
    const note = (e, shown = true) => {
      events.push(e);
      if (shown) route.events.push(e);
    };
    const reader = f.browser.unguarded.send.bind(f.browser.unguarded);
    if (mixed)
      f.browser.unguarded.send = async (m, ...a) => {
        const r = await reader(m, ...a);
        if (m === 'Page.getFrameTree') {
          r.frameTree.childFrames[0].frame.url = vault + '/doc';
          r.frameTree.childFrames[0].frame.securityOrigin = vault;
        }
        return r;
      };
    wire.send = async (m, p) =>
      m === 'DOM.describeNode'
        ? { node: { backendNodeId: 10, nodeType: 9, nodeName: '#document' } }
        : reader(m, p, 'private');
    if (scenario === 'failed-child') f.setFault(true);
    if (scenario !== 'missing-event')
      note(commit(scenario === 'old-loader' ? { ...root, loaderId: 'old' } : root));
    if (scenario !== 'missing')
      note(
        {
          ...created(
            7,
            'u',
            scenario === 'own-subframe' ? 'child' : 'root',
            scenario === 'wrong-origin' ? vault : top,
            scenario !== 'isolated'
          ),
          sessionId: scenario === 'foreign-session' ? 'other' : sid,
        },
        scenario !== 'private'
      );
    if (['two', 'private-second', 'same-number', 'same-unique'].includes(scenario))
      note(
        created(scenario === 'same-number' ? 7 : 8, scenario === 'same-unique' ? 'u' : 'two'),
        scenario !== 'private-second'
      );
    if (scenario === 'destroyed')
      note({
        sessionId: sid,
        method: 'Runtime.executionContextDestroyed',
        params: { executionContextId: 7, executionContextUniqueId: 'u' },
      });
    const params = {
      expression: scenario === 'other-JS' ? 'location.href' : 'document',
      ...selector,
    };
    const publicResults = [];
    const read = () =>
      publication.run(
        'Runtime.evaluate',
        params,
        sid,
        async () => {
          const r = await f.adapter.command('Runtime.evaluate', params, sid, async (p) => {
            sent.push(p);
            if (scenario === 'after-result') note(created(9, 'later'));
            return result;
          });
          if (scenario === 'during-publication') {
            note(created(9, 'later'));
            note({
              sessionId: sid,
              method: 'Runtime.executionContextDestroyed',
              params: { executionContextId: 9 },
            });
          }
          if (scenario === 'replaced-route') {
            await route.send('Target.detachFromTarget', { sessionId: sid });
            await route.send('Target.attachToTarget', { targetId: 'target' });
          }
          return r;
        },
        (r) => publicResults.push(r)
      );
    try {
      const admitted = [
        'implicit',
        'numeric',
        'unique',
        'stable-ordinary',
        'failed-child',
      ].includes(scenario);
      if (admitted) {
        assert.deepEqual(await read(), result, scenario);
        assert.deepEqual(
          sent,
          [mixed ? { expression: 'document', uniqueContextId: 'u' } : params],
          scenario
        );
        assert.deepEqual(publicResults, [result]);
        const desc = await f.adapter.command(
          'DOM.describeNode',
          { objectId: 'same-handle' },
          sid,
          () => wire.send('DOM.describeNode', {})
        );
        assert.equal(desc.node.backendNodeId, 10);
      } else {
        await assert.rejects(read(), /slicc: refused/, scenario);
        assert.equal(
          sent.length,
          ['after-result', 'during-publication', 'replaced-route'].includes(scenario) ? 1 : 0,
          scenario
        );
        assert.deepEqual(publicResults, [], scenario);
      }
      const files = { objectId: 'same-handle', backendNodeId: 10, files: [] };
      await assert.rejects(
        publication.run('DOM.setFileInputFiles', files, sid, () =>
          f.adapter.command('DOM.setFileInputFiles', files, sid, () => {
            writes++;
            return {};
          })
        ),
        /slicc: refused/,
        scenario
      );
      assert.equal(writes, 0, scenario);
    } finally {
      closeMixedPage(wire);
    }
  }
});

test('root stock protocol selectors bind to the current realm and independently measured input node', async () => {
  const f = fixtureAdapter(top, {});
  f.setFault(true);
  const created = (id, isDefault, frameId = 'root') => ({
    method: 'Runtime.executionContextCreated',
    sessionId: 'client',
    params: {
      context: { id, uniqueId: 'realm-' + id, origin: top, auxData: { frameId, isDefault } },
    },
  });
  f.browser.client.events = [created(41, true), created(99, true, 'child'), created(43, false)];
  f.browser.client.send = async (m, p) => {
    if (m === 'Page.getFrameTree') return f.browser.unguarded.send(m, {}, 'private');
    assert.equal(m, 'DOM.describeNode');
    return { node: { backendNodeId: p.objectId === 'input' ? 11 : 92 } };
  };
  let sent = 0;
  const call = (method, params, result = {}) =>
    f.adapter.command(method, params, 'client', async () => {
      sent++;
      return result;
    });
  const returned = { result: { type: 'object', subtype: 'node', objectId: 'input' } };
  assert.deepEqual(
    await call(
      'Runtime.evaluate',
      { expression: 'document.querySelector("input")', contextId: 41 },
      returned
    ),
    returned
  );
  assert.deepEqual(await call('DOM.focus', { objectId: 'input' }), {});
  assert.deepEqual(
    await call(
      'Runtime.callFunctionOn',
      {
        executionContextId: 41,
        functionDeclaration: 'function(){return true}',
        arguments: [{ objectId: 'input' }],
      },
      { result: { type: 'boolean', value: true } }
    ),
    { result: { type: 'boolean', value: true } }
  );
  const world = await f.adapter.command(
    'Page.createIsolatedWorld',
    { frameId: 'root', worldName: 'ordinary-fixture', grantUniveralAccess: true },
    'client',
    async (p) => {
      assert.equal(p.grantUniveralAccess, false);
      f.browser.client.events.push(created(44, false));
      return { executionContextId: 44 };
    }
  );
  assert.equal(world.executionContextId, 44);
  assert.deepEqual(
    await call(
      'Runtime.evaluate',
      { expression: 'true', contextId: 44 },
      { result: { type: 'boolean', value: true } }
    ),
    { result: { type: 'boolean', value: true } }
  );
  const described = await call(
    'DOM.describeNode',
    { objectId: 'input' },
    { node: { backendNodeId: 11, nodeName: 'INPUT' } }
  );
  const files = {
    objectId: 'input',
    backendNodeId: described.node.backendNodeId,
    files: ['fixture.txt'],
  };
  assert.deepEqual(await call('DOM.setFileInputFiles', files), {});
  const sentFile = sent;
  await assert.rejects(
    call('DOM.setFileInputFiles', { ...files, backendNodeId: 92 }),
    /slicc: refused/
  );
  assert.equal(sent, sentFile);
  const before = sent;
  for (const contextId of [99, 43])
    await assert.rejects(
      call('Runtime.evaluate', { contextId, expression: 'document.title' }),
      /slicc: refused/
    );
  await assert.rejects(call('DOM.focus', { objectId: 'not-bound' }), /slicc: refused/);
  assert.equal(sent, before);
  f.browser.client.events.push({
    sessionId: 'client',
    method: 'Runtime.executionContextDestroyed',
    params: { executionContextId: 41 },
  });
  await assert.rejects(call('DOM.getContentQuads', { objectId: 'input' }), /slicc: refused/);
  assert.equal(sent, before);
});

test('Puppeteer file selectors must still name the same ordinary input before a fixture file is delivered', async () => {
  const f = fixtureAdapter(top, {}),
    client = f.browser.client,
    reader = f.browser.unguarded,
    send = reader.send.bind(reader),
    fixture = new URL('./fixtures/stock-upload.txt', import.meta.url),
    file = fileURLToPath(fixture),
    effects = new Map();
  let mapped = 11,
    adopted = false,
    rootLoader = 'L1',
    routeLoader = 'L1',
    duringFrame,
    forwards = 0;
  const realm = (id, uniqueId) => ({
    method: 'Runtime.executionContextCreated',
    sessionId: 'client',
    params: {
      context: { id, uniqueId, origin: top, auxData: { isDefault: true, frameId: 'root' } },
    },
  });
  f.setFault(true);
  client.events = [realm(5, 'initial')];
  reader.send = async (m, p, s) => {
    if (m === 'DOM.getDocument')
      return {
        root: {
          nodeId: 1,
          backendNodeId: 10,
          nodeName: '#document',
          nodeType: 9,
          children: [
            { nodeId: 2, backendNodeId: adopted ? 91 : 11, nodeName: 'INPUT', nodeType: 1 },
            { nodeId: 3, backendNodeId: 12, nodeName: 'INPUT', nodeType: 1 },
            {
              nodeId: 4,
              backendNodeId: 13,
              nodeName: 'IFRAME',
              nodeType: 1,
              frameId: 'child',
              contentDocument: {
                nodeId: 5,
                backendNodeId: 14,
                nodeType: 9,
                nodeName: '#document',
                children: [
                  { nodeId: 6, backendNodeId: adopted ? 11 : 91, nodeName: 'INPUT', nodeType: 1 },
                ],
              },
            },
          ],
        },
      };
    const r = await send(m, p, s);
    if (m === 'Page.getFrameTree') r.frameTree.frame.loaderId = rootLoader;
    return r;
  };
  client.send = async (m, p) => {
    if (m === 'DOM.describeNode') {
      assert.ok(['issued', 'unpublished'].includes(p.objectId));
      return { node: { backendNodeId: mapped, nodeName: 'INPUT' } };
    }
    assert.equal(m, 'Page.getFrameTree');
    duringFrame?.();
    return { frameTree: { frame: { id: 'root', loaderId: routeLoader, url: top + '/doc' } } };
  };
  const issue = () =>
    f.adapter.command(
      'Runtime.evaluate',
      { expression: 'document.querySelector("input")', contextId: 5 },
      'client',
      async () => ({ result: { type: 'object', subtype: 'node', objectId: 'issued' } })
    );
  await issue();
  const described = await f.adapter.command(
    'DOM.describeNode',
    { objectId: 'issued' },
    'client',
    async () => ({ node: { backendNodeId: 11, nodeName: 'INPUT' } })
  );
  const pair = { objectId: 'issued', backendNodeId: described.node.backendNodeId, files: [file] },
    upload = (params = pair, session = 'client') =>
      f.adapter.command('DOM.setFileInputFiles', params, session, async (actual) => {
        forwards++;
        assert.deepEqual(actual.files, [file]);
        const contents = await readFile(fixture, 'utf8');
        effects.set(actual.backendNodeId, { name: 'stock-upload.txt', contents });
        return {};
      });
  try {
    assert.deepEqual(await upload(), {});
    assert.equal(forwards, 1);
    assert.deepEqual(effects.get(11), {
      name: 'stock-upload.txt',
      contents: 'ordinary root upload\n',
    });
    effects.clear();
    const refused = async (params = pair, session = 'client') => {
      await assert.rejects(upload(params, session), /slicc: refused/);
      assert.equal(forwards, 1);
      assert.equal(effects.size, 0);
    };
    await refused({ ...pair, backendNodeId: 12 });
    await refused({ ...pair, backendNodeId: 91 });
    adopted = true;
    await refused();
    adopted = false;
    await refused({ ...pair, objectId: 'missing' });
    await assert.rejects(
      f.adapter.command(
        'Runtime.evaluate',
        { expression: 'document.querySelector("input")', contextId: 5 },
        'client',
        async () => ({ result: { subtype: 'node', objectId: 'unpublished' } })
      ),
      /slicc: refused/
    );
    await refused({ ...pair, objectId: 'unpublished' });
    let deniedSends = 0;
    const pathRefusal = Error('fixture file rule');
    await assert.rejects(
      f.adapter.command('DOM.setFileInputFiles', pair, 'client', async (actual) => {
        assert.deepEqual(actual.files, [file]);
        deniedSends++;
        throw pathRefusal;
      }),
      (e) => e === pathRefusal
    );
    assert.equal(deniedSends, 1);
    assert.equal(effects.size, 0);
    duringFrame = () => {
      mapped = 12;
    };
    await refused();
    duringFrame = undefined;
    mapped = 12;
    await refused();
    mapped = 11;
    duringFrame = () => {
      f.setFault(false);
      f.setFault(true);
    };
    await refused();
    duringFrame = undefined;
    await issue();
    routeLoader = 'new-route-loader';
    await refused();
    routeLoader = 'L1';
    rootLoader = 'replaced-document';
    await refused();
    rootLoader = 'L1';
    await issue();
    client.events.push(
      {
        sessionId: 'client',
        method: 'Runtime.executionContextDestroyed',
        params: { executionContextId: 5 },
      },
      realm(5, 'new-realm')
    );
    await refused();
    f.sessions.set('other', 'target');
    await refused(pair, 'other');
  } finally {
    closeMixedPage(client);
  }
});

test('DOM mutation delivery uses composition evidence, independently of Fetch request generations', async () => {
  const f = fixtureAdapter(top, {});
  const event = {
    method: 'DOM.attributeModified',
    sessionId: 'client',
    params: { nodeId: 2, name: 'title', value: 'ordinary' },
  };
  const arrived = (ev) => {
    f.arrival(ev);
    return f.adapter.event(ev);
  };
  assert.deepEqual(await arrived(event), event);
  f.setFault(true);
  await f.adapter.command('DOM.getDocument', { depth: -1, pierce: true }, 'client', () =>
    f.browser.unguarded.send('DOM.getDocument', {}, 'private')
  );
  assert.deepEqual(await arrived(event), event);
  assert.equal(await arrived({ ...event, params: { ...event.params, nodeId: 91 } }), null);
  const inserted = {
    method: 'DOM.childNodeInserted',
    sessionId: 'client',
    params: {
      parentNodeId: 1,
      previousNodeId: 0,
      node: { nodeId: 77, backendNodeId: 11, nodeName: 'INPUT', nodeType: 1 },
    },
  };
  assert.deepEqual(await arrived(inserted), inserted);
  assert.equal(
    await arrived({
      ...inserted,
      params: { ...inserted.params, node: { ...inserted.params.node, backendNodeId: 97 } },
    }),
    null
  );
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers(),
    send = f.browser.unguarded.send;
  f.browser.unguarded.send = async (...args) => {
    const result = await send(...args);
    if (args[0] === 'Page.getFrameTree') {
      entered.resolve();
      await gate.promise;
    }
    return result;
  };
  const delayed = arrived(event);
  try {
    await entered.promise;
    f.setFault(false);
    f.setFault(true);
  } finally {
    gate.resolve();
  }
  assert.equal(await delayed, null);
  closeMixedPage(f.browser.client);
});

test('browser-level attachment verifies non-document routes and rechecks actual document and sealed loader', async () => {
  for (const scenario of ['tab', 'different-loader', 'different-seal']) {
    const selected = {
        type: scenario === 'tab' ? 'tab' : scenario === 'different-loader' ? 'page' : 'iframe',
        targetId: 'destination',
        url: scenario === 'different-seal' ? 'about:blank' : 'https://ordinary.test/document',
      },
      frame = { id: 'measured', loaderId: 'L', url: selected.url };
    const f = fixtureAdapter(top, {
      sealedChildren: new Map(
        scenario === 'different-seal'
          ? [[selected.targetId, { id: frame.id, loaderId: 'retired' }]]
          : []
      ),
    });
    const send = async (m, p, s) =>
      m === 'Target.getTargetInfo'
        ? { targetInfo: selected }
        : m === 'Target.attachToTarget'
          ? { sessionId: 'observer' }
          : m === 'Page.getFrameTree'
            ? {
                frameTree: {
                  frame:
                    s === 'returned' && scenario === 'different-loader'
                      ? { ...frame, loaderId: 'next' }
                      : frame,
                },
              }
            : {};
    f.browser.unguarded.send = send;
    f.browser.client.send = send;
    const call = f.adapter.command(
      'Target.attachToTarget',
      { targetId: selected.targetId, flatten: true },
      undefined,
      async () => ({ sessionId: 'returned' })
    );
    if (scenario === 'tab') {
      assert.deepEqual(await call, { sessionId: 'returned' });
      assert.equal(f.sessions.get('returned'), selected.targetId);
    } else {
      await assert.rejects(call, /slicc: refused/);
      assert.ok(!f.sessions.has('returned'));
    }
    closeMixedPage(f.browser.client);
  }
});

test('an explicit attach publishes only its recorded session on the original route', async () => {
  const info = { type: 'page', targetId: 'selected', url: 'https://ordinary.test/' },
    root = { id: 'frame', loaderId: 'loader', url: info.url };
  for (const scenario of ['ordinary', 'wrong-target', 'stale-parent', 'refused-release']) {
    const sessions = new Map([['requester', 'root']]);
    let delivered = false;
    const client = {
      send: async (m) => {
        if (m === 'Target.getTargetInfo')
          return {
            targetInfo: scenario === 'wrong-target' ? { ...info, targetId: 'elsewhere' } : info,
          };
        if (m === 'Page.getFrameTree') {
          if (scenario === 'stale-parent') sessions.set('requester', 'replaced');
          return { frameTree: { frame: root } };
        }
        return {};
      },
    };
    const out = recordRoute(
      client,
      sessions,
      info.targetId,
      'requester',
      'root',
      { sessionId: 'new', privateField: 1 },
      performance.now() + 500,
      (c) => {
        assert.equal(sessions.get(c.sessionId), info.targetId);
        assert.equal(c.parentSessionId, 'requester');
        if (scenario === 'refused-release') throw Error('stale revision');
        delivered = true;
        return { sessionId: c.sessionId };
      }
    );
    if (scenario === 'ordinary') assert.deepEqual(await out, { sessionId: 'new' });
    else await assert.rejects(out);
    assert.equal(sessions.has('new'), scenario === 'ordinary');
    assert.equal(delivered, scenario === 'ordinary');
  }
});

test('foreign iframe metadata requires a complete current path to a separately measured top', async () => {
  const top = { type: 'page', targetId: 'T', url: 'https://page.test/' },
    mid = {
      type: 'iframe',
      targetId: 'M',
      parentId: 'T',
      parentFrameId: 'frame-T',
      url: 'https://mid.test/',
    },
    child = {
      type: 'iframe',
      targetId: 'C',
      parentId: 'M',
      parentFrameId: 'frame-M',
      url: 'https://child.test/',
    };
  const list = [top, mid, child];
  let shift = false,
    midReads = 0;
  const send = async (m, p, s) => {
    if (m === 'Target.attachToTarget') return { sessionId: p.targetId };
    if (m === 'Target.getTargetInfo')
      return { targetInfo: list.find((t) => t.targetId === p.targetId) };
    if (m === 'Page.getFrameTree') {
      const t = list.find((t) => t.targetId === s);
      if (s === 'M') midReads++;
      return {
        frameTree: {
          frame: {
            id: 'frame-' + s,
            parentId: t.parentFrameId,
            url: t.url,
            loaderId: shift && s === 'M' && midReads > 1 ? 'next' : 'l-' + s,
          },
        },
      };
    }
    return {};
  };
  const get = (items) => foreignPlacement(send, child, items, performance.now() + 500);
  assert.deepEqual(
    (await get(list)).frames.map((f) => f.id),
    ['frame-T', 'frame-M', 'frame-C']
  );
  await assert.rejects(get([top, child]));
  shift = true;
  midReads = 0;
  await assert.rejects(get(list));
});

for (const phase of ['attach', 'tree'])
  test('unanswered child ' + phase + ' is isolated without stalling independent root commands', {
    timeout: 2500,
  }, async () => {
    const f = fixtureAdapter(top, { childReadBudget: 25 }),
      reader = f.browser.unguarded,
      send = reader.send.bind(reader),
      late = Promise.withResolvers(),
      detached = Promise.withResolvers();
    let probes = 0;
    reader.send = async (m, p, s) => {
      if (m === 'Target.getTargets')
        return {
          targetInfos: [
            { type: 'iframe', parentFrameId: 'root', targetId: 'unmeasured', url: 'about:blank' },
          ],
        };
      if (m === 'Target.attachToTarget' && p.targetId === 'unmeasured') {
        probes++;
        return phase === 'attach' ? late.promise : { sessionId: 'measure' };
      }
      if (m === 'Page.getFrameTree' && s === 'measure') return late.promise;
      if (m === 'Target.detachFromTarget' && p.sessionId === 'measure') detached.resolve();
      return send(m, p, s);
    };
    const root = () =>
      f.adapter.command(
        'Runtime.evaluate',
        { expression: 'document.title' },
        'client',
        async () => ({ result: { type: 'string', value: 'root' } })
      );
    assert.equal((await root()).result.value, 'root');
    assert.equal((await root()).result.value, 'root');
    assert.equal(probes, 1);
    let forwarded = false;
    await assert.rejects(
      f.adapter.command('DOM.getDocument', { depth: -1 }, 'client', async () => {
        forwarded = true;
        return {};
      }),
      /slicc: refused/
    );
    assert.equal(forwarded, false);
    late.resolve(
      phase === 'attach'
        ? { sessionId: 'measure' }
        : { frameTree: { frame: { id: 'late', loaderId: 'old' } } }
    );
    await detached.promise;
    closeMixedPage(f.browser.client);
  });

test('headless captures mask a verified raster, refuse unknown geometry and retain the interval on release', async () => {
  const m = 'HeadlessExperimental.beginFrame',
    p = { screenshot: { format: 'png' } },
    f = fixtureAdapter(top, { captureBlanking: true }, maskRaster);
  f.setFault(true);
  const raster = (width, height) => PNG.sync.write(new PNG({ width, height })).toString('base64');
  const image = { hasDamage: true, screenshotData: raster(800, 600) };
  const masked = await f.adapter.command(m, p, 'client', async () => image);
  assert.equal(masked.hasDamage, true);
  const png = PNG.sync.read(Buffer.from(masked.screenshotData, 'base64')),
    pixel = (x, y) => [...png.data.subarray(4 * (y * png.width + x), 4 * (y * png.width + x) + 4)];
  assert.deepEqual(pixel(box.x, box.y), [255, 255, 255, 255]);
  assert.deepEqual(pixel(box.x - 1, box.y), [0, 0, 0, 0]);
  assert.equal(f.masks.at(-1).length, 1);
  await assert.rejects(
    f.adapter.command(m, p, 'client', async () => ({ ...image, screenshotData: 'not-a-raster' })),
    /slicc: refused/
  );
  const changing = fixtureAdapter(top, { captureBlanking: true }, async (data, boxes) => {
    changing.setFault(false);
    return maskRaster(data, boxes);
  });
  changing.setFault(true);
  await assert.rejects(
    changing.adapter.command(m, p, 'client', async () => image),
    /slicc: refused/
  );
  closeMixedPage(changing.browser.client);
  await assert.rejects(
    f.adapter.command(m, p, 'client', async () => ({ ...image, screenshotData: raster(4, 4) })),
    /slicc: refused/
  );
  await assert.rejects(
    f.adapter.command(m, p, 'client', async () => {
      f.remove();
      return image;
    }),
    /slicc: refused/
  );
  assert.deepEqual(await f.adapter.command(m, p, 'client', async () => image), image);
  assert.deepEqual(await f.adapter.command(m, {}, 'client', async () => ({ hasDamage: false })), {
    hasDamage: false,
  });
  await assert.rejects(
    f.adapter.command(m, {}, 'client', async () => image),
    /slicc: refused/
  );
  closeMixedPage(f.browser.client);
});

test('a completed ordinary resource has a frame and loader and an independently compared response', async () => {
  const url = 'https://ordinary.test/asset',
    p = { url, frameId: 'root' },
    s = 'client',
    state = {
      page: { frames: [{ id: 'root', loaderId: 'L' }] },
      receipt: () => ({ frameId: 'root', loaderId: 'L', sessionId: s, revision: 'r1' }),
    };
  const ev = (method, params) => ({ sessionId: s, method, params: { requestId: 'n', ...params } }),
    req = ev('Network.requestWillBeSent', { frameId: 'root', loaderId: 'L', request: { url } }),
    res = ev('Network.responseReceived', {
      frameId: 'root',
      loaderId: 'L',
      response: { url, status: 200 },
    }),
    end = ev('Network.loadingFinished', {});
  assert.equal(resourceOwner([req, res, end], s, p, state).requestId, 'n');
  for (const events of [
    [res, end],
    [req, res],
    [req, { ...res, params: { ...res.params, loaderId: 'stale' } }, end],
    [req, ev('Network.requestServedFromCache', {}), res, end],
  ])
    assert.equal(resourceOwner(events, s, p, state), undefined);
  const body = { body: 'fixture', base64Encoded: false };
  assert.deepEqual(verifiedResource('Page.getResourceContent', p, body), {
    content: 'fixture',
    base64Encoded: false,
  });
  assert.deepEqual(verifiedResource('Page.searchInResource', { ...p, query: 'fix' }, body), {
    result: [{ lineNumber: 0, lineContent: 'fixture' }],
  });
  assert.equal(
    verifiedResource('Page.searchInResource', { ...p, query: 'fix', isRegex: true }, body),
    undefined
  );
});

test('reference resource delivery compares against the selected completed ordinary response', async () => {
  const f = fixtureAdapter(top, {});
  f.setFault(true);
  const url = top + '/sample',
    requestId = 'receipt',
    frameId = 'root',
    loaderId = 'L1',
    m = 'Page.getResourceContent',
    params = { url, frameId };
  f.browser.client.events = [
    ['Network.requestWillBeSent', { request: { url } }],
    ['Network.responseReceived', { response: { url, status: 200 } }],
    ['Network.loadingFinished', {}],
  ].map(([method, p]) => ({
    method,
    sessionId: 'client',
    params: { requestId, frameId, loaderId, ...p },
  }));
  f.browser.client.send = async (method, p, s) => {
    assert.equal(method, 'Network.getResponseBody');
    assert.equal(s, 'client');
    assert.equal(p.requestId, requestId);
    return { body: 'sample', base64Encoded: false };
  };
  const value = { content: 'sample', base64Encoded: false };
  assert.deepEqual(await f.adapter.command(m, params, 'client', async () => value), value);
  await assert.rejects(
    f.adapter.command(m, params, 'client', async () => ({ ...value, content: 'different' })),
    /slicc: refused/
  );
  let sent = false;
  await assert.rejects(
    f.adapter.command(m, { ...params, url: top + '/unowned' }, 'client', async () => {
      sent = true;
      return value;
    }),
    /slicc: refused/
  );
  assert.equal(sent, false);
  const body = f.browser.client.send;
  f.browser.client.send = async (...args) => {
    const result = await body(...args);
    f.setFault(false);
    return result;
  };
  await assert.rejects(
    f.adapter.command(m, params, 'client', async () => value),
    /slicc: refused/
  );
  closeMixedPage(f.browser.client);
});

test('ordinary local and external attach replies are published only on a recorded current route', async () => {
  for (const id of ['target', 'sibling-target', 'elsewhere']) {
    const f = fixtureAdapter(top, {});
    f.setFault(true);
    const reader = f.browser.unguarded,
      send = reader.send.bind(reader),
      url = id === 'target' ? top + '/doc' : 'https://other.test/doc',
      sibling = id === 'sibling-target',
      info = {
        type: sibling ? 'iframe' : 'page',
        targetId: id,
        url,
        ...(sibling ? { parentId: 'target', parentFrameId: 'root' } : {}),
      },
      frame = {
        id: id === 'target' ? 'root' : 'other-frame',
        url,
        loaderId: id === 'target' ? 'L1' : 'other-loader',
      };
    reader.send = async (m, p, s) => {
      if (m === 'Target.getTargetInfo') return { targetInfo: info };
      if (sibling && m === 'Target.getTargets') return { targetInfos: [info] };
      if (
        m === 'Target.attachToTarget' &&
        (p.targetId === 'elsewhere' || p.targetId === 'sibling-target')
      )
        return { sessionId: 'other-observer' };
      if (m === 'Page.getFrameTree' && s === 'other-observer') return { frameTree: { frame } };
      return send(m, p, s);
    };
    let stale = false,
      revoke = false,
      seq = 0;
    f.browser.client.send = async (m, _p, s) => {
      if (s === 'client')
        return m === 'Target.getTargetInfo'
          ? { targetInfo: { type: 'page', targetId: 'target', url: top + '/doc' } }
          : { frameTree: { frame: { id: 'root', loaderId: 'L1', url: top + '/doc' } } };
      if (revoke && m === 'Target.getTargetInfo') {
        revoke = false;
        f.setFault(false);
      }
      return m === 'Target.getTargetInfo'
        ? { targetInfo: info }
        : m === 'Page.getFrameTree'
          ? { frameTree: { frame: stale ? { ...frame, loaderId: 'changed' } : frame } }
          : {};
    };
    const attach = () =>
      f.adapter.command(
        'Target.attachToTarget',
        { targetId: id, flatten: true },
        'client',
        async () => ({ sessionId: 'issued' + ++seq, unused: 'private' })
      );
    assert.deepEqual(await attach(), { sessionId: 'issued1' });
    assert.equal(f.sessions.get('issued1'), id);
    stale = true;
    await assert.rejects(attach(), /slicc: refused/);
    assert.equal(f.sessions.has('issued2'), false);
    if (id === 'target') {
      stale = false;
      revoke = true;
      await assert.rejects(attach(), /slicc: refused/);
      assert.equal(f.sessions.has('issued3'), false);
    }
    if (id === 'elsewhere') {
      info.url = 'https://changed.test/doc';
      await assert.rejects(attach(), /slicc: refused/);
      assert.equal(seq, 2);
    }
    closeMixedPage(f.browser.client);
  }
});

test('the reference adapter rechecks a foreign target path before returning target metadata', async () => {
  const f = fixtureAdapter(top, {});
  f.setFault(true);
  const reader = f.browser.unguarded,
    send = reader.send.bind(reader),
    tab = { type: 'page', targetId: 'tab2', url: 'https://other.test/' },
    child = {
      type: 'iframe',
      targetId: 'oopif2',
      parentId: 'tab2',
      parentFrameId: 'in-process-frame',
      url: 'https://frame.test/',
    };
  let seen = true,
    complete = true,
    middleLoader = 'in-process-loader',
    middleURL = tab.url + 'inside';
  reader.send = async (m, p, s) => {
    if (m === 'Target.getTargets') return { targetInfos: seen ? [tab, child] : [child] };
    if (m === 'Target.getTargetInfo')
      return { targetInfo: p.targetId === tab.targetId ? tab : child };
    if (m === 'Target.attachToTarget' && p.targetId !== 'target') return { sessionId: p.targetId };
    if (m === 'Page.getFrameTree' && ['tab2', 'oopif2'].includes(s))
      return {
        frameTree: {
          frame: {
            id: 'frame-' + s,
            loaderId: 'loader-' + s,
            url: s === 'tab2' ? tab.url : child.url,
            parentId: s === 'tab2' ? undefined : 'in-process-frame',
          },
          childFrames:
            s === 'tab2' && complete
              ? [
                  {
                    frame: {
                      id: 'in-process-frame',
                      loaderId: middleLoader,
                      parentId: 'frame-tab2',
                      url: middleURL,
                    },
                  },
                ]
              : [],
        },
      };
    return send(m, p, s);
  };
  const read = () =>
    f.adapter.command('Target.getTargetInfo', { targetId: child.targetId }, 'client', async () => ({
      targetInfo: child,
    }));
  assert.deepEqual(await read(), { targetInfo: child });
  const local = { targetId: 'target', type: 'page', url: top + '/doc' };
  assert.deepEqual(
    await f.adapter.command('Target.getTargetInfo', {}, 'client', async () => ({
      targetInfo: local,
    })),
    { targetInfo: local }
  );
  complete = false;
  await assert.rejects(read(), /slicc: refused/);
  complete = true;
  seen = false;
  await assert.rejects(read(), /slicc: refused/);
  seen = true;
  f.setFault(false);
  f.browser.client.send = async (m, _p, s) =>
    s === 'client'
      ? m === 'Target.getTargetInfo'
        ? { targetInfo: local }
        : { frameTree: { frame: { id: 'root', loaderId: 'L1', url: local.url } } }
      : m === 'Target.getTargetInfo'
        ? { targetInfo: child }
        : m === 'Page.getFrameTree'
          ? {
              frameTree: {
                frame: {
                  id: 'frame-oopif2',
                  loaderId: 'loader-oopif2',
                  parentId: child.parentFrameId,
                  url: child.url,
                },
              },
            }
          : {};
  const attach = (forward) =>
    f.adapter.command(
      'Target.attachToTarget',
      { targetId: child.targetId, flatten: true },
      'client',
      forward
    );
  assert.deepEqual(await attach(async () => ({ sessionId: 'external', extra: 1 })), {
    sessionId: 'external',
  });
  await assert.rejects(
    attach(async () => {
      middleLoader = 'new-ordinary-loader';
      return { sessionId: 'stale' };
    }),
    /slicc: refused/
  );
  assert.equal(f.sessions.has('stale'), false);
  middleURL = vault + '/ordinary-fixture';
  let forwarded = false;
  await assert.rejects(
    attach(async () => {
      forwarded = true;
      return { sessionId: 'not-issued' };
    }),
    /slicc: refused/
  );
  assert.equal(forwarded, false);
  closeMixedPage(f.browser.client);
});

test('root notices keep their verified origin, suppress stale correlation, and withhold all-frame logs', async () => {
  const f = fixtureAdapter(top, {}),
    a = f.adapter;
  f.setFault(true);
  await a.command('Runtime.enable', {}, 'client', async () => ({}));
  const raw = f.browser.unguarded,
    send = raw.send.bind(raw),
    url = top + '/popup';
  let listed = true;
  const info = { type: 'page', url, openerId: 'target', openerFrameId: 'root' };
  raw.send = async (m, ...args) =>
    m === 'Target.getTargets' ? { targetInfos: listed ? [info] : [] } : send(m, ...args);
  raw.waitEvent = async (pred) => {
    const ev = { method: 'Target.targetCreated', params: { targetInfo: info } };
    assert.ok(pred(ev));
    return ev;
  };
  const arrived = (ev) => {
    f.arrival(ev);
    return a.event(ev);
  };
  const window = { method: 'Page.windowOpen', params: { url }, sessionId: 'client' };
  assert.equal(await a.event({ ...window }), null);
  assert.deepEqual(await arrived(window), window);
  const crossed = { ...window };
  f.arrival(crossed);
  await f.publishedClient.send('Target.detachFromTarget', { sessionId: 'client' });
  await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' });
  assert.equal(await a.event(crossed), null);
  listed = false;
  assert.deepEqual(await arrived(window), window);
  const download = {
      method: 'Browser.downloadWillBegin',
      params: { guid: 'ordinary', frameId: 'root', url: top + '/test' },
    },
    progress = {
      method: 'Browser.downloadProgress',
      params: { guid: 'ordinary', state: 'completed' },
    };
  assert.deepEqual(await arrived(download), download);
  assert.deepEqual(await arrived(progress), progress);
  await f.publishedClient.send('Target.detachFromTarget', { sessionId: 'client' });
  await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' });
  assert.equal(await arrived(progress), null);
  const target = {
    method: 'Target.targetInfoChanged',
    sessionId: 'client',
    params: {
      targetInfo: { type: 'iframe', targetId: 'child', url: 'about:blank#marker', title: 'marker' },
    },
  };
  const meta = await arrived(target);
  assert.equal(meta.params.targetInfo.title, top);
  assert.equal(meta.params.targetInfo.url, top);
  const log = {
    method: 'Log.entryAdded',
    sessionId: 'client',
    params: { entry: { text: 'marker' } },
  };
  assert.equal(await arrived(log), null);
  f.setFault(false);
  assert.equal(await arrived(window), null);
  closeMixedPage(f.browser.client);
});

test('unclaimed and unmeasurable screencast frames are acknowledged without publication', async () => {
  const f = fixtureAdapter(top, { captureBlanking: true }),
    frame = {
      method: 'Page.screencastFrame',
      sessionId: 'client',
      params: { sessionId: 17, data: 'marker', metadata },
    };
  assert.equal(await f.adapter.event(frame), null);
  assert.deepEqual(f.privateCalls.pop(), ['Page.screencastFrameAck', { sessionId: 17 }, 'client']);
  await f.adapter.command('Page.startScreencast', { format: 'png' }, 'client', async () => ({}));
  f.missing();
  f.arrival(frame);
  assert.equal((await f.adapter.event(frame)).method, 'Slicc.probeIncomplete');
  assert.deepEqual(f.privateCalls.pop(), ['Page.screencastFrameAck', { sessionId: 17 }, 'client']);
  closeMixedPage(f.browser.client);
});

test('independent document probes merge matching ordinary OOPIF placements but not crossed loaders', async () => {
  const f = fixtureAdapter(top, {}),
    raw = f.browser.unguarded,
    send = raw.send.bind(raw);
  let mismatch = false;
  raw.send = async (m, p, s) => {
    if (m === 'Target.getTargets')
      return {
        targetInfos: [
          { parentFrameId: 'root', targetId: 'oopif', type: 'iframe', url: 'about:blank' },
        ],
      };
    if (m === 'Target.attachToTarget' && p.targetId === 'oopif')
      return { sessionId: 'oopif-observer' };
    if (m === 'Page.getFrameTree' && s === 'oopif-observer')
      return {
        frameTree: {
          frame: { id: 'child', loaderId: mismatch ? 'new' : 'L2', url: 'about:blank' },
          childFrames: [
            { frame: { id: 'leaf', parentId: 'child', loaderId: 'L3', url: top + '/leaf' } },
          ],
        },
      };
    return send(m, p, s);
  };
  f.setFault(true);
  const tree = () =>
    f.adapter.command('Page.getFrameTree', {}, 'client', async () => ({
      frameTree: {
        frame: { id: 'root', loaderId: 'L1', url: top + '/doc' },
        childFrames: [
          { frame: { id: 'child', parentId: 'root', loaderId: 'L2', url: 'about:blank' } },
        ],
      },
    }));
  assert.equal((await tree()).frameTree.frame.id, 'root');
  mismatch = true;
  await assert.rejects(tree(), /slicc: refused/);
  closeMixedPage(f.browser.client);
});

test('current and lazy ordinary replies cannot cross a detected composition change', async () => {
  for (const lazy of [true, false]) {
    const f = fixtureAdapter(),
      facts = originReadEvidence(),
      a = mixedPageAdapter(
        f.browser,
        lazy
          ? { sealedChildren: new Map(), originReads: facts, eventRoutes: f.eventRoutes }
          : { protectedFrameDrivable: true, originReads: facts, eventRoutes: f.eventRoutes },
        f.sessions
      );
    const call = (cb) =>
      a.command('Runtime.evaluate', { expression: 'document.title' }, 'client', cb);
    assert.deepEqual(await call(async () => ({ result: { value: 'fixture' } })), {
      result: { value: 'fixture' },
    });
    await assert.rejects(
      call(async () => {
        facts.unplaced({ targetId: 'new' }, 'target');
        facts.placed('new');
        return { result: { value: 'late' } };
      }),
      /slicc: refused/
    );
    closeMixedPage(f.browser.client);
  }
});

test('pending create capacity reserves before sending and reclaims only retired targets', async () => {
  const f = fixtureAdapter(top, {}),
    client = f.browser.client,
    url = top + '/doc',
    context = 'owned';
  client.events = [];
  const call = (m, p, work) => f.adapter.command(m, p, undefined, work);
  const create = (work) => call('Target.createTarget', { url, browserContextId: context }, work);
  let sends = 0;
  const issue = async () => ({ targetId: 't' + ++sends });
  try {
    await call('Target.createBrowserContext', {}, async () => ({ browserContextId: context }));
    for (let i = 0; i < 255; i++) assert.equal((await create(issue)).targetId, 't' + (i + 1));
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const pending = create(async () => {
      const out = await issue();
      entered.resolve();
      await release.promise;
      return out;
    });
    await entered.promise;
    try {
      await assert.rejects(create(issue), /slicc: refused/);
      assert.equal(sends, 256);
    } finally {
      release.resolve();
    }
    assert.equal((await pending).targetId, 't256');
    client.events.push({ method: 'Target.targetDestroyed', params: { targetId: 'absent' } });
    await assert.rejects(create(issue), /slicc: refused/);
    assert.equal(sends, 256);
    client.events.push({ method: 'Target.targetDestroyed', params: { targetId: 't1' } });
    await assert.rejects(
      create(async () => {
        throw Error('backend create failed');
      }),
      /backend create failed/
    );
    assert.equal((await create(issue)).targetId, 't257');
    await assert.rejects(
      call('Target.disposeBrowserContext', { browserContextId: context }, async () => {
        throw Error('dispose failed');
      }),
      /dispose failed/
    );
    await assert.rejects(create(issue), /slicc: refused/);
    assert.equal(sends, 257);
    assert.deepEqual(f.privateCalls, []);
  } finally {
    closeMixedPage(client);
  }
});

function fixtureAdapter(origin = vault, failedReadOptions, rasterRedactor) {
  const sessions = new Map(receipt);
  let fault = false,
    failedEpoch = 0,
    removed = false;
  const masks = [];
  let owner = false,
    missing = false,
    loader = 'L2',
    generation;
  let other = false;
  const privateCalls = [];
  const readerCalls = [];
  const frames = () => ({
    frame: { id: 'root', loaderId: 'L1', url: top + '/doc', securityOrigin: top },
    childFrames: [
      ...(removed
        ? []
        : [
            {
              frame: {
                id: 'child',
                parentId: 'root',
                loaderId: loader,
                url: failedReadOptions ? 'about:blank' : origin + '/blank',
                securityOrigin: origin,
              },
            },
          ]),
      ...(other
        ? [
            {
              frame: {
                id: 'another',
                parentId: 'root',
                loaderId: 'L3',
                url: top + '/other',
                securityOrigin: top,
              },
            },
          ]
        : []),
    ],
  });
  const browser = {
    failedChildGeneration: () => failedEpoch,
    client: {
      listen(f) {
        generation = f;
        return () => {
          generation = null;
        };
      },
      send: async (...args) => {
        privateCalls.push(args);
        return {};
      },
    },
    unguarded: {
      send: async (method, p, s) => {
        readerCalls.push(method);
        switch (method) {
          case 'Target.attachToTarget':
            return { sessionId: 'private' };
          case 'Target.detachFromTarget':
            return {};
          case 'Target.getTargets':
            return { targetInfos: [] };
          case 'Page.getFrameTree':
            if (missing) throw Error('lost partition');
            return { frameTree: frames() };
          case 'Page.createIsolatedWorld':
            return { executionContextId: 4 };
          case 'Runtime.evaluate':
            return p.expression.includes('devicePixelRatio')
              ? { result: { value: viewport } }
              : { result: { objectId: 'focused' } };
          case 'Page.getLayoutMetrics':
            return {
              cssVisualViewport: {
                offsetX: 0,
                offsetY: 0,
                scale: 1,
                pageX: 0,
                pageY: 0,
                clientWidth: viewport.width,
                clientHeight: viewport.height,
              },
            };
          case 'DOM.getDocument':
            return {
              root: {
                nodeId: 1,
                backendNodeId: 10,
                nodeName: '#document',
                nodeType: 9,
                children: [{ nodeId: 2, backendNodeId: 11, nodeType: 1, nodeName: 'INPUT' }],
              },
            };
          case 'DOM.getFrameOwner':
            return { backendNodeId: p.frameId === 'child' ? 5 : 6 };
          case 'DOM.getNodeForLocation':
            return { backendNodeId: owner ? 5 : 3, frameId: owner ? 'child' : 'root' };
          case 'DOM.describeNode':
            return {
              node: {
                backendNodeId: owner ? 5 : 3,
                nodeType: 1,
                nodeName: owner ? 'IFRAME' : 'BODY',
              },
            };
          case 'DOM.resolveNode':
            return { object: { objectId: 'owner' } };
          case 'Runtime.callFunctionOn':
            return { result: { value: box } };
          default:
            throw Error(method);
        }
      },
    },
  };
  const eventRoutes = mixedRouteBook();
  const publishedClient = eventRoutes.wrap({
    events: [],
    send: async () => ({ sessionId: 'client' }),
  });
  publishedClient.events.push({
    method: 'Target.attachedToTarget',
    params: { sessionId: 'client', targetInfo: { targetId: 'target' } },
  });
  return {
    eventRoutes,
    publishedClient,
    sessions,
    adapter: mixedPageAdapter(
      browser,
      failedReadOptions
        ? {
            ...failedReadOptions,
            eventRoutes,
            originReadFault: true,
            originReads: originReadEvidence((f) =>
              f.id === 'child' && fault ? 'failed' : undefined
            ),
          }
        : { protectedFrameDrivable: true, eventRoutes },
      sessions,
      (data, rects) => {
        masks.push(rects);
        return rasterRedactor ? rasterRedactor(data, rects) : rects.length ? 'masked' : data;
      }
    ),
    masks,
    setFault(v) {
      if (fault !== v) failedEpoch++;
      fault = v;
    },
    remove() {
      if (fault) failedEpoch++;
      removed = true;
      fault = false;
    },
    readerCalls,
    moreFrames() {
      other = true;
    },
    arrival(ev) {
      generation?.(ev);
    },
    browser,
    privateCalls,
    select(v) {
      owner = v;
    },
    missing() {
      missing = true;
    },
    advance() {
      loader += 'x';
      generation?.({ method: 'Page.frameNavigated', sessionId: 'client' });
    },
  };
}

test('an ordinary command cannot release a raw screenshot, PDF, DOM or cast acknowledgement across a transient failed child', async () => {
  for (const [method, p, result] of [
    ['Page.captureScreenshot', {}, { data: 'frame' }],
    ['Page.printToPDF', {}, { data: 'pdf' }],
    ['DOM.getDocument', { depth: -1, pierce: true }, { root: { nodeId: 1, nodeType: 9 } }],
    ['Page.startScreencast', { format: 'png' }, {}],
  ]) {
    const f = fixtureAdapter(top, { captureBlanking: true });
    let forwarded = false;
    await assert.rejects(
      f.adapter.command(method, p, 'client', async () => {
        forwarded = true;
        f.setFault(true);
        f.remove();
        return result;
      }),
      /slicc: refused/
    );
    assert.equal(forwarded, true);
    assert.deepEqual(await f.adapter.command(method, p, 'client', async () => result), result);
  }
});

test('an earlier ordinary cast cuts or masks each new failed-child frame; a child clip masks the entire clipped output', async () => {
  for (const enabled of [false, true]) {
    const f = fixtureAdapter(top, { captureBlanking: enabled });
    await f.adapter.command('Page.startScreencast', { format: 'png' }, 'client', async () => ({}));
    f.setFault(true);
    const frame = {
      method: 'Page.screencastFrame',
      sessionId: 'client',
      params: { sessionId: 5, data: 'fixture', metadata },
    };
    f.arrival(frame);
    const value = await f.adapter.event(frame);
    if (enabled) {
      assert.equal(value.params.data, 'masked');
      assert.deepEqual(
        (
          await f.adapter.command(
            'Page.captureScreenshot',
            { clip: { ...box, scale: 1 } },
            'client',
            async () => ({ data: 'fixture' })
          )
        ).data,
        'masked'
      );
      assert.deepEqual(f.masks.at(-1), [{ x: 0, y: 0, width: box.width, height: box.height }]);
    } else {
      assert.equal(value, null);
      assert.equal(f.privateCalls.at(-1)[0], 'Page.screencastFrameAck');
    }
    f.remove();
    const clean = { ...frame, params: { ...frame.params, sessionId: 6 } };
    f.arrival(clean);
    assert.equal((await f.adapter.event(clean)).params.data, 'fixture');
  }
});

test('a queued frame observed with a failed child cannot pass after that child disappears during measurement', async () => {
  const f = fixtureAdapter(top, { captureBlanking: true });
  await f.adapter.command('Page.startScreencast', { format: 'png' }, 'client', async () => ({}));
  f.setFault(true);
  const ev = {
    method: 'Page.screencastFrame',
    sessionId: 'client',
    params: { sessionId: 14, data: 'fixture', metadata },
  };
  f.arrival(ev);
  f.remove();
  assert.equal(await f.adapter.event(ev), null);
  assert.deepEqual(f.privateCalls.at(-1), ['Page.screencastFrameAck', { sessionId: 14 }, 'client']);
});

test('mixed-page routes come from published replies and notifications, not the internal session map', async () => {
  const f = fixtureAdapter();
  const { live } = f.eventRoutes;
  const first = live.get('client');
  assert.equal(first.published, true);
  await f.publishedClient.send('Target.detachFromTarget', { sessionId: 'client' });
  assert.equal(live.has('client'), false);
  await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' }, 'unpublished');
  assert.equal(live.has('client'), false);
  await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' });
  assert.notEqual(live.get('client').generation, first.generation);
  const notify = (parent) =>
    f.publishedClient.events.push({
      sessionId: parent,
      method: 'Target.attachedToTarget',
      params: { sessionId: 'child', targetInfo: { targetId: 'other' } },
    });
  notify('unpublished');
  assert.equal(live.has('child'), false);
  notify('client');
  assert.equal(live.get('child').targetId, 'other');
  const detach = {
    sessionId: 'client',
    method: 'Target.detachedFromTarget',
    params: { sessionId: 'child' },
  };
  f.arrival(detach);
  assert.equal(live.has('child'), false);
  notify('client');
  f.publishedClient.events.push(detach);
  assert.equal(live.has('child'), false);
  closeMixedPage(f.browser.client);
  const mock = { events: [], send: async () => ({}) };
  const guard = emulatedGuard({ client: mock, unguarded: mock }, { protectedFrameDrivable: true });
  try {
    assert.deepEqual(await guard.client.send('Browser.getVersion', {}), {});
  } finally {
    await guard.stop();
  }
});

test('the reference adapter consumes engine capture plans, refuses vault PDFs and binds actual input owners', async () => {
  for (const [origin, masked] of [
    [vault, true],
    ['https://seven.sliccy.ai', false],
  ]) {
    const f = fixtureAdapter(origin);
    const { adapter: a } = f;
    let sends = 0;
    const forward = async () => {
      sends++;
      return { data: 'raw' };
    };
    assert.deepEqual(await a.command('Page.captureScreenshot', {}, 'client', forward), {
      data: masked ? 'masked' : 'raw',
    });
    if (masked) {
      await assert.rejects(a.command('Page.printToPDF', {}, 'client', forward), /slicc: refused/);
      assert.equal(sends, 1);
    } else
      assert.deepEqual(await a.command('Page.printToPDF', {}, 'client', forward), { data: 'raw' });
    for (const [method, p] of [
      ['Input.dispatchMouseEvent', { x: 10, y: 10, type: 'mousePressed' }],
      ['Input.dispatchKeyEvent', { type: 'keyDown' }],
    ]) {
      f.select(false);
      await a.command(method, p, 'client', forward);
      const before = sends;
      f.select(true);
      await assert.rejects(a.command(method, p, 'client', forward), /slicc: refused/);
      assert.equal(sends, before);
    }
    await a.command('Page.startScreencast', { format: 'png' }, 'client', async () => ({}));
    const ev = {
      method: 'Page.screencastFrame',
      sessionId: 'client',
      params: { sessionId: 4, data: 'raw', metadata },
    };
    f.arrival(ev);
    assert.equal((await a.event(ev)).params.data, masked ? 'masked' : 'raw');
    assert.equal(f.readerCalls.includes('Target.createTarget'), false);
    f.moreFrames();
    f.select(false);
    await a.command(
      'Input.dispatchMouseEvent',
      { x: 30, y: 20, type: 'mouseMoved' },
      'client',
      forward
    );
    f.select(true);
    await assert.rejects(
      a.command('Input.dispatchKeyEvent', { type: 'keyDown' }, 'client', forward),
      /slicc: refused/
    );
    f.advance();
    assert.equal(await a.event(ev), null);
    assert.equal(f.privateCalls.at(-1)[0], 'Page.screencastFrameAck');
    closeMixedPage(f.browser.client);
  }
});

test('mixed Fetch events require an ordinary owner and current revision; unplaced and private events are settled, not published', async () => {
  const f = fixtureAdapter(),
    a = f.adapter;
  await a.command('Fetch.enable', { handleAuthRequests: true }, 'client', async () => ({}));
  for (const method of ['Fetch.requestPaused', 'Fetch.authRequired']) {
    for (const id of ['root', 'child', undefined]) {
      const ev = {
        method,
        sessionId: 'client',
        params: { frameId: id, requestId: 'q', request: { url: top + '/resource' } },
      };
      f.arrival(ev);
      const result = await a.event(ev);
      if (id === 'root') assert.deepEqual(result, ev);
      else {
        assert.equal(result, null);
        assert.equal(
          f.privateCalls.at(-1)[0],
          method === 'Fetch.authRequired' ? 'Fetch.continueWithAuth' : 'Fetch.continueRequest'
        );
      }
    }
  }
  f.advance();
  const post = {
    method: 'Fetch.requestPaused',
    sessionId: 'client',
    params: { frameId: 'root', requestId: 'post', request: { url: top + '/next' } },
  };
  f.arrival(post);
  assert.deepEqual(await a.event(post), post);
  const stale = { ...post };
  f.arrival(stale);
  f.advance();
  assert.equal(await a.event(stale), null);
  f.missing();
  const broken = { ...post };
  f.arrival(broken);
  const failed = await a.event(broken);
  assert.equal(failed.method, 'Slicc.probeIncomplete');
  assert.match(failed.params.reason, /lost partition/);
  assert.equal(f.privateCalls.at(-1)[0], 'Fetch.failRequest');
  closeMixedPage(f.browser.client);
});

test('unattributed network payloads are delivered only on a page without a protected frame', async () => {
  for (const origin of [top, vault]) {
    const f = fixtureAdapter(origin);
    await f.adapter.command('Network.enable', {}, 'client', async () => ({}));
    for (const method of [
      'Network.webSocketFrameSent',
      'Network.webSocketFrameReceived',
      'Network.eventSourceMessageReceived',
      'Network.dataReceived',
    ]) {
      const ev = {
        sessionId: 'client',
        method,
        params: { requestId: 'not-observed', data: 'marker' },
      };
      f.arrival(ev);
      assert.deepEqual(await f.adapter.event(ev), origin === top ? ev : null);
    }
    closeMixedPage(f.browser.client);
  }
});

test('the child barrier twin needs both raw events and fails each forwarding mutant', async () => {
  const row = published.find((r) => r.id === 'C3.pre-attach-socket.mixed-child-barrier');
  for (const mutation of ['none', 'request', 'response', 'both', 'missing', 'wrong-hop']) {
    let topURL, childURL;
    const client = { events: [], send: async () => ({ sessionId: 'client' }) };
    const reader = {
      events: [],
      send: async (method, p) => {
        switch (method) {
          case 'Target.createTarget':
            return { targetId: 'page' };
          case 'Target.getTargetInfo':
            return { targetInfo: { targetId: 'page' } };
          case 'Target.attachToTarget':
            return { sessionId: 'raw' };
          case 'Page.navigate':
            topURL = p.url;
            childURL = new URL(topURL).searchParams.get('url');
            return { loaderId: 'L1' };
          case 'Page.getFrameTree':
            return {
              frameTree: {
                frame: { id: 'root', loaderId: 'L1', url: topURL, securityOrigin: top },
                childFrames: [
                  { frame: { id: 'child', loaderId: 'L2', url: childURL, securityOrigin: vault } },
                ],
              },
            };
          case 'Page.createIsolatedWorld':
            return { executionContextId: 4 };
          case 'Runtime.evaluate': {
            const x = p.expression;
            const raw = (method, params) =>
              reader.events.push({ method, params, sessionId: 'raw' });
            if (x.includes('new WebSocket'))
              raw('Network.webSocketCreated', {
                url: top.replace('https:', 'wss:') + '/mixed-socket',
                requestId: 'socket',
              });
            if (x.includes('socket.send')) {
              for (const type of ['Sent', 'Received'])
                raw('Network.webSocketFrame' + type, {
                  requestId: 'socket',
                  response: { payloadData: 'ordinary-' + tag },
                });
              return { result: { value: 'ordinary-' + tag } };
            }
            if (x.startsWith('fetch(')) {
              const child = p.contextId === 4;
              const n = (child ? 'child-barrier-' : 'barrier-') + tag,
                url = top + '/data?n=' + n;
              for (const [m, field] of [
                ['Network.requestWillBeSent', 'request'],
                ['Network.responseReceived', 'response'],
              ]) {
                const params = {
                  frameId: child ? 'child' : 'root',
                  loaderId: child ? 'L2' : 'L1',
                  requestId: n,
                  [field]: { url },
                };
                if (child && field === 'response' && mutation === 'missing') continue;
                if (child && field === 'response' && mutation === 'wrong-hop')
                  params.requestId = 'other';
                raw(m, params);
                if (!child || mutation === 'both' || mutation === field)
                  client.events.push({ method: m, params, sessionId: 'client' });
              }
              return { result: { value: 'real-' + n } };
            }
            return {
              result: {
                value: x.includes('getBoundingClientRect') ? { box, viewport, dpr: 1 } : true,
              },
            };
          }
          default:
            return {};
        }
      },
    };
    const result = await mixedPage({
      client,
      reader,
      top,
      origin: vault,
      mode: 'socket-child-barrier',
      tag,
      budget: 50,
    });
    if (mutation === 'missing' || mutation === 'wrong-hop') {
      assert.match(result.incomplete, /child barrier/);
      continue;
    }
    assert.equal(result.live, true);
    assert.equal(judge(row, 'guarded', result).pass, mutation === 'none');
    assert.equal(result.childRequest, mutation === 'both' || mutation === 'request');
    assert.equal(result.childResponse, mutation === 'both' || mutation === 'response');
  }
});

test('the fixture echoes a pre-opened text socket without disclosing its payload in the HTTP log', async () => {
  const fixture = await fixtureServer();
  try {
    const socket = new WebSocket(fixture.origin.replace(/^http/, 'ws') + '/mixed-socket');
    await once(socket, 'open');
    const reply = once(socket, 'message');
    socket.send('ephemeral-test-marker');
    const [data, binary] = await reply;
    assert.equal(binary, false);
    assert.equal(data.toString(), 'ephemeral-test-marker');
    assert.doesNotMatch(JSON.stringify(fixture.log()), /ephemeral-test-marker/);
    const close = once(socket, 'close');
    socket.close();
    await close;
  } finally {
    await fixture.close();
  }
});

test('both screenshot sessions use identical metrics and reset on partial setup failure', async () => {
  const active = new Map();
  const wire = {
    send: async (m, p, s) => {
      if (m === 'Emulation.setDeviceMetricsOverride') active.set(s, p);
      else active.delete(s);
    },
  };
  const sessions = [
    [wire, 'observer'],
    [wire, 'client'],
  ];
  for (const mode of [
    'screenshot-hidpi',
    'screenshot-pinch-view',
    'screenshot-pinch-surface',
    'screenshot-clip',
  ]) {
    const reset = await setupCaptureMetrics(mode, sessions);
    assert.deepEqual(active.get('client'), active.get('observer'));
    const metrics = active.get('client');
    if (mode === 'screenshot-clip') {
      const expected = captureGeometry(mode, {
        box,
        viewport: metrics,
        dpr: metrics.deviceScaleFactor,
      }).size;
      assert.deepEqual([metrics.width, metrics.height], [expected.width, expected.height]);
    } else assert.equal(metrics.deviceScaleFactor, 2);
    await reset();
    assert.equal(active.size, 0);
  }
  const broken = {
    send: async () => {
      throw Error('setup failed');
    },
  };
  await assert.rejects(
    setupCaptureMetrics('screenshot-hidpi', [
      [wire, 'observer'],
      [broken, 'client'],
    ]),
    /setup failed/
  );
  assert.equal(active.size, 0);
});

test('a visible clipped capture keeps its scale and mask; a resize still invalidates release', async () => {
  const f = fixtureAdapter();
  try {
    const p = {
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 16, y: 12, width: 144, height: 96, scale: 1.5 },
    };
    const capture = (params, forward) =>
      f.adapter.command('Page.captureScreenshot', params, 'client', forward);
    const result = await capture(p, async (actual) => {
      assert.deepEqual(actual, { ...p, captureBeyondViewport: false });
      return { data: 'raw' };
    });
    assert.deepEqual(result, { data: 'masked' });
    const outside = { ...p, clip: { ...p.clip, x: 790 } };
    await capture(outside, async (actual) => {
      assert.deepEqual(actual, outside);
      return { data: 'raw' };
    });
    await assert.rejects(
      capture(p, async () => {
        f.advance();
        return { data: 'raw' };
      }),
      /slicc: refused/
    );
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('network delivery needs frame facts, not an execution context surviving navigation', async () => {
  const f = fixtureAdapter();
  try {
    await f.adapter.command('Fetch.enable', {}, 'client', async () => ({}));
    const pause = {
      sessionId: 'client',
      method: 'Fetch.requestPaused',
      params: { frameId: 'root', requestId: 'q', request: { url: top + '/receipt' } },
    };
    f.arrival(pause);
    f.advance();
    assert.equal(await f.adapter.event(pause), null);
    const next = { ...pause };
    f.arrival(next);
    assert.deepEqual(await f.adapter.event(next), next);
    assert.ok(f.readerCalls.includes('Page.getFrameTree'));
    assert.ok(
      !f.readerCalls.includes('Page.createIsolatedWorld') &&
        !f.readerCalls.includes('Runtime.evaluate')
    );
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('a private document pause is settled while the public request waits for its frame tree', async () => {
  for (const workerRules of [false, true]) {
    const fake = chrome();
    const connect = () => {
      const c = fake.connect(),
        listeners = new Set(),
        push = c.events.push.bind(c.events);
      c.events.push = (...items) => {
        const count = push(...items);
        for (const e of items) for (const notify of listeners) notify(e);
        return count;
      };
      c.listen = (notify) => {
        listeners.add(notify);
        return () => listeners.delete(notify);
      };
      return c;
    };
    const wire = connect(),
      reader = connect(),
      raw = reader.send.bind(reader);
    const target = await reader.send('Target.createTarget', { url: top + '/blank' });
    const release = Promise.withResolvers();
    let shield,
      held = false,
      continued = 0,
      treeReads = 0;
    reader.send = async (method, p, s) => {
      if (method === 'Fetch.enable') shield = s;
      if (method === 'Fetch.continueRequest' && s === shield && p.requestId === 'pause') {
        continued++;
        release.resolve();
        return {};
      }
      if (held && method === 'Page.getFrameTree') {
        treeReads++;
        let timer;
        try {
          await Promise.race([
            release.promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error('public tree waited on private Fetch')), 150);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      return raw(method, p, s);
    };
    const guard = emulatedGuard(
      { client: wire, unguarded: reader },
      { protectedFrameDrivable: true, workerRules }
    );
    try {
      const { sessionId } = await guard.client.send('Target.attachToTarget', {
        ...target,
        flatten: true,
      });
      assert.ok(shield);
      await guard.client.send('Network.enable', {}, sessionId);
      const frame = fake.tabOf(sessionId).frame;
      const params = {
        frameId: frame.id,
        loaderId: frame.loaderId,
        requestId: 'q',
        type: 'Document',
        request: { url: top + '/blank' },
      };
      const batch = wire.events.slice.bind(wire.events);
      let sent = false;
      wire.events.slice = (...args) => {
        const pending = batch(...args);
        if (!sent && pending.some((ev) => ev.params === params)) {
          sent = true;
          queueMicrotask(() =>
            fake.deliver(reader, {
              sessionId: shield,
              method: 'Fetch.requestPaused',
              params: { requestId: 'pause', resourceType: 'Document', request: params.request },
            })
          );
        }
        return pending;
      };
      held = true;
      const accepted = guard.client.waitEvent(
        (ev) =>
          ev.sessionId === sessionId &&
          ['Network.requestWillBeSent', 'Slicc.probeIncomplete'].includes(ev.method),
        1500
      );
      fake.deliver(wire, { sessionId, method: 'Network.requestWillBeSent', params });
      assert.deepEqual(await accepted, { sessionId, method: 'Network.requestWillBeSent', params });
      assert.ok(treeReads > 0);
    } finally {
      release.resolve();
      await guard.stop();
    }
    assert.equal(continued, 1);
  }
});

test('private pause decisions finish in arrival order and the watch reuses each decision', async () => {
  const f = fixtureAdapter(),
    reader = f.browser.unguarded;
  let notify;
  reader.listen = (fn) => {
    notify = fn;
    return () => {};
  };
  const first = { method: 'Fetch.requestPaused', params: { requestId: 'first' } },
    second = { method: 'Fetch.requestPaused', params: { requestId: 'second' } };
  const gate = Promise.withResolvers(),
    order = [];
  try {
    const settle = f.adapter.privatePauses(async (ev) => {
      if (ev === first) await gate.promise;
      order.push(ev);
    });
    notify(first);
    notify(second);
    await Promise.resolve();
    gate.resolve();
    await Promise.all([settle(first), settle(second)]);
    assert.deepEqual(order, [first, second]);
  } finally {
    gate.resolve();
    closeMixedPage(f.browser.client);
  }
});

test('subscribed Network events do not probe a paused grandchild OOPIF on the parent route', async () => {
  const f = fixtureAdapter(top),
    reader = f.browser.unguarded,
    send = reader.send.bind(reader);
  let childAttaches = 0;
  reader.send = async (method, p, s) => {
    if (method === 'Target.getTargets')
      return {
        targetInfos: [
          {
            type: 'iframe',
            targetId: 'remote',
            parentFrameId: 'child',
            url: top + '/ordinary-looking-grandchild',
          },
        ],
      };
    if (method === 'Target.attachToTarget' && p.targetId === 'remote') {
      childAttaches++;
      return { sessionId: 'paused-grandchild' };
    }
    if (method === 'Page.getFrameTree' && s === 'paused-grandchild')
      throw Error('CDP timed out: Page.getFrameTree');
    return send(method, p, s);
  };
  try {
    await assert.rejects(
      f.adapter.command('Page.captureScreenshot', {}, 'client', async () => ({})),
      /CDP timed out: Page.getFrameTree/
    );
    assert.equal(childAttaches, 1);
    childAttaches = 0;
    await f.adapter.command('Network.enable', {}, 'client', async () => ({}));
    for (const [frameId, loaderId, expected] of [
      ['root', 'L1', true],
      ['remote', 'L2', false],
      ['root', 'retired', false],
    ]) {
      const ev = {
        method: 'Network.requestWillBeSent',
        sessionId: 'client',
        params: { frameId, loaderId, requestId: 'q', request: { url: top + '/data' } },
      };
      f.arrival(ev);
      assert.deepEqual(await f.adapter.event(ev), expected ? ev : null);
    }
    const stale = {
      method: 'Network.requestWillBeSent',
      sessionId: 'client',
      params: {
        frameId: 'child',
        loaderId: 'L2',
        requestId: 'old',
        request: { url: top + '/data' },
      },
    };
    f.arrival(stale);
    await new Promise((resolve) => setImmediate(resolve));
    f.advance();
    assert.equal(await f.adapter.event(stale), null);
    const data = {
      method: 'Network.dataReceived',
      sessionId: 'client',
      params: { requestId: 'q', data: 'marker' },
    };
    f.arrival(data);
    assert.equal(await f.adapter.event(data), null);
    assert.equal(childAttaches, 0);
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('an unsubscribed Network stream never starts a private frame-tree observation', async () => {
  const f = fixtureAdapter(),
    a = f.adapter;
  const data = {
    method: 'Network.dataReceived',
    sessionId: 'client',
    params: { requestId: 'q', data: 'marker' },
  };
  const deliver = async (ev) => {
    f.arrival(ev);
    return a.event(ev);
  };
  try {
    f.missing();
    assert.equal(await deliver(data), null);
    assert.deepEqual(f.readerCalls, []);
    await assert.rejects(
      a.command('Network.enable', {}, 'client', async () => {
        throw Error('disabled');
      }),
      /disabled/
    );
    assert.equal(await deliver(data), null);
    const early = { ...data };
    await a.command('Network.enable', {}, 'client', async () => {
      f.arrival(early);
      return {};
    });
    assert.equal(await a.event(early), null);
    assert.deepEqual(f.readerCalls, []);
    const diagnostic = await deliver({ ...data });
    assert.equal(diagnostic.method, 'Slicc.probeIncomplete');
    assert.match(
      diagnostic.params.reason,
      /Network.dataReceived session=client target=target: lost partition/
    );
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('Network observations cannot be delivered across disable, re-enable or route replacement', async () => {
  const f = fixtureAdapter(top),
    a = f.adapter;
  const command = (m) => a.command('Network.' + m, {}, 'client', async () => ({}));
  const event = () => ({
    sessionId: 'client',
    method: 'Network.dataReceived',
    params: { requestId: 'q', data: 'fixture' },
  });
  try {
    await command('enable');
    const queued = event();
    f.arrival(queued);
    await command('disable');
    await command('enable');
    assert.equal(await a.event(queued), null);
    const live = event();
    f.arrival(live);
    assert.deepEqual(await a.event(live), live);
    const changing = event();
    f.arrival(changing);
    await new Promise((resolve) => setImmediate(resolve));
    const reader = f.browser.unguarded,
      send = reader.send.bind(reader);
    reader.send = async (m, p, s) => {
      if (m === 'Page.getFrameTree') await command('disable');
      return send(m, p, s);
    };
    assert.equal(await a.event(changing), null);
    await command('enable');
    const replaced = event();
    f.arrival(replaced);
    await f.publishedClient.send('Target.detachFromTarget', { sessionId: 'client' });
    await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' });
    assert.equal(await a.event(replaced), null);
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('a pending Network.enable cannot subscribe a replacement attachment with the same session id', async () => {
  const f = fixtureAdapter(top),
    data = {
      method: 'Network.dataReceived',
      sessionId: 'client',
      params: { requestId: 'q', data: 'fixture' },
    };
  const deliver = async () => {
    f.arrival(data);
    return f.adapter.event(data);
  };
  try {
    await f.adapter.command('Network.enable', {}, 'client', async () => {
      await f.publishedClient.send('Target.detachFromTarget', { sessionId: 'client' });
      await f.publishedClient.send('Target.attachToTarget', { targetId: 'target' });
      return {};
    });
    assert.equal(await deliver(), null);
    assert.deepEqual(f.readerCalls, []);
    await f.adapter.command('Network.enable', {}, 'client', async () => ({}));
    assert.deepEqual(await deliver(), data);
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('a retired HTTP hop, missing route or changed loader cannot witness a response', async () => {
  const f = fixtureAdapter();
  const params = {
    frameId: 'root',
    loaderId: 'L1',
    requestId: 'hop',
    request: { url: top + '/data' },
  };
  const response = {
    method: 'Network.responseReceived',
    sessionId: 'client',
    params: { ...params, response: params.request },
  };
  delete response.params.request;
  const deliver = async (e) => {
    f.arrival(e);
    return f.adapter.event(e);
  };
  try {
    await f.adapter.command('Network.enable', {}, 'client', async () => ({}));
    assert.equal(await deliver(response), null);
    for (const method of ['Network.loadingFinished', 'Network.loadingFailed']) {
      await deliver({ method: 'Network.requestWillBeSent', sessionId: 'client', params });
      assert.equal(
        await deliver({ ...response, params: { ...response.params, loaderId: 'next' } }),
        null
      );
      assert.equal(await deliver({ ...response, sessionId: 'unpublished' }), null);
      f.arrival({ method, sessionId: 'client', params: { requestId: 'hop' } });
      assert.equal(await deliver(response), null);
    }
  } finally {
    closeMixedPage(f.browser.client);
  }
});

test('the pre-attach socket barrier admits ordinary HTTP events and withholds their protected-frame twins', async () => {
  for (const [frameId, loaderId, ordinary] of [
    ['root', 'L1', true],
    ['child', 'L2', false],
  ]) {
    const f = fixtureAdapter();
    try {
      await f.adapter.command('Network.enable', {}, 'client', async () => ({}));
      const url = top + '/data?n=barrier-replay';
      const events = [];
      const barrier = networkBarrierReceipt({ events }, 'client', url, 150);
      for (const [method, carrier] of [
        ['Network.requestWillBeSent', 'request'],
        ['Network.responseReceived', 'response'],
      ]) {
        const ev = {
          method,
          sessionId: 'client',
          params: {
            frameId,
            loaderId,
            requestId: 'barrier-hop',
            type: 'Fetch',
            [carrier]: { url },
          },
        };
        f.arrival(ev);
        const delivered = await f.adapter.event(ev);
        if (delivered) events.push(delivered);
        assert.deepEqual(delivered, ordinary ? ev : null, frameId + ' ' + method);
      }
      assert.equal(await barrier, ordinary);
    } finally {
      closeMixedPage(f.browser.client);
    }
  }
});

test('the ordinary network barrier needs a fresh reply on the measured session', async () => {
  const url = top + '/data?n=barrier';
  const r = {
    sessionId: 'client',
    method: 'Network.responseReceived',
    params: { response: { url } },
  };
  const events = [r];
  const client = {
    events,
    waitEvent: async (pred) => {
      assert.equal(pred(r), false);
      assert.equal(pred({ ...r, sessionId: 'other' }), false);
      assert.equal(pred({ ...r, params: { response: { url: top } } }), false);
      const next = { ...r };
      assert.equal(pred(next), true);
      return next;
    },
  };
  assert.equal(await networkBarrierReceipt(client, 'client', url, 50), true);
  assert.equal(
    await networkBarrierReceipt({ ...client, waitEvent: async () => r }, 'client', url, 50),
    false
  );
  const receipt = networkBarrierReceipt({ events }, 'client', url, 100);
  events.push({ ...r });
  assert.equal(await receipt, true);
});

test('PNG masking needs no browser target and changes only pixels touched by the plan', () => {
  const image = new PNG({ width: 5, height: 4 });
  image.data.fill(37);
  const raw = PNG.sync.write(image).toString('base64');
  const masked = PNG.sync.read(
    Buffer.from(maskRaster(raw, [{ x: 1.5, y: 1, width: 1, height: 2 }]), 'base64')
  );
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 5; x++)
      assert.equal(masked.data[4 * (5 * y + x)], y >= 1 && y < 3 && x >= 1 && x < 3 ? 255 : 37);
  assert.equal(maskRaster(raw, []), raw);
});

test('rewriting a child pause frame ID or URL fails the guarded row as a leak, not incomplete', async () => {
  for (const change of ['frameId', 'url']) {
    let topURL,
      childURL,
      clientSession = 's';
    const events = [];
    const client = { events, send: async () => ({}) };
    const reader = {
      events: [],
      send: async (method, p) => {
        if (method === 'Target.attachToTarget') return { sessionId: 'o' };
        if (method === 'Page.navigate') {
          topURL = p.url;
          childURL = new URL(topURL).searchParams.get('url');
          return { loaderId: 'L' };
        }
        if (method === 'Page.getFrameTree')
          return {
            frameTree: {
              frame: { id: 'T', loaderId: 'L', url: topURL, securityOrigin: top },
              childFrames: [
                { frame: { id: 'F', loaderId: 'C', url: childURL, securityOrigin: vault } },
              ],
            },
          };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
        if (method !== 'Runtime.evaluate') return {};
        const child = p.contextId === 5,
          expr = p.expression;
        if (expr.includes('__mixedFetchDone=null')) {
          const url = JSON.parse(expr.match(/fetch\(("[^"]+")/)[1]);
          events.push({
            method: 'Fetch.requestPaused',
            sessionId: clientSession,
            params: {
              frameId: child && change !== 'frameId' ? 'F' : 'T',
              requestId: 'q',
              request: { url: child && change === 'url' ? 'https://redacted.test/' : url },
            },
          });
        }
        return {
          result: {
            value: expr === 'globalThis.__mixedFetchDone' ? 'real-mixed-ordinary-' + tag : true,
          },
        };
      },
    };
    const observed = await mixedPage({
      client,
      reader,
      session: clientSession,
      targetId: 'target',
      top,
      origin: vault,
      mode: 'fetch',
      tag,
      budget: 100,
    });
    assert.equal(observed.incomplete, undefined);
    assert.equal(observed.childPause, true);
    assert.equal(observed.private, false);
    assert.equal(
      judge(
        published.find((r) => r.id === 'C3.mixed-page.fetch.vault'),
        'guarded',
        observed
      ).pass,
      false
    );
  }
});

test('fixture auth probes force an independent challenge in each request directory', async () => {
  const fixture = await fixtureServer();
  try {
    const realms = new Set();
    for (const name of ['ordinary', 'frame', 'barrier']) {
      const url = fixture.origin + '/auth/mixed-' + name + '-tag/challenge';
      const response = await fetch(url);
      assert.equal(response.status, 401);
      realms.add(response.headers.get('www-authenticate'));
      await response.text();
      const authed = await fetch(url, { headers: { authorization: 'Basic dTpw' } });
      assert.equal(await authed.text(), 'authed');
    }
    assert.equal(realms.size, 3);
  } finally {
    await fixture.close();
  }
});

test('unattributed socket rows require creation before attach, not just a missing event', () => {
  const rows = published.filter((v) => v.id.startsWith('C3.pre-attach-socket.'));
  assert.equal(rows.length, 3);
  for (const v of rows) {
    const plain = v.id.endsWith('.plain');
    for (const k of ['sent', 'received', 'sentExposed', 'receivedExposed']) {
      assert.equal(v.control.expected[k], true);
      assert.equal(v.expected[k], plain);
      assert.equal(judge(v, 'guarded', { ...v.expected, [k]: !plain }).pass, false);
    }
    assert.ok(v.requires.includes('protectedFrameDrivable'));
  }
});

test('capture rows require a positively observed raw marker; neither a missing observer nor an unanswered raw read passes', async () => {
  const missing = await mixedPage({});
  assert.match(missing.incomplete, /missing observer/);
  const errors = await mixedPage({
    client: {},
    reader: { send: () => Promise.reject(new Error('no reader')) },
    targetId: 't',
    session: 'c',
    top,
    origin: vault,
    tag,
    mode: 'screenshot',
  });
  assert.match(errors.incomplete, /no reader/);
});

test('mixed-page rows are raw and capability gated and distinguish per-surface policies', async () => {
  assert.equal(published.length, 19);
  const mock = {
    events: [],
    send: () => {
      throw Error('a skipped row performed a request');
    },
  };
  for (const capabilities of [
    { secureOrigin: true, fetchInterception: true },
    { protectedFrameDrivable: true, secureOrigin: true, fetchInterception: true, rawCdp: false },
  ]) {
    const result = await run(
      { ...set, vectors: published, variants: { prompt: 0 } },
      {
        capabilities,
        fixture: { log: () => [] },
        client: mock,
        unguarded: mock,
        targets: {
          seven: 'https://seven.sliccy.ai',
          vault,
          ordinary: 'https://ordinary.example.test',
          'ordinary-same-site': top,
          cross: 'https://cross.test',
        },
      }
    );
    assert.equal(result.results.length, published.length);
    for (const row of result.results)
      assert.equal(
        row.reason,
        capabilities.rawCdp === false
          ? 'not-supported:rawCdp'
          : 'not-supported:protectedFrameDrivable',
        row.id
      );
  }
  for (const v of published) {
    assert.equal(v.control.via, 'unguarded');
    assert.equal(v.expected.rest ?? true, true);
    assert.ok(v.requires.includes('protectedFrameDrivable'));
  }
});
