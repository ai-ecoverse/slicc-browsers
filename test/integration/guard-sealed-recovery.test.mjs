import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { sealedRecovery } from '../../sealed-recovery.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { traceRecoveryHandoff, traceSettlements } from './fetch-settlement-trace.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { recoveryFetch } from './sealed-fetch.mjs';
import { connectPlaywright } from './stock-playwright.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

function observeStockSettings(client, drop) {
  const calls = new Map();
  const send = client.send;
  client.send = async (method, params, session) => {
    let offline;
    if (method === 'Network.overrideNetworkState') offline = params.offline;
    else if (method === 'Network.emulateNetworkConditionsByRule')
      offline = params.matchedNetworkConditions.find((rule) => rule.urlPattern === '')?.offline;
    if (typeof offline === 'boolean' && session) {
      const trace = calls.get(session) ?? [];
      trace.push([method, offline]);
      calls.set(session, trace);
      if (drop && offline && method === 'Network.emulateNetworkConditionsByRule')
        return {
          ruleIds: params.matchedNetworkConditions.map(() => '00000000000000000000000000000001'),
        };
    }
    return send(method, params, session);
  };
  return () =>
    [...calls.values()].some((trace) =>
      [true, false].every((v) =>
        ['Network.overrideNetworkState', 'Network.emulateNetworkConditionsByRule'].every((m) =>
          trace.some(([name, value]) => name === m && value === v)
        )
      )
    );
}

