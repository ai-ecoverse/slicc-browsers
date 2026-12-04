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
    pageEvent: (clean, event) =>
      browser.tabOf(event.sessionId)?.url.startsWith(seven) ? [] : clean,
  });
  const trace = [];
  let width = 800;
  let guardedSession;
  let windowReady;
  const send = client.send;
  client.send = async (method, params, session) => {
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
    if (scenario === 'early origin')
      deliver('Network.requestWillBeSent', { request: { url: tab.url } });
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

for (const scenario of ['early content', 'early origin', 'late content'])
  test(`Back still fails for ${scenario}`, async () => {
    const { result, trace } = await row(scenario);
    assert.deepEqual(trace, [
      'Page.frameStartedLoading',
      scenario === 'early origin' ? 'Network.requestWillBeSent' : css,
    ]);
    assert.equal(result.live, 'pass', JSON.stringify(result));
    assert.equal(result.guarded, 'fail', JSON.stringify(result));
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
