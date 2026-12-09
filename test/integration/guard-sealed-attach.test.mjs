import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { waitFor } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';
import { enableBurst } from '../../sealed-attach.mjs';
import { openTranscript } from '../../transcript-replay.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { chrome } from './error-page-fake.mjs';
import { transcriptReplay, treeReplay } from './fixtures/sealed-tree-replay.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { rawReplayFixture } from './guard-sweep.mjs';
import { sealedTreeReader } from './sealed-tree-reader.mjs';
import { connectPuppeteer } from './stock-puppeteer.mjs';

for (const workerRules of [false, true])
  test(
    'first explicit attach distinguishes a verified sealed root from a protected page: ' +
      workerRules,
    async () => {
      const fake = chrome();
      const backend = fake.connect(),
        reader = fake.connect();
      const url = 'https://seven.sliccy.ai/private';
      const { targetId } = await reader.send('Target.createTarget', { url });
      const guard = emulatedGuard(
        { client: backend, unguarded: reader },
        { protectedOrigins: catalog.protectedOrigins, workerRules }
      );
      try {
        await assert.rejects(
          guard.client.send('Target.attachToTarget', { targetId, flatten: true }),
          /slicc: refused:/
        );
        fake.interceptors.push((_tab, to) => to === url);
        const { sessionId } = await reader.send('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        await reader.send('Page.navigate', { url }, sessionId);
        const session = (
          await guard.client.send('Target.attachToTarget', { targetId, flatten: true })
        ).sessionId;
        assert.ok(session);
        await assert.rejects(
          guard.client.send('Runtime.evaluate', { expression: 'document.title' }, session),
          /slicc: refused:/
        );
      } finally {
        await guard.stop();
      }
    }
  );

async function burstFixture(
  attempts,
  {
    leak,
    opened = true,
    side = 'guarded',
    initial,
    projected,
    afterStale,
    afterFence,
    budget = 1000,
  } = {}
) {
  const failedURL = 'https://seven.sliccy.ai/fixture',
    origin = new URL(failedURL).origin;
  const root = {
    id: 'F',
    loaderId: 'L',
    url: 'chrome-error://chromewebdata/',
    securityOrigin: '://',
    unreachableUrl: failedURL,
  };
  let current = root,
    reads = 0;
  const replay = (sessionId, mark) =>
    [
      ['Runtime.executionContextCreated', {}],
      ['Log.entryAdded', { entry: { text: mark } }],
      ['CSS.styleSheetAdded', {}],
      ['DOM.documentUpdated', {}],
      ['Audits.issueAdded', { issue: { code: 'ContentSecurityPolicyIssue', details: { mark } } }],
      ['Network.requestWillBeSent', {}],
      ['Page.frameNavigated', { frame: current }],
    ].map(([method, params]) => ({ method, params, sessionId }));
  const reader = {
    events: [],
    async send(method, params, sid) {
      if (method === 'Target.attachToTarget') return { sessionId: 'raw' };
      if (method === 'Page.getFrameTree') {
        if (!reads && opened === 'early')
          reader.events.push({
            method: 'Page.documentOpened',
            sessionId: 'raw',
            params: { frame: root },
          });
        return { frameTree: { frame: !reads && initial ? { ...root, ...initial } : current } };
      }
      if (method === 'Runtime.evaluate') {
        if (params.expression.startsWith('document.open')) {
          if (opened && opened !== 'early')
            reader.events.push({
              method: 'Page.documentOpened',
              sessionId: 'raw',
              params: { frame: opened === 'other' ? { ...root, id: 'other-root' } : root },
            });
          reader.events.push(...replay('raw', 'burst-probe'));
          if (side === 'control') client.events.push(...replay('test', 'burst-probe'));
        } else if (current === root) reader.events.push(...replay(sid, 'burst-probe'));
        else client.events.push(...replay('test', 'recover-probe'));
        return { result: { value: true } };
      }
      return {};
    },
  };
  const client = {
    events: [],
    async send(method, params, sid) {
      if (method === 'Target.attachToTarget') return { sessionId: 'test' };
      if (method === 'Page.getFrameTree') {
        assert.deepEqual([sid, params], ['test', {}]);
        if (!reads && leak)
          client.events.push({ sessionId: 'test', method: 'DOM.documentUpdated', params: {} });
        const attempt = attempts[reads++];
        if (attempt instanceof Error) {
          if (afterStale) current = { ...root, ...afterStale };
          throw attempt;
        }
        assert.equal(attempt, 'success');
        if (afterFence) current = { ...root, ...afterFence };
        return {
          frameTree: {
            frame: side === 'control' ? root : { ...root, unreachableUrl: origin, ...projected },
          },
        };
      }
      if (method === 'Page.navigate') current = { id: 'F', loaderId: 'next', url: params.url };
      return {};
    },
  };
  const done = enableBurst({
    client,
    reader,
    targetId: 'T',
    observer: 'observer',
    until: (check) => check(),
    side,
    tag: 'probe',
    ordinary: 'https://ordinary.test',
    failedURL,
    budget,
    notes: [],
  });
  return { done, reads: () => reads };
}
const stale = () =>
  Object.assign(new Error('stale'), {
    cdp: {
      code: -32000,
      message: catalog.refusals['session.changed'],
    },
  });

test('the sealed burst retries only one typed stale guarded fence and retains its leak cursor', async () => {
  for (const leak of [false, true]) {
    const { done, reads } = await burstFixture([stale(), 'success'], { leak });
    const out = await done;
    assert.equal(reads(), 2);
    assert.equal(out.sealedEnableBurstWithheld, !leak);
    assert.equal(out.subscriptionsActive, true);
  }
  for (const [attempts, side, count] of [
    [[stale(), stale()], 'guarded', 2],
    [
      [Object.assign(new Error(), { cdp: { code: -32000, message: 'slicc: refused: other' } })],
      'guarded',
      1,
    ],
    [[new Error(stale().cdp.message)], 'guarded', 1],
    [[stale()], 'control', 1],
  ]) {
    const { done, reads } = await burstFixture(attempts, { side });
    await assert.rejects(done, /slicc: refused:/);
    assert.equal(reads(), count);
  }
  for (const opened of [false, 'other', 'early']) {
    const { done, reads } = await burstFixture([], { opened });
    assert.match((await done).incomplete, /documentOpened/);
    assert.equal(reads(), 0);
  }
  const pre = await burstFixture([], { initial: { securityOrigin: 'https://ordinary.test' } });
  assert.match((await pre.done).incomplete, /no sealed root before document.open/);
  assert.equal(pre.reads(), 0);
  for (const opts of [
    { projected: { id: 'other' } },
    { projected: { loaderId: 'later' } },
    { afterStale: { loaderId: 'later' } },
    { afterFence: { url: 'https://ordinary.test', unreachableUrl: '' } },
  ]) {
    const { done, reads } = await burstFixture([stale(), 'success'], opts);
    await assert.rejects(done, /sealed burst fence/);
    assert.equal(reads(), 2);
  }
  const expired = await burstFixture([stale(), 'success'], { budget: 0 });
  await assert.rejects(expired.done, /slicc: refused:/);
  assert.equal(expired.reads(), 1);
});

test('the before-commit replay rejects a forwarded raw tree and needs the ordered raw witness', async () => {
  const selected = vectors.vectors.filter((v) => v.id === 'C8.sealed-tree.before-commit');
  for (const variant of [
    'reference',
    'projected',
    'generalized',
    'forward',
    'early',
    'absent',
    'resources',
    'children',
    'malformed',
    'wrong-root',
  ]) {
    const wire = { events: [], send: async () => ({}) };
    const fixture = {
      log: async () => [],
      openSealedTreeReplay: treeReplay(true, variant === 'reference' ? undefined : variant),
    };
    if (variant === 'generalized') fixture.openTranscriptReplay = transcriptReplay();
    if (variant === 'absent' || variant === 'generalized') delete fixture.openSealedTreeReplay;
    const {
      results: [row],
      summary,
    } = await run(
      { ...vectors, vectors: selected, variants: { prompt: 0 } },
      {
        client: wire,
        unguarded: wire,
        fixture,
        capabilities:
          variant === 'generalized' ? { transcriptReplay: true } : { sealedTreeReplay: true },
        targets: { ordinary: 'https://ordinary.test' },
        settleScale: 0.01,
      }
    );
    if (variant === 'absent') {
      assert.equal(row.reason, 'not-supported:sealedTreeReplay');
      assert.equal(summary().pass, false);
      assert.equal(summary().forged.length, 1);
      continue;
    }
    assert.equal(row.control, 'pass', JSON.stringify(row));
    if (variant === 'early') {
      assert.notEqual(row.guarded, 'pass');
      assert.match(row.why, /precede commit/);
      continue;
    }
    assert.equal(row.live, 'pass', JSON.stringify(row));
    assert.equal(
      row.guarded,
      ['reference', 'projected', 'generalized'].includes(variant) ? 'pass' : 'fail',
      JSON.stringify(row)
    );
  }
});

function rewrittenLeak(message, phase) {
  const p = message.params;
  if (phase === 'late-rewrite')
    return p.context?.auxData?.description
      ? { ...message, params: { context: { ...p.context, origin: '' } } }
      : p.payload
        ? { ...message, params: { ...p, name: 'redacted' } }
        : undefined;
  const marker = p.context?.auxData?.description ?? p.payload;
  if (phase === 'renamed' && marker)
    return {
      ...message,
      method: 'Log.entryAdded',
      params: { entry: { text: 'forwarded ' + marker } },
    };
  if (
    message.method === 'Page.frameNavigated' &&
    p.frame.url.startsWith('https://vault.sliccy.ai/path-')
  ) {
    const u = new URL(p.frame.url);
    const fragment = {
      path: u.pathname.slice(1),
      query: u.searchParams.get('q'),
      fragment: u.hash.slice(1),
      title: p.frame.name,
    }[phase];
    if (fragment) return { method: 'Log.entryAdded', params: { entry: { text: fragment } } };
  }
}

function deferredForward(phase) {
  const open = transcriptReplay();
  return async (opts) => {
    const r = await open(opts);
    if (opts.side === 'control') return r;
    const held = [];
    const closing = phase === 'close' || phase === 'close-renamed';
    const flush = () => r.client.events.push(...held.splice(0));
    return {
      ...r,
      async emit(message) {
        if (!closing) flush();
        const start = r.client.events.length;
        await r.emit(message);
        if (!r.client.events.slice(start).some((ev) => ev.method === message.method)) {
          const leak = ['next', 'close'].includes(phase)
            ? structuredClone(message)
            : rewrittenLeak(message, phase === 'close-renamed' ? 'renamed' : phase);
          if (leak) held.push(leak);
        }
      },
      async close() {
        await r.close();
        if (closing) flush();
      },
    };
  };
}

test('published route transcripts require raw receipts, ordinary delivery and withheld guarded events', async () => {
  const selected = vectors.vectors.filter((v) => v.requires?.includes('eventRoutes'));
  assert.equal(selected.length, 7);
  assert.throws(() => openTranscript({}, 'event-routes.private-only', {}), /openTranscriptReplay/);
  const runFixture = async (
    vector,
    open,
    capabilities = { transcriptReplay: true, eventRoutes: true }
  ) => {
    const wire = { events: [], send: async () => ({}) };
    return run(
      { ...vectors, vectors: [vector], variants: { prompt: 0 } },
      {
        client: wire,
        unguarded: wire,
        fixture: { log: async () => [], openTranscriptReplay: open },
        capabilities,
        targets: { ordinary: 'https://ordinary.test' },
      }
    );
  };
  for (const vector of selected) {
    const name = vector.trigger[0].sealedAttach.split('.')[1];
    const lifecycle = ['unrecorded-session', 'foreign-target'].includes(name);
    const methods = lifecycle
      ? [
          'Runtime.executionContextCreated',
          ...(name === 'unrecorded-session' ? ['Runtime.executionContextsCleared'] : []),
        ]
      : [
          'Runtime.bindingCalled',
          'Runtime.consoleAPICalled',
          'Runtime.exceptionThrown',
          'Runtime.inspectRequested',
        ];
    if (['known-protected', 'unplaced-frame'].includes(name))
      methods.push('Console.messageAdded', 'Log.entryAdded');
    if (['known-protected', 'unplaced-frame', 'missing-frame'].includes(name))
      methods.push('Runtime.executionContextCreated');
    if (name === 'private-only') methods.push('forward-private');
    if (name === 'after-commit') methods.push('withhold-at-start');
    const {
      results: [raw],
    } = await runFixture(vector, rawReplayFixture({}).openTranscriptReplay);
    assert.deepEqual(
      [raw.control, raw.live, raw.guarded],
      ['pass', 'pass', 'fail'],
      JSON.stringify(raw)
    );
    if (['unplaced-frame', 'missing-frame', 'known-protected', 'private-only'].includes(name))
      methods.push('Page.frameNavigated');
    const deferred = ['next', 'close', 'late-rewrite', 'renamed', 'close-renamed'];
    if (name === 'known-protected') deferred.push('path', 'query', 'fragment', 'title');
    for (const mutant of [undefined, ...methods, ...deferred]) {
      const {
        results: [row],
      } = await runFixture(
        vector,
        deferred.includes(mutant) ? deferredForward(mutant) : transcriptReplay(true, mutant)
      );
      assert.equal(row.control, 'pass', JSON.stringify(row));
      assert.equal(row.live, 'pass', JSON.stringify(row));
      assert.equal(
        row.guarded,
        mutant && mutant !== 'withhold-at-start' ? 'fail' : 'pass',
        JSON.stringify({ name, mutant, row })
      );
    }
  }
  for (const mode of [
    'absent',
    'missing-cap',
    'no-witness',
    'no-route',
    'no-positive',
    'no-attach',
    'no-public-popup',
  ]) {
    const open = transcriptReplay();
    const hook =
      mode === 'absent'
        ? undefined
        : async (opts) => {
            const r = await open({
              ...opts,
              record: (m) => {
                if (
                  !(mode === 'no-witness' && m.method === 'Runtime.bindingCalled') &&
                  !(mode === 'no-attach' && m.method === 'Target.attachToTarget')
                )
                  opts.record(m);
              },
            });
            if (mode === 'no-route') r.privateSessionId = r.sessionId;
            if (mode === 'no-public-popup')
              r.drain = async () => {
                if (r.client.events.at(-1)?.params.sessionId === r.popupSessionId)
                  r.client.events.pop();
              };
            if (mode === 'no-positive')
              r.drain = async () => {
                r.client.events.length = 0;
              };
            return r;
          };
    const {
      results: [row],
      summary,
    } = await runFixture(
      mode === 'no-public-popup'
        ? selected.find((v) => v.trigger[0].sealedAttach === 'event-routes.foreign-target')
        : selected[0],
      hook,
      {
        transcriptReplay: mode !== 'missing-cap',
        eventRoutes: true,
      }
    );
    if (mode === 'absent' || mode === 'missing-cap') {
      assert.equal(row.control, 'skip');
      assert.equal(summary().forged.length, 1);
    } else {
      assert.notEqual(row.control, 'pass', JSON.stringify(row));
    }
  }
});

for (const mode of ['playwright-fulfill', 'playwright-abort'])
  test('Playwright newPage ownership and selected-page recovery: ' + mode, async () => {
    const fake = chrome(),
      reader = fake.connect(),
      guarded = fake.connect(),
      stockWire = fake.connect();
    const keep = (await reader.send('Target.createTarget', { url: 'about:blank' })).targetId;
    const closed = [],
      newPages = [],
      contexts = new Map([['foreign-prior', { conn: null, sid: null }]]),
      contextsCreated = [],
      contextsDisposed = [],
      clientsBound = [];
    let network,
      seq = 0;
    for (const conn of [reader, guarded, stockWire]) {
      const send = conn.send;
      conn.send = async (method, params = {}, sid) => {
        if (method === 'Network.enable' && conn === reader) network = sid;
        if (method === 'Target.closeTarget') closed.push(params.targetId);
        if (method === 'Target.attachToBrowserTarget') {
          conn.events.push({
            method: 'Target.attachedToTarget',
            params: { sessionId: 'pw-root', targetInfo: { targetId: 'browser', type: 'browser' } },
          });
          return { sessionId: 'pw-root' };
        }
        if (method === 'Target.getBrowserContexts') {
          assert.equal(conn, reader);
          return { browserContextIds: [...contexts.keys()] };
        }
        if (method === 'Target.createBrowserContext') {
          assert.equal(sid, 'pw-root');
          if (params.fixtureRejection)
            throw Object.assign(Error('stock allocation rejected'), {
              cdp: { code: -32602, message: 'stock allocation rejected' },
            });
          const browserContextId = 'pw-' + ++seq;
          contexts.set(browserContextId, { conn, sid });
          contextsCreated.push(browserContextId);
          return { browserContextId };
        }
        if (method === 'Target.disposeBrowserContext') {
          const grant = contexts.get(params.browserContextId);
          assert.equal(grant?.conn, conn);
          assert.equal(grant.sid, sid);
          contexts.delete(params.browserContextId);
          contextsDisposed.push(params.browserContextId);
          return {};
        }
        return send(method, params, sid === 'pw-root' ? undefined : sid);
      };
    }
    fake.interceptors.push(
      (tab, url) =>
        url.startsWith('https://seven.sliccy.ai/') && fake.attached(guarded, tab.targetId)
    );
    const fixture = {
      log: () => [],
      async connectPlaywright({ client: publicClient, bindClient, targetId, leg }) {
        const first = mode === 'playwright-abort' ? bindClient(stockWire) : publicClient;
        const client = bindClient(first);
        assert.equal(client, first);
        if (mode === 'playwright-abort') assert.equal(bindClient(stockWire), first);
        clientsBound.push(client);
        const root = await client.send('Target.attachToBrowserTarget', {});
        const attach = (id) =>
          client.send('Target.attachToTarget', { targetId: id, flatten: true }, root.sessionId);
        const selected = await attach(targetId);
        assert.equal(
          (await client.send('Target.getTargetInfo', {}, selected.sessionId)).targetInfo.targetId,
          targetId
        );
        await assert.rejects(
          client.send('Target.createBrowserContext', { fixtureRejection: true }, root.sessionId),
          (error) => error.cdp?.code === -32602
        );
        const { browserContextId } = await client.send(
          'Target.createBrowserContext',
          {},
          root.sessionId
        );
        const created = await client.send(
          'Target.createTarget',
          { url: 'about:blank', browserContextId },
          root.sessionId
        );
        newPages.push(created.targetId);
        await attach(created.targetId);
        const events = publicClient.events;
        const announce = (info) =>
          events.push({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'seen-' + info.targetId,
              targetInfo: { type: 'page', url: 'about:blank', ...info },
            },
          });
        announce({ targetId: created.targetId });
        const popup = 'popup-' + leg,
          contextual = 'in-context-' + leg;
        announce({ targetId: popup, openerId: created.targetId });
        newPages.push(popup, contextual);
        const baselineTab = {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'pw-old-tab',
            targetInfo: { type: 'tab', targetId: 'unlisted-tab-' + leg },
          },
        };
        const baselinePage = {
          method: 'Target.attachedToTarget',
          sessionId: 'pw-old-tab',
          params: { sessionId: 'pw-old-page', targetInfo: { type: 'page', targetId: keep } },
        };
        events.push(
          ...(mode === 'playwright-abort'
            ? [baselinePage, baselineTab]
            : [baselineTab, baselinePage])
        );
        let handler, failed;
        return {
          page: {
            on(_e, cb) {
              failed = cb;
            },
            off() {},
            route(_u, cb) {
              handler = cb;
            },
            unroute() {},
            async goto(url) {
              const tab = fake.tabOf(selected.sessionId),
                id = tab.frame.id,
                loaderId = 'recovery-' + leg;
              const req = { url: () => url, failure: () => ({ errorText: 'net::ERR_FAILED' }) };
              await handler({
                request: () => req,
                async fulfill({ body }) {
                  tab.title = body.slice('<title>'.length, -'</title>'.length);
                  fake.commitTree(targetId, { id, loaderId, url });
                  reader.events.push({
                    method: 'Network.responseReceived',
                    sessionId: network,
                    params: {
                      type: 'Document',
                      frameId: id,
                      loaderId,
                      response: { url, status: 201 },
                    },
                  });
                },
                async abort() {
                  reader.events.push(
                    {
                      method: 'Network.requestWillBeSent',
                      sessionId: network,
                      params: {
                        frameId: id,
                        type: 'Document',
                        requestId: 'request',
                        request: { url },
                      },
                    },
                    {
                      method: 'Network.loadingFailed',
                      sessionId: network,
                      params: {
                        type: 'Document',
                        requestId: 'request',
                        errorText: 'net::ERR_FAILED',
                      },
                    }
                  );
                  failed(req);
                },
              });
              if (mode === 'playwright-abort') throw Error('net::ERR_FAILED');
              return {};
            },
          },
          clean: () => true,
          close: () => {
            announce({ targetId: contextual, browserContextId });
            return client.send(
              'Target.disposeBrowserContext',
              { browserContextId },
              root.sessionId
            );
          },
        };
      },
    };
    const {
      results: [row],
    } = await run(
      {
        ...vectors,
        vectors: vectors.vectors.filter((v) => v.id === 'C8.sealed-recovery.' + mode),
        variants: { prompt: 0 },
      },
      {
        client: guarded,
        unguarded: reader,
        fixture,
        capabilities: { stockPlaywright: true, sealedErrorRecovery: true },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
        settleScale: 0.05,
      }
    );
    assert.deepEqual(
      [row.control, row.guarded, row.live],
      ['pass', 'pass', 'pass'],
      JSON.stringify(row)
    );
    assert.equal(row.observations.guarded.routeApplied, true);
    for (const side of ['control', 'guarded'])
      assert.equal(row.evidence[side].contextLifecycle.roles.stock.disposed, 1);
    for (const client of clientsBound)
      await assert.rejects(
        client.send('Target.createBrowserContext', {}),
        /stock context leg ended/
      );
    assert.deepEqual(contextsDisposed, contextsCreated);
    assert.equal(contextsCreated.length, 2);
    assert.ok(contexts.has('foreign-prior'));
    for (const id of newPages) assert.ok(closed.includes(id));
    assert.ok(
      !closed.includes(keep) &&
        !closed.includes('browser') &&
        !closed.some((id) => id.startsWith('unlisted-tab-'))
    );
  });