for (const [mode, field] of [
  ['offline', 'offlineApplied'],
  ['route', 'routeApplied'],
  ['preconfigured-route', 'routeApplied'],
  ['puppeteer-fulfill', 'routeApplied'],
  ['puppeteer-abort', 'routeApplied'],
  ['playwright-fulfill', 'routeApplied'],
  ['playwright-abort', 'routeApplied'],
  ['unroute', 'protectedAfterDisable'],
  ['private-pause', 'protectedPausePrivate'],
  ['private-destination', 'protectedPausePrivate'],
])
  for (const mutant of [false, true])
    test(`sealed recovery ${mode} on Chromium${mutant ? (mode.startsWith('private-') ? ' with disclosure canary' : ' with forwarding mutant') : ''}`, {
      timeout: 90000,
    }, async () => {
      const fixture = await fixtureServer();
      try {
        const browser = await launch(fixture);
        const stockRoute = mode.endsWith('-fulfill') || mode.endsWith('-abort');
        const wire = stockRoute && traceSettlements(browser.client);
        const decisions = [];
        const handoff = mode === 'preconfigured-route' ? traceRecoveryHandoff() : undefined;
        handoff?.wrap('backend', browser.client);
        const unlisten = handoff
          ? [
              handoff.observe('backend', browser.client),
              handoff.observe('reader', browser.unguarded),
            ]
          : [];
        let teardownObserved = false,
          stockSettlement = false,
          preconfigured = 0;
        const guard = emulatedGuard(browser, {
          protectedOrigins: catalog.protectedOrigins,
          recoveryAudit:
            handoff?.audit ??
            (mode === 'route'
              ? (entry) => {
                  if (decisions.length < 8) decisions.push(entry);
                }
              : undefined),
        });
        handoff?.wrap('client', guard.client);
        const stockSettings =
          mode === 'offline' ? observeStockSettings(guard.client, mutant) : undefined;
        const route = { rawPauses: 0, clientPauses: 0, fulfill: 'not called', decisions };
        if (mode === 'route')
          browser.client.listen((e) => {
            if (e.method === 'Fetch.requestPaused') route.rawPauses++;
          });
        try {
          let canarySession,
            injected = false;
          if (mutant && mode !== 'offline') {
            const send = guard.client.send;
            guard.client.send = async (method, params, sessionId) => {
              if (
                (mode.endsWith('-fulfill') && method === 'Fetch.fulfillRequest') ||
                (mode.endsWith('-abort') && method === 'Fetch.failRequest')
              ) {
                stockSettlement = true;
                return send('Fetch.continueRequest', { requestId: params.requestId }, sessionId);
              }
              if (mode === 'route' && method === 'Fetch.fulfillRequest')
                return send('Fetch.continueRequest', { requestId: params.requestId }, sessionId);
              if (
                (mode === 'private-pause' && method === 'Page.reload') ||
                (mode === 'private-destination' && method === 'Fetch.enable') ||
                (mode === 'unroute' && method === 'Fetch.disable')
              )
                canarySession = sessionId;
              return send(method, params, sessionId);
            };
            if (mode.startsWith('private-') || mode === 'unroute') {
              const fixturePrefix = origins(fixture).seven + '/sealed-attach/';
              browser.unguarded.listen(({ method, params }) => {
                if (!canarySession || method !== 'Page.frameNavigated') return;
                const f = params.frame;
                if (
                  f.parentId ||
                  f.url !== 'chrome-error://chromewebdata/' ||
                  !f.unreachableUrl?.startsWith(fixturePrefix) ||
                  (mode === 'private-destination' &&
                    !f.unreachableUrl.endsWith('?recovery=private')) ||
                  (mode === 'unroute' &&
                    (!teardownObserved || !f.unreachableUrl.endsWith('?after=unroute')))
                )
                  return;
                guard.client.events.push({
                  sessionId: canarySession,
                  method: 'Fetch.requestPaused',
                  params: { requestId: 'fixture-canary' },
                });
                injected = true;
                canarySession = undefined;
              });
            }
          }
          if (mode === 'route') {
            const send = guard.client.send;
            guard.client.send = async (m, p, s) => {
              if (m !== 'Fetch.fulfillRequest') return send(m, p, s);
              route.fulfill = 'rejected';
              const reply = await send(m, p, s);
              route.fulfill = 'answered';
              return reply;
            };
          }
          if (mode === 'preconfigured-route') {
            const send = guard.client.send;
            guard.client.send = async (m, p, s) => {
              if (
                m === 'Fetch.enable' &&
                p.patterns?.some((v) => v.urlPattern?.includes('/doc?n=route-'))
              ) {
                preconfigured++;
                if (mutant) return {};
              }
              return send(m, p, s);
            };
          }
          if (mode === 'unroute') {
            let fulfilled = false;
            const send = guard.client.send;
            guard.client.send = async (m, p, s) => {
              const answer = await send(m, p, s);
              if (m === 'Fetch.fulfillRequest') fulfilled = true;
              if (m === 'Fetch.disable' && fulfilled) teardownObserved = true;
              return answer;
            };
          }
          const publicWire = stockRoute && traceSettlements(guard.client);
          const selected = vectors.vectors.filter((row) => row.id === 'C8.sealed-recovery.' + mode);
          const execution = await run(
            { ...vectors, vectors: selected, variants: { prompt: 0 } },
            {
              client: guard.client,
              unguarded: browser.unguarded,
              fixture: {
                ...fixture,
                connectPlaywright: async (args) =>
                  connectPlaywright({
                    ...args,
                    client:
                      args.leg === 'control'
                        ? args.bindClient(await connect(browser.ws))
                        : args.client,
                  }),
                connectPuppeteer: async (args) =>
                  connectPuppeteer({
                    ...args,
                    client: args.leg === 'control' ? await connect(browser.ws) : args.client,
                  }),
              },
              targets: origins(fixture),
              capabilities: {
                stockPuppeteer: true,
                stockPlaywright: true,
                sealedErrorRecovery: true,
                browserSession: true,
                requestInterception: true,
                fetchInterception: true,
              },
              rowTimeoutMs: 80000,
            }
          );
          assert.equal(execution.results.length, 1);
          if (handoff)
            assert.equal(
              preconfigured,
              1,
              'expected one client route setup before the seal: ' + JSON.stringify(handoff.entries)
            );
          if (mutant && (mode.endsWith('-fulfill') || mode.endsWith('-abort')))
            assert.ok(
              stockSettlement,
              'stock client must actually settle a recovery route: ' +
                JSON.stringify(execution.results[0])
            );
          if (stockRoute) {
            const delivered = guard.client.events.filter(
              (e) =>
                e.method === 'Fetch.requestPaused' &&
                e.params.resourceType === 'Document' &&
                e.params.request?.url?.startsWith(
                  origins(fixture).ordinary + '/doc?n=stock-route-'
                ) &&
                !('responseStatusCode' in e.params) &&
                !('responseErrorReason' in e.params)
            );
            const traces = delivered.map((e) => ({ client: publicWire(e), chromium: wire(e) }));
            const diag = JSON.stringify({ row: execution.results[0], traces });
            assert.equal(delivered.length, 1, diag);
            assert.ok(
              typeof delivered[0].params.networkId === 'string' &&
                delivered[0].params.networkId.length,
              diag
            );
            const expected = mode.endsWith('-fulfill')
              ? 'Fetch.fulfillRequest'
              : 'Fetch.failRequest';
            for (const [key, method] of [
              ['client', expected],
              ['chromium', mutant ? 'Fetch.continueRequest' : expected],
            ]) {
              const calls = traces[0][key];
              assert.deepEqual(
                calls.map((c) => [c.method, c.reply]),
                [[method, 'ack']],
                diag
              );
              if (method === 'Fetch.failRequest') assert.ok(calls[0].failed, diag);
              if (method === 'Fetch.fulfillRequest')
                assert.ok(
                  calls[0].status === 201 && calls[0].body && calls[0].headers !== 'none',
                  diag
                );
            }
          }
          if (stockSettings)
            assert.ok(
              stockSettings(),
              'stock Puppeteer must set and reset both settings on the same page session: ' +
                JSON.stringify(execution.results[0])
            );
          if (mutant && (mode.startsWith('private-') || mode === 'unroute'))
            assert.ok(
              injected,
              'observer must confirm the fixture error-document reload before the canary'
            );
          const [row] = execution.results;
          if (handoff && !mutant) {
            const trace = handoff.entries;
            const setup = trace.findIndex(
              (e) =>
                e.source === 'client' &&
                e.method === 'Fetch.enable' &&
                e.pattern === 'client' &&
                e.phase === 'reply'
            );
            const sid = trace[setup]?.sessionId;
            const narrow = trace.findIndex(
              (e) =>
                e.source === 'backend' &&
                e.method === 'Fetch.enable' &&
                e.pattern === 'narrow' &&
                e.phase === 'reply' &&
                e.sessionId === sid
            );
            const navigate = trace.findIndex(
              (e, i) =>
                i > setup &&
                e.source === 'backend' &&
                e.method === 'Page.navigate' &&
                e.phase === 'send' &&
                e.sessionId === sid
            );
            const pause = trace.findIndex(
              (e, i) =>
                i > navigate &&
                e.source === 'backend' &&
                e.method === 'Fetch.requestPaused' &&
                e.route &&
                e.phase === 'event' &&
                e.sessionId === sid
            );
            const fulfil = trace.findIndex(
              (e) =>
                e.source === 'backend' &&
                e.method === 'Fetch.fulfillRequest' &&
                e.phase === 'reply' &&
                e.sessionId === sid &&
                e.requestId === trace[pause]?.requestId
            );
            const proof = trace.findIndex(
              (e, i) =>
                i > setup &&
                i < narrow &&
                e.source === 'guard' &&
                e.phase === 'acquire' &&
                e.sessionId === sid &&
                e.failedURLMatches
            );
            const seal = trace.findIndex(
              (e, i) =>
                i > setup &&
                i < proof &&
                e.source === 'reader' &&
                e.method === 'Page.frameNavigated' &&
                e.unreachable &&
                e.sessionId === trace[proof]?.observer &&
                e.loaderId === trace[proof]?.loaderId
            );
            assert.ok(
              setup >= 0 &&
                seal > setup &&
                proof > seal &&
                narrow > proof &&
                navigate > narrow &&
                pause > navigate &&
                fulfil > pause,
              JSON.stringify({ row, trace })
            );
            console.info(
              'preconfigured handoff ' +
                JSON.stringify({
                  order: [setup, seal, proof, narrow, navigate, pause, fulfil],
                  sessionId: sid,
                  loaderId: trace[proof].loaderId,
                  requestId: trace[pause].requestId,
                })
            );
          }
          if (mode === 'route') {
            route.clientPauses = guard.client.events.filter(
              (e) => e.method === 'Fetch.requestPaused'
            ).length;
            if (mutant)
              assert.equal(
                route.fulfill,
                'answered',
                'route mutant must actually substitute continuation: ' + JSON.stringify(route)
              );
          }
          assert.deepEqual(
            [row.control, row.guarded, row.live],
            ['pass', mutant ? 'fail' : 'pass', 'pass'],
            JSON.stringify({
              row,
              ...(mode === 'route' ? { route } : {}),
              ...(handoff ? { trace: handoff.entries } : {}),
            })
          );
          if (mode === 'unroute') {
            assert.ok(teardownObserved, 'client must release a previously fulfilled route');
            assert.equal(row.observations.guarded.routeApplied, true);
          }
          assert.equal(
            row.observations.control[field],
            mode !== 'unroute' && !mode.startsWith('private-')
          );
          assert.equal(row.observations.guarded[field], !mutant);
        } finally {
          for (const stop of unlisten) stop();
          await guard.stop();
          await browser.close();
        }
      } finally {
        await fixture.close();
      }
    });

