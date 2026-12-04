import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { chrome, quarantining } from './error-page-fake.mjs';

const seven = 'https://seven.sliccy.ai';
const css = 'CSS.mediaQueryResultChanged';
const back = vectors.vectors.find((v) => v.id === 'C8.history-lock.back');

async function row(scenario) {
  const browser = chrome();
  const reader = browser.connect();
  const client = quarantining(browser, {
    historyLock: scenario === 'held seed',
    pageEvent: (clean, event) =>
      browser.tabOf(event.sessionId)?.url.startsWith(seven) ? [] : clean,
  });
  const trace = [];
  let width = 800;
  let guardedSession;
  let windowReady;
  const send = client.send;
  client.send = async (method, params, session) => {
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
  };
  browser.commits.push((tab) => {
    if (tab !== browser.tabOf(guardedSession) || !tab.url.startsWith(seven)) return;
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
    if (guarded && method === 'Page.navigateToHistoryEntry') {
      await windowReady;
      deliver('Page.frameStartedLoading', { frameId: tab.targetId });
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
  return { result, trace };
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