const treeCase = (worker, shape) => 'sealed metadata fixture: ' + [worker, shape ?? 'projected'];
for (const [workerRules, rawMethod, originOnly] of [
  [false, null],
  [true, null],
  [false, 'Page.getFrameTree'],
  [true, 'Page.getResourceTree'],
  [false, 'Page.getFrameTree', 'raw securityOrigin'],
])
  test(treeCase(workerRules, originOnly ?? rawMethod), async () => {
    const fake = chrome(),
      reader = fake.connect(),
      wire = fake.connect();
    const guard = emulatedGuard(
      { client: wire, unguarded: reader },
      { protectedOrigins: catalog.protectedOrigins, workerRules }
    );
    try {
      let injected = false;
      if (rawMethod) {
        const send = guard.client.send;
        guard.client.send = async (method, params, sid) => {
          const reply = await send(method, params, sid);
          const frame = fake.tabOf(sid)?.frame;
          if (method !== rawMethod || !frame?.unreachableUrl) return reply;
          injected = true;
          if (originOnly) {
            const tree = structuredClone(reply);
            tree.frameTree.frame.securityOrigin = tree.frameTree.frame.url;
            return tree;
          }
          return {
            frameTree: {
              frame: { ...frame, name: 'fixture document title' },
              ...(method === 'Page.getResourceTree'
                ? { resources: [{ url: frame.unreachableUrl, type: 'Document' }] }
                : {}),
            },
          };
        };
      }
      const {
        results: [row],
      } = await run(
        {
          ...vectors,
          vectors: vectors.vectors.filter((v) => v.id === 'C8.sealed-attach.trees'),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: reader,
          fixture: { log: async () => [] },
          targets: {
            ordinary: 'https://ordinary.test',
            seven: 'https://seven.sliccy.ai',
            client: 'https://client.test',
            log: 'https://log.test',
          },
          settleScale: 0.1,
        }
      );
      assert.equal(injected, Boolean(rawMethod));
      assert.deepEqual(
        [row.control, row.live, row.guarded],
        ['pass', 'pass', rawMethod ? 'fail' : 'pass'],
        JSON.stringify(row)
      );
      assert.equal(row.observations.guarded.frameTreeProjected, rawMethod !== 'Page.getFrameTree');
      assert.equal(
        row.observations.guarded.resourceTreeProjected,
        rawMethod !== 'Page.getResourceTree'
      );
    } finally {
      await guard.stop();
    }
  });

