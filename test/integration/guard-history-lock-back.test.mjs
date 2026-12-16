import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { chrome, quarantining } from './error-page-fake.mjs';

const seven = 'https://seven.sliccy.ai';
const css = 'CSS.mediaQueryResultChanged';
const back = vectors.vectors.find((v) => v.id === 'C8.history-lock.back');
const started = 'Page.frameStartedLoading';
const stopped = 'Page.frameStoppedLoading';
const absent = (method) =>
  Object.assign(new Error(), { cdp: { code: -32601, message: `'${method}' wasn't found` } });

async function row(scenario, { plan = [], observerPage = true, network = true } = {}) {
  const browser = chrome();
  const reader = browser.connect();
  const client = quarantining(browser, {
    historyLock: scenario === 'held seed',
    pageEvent: (clean, event) =>
      browser.tabOf(event.sessionId)?.url.startsWith(seven) ? [] : clean,
  });
  const trace = [];
  const received = [];
  const held = [];
  const emitted = new Set();
  let observerSession;
  let width = 800;
  let guardedSession;
  let windowReady;
  const send = client.send;
  client.send = async (method, params, session) => {
    if (!network && method === 'Network.enable' && session === guardedSession) throw absent(method);
    const tab = browser.tabOf(guardedSession);
    if (tab?.url.startsWith(seven)) {
      if (
        session === guardedSession &&
        method === 'Runtime.evaluate' &&
        params.expression === 'location.href'
      ) {
        if (scenario === 'read') return { result: { value: tab.url } };
        if (scenario === 'session gone') throw new Error('Session not found');
        if (scenario === 'read error')
          throw Object.assign(new Error(), { cdp: { code: -32603, message: 'internal' } });
      }
      if (
        params?.targetId === tab.targetId &&
        scenario === 'attach' &&
        method === 'Target.attachToTarget'
      )
        return client.raw(method, params, session);
      if (
        params?.targetId === tab.targetId &&
        scenario === 'metadata' &&
        method === 'Target.getTargetInfo'
      )
        return {
          targetInfo: { targetId: tab.targetId, url: seven, title: 'private fixture title' },
        };
    }
    const reply = await send(method, params, session);
    if (
      method === 'Target.attachToTarget' &&
      browser.tabOf(reply.sessionId)?.url.startsWith('data:')
    )
      guardedSession = reply.sessionId;
    return reply;
  };
  const deliver = (method, params) => {
    client.events.push({ method, params, sessionId: guardedSession });
    trace.push(method);
    received.push(client.events.length - 1);
  };
  const emit = (at, tab) => {
    if (emitted.has(at)) return;
    emitted.add(at);
    for (const step of plan) {
      if ((step.at ?? 'commit') !== at) continue;
      const params = step.params?.(tab) ?? { frameId: tab.targetId };
      const copy = { ...params, ...step.leak };
      if (step.observer !== false)
        reader.events.push({ method: step.method, params, sessionId: observerSession });
      if (step.client === 'prompt') deliver(step.method, copy);
      else if (step.client !== 'never') held.push([step.method, copy]);
    }
  };
  browser.commits.push((tab) => {
    if (tab !== browser.tabOf(guardedSession) || !tab.url.startsWith(seven)) return;
    emit('commit', tab);
    if (scenario === 'early content') deliver(css, {});
    if (scenario === 'early unparsed') deliver('Network.loadingFinished');
    if (scenario === 'early origin')
      deliver('Network.requestWillBeSent', {
        frameId: tab.frame.id,
        loaderId: tab.frame.loaderId,
        request: { url: tab.url },
      });
    if (scenario === 'target info')
      client.events.push({
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: { targetId: tab.targetId, url: seven, title: 'private fixture title' },
        },
      });
  });
  const raw = reader.send;
  reader.send = async (method, params, session) => {
    const tab = browser.tabOf(session);
    const guarded = tab && tab === browser.tabOf(guardedSession);
    if (
      (!observerPage && method === 'Page.enable' && tab?.url.startsWith(`${seven}/doc?`)) ||
      (!network && method === 'Network.enable' && guarded)
    )
      throw absent(method);
    if (guarded && method === 'Page.getFrameTree') {
      const reply = await raw(method, params, session);
      if (reply.frameTree.frame.url.startsWith(seven)) emit('committed', tab);
      return reply;
    }
    if (guarded && method === 'Page.createIsolatedWorld' && tab.url.startsWith(seven))
      for (const [late, params] of held.splice(0)) deliver(late, params);
    if (guarded && method === 'Network.enable' && scenario === 'resize') {
      const enabled = await raw(method, params, session);
      windowReady = delay(0).then(() => {
        assert.ok(tab.url.startsWith('data:'));
        width -= 37;
        reader.events.push({ method: 'Page.frameResized', params: {}, sessionId: session });
        deliver(css, {});
        deliver(css, {});
        return delay(56);
      });
      return enabled;
    }
    if (guarded && method === 'Page.getNavigationHistory') {
      observerSession = session;
      emit('history', tab);
    }
    if (guarded && method === 'Page.navigateToHistoryEntry') {
      await windowReady;
      observerSession = session;
      if (plan.length) emit('start', tab);
      else deliver(started, { frameId: tab.targetId });
    }
    if (method === 'Runtime.evaluate') {
      const { expression } = params;
      if (expression.includes('innerWidth')) {
        if (guarded && scenario === 'moving') width--;
        if (guarded && scenario === 'CSS still arriving') deliver(css, {});
        if (guarded && scenario === 'unanswered') return new Promise(() => {});
        return { result: { value: tab.url.startsWith('data:') && [width, 600] } };
      }
      if (expression === "document.readyState==='complete' && location.href")
        return { result: { value: tab.url } };
      if (expression.startsWith('void fetch(')) {
        const url = JSON.parse(expression.slice(11, -1));
        reader.events.push({
          method: 'Network.requestWillBeSent',
          params: { request: { url } },
          sessionId: session,
        });
        if (guarded && scenario === 'late content') deliver(css, {});
        if (guarded && scenario === 'late network')
          deliver('Network.loadingFinished', { requestId: 'fixture' });
        return {};
      }
    }
    return raw(method, params, session);
  };
  const {
    results: [result],
  } = await run(
    { ...vectors, vectors: [back], variants: { prompt: 0 } },
    {
      client,
      unguarded: reader,
      targets: { seven, ordinary: 'https://ordinary.example.test' },
      fixture: { log: () => [] },
      settleScale: 0.1,
    }
  );
  assert.equal(result.control, 'pass', JSON.stringify(result));
  return { result, trace, received };
}

