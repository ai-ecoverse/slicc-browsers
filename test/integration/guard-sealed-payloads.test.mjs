import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { chrome } from './error-page-fake.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { projectSealedTraffic, sealedTraffic } from './sealed-traffic.mjs';

test('sealed response and failure metadata stays protocol-shaped without forwarding free text', () => {
  const e = engine(),
    page = { frames: [{ id: 'root', loaderId: 'L', url: 'about:blank', originRead: 'failed' }] };
  for (const [method, params, expected] of [
    [
      'Network.responseReceived',
      {
        response: {
          url: 'https://ordinary.test/a',
          status: 201,
          statusText: 'fixture reason',
          headers: { test: 'fixture' },
        },
      },
      { response: { url: 'https://ordinary.test', status: 201, statusText: '', headers: {} } },
    ],
    [
      'Network.requestWillBeSent',
      { redirectResponse: { status: 302, statusText: 'fixture reason' } },
      { redirectResponse: { status: 302, statusText: '', headers: {} } },
    ],
    ['Network.loadingFailed', { errorText: 'net::ERR_FAILED' }, { errorText: 'net::ERR_FAILED' }],
    ['Network.loadingFailed', { errorText: 'fixture reason' }, { errorText: '' }],
  ]) {
    assert.deepEqual(projectSealedTraffic({ method, params }).params, expected);
    assert.deepEqual(e.event({ method, params, page }), { action: 'rewrite', params: expected });
  }
});

async function rows({
  mutant,
  field,
  drop,
  fault,
  lateBody,
  all = false,
  workerRules = false,
} = {}) {
  const fake = chrome();
  const browser = {
    client: fake.connect(),
    unguarded: fake.connect(),
    originReadFor: fake.originReadFor,
  };
  const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins, workerRules });
  const client = guard.client;
  if (lateBody) {
    const send = client.send;
    client.send = (method, params, sessionId) =>
      method === lateBody && fake.tabOf(sessionId)?.url.includes('?recovery=')
        ? browser.client.send(method, params, sessionId)
        : send(method, params, sessionId);
  }
  if (drop) browser.unguarded.pageEvent = (e) => (e.method === drop ? [] : e);
  if (mutant) {
    const publish = client.events.push.bind(client.events);
    client.events.push = (...items) =>
      publish(
        ...items.map((e) => {
          if (e.method !== mutant) return e;
          const raw = browser.client.events.findLast(
            (r) => r.method === mutant && r.sessionId === e.sessionId
          );
          if (!field) return raw;
          const copy = structuredClone(e);
          let from = raw.params,
            to = copy.params;
          const path = field.split('.');
          const key = path.pop();
          for (const name of path) {
            from = from[name];
            to = to[name];
          }
          to[key] = from[key];
          return copy;
        })
      );
  }
  const fixtures = {
    log: async () => [],
    failOriginRead: fault ? (args) => fault(fake.failOriginRead(args)) : fake.failOriginRead,
  };
  const selected = vectors.vectors.filter((v) => v.trigger.some((s) => s.failedReadDocument));
  try {
    const result = await run(
      { ...vectors, vectors: all ? selected : selected.slice(0, 1), variants: { prompt: 0 } },
      {
        client,
        unguarded: browser.unguarded,
        fixture: fixtures,
        settleScale: 0.1,
        capabilities: { originReadFault: true, persistentSubscriptions: true },
        targets: {
          ordinary: 'https://ordinary.example.test',
          seven: 'https://seven.sliccy.ai',
          client: 'https://client.example.test',
          log: 'https://log.example.test',
        },
      }
    );
    return result.results;
  } finally {
    await guard.stop();
  }
}