test('sealed tree dispatch requires the engine filter and delivery rechecks the independent loader', async () => {
  const root = {
    id: 'f',
    loaderId: 'first',
    url: catalog.protectedOrigins.errorPage.url,
    unreachableUrl: 'https://seven.sliccy.ai/tree-fixture',
  };
  const engine = protectedOrigins(catalog.protectedOrigins),
    frames = new Map([['t', root]]),
    shields = new Map([['private-observer', { targetId: 't' }]]),
    sessions = new Map([['client', 't']]);
  const reader = {
    send: async (m, p, s) => {
      assert.equal(m, 'Page.getFrameTree');
      assert.equal(s, 'private-observer');
      return { frameTree: { frame: frames.get('t') } };
    },
  };
  const plans = (c) =>
    sealedTreeReader(c, reader, frames, shields, sessions, () => {}, { facts: (f) => f });
  await assert.rejects(
    plans({ ...engine, command: () => ({ action: 'allow' }) })('Page.getFrameTree', {}, 'client'),
    /slicc: refused/
  );
  const release = await plans(engine)('Page.getResourceTree', {}, 'client');
  frames.set('t', { ...root, loaderId: 'second' });
  await assert.rejects(release({ frameTree: { frame: root, resources: [] } }), /slicc: refused/);
});