test('the ordinary window resizes and delivers two parameterless CSS events before Back starts loading', async () => {
  const { result, trace } = await row('resize');
  assert.deepEqual(trace, [css, css, 'Page.frameStartedLoading']);
  assert.equal(result.guarded, 'pass', JSON.stringify(result));
});

for (const [scenario, causes, method, when] of [
  ['early content', ['content-event'], css, 'before'],
  ['early origin', ['page-network-origin'], 'Network.requestWillBeSent', 'before'],
  ['early unparsed', ['page-network-unparsed'], 'Network.loadingFinished', 'before'],
  ['late content', ['measured-content', 'content-event'], css, 'after'],
  ['late network', ['page-network-after-commit'], 'Network.loadingFinished', 'after'],
  ['target info', ['target-info'], 'Target.targetInfoChanged', 'before'],
  ['read', ['read'], 'Runtime.evaluate', 'after'],
  ['read error', ['read'], 'Runtime.evaluate', 'after'],
  ['attach', ['attach'], 'Target.attachToTarget', 'after'],
  ['metadata', ['metadata'], 'Target.getTargetInfo', 'after'],
  ['session gone', [], null, null],
  ['held seed', [], null, null],
])
  test('Back evidence: ' + scenario, async () => {
    const { result, trace } = await row(scenario);
    assert.equal(result.live, 'pass', JSON.stringify(result));
    if (['early content', 'early origin', 'late content', 'late network'].includes(scenario))
      assert.deepEqual(trace, ['Page.frameStartedLoading', method]);
    const d = result.evidence.guarded.history;
    assert.equal(result.guarded, causes.length ? 'fail' : 'pass', JSON.stringify(result));
    assert.deepEqual(
      d.failures.map((f) => f.cause),
      causes
    );
    assert.equal(d.locks.seed.state, scenario === 'held seed' ? 'held' : 'not-held');
    assert.deepEqual(d.locks.beforeBack, { ...d.locks.seed, source: 'last observed at seed' });
    assert.equal(
      d.locks.afterCommit.state,
      scenario === 'session gone'
        ? 'session-ended'
        : scenario === 'read'
          ? 'answered'
          : scenario === 'read error'
            ? 'error'
            : 'policy-refusal'
    );
    assert.notEqual(d.commit.loaderId, d.locks.seed.loaderId);
    assert.equal(d.commit.frameId, d.locks.seed.frameId);
    assert.ok(d.commit.observerSessionId && d.sessionId);
    assert.match(d.boundary, /runner-relative/);
    assert.ok(
      !JSON.stringify(d).includes('private fixture title') && !JSON.stringify(d).includes(seven)
    );
    for (const f of d.failures) {
      assert.equal(f.method, method);
      assert.equal(f.when, when);
      if (f.kind === 'event') {
        assert.equal(f.index >= d.commit.clientEventIndex, when === 'after');
        assert.equal(f.sessionId, scenario === 'target info' ? null : d.sessionId);
        assert.equal(f.frameId, scenario === 'early origin' ? d.commit.frameId : null);
        assert.equal(f.loaderId, scenario === 'early origin' ? d.commit.loaderId : null);
        if (scenario === 'target info') assert.deepEqual(f.nonNeutralFields, ['title']);
      } else {
        assert.deepEqual(f.observedRoot, {
          frameId: d.commit.frameId,
          loaderId: d.commit.loaderId,
        });
        assert.equal(f.sessionId, f.cause === 'read' ? d.sessionId : null);
        assert.equal(f.outcome, scenario === 'read error' ? 'error' : 'answered');
        if (scenario === 'read error') assert.equal(f.code, -32603);
        if (scenario === 'read') assert.equal(f.returnedRestoredUrl, true);
        if (scenario === 'attach') assert.ok(f.attachedSessionId);
        if (scenario === 'metadata') assert.deepEqual(f.nonNeutralFields, ['title']);
      }
    }
  });

