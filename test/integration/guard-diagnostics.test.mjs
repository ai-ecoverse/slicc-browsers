import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { parseURL } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { connect, launch, origins } from './cdp-client.mjs';

const set = JSON.parse(
  await readFile(new URL('../../guard-vectors.json', import.meta.url), 'utf8')
);

const vector = (id) => ({
  id,
  kind: 'cdp',
  scope: 'any',
  targets: ['seven'],
  setup: [{ page: 'tab', url: '{ordinary}/doc?n={tag}' }],
  trigger: [{ cdp: 'Page.getFrameTree', as: 'tree' }],
  observe: {
    tree: { check: { result: 'tree', path: 'ok', equals: true, observer: 'client' } },
  },
  liveCheck: { loaded: '{ordinary}/doc?n={tag}', observer: 'fixture' },
  control: { origin: 'ordinary', via: 'guard', expected: { tree: true } },
  expected: { tree: true },
});

test('paused answer evidence survives a not-live C5 leg', async () => {
  const v = {
    ...vector('C5.fixture'),
    setup: [{ text: 'seed' }],
    trigger: [{ cdp: 'Fixture.pause', as: 'attempt' }],
    observe: {
      attempt: { check: { result: 'attempt', path: 'ok', equals: true, observer: 'client' } },
    },
    liveCheck: { result: 'attempt', path: 'result.live', equals: true, observer: 'client' },
    expected: { attempt: true },
    control: { via: 'unguarded', origin: 'ordinary', expected: { attempt: true } },
  };
  const make = (guarded) => {
    const events = [];
    return {
      events,
      async send(method) {
        if (method === 'Fixture.pause') {
          events.push({
            method: 'Fetch.requestPaused',
            sessionId: 'S',
            params: { requestId: 'P', request: { url: 'https://ordinary.test/' } },
          });
          return { live: !guarded };
        }
        if (guarded && method === 'Fetch.continueRequest')
          throw Object.assign(new Error(), {
            cdp: { code: -32000, message: 'slicc: refused: request is sealed' },
          });
        return {};
      },
    };
  };
  const {
    results: [row],
  } = await run(
    { ...set, vectors: [v], variants: { prompt: 0 } },
    {
      client: make(true),
      unguarded: make(false),
      fixture: { log: () => [] },
      targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
      settleScale: 0.01,
    }
  );
  assert.equal(row.live, 'fail');
  for (const side of ['control', 'guarded']) {
    const [receipt] = row.evidence[side].answers;
    assert.deepEqual(
      [receipt.name, receipt.method, receipt.sessionId, receipt.outcome],
      [
        'answer.P.Fetch.requestPaused',
        'Fetch.continueRequest',
        'S',
        side === 'control' ? 'admitted' : 'refused',
      ]
    );
    if (side === 'guarded')
      assert.deepEqual(receipt.error, {
        code: -32000,
        message: 'slicc: refused: request is sealed',
      });
  }
});