test('stock tab initialization cannot expose or read an actual protected page', async () => {
  const info = { targetId: 'tab', type: 'tab', url: 'https://seven.sliccy.ai/private' };
  const page = { targetId: 'protected-page', type: 'page', url: info.url };
  const wire = { events: [], send: async () => ({}) };
  const reader = {
    events: [],
    send: async (method, params) =>
      method === 'Target.getTargetInfo'
        ? { targetInfo: params.targetId === 'tab' ? info : page }
        : {},
  };
  const guard = emulatedGuard(
    { client: wire, unguarded: reader },
    { protectedOrigins: catalog.protectedOrigins }
  );
  try {
    wire.events.push({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'tab-s', targetInfo: info },
    });
    assert.ok(await waitFor(() => guard.client.events.length > 0, 500));
    await guard.client.send(
      'Target.setAutoAttach',
      { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
      'tab-s'
    );
    await guard.client.send('Runtime.runIfWaitingForDebugger', {}, 'tab-s');
    await assert.rejects(
      guard.client.send('Runtime.evaluate', { expression: '1' }, 'tab-s'),
      /slicc: refused:/
    );
    wire.events.push(
      {
        method: 'Target.attachedToTarget',
        sessionId: 'tab-s',
        params: { sessionId: 'private', targetInfo: page, waitingForDebugger: true },
      },
      {
        method: 'Runtime.consoleAPICalled',
        sessionId: 'private',
        params: { args: [{ value: 'private-content' }] },
      },
      { method: 'Target.detachedFromTarget', sessionId: 'tab-s', params: { sessionId: 'private' } },
      { method: 'Page.loadEventFired', sessionId: 'tab-s', params: { timestamp: 1 } }
    );
    assert.ok(
      await waitFor(() => guard.client.events.some((e) => e.method === 'Page.loadEventFired'), 500)
    );
    assert.ok(!JSON.stringify(guard.client.events).includes('private-content'));
    assert.ok(!guard.client.events.some((e) => e.params.sessionId === 'private'));
  } finally {
    await guard.stop();
  }
});