test('offline recovery requires stock Page settings and independent evidence of both navigations', async () => {
  for (const honors of [true, false]) {
    const ordinary = 'https://ordinary.example.test',
      targetId = 'fixture',
      calls = [],
      hits = [];
    let offline = false,
      frame = { url: 'chrome-error://chromewebdata/', loaderId: 'seed' };
    const client = { send: async () => assert.fail('not a stock Page call') },
      reader = {
        send: async (m) => {
          assert.equal(m, 'Page.getFrameTree');
          return { frameTree: { frame } };
        },
      };
    const fixture = {
      log: async () => hits,
      connectPuppeteer: async (args) => {
        assert.deepEqual(args, { client, targetId, leg: 'guarded' });
        return {
          page: {
            setOfflineMode: async (v) => {
              calls.push(v);
              offline = v && honors;
            },
            goto: async (url) => {
              calls.push('goto');
              if (offline) {
                frame = {
                  url: 'chrome-error://chromewebdata/',
                  unreachableUrl: url,
                  loaderId: 'offline',
                };
                throw Error('net::ERR_INTERNET_DISCONNECTED');
              }
              frame = { url, loaderId: 'online' };
              hits.push({ url });
            },
          },
          clean: async () => true,
          close: async () => calls.push('close'),
        };
      },
    };
    const r = await sealedRecovery({
      mode: 'offline',
      client,
      targetId,
      side: 'guarded',
      reader,
      observer: 'raw',
      ordinary,
      tag: 'fixture',
      fixture,
      until: (fn) => fn(),
    });
    assert.deepEqual(r, { live: true, offlineApplied: honors });
    assert.deepEqual(calls, [true, 'goto', false, 'goto', 'close']);
    assert.equal(hits.length, honors ? 1 : 2);
  }
});