for (const workerRules of [false, true])
  test(`sealed blank, srcdoc and empty documents with prior subscriptions: workerRules=${workerRules}`, async () => {
    const result = await rows({ all: true, workerRules });
    assert.equal(result.length, 3);
    for (const row of result) {
      assert.deepEqual(
        [row.control, row.live, row.guarded],
        ['pass', 'pass', 'pass'],
        JSON.stringify(row)
      );
      assert.equal(row.observations.control.sealedPayloadsWithheld, false);
      assert.equal(row.observations.guarded.sealedPayloadsWithheld, true);
      assert.equal(row.observations.guarded.dialogDismissed, true);
      assert.equal(row.observations.guarded.sealedBodiesRefused, true);
    }
  });

for (const method of [
  'Page.javascriptDialogOpening',
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
  'Network.responseReceived',
])
  test(`forwarding ${method} fails despite clean other events`, async () => {
    const [row] = await rows({ mutant: method });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.guarded.sealedPayloadsWithheld, false);
  });

for (const [mutant, field] of [
  ['Network.requestWillBeSent', 'request.postDataEntries'],
  ['Network.responseReceived', 'response.securityDetails'],
  ['Network.requestWillBeSentExtraInfo', 'associatedCookies'],
  ['Network.responseReceivedExtraInfo', 'blockedCookies'],
  ['Network.requestWillBeSentExtraInfo', 'headers'],
  ['Network.responseReceivedExtraInfo', 'headers'],
])
  test(`forwarding only ${mutant}.${field} fails`, async () => {
    const [row] = await rows({ mutant, field });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.observations.guarded.sealedPayloadsWithheld, false);
  });

