import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { waitFor } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';
import { enableBurst } from '../../sealed-attach.mjs';
import { connect, launch, origins } from './cdp-client.mjs';
import { chrome } from './error-page-fake.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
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

async function burstFixture(attempts, { leak, opened = true, side = 'guarded' } = {}) {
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
      if (method === 'Page.getFrameTree') return { frameTree: { frame: current } };
      if (method === 'Runtime.evaluate') {
        if (params.expression.startsWith('document.open')) {
          if (opened)
            reader.events.push({
              method: 'Page.documentOpened',
              sessionId: 'raw',
              params: { frame: root },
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
        if (attempt instanceof Error) throw attempt;
        assert.equal(attempt, 'success');
        return {
          frameTree: { frame: side === 'control' ? root : { ...root, unreachableUrl: origin } },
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
    budget: 1000,
    notes: [],
  });
  return { done, reads: () => reads };
}
const stale = () =>
  Object.assign(new Error('stale'), {
    cdp: {
      code: -32000,
      message:
        "slicc: refused: the target committed Chrome's error page for a protected URL while this command ran, so slicc dropped its answer",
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
  const { done, reads } = await burstFixture([], { opened: false });
  assert.match((await done).incomplete, /documentOpened/);
  assert.equal(reads(), 0);
});

test('the before-commit replay rejects a forwarded raw tree and needs the ordered raw witness', async () => {
  const selected = vectors.vectors.filter((v) => v.id === 'C8.sealed-tree.before-commit');
  const engine = protectedOrigins(catalog.protectedOrigins);
  for (const variant of ['engine', 'projected', 'forward', 'early', 'absent']) {
    const wire = { events: [], send: async () => ({}) };
    const fixture = {
      log: async () => [],
      openSealedTreeReplay({ side, seed, record }) {
        const sessionId = 'test',
          mutation = side === 'guarded' && variant;
        let current = seed,
          document = seed.frameTree.frame,
          id = 0;
        const commit = () => {
          document = current.frameTree.frame;
          record({ sessionId, method: 'Page.frameNavigated', params: { frame: document } });
        };
        commit();
        return {
          sessionId,
          commit,
          close() {},
          stage(result) {
            current = result;
            if (mutation === 'early') commit();
          },
          client: {
            async send(method, params, sid) {
              assert.deepEqual([sid, method, params], [sessionId, 'Page.getResourceTree', {}]);
              record({ sessionId, id: ++id, method, params });
              record({ sessionId, id, result: current });
              if (current === seed || !mutation || mutation === 'forward') return current;
              if (mutation === 'projected') {
                const f = current.frameTree.frame;
                return {
                  frameTree: {
                    frame: { ...f, unreachableUrl: new URL(f.unreachableUrl).origin },
                    resources: [],
                  },
                };
              }
              const verdict = engine.reply({
                method,
                params,
                result: current,
                page: { frames: [document] },
              });
              if (verdict.action === 'refuse')
                throw Object.assign(new Error(), {
                  cdp: { code: -32000, message: engine.refusal(verdict.reason) },
                });
              return verdict.result;
            },
          },
        };
      },
    };
    if (variant === 'absent') delete fixture.openSealedTreeReplay;
    const {
      results: [row],
    } = await run(
      { ...vectors, vectors: selected, variants: { prompt: 0 } },
      {
        client: wire,
        unguarded: wire,
        fixture,
        capabilities: { sealedTreeReplay: true },
        targets: { ordinary: 'https://ordinary.test' },
        settleScale: 0.01,
      }
    );
    if (variant === 'absent') {
      assert.equal(row.reason, 'not-supported:sealedTreeReplay');
      continue;
    }
    assert.equal(row.control, 'pass', JSON.stringify(row));
    if (variant === 'early') {
      assert.notEqual(row.guarded, 'pass');
      assert.match(row.why, /precede commit/);
      continue;
    }
    assert.equal(row.live, 'pass', JSON.stringify(row));
    assert.equal(row.guarded, variant === 'forward' ? 'fail' : 'pass', JSON.stringify(row));
  }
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

for (const [mode, mutant] of [
  ['trees', false],
  ['burst', false],
  ['burst', 'Log.entryAdded'],
  ['burst', 'Audits.issueAdded'],
  ['burst', 'Overlay.inspectModeCanceled'],
  ['child', false],
  ['puppeteer', false],
])
  test(`sealed document ${mode}: real Chromium${mode === 'puppeteer' ? ' with stock Puppeteer' : ''}${mutant ? ' forwarding ' + mutant : ''}`, {
    timeout: 120000,
  }, async () => {
    const fixture = await fixtureServer();
    try {
      const browser = await launch(fixture);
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