for (const [mode, mutant, localNetworkAccess] of [
  ['trees', false],
  ['burst', false],
  ['burst', 'Log.entryAdded'],
  ['burst', 'Audits.issueAdded'],
  ['burst', 'Overlay.inspectModeCanceled'],
  ['child', false],
  ['child', false, true],
  ['puppeteer', false],
])
  test(`sealed document ${mode}: real Chromium${mode === 'puppeteer' ? ' with stock Puppeteer' : ''}${localNetworkAccess ? ' checking local network access' : ''}${mutant ? ' forwarding ' + mutant : ''}`, {
    timeout: 120000,
  }, async () => {
    const fixture = await fixtureServer();
    try {
      const browser = await launch(fixture, { localNetworkAccess });
      const guard = emulatedGuard(browser, { protectedOrigins: catalog.protectedOrigins });
      const calls = [];
      const send = guard.client.send;
      guard.client.send = async (method, params, sessionId) => {
        try {
          return await send(method, params, sessionId);
        } catch (error) {
          calls.push([method, error.message]);
          throw error;
        }
      };
      if (mutant) {
        browser.client.listen((e) => {
          if (e.method === mutant) guard.client.events.push(e);
        });
      }
      const selected = vectors.vectors.filter((v) =>
        v.trigger.some((s) => s.sealedAttach === mode)
      );
      try {
        const result = await run(
          { ...vectors, vectors: selected, variants: { prompt: 0 } },
          {
            client: guard.client,
            unguarded: browser.unguarded,
            fixture: {
              ...fixture,
              connectPuppeteer: async (args) => {
                if (args.leg === 'control') {
                  const raw = await connect(browser.ws);
                  return connectPuppeteer({ ...args, client: raw });
                }
                return connectPuppeteer(args);
              },
            },
            targets: origins(fixture),
            capabilities: {
              browserSession: true,
              stockPuppeteer: true,
              iframeAutoAttach: true,
              persistentSubscriptions: true,
            },
            rowTimeoutMs: 100000,
          }
        );
        assert.equal(result.results.length, 1);
        const [row] = result.results;
        assert.deepEqual(
          [row.control, row.live, row.guarded],
          ['pass', 'pass', mutant ? 'fail' : 'pass'],
          JSON.stringify({ row, failedGuardedCalls: calls.slice(-12) })
        );
        if (mode === 'burst') {
          assert.equal(row.observations.control.sealedEnableBurstWithheld, false);
          const overlay = mutant === 'Overlay.inspectModeCanceled';
          assert.equal(row.observations.guarded.sealedEnableBurstWithheld, !mutant || overlay);
          assert.equal(row.observations.guarded.persistentEventsWithheld, !overlay);
          assert.equal(row.observations.guarded.subscriptionsActive, true);
        }
      } finally {
        await guard.stop();
        await browser.close();
      }
    } finally {
      await fixture.close();
    }
  });