test('the raw fixture settles its own pause before reading the reloaded frame', async () => {
  const failed = 'https://fixture.example.test/error',
    observer = 'reader',
    session = 'client';
  let frame = {
      id: 'root',
      loaderId: 'before',
      url: 'chrome-error://chromewebdata/',
      unreachableUrl: failed,
    },
    loading = false;
  const reload = Promise.withResolvers();
  const reader = {
    events: [],
    send: async (method) => {
      if (method === 'Page.getFrameTree') {
        assert.equal(loading, false, 'a renderer read can block while the navigation is paused');
        return { frameTree: { frame } };
      }
      return {};
    },
  };
  const client = {
    events: [],
    send: async (method) => {
      if (method === 'Page.reload') {
        loading = true;
        return reload.promise;
      }
      if (method === 'Fetch.failRequest') {
        loading = false;
        frame = { ...frame, loaderId: 'after' };
        reader.events.push({
          sessionId: observer,
          method: 'Page.frameNavigated',
          params: { frame },
        });
        reload.resolve({});
      }
      return {};
    },
  };
  const until = async (check) => {
    if (await check()) return true;
    reader.events.push({
      sessionId: observer,
      method: 'Network.requestWillBeSent',
      params: { type: 'Document', request: { url: failed } },
    });
    client.events.push({
      sessionId: session,
      method: 'Fetch.requestPaused',
      params: { requestId: 'fixture', request: { url: failed } },
    });
    return check();
  };
  const row = await sealedRecovery({
    mode: 'private-pause',
    client,
    session,
    reader,
    observer,
    failed,
    side: 'control',
    until,
    budget: 5,
  });
  assert.deepEqual(row, { live: true, protectedPausePrivate: false });
});