for (const [parallel, kill, states] of [
  [2, 'A', ['fail', 'pass', 'incomplete', 'pass']],
  [1, 'D', ['pass', 'pass', 'pass', 'fail']],
  [1, 'A', ['fail', 'incomplete', 'incomplete', 'incomplete']],
])
  test(`a dead raw slot fails the killing row: ${parallel} slots, killed on ${kill}`, async () => {
    const ids = ['A', 'B', 'C', 'D'].map((c) => 'D1.' + c),
      killer = 'D1.' + kill;
    const rows = ids.map((id) => ({
      ...vector(id),
      setup: [{ text: 'seed' }],
      liveCheck: { result: 'tree', path: 'ok', equals: true, observer: 'client' },
    }));
    const probed = [],
      opened = [],
      logged = [];
    const execution = await run(
      { ...set, vectors: rows, variants: { prompt: 0 } },
      {
        parallel,
        clientFactory: ({ slot, vector: { id } }) => {
          let dead = false;
          opened.push(id);
          const raw = {
            events: [],
            async send(method) {
              if (method === 'Browser.getVersion') probed.push(id);
              if (dead) throw new Error('closed');
              return {};
            },
          };
          const client = {
            events: [],
            async send(method) {
              const result = await raw.send(method);
              if (id === killer && method === 'Page.getFrameTree') {
                assert.equal(slot, 0);
                dead = true;
              }
              return result;
            },
          };
          return {
            client,
            unguarded: raw,
            close() {
              if (dead) throw new Error('closed');
            },
          };
        },
        log: (r) => logged.push(structuredClone(r)),
        fixture: { log: () => [] },
        targets: { ordinary: 'https://ordinary.test', seven: 'https://seven.sliccy.ai' },
        settleScale: 0.01,
      }
    );
    const { results } = execution;
    assert.deepEqual(
      results.map((r) => r.id),
      ids
    );
    assert.deepEqual(
      results.map((r) => r.guarded),
      states
    );
    assert.equal(execution.summary().pass, false);
    const attempted = ids.filter((_, i) => states[i] !== 'incomplete');
    assert.deepEqual(opened.sort(), attempted);
    assert.deepEqual(probed.sort(), attempted);
    const note = 'slot browser stopped answering during ' + killer;
    for (const r of [results.find((r) => r.id === killer), logged.find((r) => r.id === killer)]) {
      assert.equal(r.guarded, 'fail');
      assert.ok(r.notes.includes(note));
      assert.ok(r.errors.includes(note));
    }
    for (const r of results.filter((r) => r.guarded === 'incomplete'))
      assert.deepEqual(
        [r.control, r.live, r.why],
        ['incomplete', 'incomplete', 'incomplete: slot browser not answering after ' + killer]
      );
  });

test('onStart, the in-flight view and rowTimeoutMs fail only the stuck row', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const started = [];
  const closed = [];
  const seen = [];
  try {
    const running = run(
      { ...set, vectors: [vector('D1.stuck'), vector('D1.after')], variants: { prompt: 0 } },
      {
        targets: origins(fixture),
        fixture,
        rowTimeoutMs: 4000,
        onStart: (row) => started.push(row.id),
        clientFactory: async ({ vector: { id } }) => {
          const client = await connect(browser.ws);
          const hung = new Set();
          return {
            client: {
              ...client,
              send: (method, params, sessionId) =>
                id === 'D1.stuck' && method === 'Page.getFrameTree'
                  ? new Promise((_, reject) => hung.add(reject))
                  : client.send(method, params, sessionId),
            },
            unguarded: client,
            close: async () => {
              closed.push(id);
              for (const reject of hung) reject(new Error('closed'));
              client.close();
            },
          };
        },
      }
    );
    const sampling = (async () => {
      for (let i = 0; i < 400 && seen.length === 0; i++) {
        const views = running.inFlight();
        if (views.some((item) => item.clients.client.length > 0)) seen.push(...views);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    })();
    const { results, inFlight } = await running;
    await sampling;
    assert.deepEqual(started, ['D1.stuck', 'D1.after']);
    assert.deepEqual(closed, ['D1.stuck', 'D1.after']);
    assert.deepEqual(inFlight(), []);
    const [stuck, after] = results;
    assert.equal(stuck.control, 'fail');
    assert.equal(stuck.guarded, 'fail');
    assert.match(stuck.errors[0], /^row timed out after 4000ms: /);
    assert.equal(stuck.inFlight.id, 'D1.stuck');
    assert.equal(stuck.inFlight.leg, 'control');
    assert.equal(stuck.inFlight.phase, 'trigger');
    assert.equal(stuck.inFlight.step, 0);
    const call = stuck.inFlight.clients.client.find((item) => item.method === 'Page.getFrameTree');
    assert.ok(
      call && call.ageMs >= 3000 && typeof call.session === 'string',
      JSON.stringify(stuck)
    );
    assert.equal(after.control, 'pass', JSON.stringify(after));
    assert.equal(after.guarded, 'pass', JSON.stringify(after));
    assert.ok(seen.some((item) => item.id === 'D1.stuck' && item.target === 'seven'));
  } finally {
    await browser.close();
    await fixture.close();
  }
});