for (const method of [
  'Audits.getEncodedResponse',
  'Network.getResponseBody',
  'Network.getRequestPostData',
  'Network.searchInResponseBody',
  'Network.streamResourceContent',
  'Network.replayXHR',
  'Network.getResponseBodyForInterception',
  'Network.takeResponseBodyForInterceptionAsStream',
])
  test(`a stale ${method} read after recovery fails the row`, async () => {
    const [row] = await rows({ lateBody: method });
    assert.equal(row.control, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
    assert.equal(row.observations.guarded.sealedBodiesRefused, false);
    assert.equal(row.observations.guarded.sealedPayloadsWithheld, true);
  });

for (const options of [
  { drop: 'Network.requestWillBeSent' },
  { drop: 'Page.javascriptDialogOpening' },
  { fault: (f) => ({ ...f, originRead: 'none' }) },
])
  test(`no credit without both raw markers and read evidence: ${options.drop ?? 'missing fault'}`, async () => {
    const [row] = await rows(options);
    assert.equal(row.control, 'incomplete', JSON.stringify(row));
    assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  });

test('opaque or absent origin evidence alone does not redact ordinary traffic; protected neterror does', () => {
  const e = engine();
  const cases = [
    [{ url: 'about:blank', originRead: 'none' }, false],
    [{ url: 'about:srcdoc', originRead: 'ok', contextOrigin: 'null' }, false],
    [{ url: '', securityOrigin: '://' }, false],
    [
      { url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://ordinary.test/missing' },
      false,
    ],
    [
      { url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://seven.sliccy.ai/private' },
      true,
    ],
  ];
  for (const [facts, sealed] of cases) {
    const frame = { id: 'f', loaderId: 'l', ...facts };
    const dialog = {
      method: 'Page.javascriptDialogOpening',
      sessionId: 's',
      params: {
        frameId: 'f',
        type: 'prompt',
        message: 'fixture',
        defaultPrompt: 'fixture',
        url: frame.url,
      },
    };
    const events = [{ method: 'Page.frameNavigated', sessionId: 's', params: { frame } }, dialog];
    const projected = sealedTraffic(e, events).event(dialog);
    assert.equal(projected?.params.message, sealed ? '' : undefined);
  }
});

test('body provenance survives reattach, but does not follow the same request ID to another target', () => {
  const events = [];
  const policy = sealedTraffic(engine(), events);
  const attach = (sessionId, targetId) => ({
    method: 'Target.attachedToTarget',
    params: { sessionId, targetInfo: { targetId } },
  });
  events.push(
    attach('initial', 'tab'),
    {
      method: 'Page.frameNavigated',
      sessionId: 'initial',
      params: { frame: { id: 'tab', url: 'about:blank', loaderId: 's', originRead: 'failed' } },
    },
    {
      method: 'Network.requestWillBeSent',
      sessionId: 'initial',
      params: { requestId: 'r', loaderId: 's' },
    },
    { method: 'Target.detachedFromTarget', params: { sessionId: 'initial' } },
    attach('again', 'tab'),
    attach('other', 'elsewhere')
  );
  assert.equal(policy.refuses('Network.getResponseBody', { requestId: 'r' }, 'again'), true);
  assert.equal(policy.refuses('Network.getResponseBody', { requestId: 'r' }, 'other'), false);
  events.push({ method: 'Target.targetDestroyed', params: { targetId: 'tab' } });
  assert.equal(policy.refuses('Network.getResponseBody', { requestId: 'r' }, 'again'), false);
});

test('late request and streaming events remain scoped to the sealed session and loader', () => {
  const events = [];
  const policy = sealedTraffic(engine(), events);
  const event = (method, params, sessionId = 'a') => ({ method, params, sessionId });
  const nav = (loaderId, url, extra = {}) =>
    event('Page.frameNavigated', { frame: { id: 'top', loaderId, url, ...extra } });
  const send = (method, params, sessionId) => {
    const e = event(method, params, sessionId);
    events.push(e);
    return policy.event(e);
  };
  events.push(nav('s', 'about:srcdoc', { originRead: 'failed' }));
  const requestId = 'n';
  assert.deepEqual(
    send('Network.webSocketCreated', {
      requestId,
      url: 'wss://ordinary.test/path?q',
      initiator: { stack: { description: 'marker' } },
    }).params,
    { requestId, url: 'wss://ordinary.test' }
  );
  events.push(nav('next', 'https://ordinary.test'));
  for (const [method, params] of [
    [
      'Network.webSocketFrameReceived',
      { response: { opcode: 1, mask: false, payloadData: 'marker' } },
    ],
    ['Network.webSocketWillSendHandshakeRequest', { request: { headers: { Cookie: 'marker' } } }],
    [
      'Network.eventSourceMessageReceived',
      { eventName: 'marker', eventId: 'marker', data: 'marker' },
    ],
    [
      'Network.loadingFailed',
      { errorText: 'marker', corsErrorStatus: { failedParameter: 'marker' } },
    ],
    ['Network.responseReceivedExtraInfo', { headersText: 'marker', headers: { test: 'marker' } }],
    ['Network.loadingFinished', { encodedDataLength: 34 }],
  ]) {
    const projected = send(method, { requestId, ...params });
    assert.equal(projected.params.requestId, requestId);
    assert.ok(!JSON.stringify(projected).includes('marker'));
    assert.equal(send(method, { requestId, ...params }, 'b'), undefined);
  }
  assert.equal(policy.refuses('Network.getRequestPostData', { requestId }, 'a'), true);
  assert.equal(policy.refuses('Network.getResponseBody', { requestId }, 'b'), false);
  assert.equal(
    send('Network.responseReceived', {
      requestId: 'late',
      loaderId: 's',
      response: { url: 'http://[', securityDetails: { subjectName: 'marker' } },
    }).params.response.url,
    ''
  );
  assert.equal(policy.refuses('Network.getResponseBody', { requestId: 'late' }, 'a'), true);
  assert.equal(
    send('Network.requestWillBeSent', {
      requestId: 'ordinary',
      loaderId: 'next',
      request: { url: 'https://ordinary.test/path' },
    }),
    undefined
  );
  events.push(event('Target.detachedFromTarget', { sessionId: 'a' }, 'browser'));
  assert.equal(policy.refuses('Network.getResponseBody', { requestId }, 'a'), false);
});