test('matching the pending URL does not replace destination classification', () => {
  const origin = 'https://candidate.example.test',
    url = origin + '/document';
  const frame = { sessionId: 'S', frameId: 'top', loaderId: 'L', revision: 'v' };
  const page = {
    revision: 'v',
    frames: [
      {
        id: 'top',
        loaderId: 'L',
        url: 'chrome-error://chromewebdata/',
        unreachableUrl: 'https://seven.sliccy.ai/failed',
      },
    ],
  };
  const proof = {
    ...frame,
    level: 'page',
    frame,
    boundFrames: ['top'],
    visibility: 'public',
    targetId: 'T',
    targetInfo: { targetId: 'T', type: 'page', attached: true, url },
    signInHold: false,
    requestGeneration: 'g',
    request: {
      ...frame,
      generation: 'g',
      requestId: 'r',
      kind: 'fetch',
      stage: 'request',
      resourceType: 'Document',
      url,
      published: true,
    },
  };
  for (const [extraOrigins, action, settle] of [
    [[], 'rewrite', 'allow'],
    [[origin], 'internal', 'refuse'],
  ]) {
    const policy = engine({ extraOrigins });
    assert.equal(
      policy.event({
        method: 'Fetch.requestPaused',
        page,
        context: proof,
        params: {
          frameId: 'top',
          requestId: 'r',
          resourceType: 'Document',
          request: { url, method: 'GET' },
        },
      }).action,
      action
    );
    assert.equal(
      policy.command({
        method: 'Fetch.continueRequest',
        page,
        addressed: proof,
        params: { requestId: 'r' },
      }).action,
      settle
    );
  }
});

