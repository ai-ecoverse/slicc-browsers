import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { PNG } from 'pngjs';
import { WebSocket } from 'ws';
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
import { emulatedGuard } from './guard-emulator.mjs';
import {
  closeMixedPage,
  maskRaster,
  mixedPageAdapter,
  mixedRouteBook,
} from './mixed-page-emulator.mjs';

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
function fixtureAdapter(origin = vault) {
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
      {
        frame: {
          id: 'child',
          parentId: 'root',
          loaderId: loader,
          url: origin + '/blank',
          securityOrigin: origin,
        },
      },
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
    adapter: mixedPageAdapter(
      browser,
      { protectedFrameDrivable: true, eventRoutes },
      receipt,
      (data, rects) => (rects.length ? 'masked' : data)
    ),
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