test('a Target.createBrowserContext that times out once is retried, and the row still runs', {
  timeout: 120000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const client = await connect(browser.ws);
  let first = true;
  const slow = {
    ...client,
    send: async (method, params, sessionId) => {
      if (method === 'Target.createBrowserContext' && first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        throw new Error('CDP timeout Target.createBrowserContext');
      }
      return client.send(method, params, sessionId);
    },
  };
  try {
    const { results } = await run(
      { ...set, vectors: [vector('D1.context')], variants: { prompt: 0 } },
      {
        client: slow,
        unguarded: slow,
        targets: origins(fixture),
        fixture,
        capabilities: { browserContexts: true, browserSession: true },
      }
    );
    assert.equal(results[0].control, 'pass', JSON.stringify(results[0]));
    assert.equal(results[0].guarded, 'pass', JSON.stringify(results[0]));
    assert.deepEqual(
      results[0].notes.filter((note) => !note.includes('observer target')),
      [
        'control Target.createBrowserContext retried once after: CDP timeout Target.createBrowserContext',
      ]
    );
  } finally {
    client.close();
    await browser.close();
    await fixture.close();
  }
});

test('a browser_ui target that auto-attaches and never answers is left alone', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const client = await connect(browser.ws);
  const ui = {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'UI-SESSION',
      targetInfo: {
        targetId: 'UI-TARGET',
        type: 'browser_ui',
        url: 'chrome://omnibox-popup.top-chrome/',
        attached: true,
      },
      waitingForDebugger: false,
    },
  };
  const hung = [];
  const chrome = {
    ...client,
    send: (method, params, sessionId) => {
      if (sessionId === 'UI-SESSION') {
        hung.push(method);
        return new Promise(() => {});
      }
      const sent = client.send(method, params, sessionId);
      if (method !== 'Target.setAutoAttach' || sessionId || !params?.autoAttach) return sent;
      client.events.push(ui);
      return sent.then(
        (result) => new Promise((resolve) => setTimeout(() => resolve(result), 300))
      );
    },
  };
  try {
    const vector = set.vectors.find((item) => item.id === 'C3.popup-on-redirect-302');
    const { results } = await run(
      { ...set, vectors: [{ ...vector, targets: ['seven'] }], variants: { prompt: 0 } },
      {
        client: chrome,
        unguarded: chrome,
        targets: origins(fixture),
        fixture,
        capabilities: { autoAttach: true, browserSession: true, browserContexts: true },
        rowTimeoutMs: 60000,
      }
    );
    assert.equal(results[0].control, 'pass', JSON.stringify(results[0]));
    assert.deepEqual(hung, []);
  } finally {
    client.close();
    await browser.close();
    await fixture.close();
  }
});

for (const [scale, passes] of [
  [1, false],
  [3, true],
]) {
  test(`a beacon that lands 8 s late ${passes ? 'passes' : 'fails'} the control at settleScale ${scale}`, {
    timeout: 240000,
  }, async () => {
    const fixture = await fixtureServer();
    const browser = await launch(fixture);
    const client = await connect(browser.ws);
    const seen = new Map();
    const late = {
      log: () =>
        fixture.log().filter((entry) => {
          if (!parseURL(entry.url)?.pathname.startsWith('/beacon')) return true;
          if (!seen.has(entry.url)) seen.set(entry.url, Date.now());
          return Date.now() - seen.get(entry.url) >= 8000;
        }),
    };
    try {
      const vector = set.vectors.find((item) => item.id === 'C2.chain-301-302-303');
      const { results } = await run(
        { ...set, vectors: [{ ...vector, targets: ['seven'] }], variants: { prompt: 0 } },
        {
          client,
          unguarded: client,
          targets: origins(fixture),
          fixture: late,
          settleScale: scale,
          capabilities: { autoAttach: true, browserSession: true, browserContexts: true },
        }
      );
      const [row] = results;
      if (passes) assert.equal(row.control, 'pass', JSON.stringify(row));
      else {
        assert.equal(row.control, 'fail', JSON.stringify(row));
        assert.ok(
          row.errors.some((error) => /^settle: no beacon from \S+ within 5000ms$/.test(error)),
          JSON.stringify(row.errors)
        );
      }
    } finally {
      client.close();
      await browser.close();
      await fixture.close();
    }
  });
}