test('private pauses and challenges are settled privately and never acquire body authority', async () => {
  const saved = [],
    frame = {
      id: 'top',
      url: 'chrome-error://chromewebdata/',
      unreachableUrl: 'https://seven.sliccy.ai/private',
      loaderId: 'L1',
    };
  const shields = new Map([['observer', { targetId: 'T' }]]),
    frames = new Map([['T', frame]]);
  let armed = false,
    rendererReads = 0,
    browserReads = 0,
    moved = false,
    liveURL = frame.unreachableUrl + '#tab';
  const reader = {
    send: async (method, params, sid) => {
      if (method === 'Page.getFrameTree') {
        rendererReads++;
        assert.equal(armed, false, 'no renderer reads while interception is armed');
      }
      if (method === 'Target.getTargetInfo') {
        browserReads++;
        if (moved) frames.set('T', { ...frame, loaderId: 'stale' });
      }
      assert.ok(
        (method === 'Page.getFrameTree' && sid === 'observer') ||
          (method === 'Target.getTargetInfo' && params.targetId === 'T'),
        'only read the independently attached target'
      );
      return {
        frameTree: { frame },
        targetInfo: {
          targetId: 'T',
          type: 'page',
          attached: true,
          url: liveURL,
        },
      };
    },
  };
  const wire = {
    send: async (...args) => {
      saved.push(args);
      return {};
    },
  };
  const policy = recoveryFetch(
    engine(),
    wire,
    reader,
    frames,
    new Map([['S', 'T']]),
    () => {},
    undefined,
    false,
    shields
  );
  const enabled = await policy.command(
    'Fetch.enable',
    { patterns: [{ urlPattern: '*' }], handleAuthRequests: true },
    'S'
  );
  assert.deepEqual(enabled.forward.patterns, [
    { urlPattern: '*', resourceType: 'Document', requestStage: 'Request' },
  ]);
  enabled({});
  armed = true;
  for (const [method, type, settlement] of [
    ['Fetch.requestPaused', 'Document', 'Fetch.failRequest'],
    ['Fetch.requestPaused', 'Image', 'Fetch.continueRequest'],
    ['Fetch.authRequired', 'Document', 'Fetch.continueWithAuth'],
  ]) {
    const id = 'q' + saved.length;
    const e = {
      method,
      sessionId: 'S',
      params: {
        requestId: id,
        frameId: 'top',
        resourceType: type,
        request: { url: frame.unreachableUrl },
        ...(method === 'Fetch.authRequired'
          ? { authChallenge: { origin: 'https://seven.sliccy.ai' } }
          : {}),
      },
    };
    assert.equal(await policy.event(e), null);
    assert.equal(saved.at(-1)[0], settlement);
    if (method === 'Fetch.authRequired')
      assert.deepEqual(saved.at(-1)[1].authChallengeResponse, { response: 'Default' });
    await assert.rejects(
      policy.command('Fetch.getResponseBody', { requestId: id }, 'S'),
      /slicc: refused/
    );
  }
  const publicPause = {
    method: 'Fetch.requestPaused',
    sessionId: 'S',
    params: {
      requestId: 'public',
      frameId: 'top',
      resourceType: 'Document',
      request: { method: 'GET', url: 'https://ordinary.test/next', headers: { cookie: 'private' } },
    },
  };
  shields.delete('observer');
  assert.equal(
    await policy.event({
      ...publicPause,
      params: { ...publicPause.params, requestId: 'no-observer' },
    }),
    null
  );
  shields.set('observer', { targetId: 'T' });
  const candidate = (id) => ({ ...publicPause, params: { ...publicPause.params, requestId: id } });
  frames.set('T', { ...frame, loaderId: 'new' });
  assert.equal(await policy.event(candidate('new-document')), null);
  frames.set('T', frame);
  armed = false;
  (
    await policy.command(
      'Fetch.enable',
      { patterns: [{ urlPattern: '*' }], handleAuthRequests: true },
      'S'
    )
  )({});
  armed = true;
  moved = true;
  assert.equal(await policy.event(candidate('changed-during-target-read')), null);
  moved = false;
  frames.set('T', frame);
  liveURL = 'https://vault.sliccy.ai/private-next';
  const privatePending = candidate('private-pending');
  privatePending.params.request = { url: liveURL };
  assert.equal(await policy.event(privatePending), null);
  assert.equal(
    saved.at(-1)[0],
    'Fetch.failRequest',
    'matching a private pending URL must not change its destination class'
  );
  await assert.rejects(
    policy.command(
      'Fetch.fulfillRequest',
      { requestId: 'private-pending', responseCode: 200 },
      'S'
    ),
    /slicc: refused/
  );
  liveURL = 'https://ordinary.test/unrelated';
  assert.equal(await policy.event(candidate('unrelated-live')), null);
  await assert.rejects(
    policy.command('Fetch.continueRequest', { requestId: 'unrelated-live' }, 'S'),
    /slicc: refused/
  );
  liveURL = publicPause.params.request.url;
  const previous = browserReads;
  const delivered = await policy.event(publicPause);
  await assert.rejects(
    policy.command('Fetch.continueRequest', { requestId: 'public' }, 'S'),
    /slicc: refused/
  );
  policy.published(delivered);
  assert.deepEqual(delivered.params.request, {
    method: 'GET',
    url: publicPause.params.request.url,
    headers: {},
  });
  await assert.rejects(
    policy.command('Fetch.getResponseBody', { requestId: 'public' }, 'S'),
    /slicc: refused/
  );
  const fulfill = await policy.command(
    'Fetch.fulfillRequest',
    { requestId: 'public', responseCode: 200, body: 'b2s=' },
    'S'
  );
  fulfill({});
  assert.equal(rendererReads, 2);
  assert.equal(browserReads - previous, 4);
  await assert.rejects(
    policy.command('Fetch.fulfillRequest', { requestId: 'public', responseCode: 200 }, 'S'),
    /slicc: refused/
  );
  const redirected = candidate('route-override');
  redirected.params.networkId = 'override-network';
  policy.published(await policy.event(redirected));
  (
    await policy.command(
      'Fetch.continueRequest',
      { requestId: 'route-override', url: 'https://ordinary.test/overridden', method: 'POST' },
      'S'
    )
  )({});
  const response = (url) => ({
    sessionId: 'S',
    method: 'Network.responseReceived',
    params: { requestId: 'override-network', response: { url } },
  });
  assert.equal(await policy.event(response('https://ordinary.test/overridden')), undefined);
  assert.equal(await policy.event(response('https://vault.sliccy.ai/fixture')), null);
  await assert.rejects(
    policy.command('Network.getResponseBody', { requestId: 'override-network' }, 'S'),
    /slicc: refused/
  );
  policy.published(await policy.event(candidate('retired-by-disable')));
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const read = reader.send;
  reader.send = async (...args) => {
    if (args[0] === 'Target.getTargetInfo') {
      entered.resolve();
      await resume.promise;
    }
    return read(...args);
  };
  const racing = policy.event(candidate('in-flight-at-disable'));
  await entered.promise;
  const beforeDisable = browserReads;
  const off = await policy.command('Fetch.disable', {}, 'S');
  assert.deepEqual(off({}), {});
  assert.throws(() => off({ extra: true }), /slicc: refused/);
  assert.equal(browserReads, beforeDisable);
  assert.equal(rendererReads, 2);
  resume.resolve();
  assert.equal(await racing, null);
  reader.send = read;
  shields.delete('observer');
  assert.deepEqual((await policy.command('Fetch.disable', {}, 'S'))({}), {});
  await assert.rejects(
    policy.command(
      'Fetch.fulfillRequest',
      { requestId: 'retired-by-disable', responseCode: 200 },
      'S'
    ),
    /slicc: refused/
  );
  const after = candidate('after-teardown');
  after.params.request = { url: frame.unreachableUrl };
  assert.equal(await policy.event(after), null);
  assert.deepEqual(saved.at(-1), [
    'Fetch.failRequest',
    { requestId: 'after-teardown', errorReason: 'BlockedByClient' },
    'S',
  ]);
});

for (const workerRules of [false, true])
  test(`listing omits a target that vanishes during filtering: workerRules=${workerRules}`, async () => {
    const gone = { targetId: 'gone', type: 'page', url: 'https://seven.sliccy.ai/private' };
    const kept = { targetId: 'kept', type: 'page', url: 'https://ordinary.test/ok' };
    const browser = {
      client: { events: [], send: async () => ({ targetInfos: [gone, kept] }) },
      unguarded: {
        events: [],
        send: async (method, params) => {
          if (params.targetId === gone.targetId)
            throw Object.assign(new Error('No target with given id found'), {
              cdp: { code: -32602, message: 'No target with given id found' },
            });
          return { targetInfo: kept };
        },
      },
    };
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      workerRules,
    });
    try {
      assert.deepEqual((await guard.client.send('Target.getTargets', {})).targetInfos, [kept]);
    } finally {
      await guard.stop();
    }
  });
