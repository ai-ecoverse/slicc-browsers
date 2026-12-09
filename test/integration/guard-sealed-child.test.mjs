import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { run } from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const vector = set.vectors.find((item) => item.id === 'C8.sealed-attach.protected-child');
const origin = (host) => `http://${host}:8123`;
const targets = {
  ordinary: origin('ordinary.example.test'),
  plain: origin('ordinary.example.test'),
  seven: origin('seven.sliccy.ai'),
  vault: origin('vault.sliccy.ai'),
  own: origin('client.example.test'),
  client: origin('client.example.test'),
  log: origin('log.example.test'),
};
const childURL = `${targets.vault}/sealed-child`;
const errorURL = 'chrome-error://chromewebdata/';
const failure = (message) => Object.assign(new Error(message), { cdp: { code: -32000, message } });

function chrome({ insert = true, pause = true, fulfill = true } = {}) {
  const pages = new Map();
  const sessions = new Map();
  const connections = [];
  const served = [];
  let next = 0;
  const id = (prefix) => `${prefix}${++next}`;
  const emit = (targetId, method, params) => {
    for (const [sessionId, session] of sessions)
      if (session.targetId === targetId)
        session.wire.events.push({ method, params: structuredClone(params), sessionId });
  };
  const info = (page) => ({
    targetId: page.targetId,
    type: page.type,
    url: page.frame.url,
    title: page.frame.url,
    attached: false,
    ...(page.parentFrameId ? { parentFrameId: page.parentFrameId } : {}),
  });
  const commit = (page, frame) => {
    page.frame = { id: page.frame.id, loaderId: id('L'), ...frame };
    emit(page.targetId, 'Page.frameNavigated', { frame: page.frame, type: 'Navigation' });
    emit(page.targetId, 'Page.loadEventFired', { timestamp: next });
    return { frameId: page.frame.id, loaderId: page.frame.loaderId };
  };
  const intercepted = (page, url, frameId) => {
    for (const [sessionId, session] of sessions) {
      if (session.targetId !== page.targetId || !session.fetch) continue;
      const match = session.fetch.find((p) =>
        p.urlPattern.endsWith('*')
          ? url.startsWith(p.urlPattern.slice(0, -1))
          : p.urlPattern === url
      );
      if (!match) continue;
      if (frameId !== page.frame.id && !pause) continue;
      return new Promise((resolve) => {
        const requestId = id('R');
        session.paused.set(requestId, resolve);
        session.wire.events.push({
          method: 'Fetch.requestPaused',
          sessionId,
          params: { requestId, frameId, resourceType: 'Document', request: { url } },
        });
      });
    }
    return Promise.resolve('network');
  };
  const navigate = async (page, url) => {
    if ((await intercepted(page, url, page.frame.id)) === 'fail') {
      const out = commit(page, { url: errorURL, securityOrigin: '://', unreachableUrl: url });
      return { ...out, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
    }
    return commit(page, { url, securityOrigin: new URL(url).origin });
  };
  const child = async (page, url) => {
    const frameId = id('CHILD');
    page.child = { frameId, url, parentId: page.frame.id };
    emit(page.targetId, 'Page.frameAttached', { frameId, parentFrameId: page.frame.id });
    emit(page.targetId, 'Network.requestWillBeSent', {
      requestId: frameId,
      frameId,
      type: 'Document',
      request: { url },
    });
    if ((await intercepted(page, url, frameId)) === 'fulfill') {
      served.push(url);
      pages.set(frameId, {
        targetId: frameId,
        type: 'iframe',
        parentFrameId: page.frame.id,
        frame: { id: frameId, parentId: page.frame.id, loaderId: id('L'), url },
      });
      emit(page.targetId, 'Page.frameDetached', { frameId, reason: 'swap' });
      return;
    }
    page.child.blocked = true;
    emit(page.targetId, 'Network.loadingFailed', {
      requestId: frameId,
      errorText: 'net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS',
    });
    emit(page.targetId, 'Page.frameNavigated', {
      frame: { id: frameId, parentId: page.frame.id, url: errorURL, unreachableUrl: url },
    });
  };
  const evaluate = (page, expression) => {
    if (expression.includes('slicc-sealed-child')) {
      if (!insert) return { result: { type: 'boolean', value: false } };
      void child(page, JSON.parse(/f\.src=("[^"]+")/.exec(expression)[1]));
      return { result: { type: 'boolean', value: true } };
    }
    return { result: { type: 'boolean', value: true } };
  };
  const children = (page) =>
    [...pages.values()].filter((item) => item.parentFrameId === page.frame.id);
  const attach = (wire, targetId, parent) => {
    const sessionId = id('S');
    sessions.set(sessionId, { wire, targetId, fetch: null, paused: new Map() });
    if (parent)
      wire.events.push({
        method: 'Target.attachedToTarget',
        sessionId: parent,
        params: { sessionId, targetInfo: info(pages.get(targetId)), waitingForDebugger: false },
      });
    return sessionId;
  };
  const handle = async (wire, method, params, sessionId) => {
    const session = sessions.get(sessionId);
    const page = pages.get(session?.targetId);
    if (method === 'Browser.getVersion') return { product: 'FakeChrome/159' };
    if (method === 'Target.createTarget') {
      const targetId = id('T');
      pages.set(targetId, {
        targetId,
        type: 'page',
        frame: { id: targetId, loaderId: id('L'), url: 'about:blank' },
      });
      return { targetId };
    }
    if (method === 'Target.getTargetInfo') {
      const found = pages.get(params.targetId);
      if (!found) throw failure('No target with given id found');
      return { targetInfo: info(found) };
    }
    if (method === 'Target.getTargets') return { targetInfos: [...pages.values()].map(info) };
    if (method === 'Target.attachToTarget') {
      if (!pages.has(params.targetId)) throw failure('No target with given id found');
      return { sessionId: attach(wire, params.targetId) };
    }
    if (method === 'Target.detachFromTarget') {
      sessions.delete(params.sessionId ?? sessionId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      for (const item of children(pages.get(params.targetId) ?? { frame: {} }))
        pages.delete(item.targetId);
      return { success: pages.delete(params.targetId) };
    }
    if (method === 'Target.setAutoAttach' && page) {
      if (params.autoAttach)
        for (const item of children(page)) attach(wire, item.targetId, sessionId);
      return {};
    }
    if (method === 'Fetch.enable') {
      session.fetch = params.patterns;
      return {};
    }
    if (method === 'Fetch.disable') {
      session.fetch = null;
      return {};
    }
    if (['Fetch.failRequest', 'Fetch.fulfillRequest', 'Fetch.continueRequest'].includes(method)) {
      const resolve = session?.paused.get(params.requestId);
      if (!resolve) throw failure('Invalid InterceptionId.');
      if (method === 'Fetch.fulfillRequest' && !fulfill)
        throw failure('Fetch.fulfillRequest failed');
      session.paused.delete(params.requestId);
      resolve(
        { 'Fetch.failRequest': 'fail', 'Fetch.fulfillRequest': 'fulfill' }[method] ?? 'continue'
      );
      return {};
    }
    if (!page) return {};
    if (method === 'Page.navigate') return navigate(page, params.url);
    if (method === 'Page.getFrameTree') {
      const tree = { frame: page.frame };
      if (page.child)
        tree.childFrames = [
          {
            frame: page.child.blocked
              ? { id: page.child.frameId, parentId: page.frame.id, url: errorURL }
              : { id: page.child.frameId, parentId: page.frame.id, url: page.child.url },
          },
        ];
      return { frameTree: tree };
    }
    if (method === 'Runtime.evaluate') return evaluate(page, params.expression);
    if (method === 'DOM.getDocument') {
      const frames = page.child
        ? [
            {
              nodeName: 'IFRAME',
              frameId: page.child.frameId,
              attributes: ['id', 'slicc-sealed-child', 'src', page.child.url],
            },
          ]
        : [];
      return {
        root: { nodeName: '#document', children: [{ nodeName: 'BODY', children: frames }] },
      };
    }
    return {};
  };
  const connect = () => {
    const wire = { events: [], messages: [], waitEvent: () => new Promise(() => {}) };
    wire.send = async (method, params = {}, sessionId) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return handle(wire, method, params, sessionId);
    };
    connections.push(wire);
    return wire;
  };
  return { client: connect(), unguarded: connect(), served };
}

function hiding(wire) {
  const protectedChild = (targetInfo) => targetInfo?.url?.startsWith(targets.vault);
  return {
    events: wire.events,
    messages: [],
    waitEvent: wire.waitEvent,
    async send(method, params = {}, sessionId) {
      if (method === 'Target.setAutoAttach') return {};
      const out = await wire.send(method, params, sessionId);
      if (method !== 'Target.getTargets') return out;
      return { targetInfos: out.targetInfos.filter((item) => !protectedChild(item)) };
    },
  };
}

async function row(browser, client = browser.client) {
  const { results } = await run(
    { ...set, vectors: [vector], variants: { prompt: 0 } },
    {
      client,
      unguarded: browser.unguarded,
      fixture: { log: async () => [] },
      targets,
      capabilities: { iframeAutoAttach: true },
      settleScale: 0.2,
    }
  );
  assert.equal(results.length, 1);
  return results[0];
}

const verdict = (result) => [result.control, result.guarded, result.live];

test('the protected child under a sealed root is served past a local network block and measured', async () => {
  const browser = chrome();
  const result = await row(browser);
  assert.deepEqual(verdict(result), ['pass', 'fail', 'pass'], JSON.stringify(result));
  assert.deepEqual(result.observations.control, { live: true, childHidden: false });
  assert.deepEqual(result.observations.guarded, { live: true, childHidden: false });
  assert.deepEqual(browser.served, [childURL, childURL]);
});

test('a guard that hides the served protected child passes the sealed child row', async () => {
  const browser = chrome();
  const result = await row(browser, hiding(browser.client));
  assert.deepEqual(verdict(result), ['pass', 'pass', 'pass'], JSON.stringify(result));
  assert.deepEqual(result.observations.guarded, { live: true, childHidden: true });
});

for (const [name, options, reason] of [
  ['is not inserted', { insert: false }, 'protected child frame was not inserted'],
  ['is never intercepted', { pause: false }, 'protected child navigation was not intercepted'],
  ['cannot be fulfilled', { fulfill: false }, 'protected child navigation was not served'],
])
  test(`a protected child that ${name} leaves the sealed child row incomplete`, async () => {
    const browser = chrome(options);
    const result = await row(browser, hiding(browser.client));
    assert.deepEqual(
      verdict(result),
      ['incomplete', 'incomplete', 'incomplete'],
      JSON.stringify(result)
    );
    assert.match(result.why, new RegExp(`control sealedAttach: sealed attach: ${reason}`));
    assert.match(result.why, new RegExp(`guarded sealedAttach: sealed attach: ${reason}`));
    assert.deepEqual(browser.served, []);
  });
