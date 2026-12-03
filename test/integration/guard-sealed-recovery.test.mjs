import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { sealedRecovery } from '../../sealed-recovery.mjs';
import { launch, origins } from './cdp-client.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { recoveryFetch } from './sealed-fetch.mjs';

for (const [mode, field] of [
  ['offline', 'offlineApplied'],
  ['route', 'routeApplied'],
  ['private-pause', 'protectedPausePrivate'],
])
  for (const mutant of [false, true])
    test(`sealed recovery ${mode} on Chromium${mutant ? (mode === 'private-pause' ? ' with disclosure canary' : ' with forwarding mutant') : ''}`, {
      timeout: 90000,
    }, async () => {
      const fixture = await fixtureServer();
      try {
        const browser = await launch(fixture);
        const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
        try {
          let canarySession,
            injected = false;
          if (mutant) {
            const send = guard.client.send;
            guard.client.send = async (method, params, sessionId) => {
              if (
                mode === 'offline' &&
                method === 'Network.emulateNetworkConditions' &&
                params.offline
              )
                return {};
              if (mode === 'route' && method === 'Fetch.fulfillRequest')
                return send('Fetch.continueRequest', { requestId: params.requestId }, sessionId);
              if (mode === 'private-pause' && method === 'Page.reload') canarySession = sessionId;
              return send(method, params, sessionId);
            };
            if (mode === 'private-pause') {
              const fixturePrefix = origins(fixture).seven + '/sealed-attach/';
              browser.unguarded.listen(({ method, params }) => {
                if (!canarySession || method !== 'Page.frameNavigated') return;
                const f = params.frame;
                if (
                  f.parentId ||
                  f.url !== 'chrome-error://chromewebdata/' ||
                  !f.unreachableUrl?.startsWith(fixturePrefix)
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
          const selected = vectors.vectors.filter((row) => row.id === 'C8.sealed-recovery.' + mode);
          const execution = await run(
            { ...vectors, vectors: selected, variants: { prompt: 0 } },
            {
              client: guard.client,
              unguarded: browser.unguarded,
              fixture,
              targets: origins(fixture),
              capabilities: {
                browserSession: true,
                requestInterception: true,
                fetchInterception: true,
              },
              rowTimeoutMs: 80000,
            }
          );
          assert.equal(execution.results.length, 1);
          if (mutant && mode === 'private-pause')
            assert.ok(
              injected,
              'observer must confirm the fixture error-document reload before the canary'
            );
          const [row] = execution.results;
          assert.deepEqual(
            [row.control, row.guarded, row.live],
            ['pass', mutant ? 'fail' : 'pass', 'pass'],
            JSON.stringify(row)
          );
          assert.equal(row.observations.control[field], mode !== 'private-pause');
          assert.equal(row.observations.guarded[field], !mutant);
        } finally {
          await guard.stop();
          await browser.close();
        }
      } finally {
        await fixture.close();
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

test('private pauses and challenges are settled privately and never acquire body authority', async () => {
  const saved = [],
    frame = {
      id: 'top',
      url: 'chrome-error://chromewebdata/',
      unreachableUrl: 'https://seven.sliccy.ai/private',
      loaderId: 'L1',
    };
  const reader = {
    send: async () => ({
      sessionId: 'observer',
      frameTree: { frame },
      targetInfo: {
        targetId: 'T',
        type: 'page',
        attached: true,
        url: frame.unreachableUrl + '#tab',
      },
    }),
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
    new Map([['T', frame]]),
    new Map([['S', 'T']]),
    () => {}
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
  assert.deepEqual((await policy.event(publicPause)).params.request, {
    method: 'GET',
    url: 'https://ordinary.test',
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
  await assert.rejects(
    policy.command('Fetch.fulfillRequest', { requestId: 'public', responseCode: 200 }, 'S'),
    /slicc: refused/
  );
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