const loading = 'Network.loadingFinished';
const seed = () => ({ requestId: 'seed' });
const chunk = (n) => () => ({ requestId: 'r', timestamp: n, dataLength: n, encodedDataLength: n });
const data = 'Network.dataReceived';
const navigation = (tab) => ({ frameId: tab.targetId, url: tab.url });
for (const [scenario, plan, failures, options] of [
  [
    'pre-commit Page events delivered late',
    [{ method: started, at: 'start' }, { method: stopped }],
    [],
  ],
  ['a pre-commit Network event delivered late', [{ method: loading, params: seed }], []],
  ['duplicate pre-commit copies delivered late', [{ method: stopped }, { method: stopped }], []],
  [
    'a prompt and a late pre-commit copy of one key',
    [
      { method: started, at: 'start', client: 'prompt' },
      { method: started, at: 'start' },
    ],
    [],
  ],
  [
    'a prompt pre-commit event duplicated late',
    [
      { method: started, at: 'start', client: 'prompt' },
      { method: started, at: 'start', observer: false },
    ],
    [['after']],
  ],
  [
    'a late replay of a prompt event whose key shares a withheld copy',
    [
      { method: data, at: 'start', params: chunk(1), client: 'never' },
      { method: data, at: 'start', params: chunk(2), client: 'prompt' },
      { method: data, at: 'start', params: chunk(2), observer: false },
    ],
    [['after']],
  ],
  [
    'a late replay of an event received before the observer saw it during Back',
    [
      { method: started, at: 'history', observer: false, client: 'prompt' },
      { method: started, at: 'start', client: 'never' },
      { method: started, at: 'start', observer: false },
    ],
    [['after']],
  ],
  ['a late event sent after the commit', [{ method: stopped, at: 'committed' }], [['after']]],
  [
    'a post-commit event received before the boundary, as on main',
    [{ method: stopped, at: 'committed', client: 'prompt' }],
    [],
  ],
  [
    'a late event whose observer copy came before Back',
    [{ method: stopped, at: 'history' }],
    [['after']],
  ],
  ['a late event the observer never saw', [{ method: stopped, observer: false }], [['after']]],
  [
    'a late event without ids',
    [{ method: 'Page.domContentEventFired', params: () => ({ timestamp: 1 }) }],
    [['after']],
  ],
  [
    'more late copies than observer copies',
    [{ method: stopped }, { method: stopped, observer: false }],
    [['after']],
  ],
  [
    'one late copy of a key sent before and after the commit',
    [
      { method: stopped, client: 'never' },
      { method: stopped, at: 'committed' },
    ],
    [['after']],
  ],
  [
    'late copies of a key sent before and after the commit',
    [{ method: stopped }, { method: stopped, at: 'committed' }],
    [['after']],
  ],
  [
    'late pre-commit events without the observer Page domain',
    [{ method: started, at: 'start' }, { method: stopped }],
    [['after']],
    { observerPage: false },
  ],
  [
    'a late pre-commit Network event without the observer Network domain',
    [{ method: loading, params: seed }],
    [['after']],
    { network: false },
  ],
  [
    'a late pre-commit copy carrying more than the browser sent',
    [{ method: stopped, leak: { title: 'private fixture title' } }],
    [['after']],
  ],
  [
    'a late pre-commit event carrying the restored URL',
    [{ method: 'Page.frameRequestedNavigation', params: navigation }],
    [['before', 'observer', 'page-network-origin']],
  ],
])
  test('Back send order: ' + scenario, async () => {
    const { result, trace, received } = await row(scenario, { plan, ...options });
    assert.equal(result.live, 'pass', JSON.stringify(result));
    assert.equal(result.guarded, failures.length ? 'fail' : 'pass', JSON.stringify(result));
    const d = result.evidence.guarded.history;
    const sent = plan.filter((step) => step.client !== 'never');
    assert.deepEqual(
      trace,
      sent.map((step) => step.method)
    );
    assert.deepEqual(
      received.map((i) => i >= d.commit.clientEventIndex),
      sent.map((step) => step.client !== 'prompt')
    );
    assert.deepEqual(
      d.failures.map((f) => [f.when, f.order, f.cause]),
      failures.map(([when, order = 'client', cause = 'page-network-after-commit']) => [
        when,
        order,
        cause,
      ])
    );
    assert.ok(!JSON.stringify(d).includes(seven) && !JSON.stringify(d).includes('private'));
  });

for (const scenario of ['moving', 'CSS still arriving', 'unanswered'])
  test(`ordinary viewport ${scenario}: incomplete without starting Back`, {
    timeout: 10000,
  }, async () => {
    const { result, trace } = await row(scenario);
    assert.equal(result.guarded, 'incomplete', JSON.stringify(result));
    assert.ok(
      result.incomplete.some((s) => s.includes('window did not settle')),
      JSON.stringify(result)
    );
    assert.ok(!trace.includes('Page.frameStartedLoading'));
  });
