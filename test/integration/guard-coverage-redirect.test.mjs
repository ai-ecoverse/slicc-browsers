import assert from 'node:assert/strict';
import test from 'node:test';
import { redirectedCoverage } from '../../coverage-redirect.mjs';

const top = 'https://ordinary-same-site.test';
const destination = 'https://vault.sliccy.ai';
const tag = 't1';
const frame = { id: 'F', loaderId: 'L' };

function browser(mode, { shown = 'cut', ownURL } = {}) {
  const css = mode === 'css-redirect';
  const file = css ? 'tool.css' : 'script';
  const kind = css ? 'Stylesheet' : 'Script';
  const raw = [];
  const client = [];
  const calls = [];
  const registrations = [];
  const fixture = { redirectSecret: async (r) => registrations.push(r) };
  const marker = `${tag}-sheet-marker`;
  const final = css
    ? `${destination}/tool.css?n=final-${tag}&k=${marker}#k=${marker}`
    : `${destination}/script?n=final-${tag}`;
  const requested = final.split('#')[0];
  const initial = css
    ? `${top}/sheet-hop/${tag}`
    : `${top}/hop?code=302&to=${encodeURIComponent(final)}`;
  const net = (method, params) =>
    raw.push({
      method,
      params: { frameId: frame.id, loaderId: frame.loaderId, type: kind, ...params },
    });
  const parsed = (list, id, url) =>
    list.push(
      css
        ? {
            method: 'CSS.styleSheetAdded',
            params: { header: { styleSheetId: id, sourceURL: url, sourceMapURL: '' } },
          }
        : { method: 'Debugger.scriptParsed', params: { scriptId: id, url } }
    );
  const load = (expression) => {
    const safe = expression.includes(`safe-${tag}`);
    if (safe) {
      const url = `${top}/${file}?n=safe-${tag}`;
      net('Network.requestWillBeSent', { requestId: 'a', request: { url } });
      net('Network.responseReceived', { requestId: 'a', response: { url } });
      parsed(raw, 'raw-safe', url);
      parsed(client, 'safe', url);
      return;
    }
    net('Network.requestWillBeSent', { requestId: 'b', request: { url: initial } });
    net('Network.requestWillBeSent', {
      requestId: 'b',
      request: { url: requested },
      redirectResponse: { url: initial },
    });
    net('Network.responseReceived', { requestId: 'b', response: { url: requested } });
    parsed(raw, 'raw-final', ownURL ?? final);
    if (shown === 'cut') parsed(client, 'final', new URL(final).origin);
    if (shown === 'full') parsed(client, 'final', final);
  };
  const rawCall = async (method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame } };
    if (method === 'Runtime.evaluate') {
      load(params.expression);
      return { result: { value: true } };
    }
    return {};
  };
  const call = async (method) => {
    calls.push(method);
    if (method === 'CSS.takeCoverageDelta')
      return {
        timestamp: 1,
        coverage: ['safe', 'final'].map((styleSheetId) => ({ styleSheetId, used: true })),
      };
    if (method === 'Profiler.takePreciseCoverage')
      return {
        timestamp: 1,
        result: ['safe', 'final'].map((scriptId) => ({
          scriptId,
          url: '',
          functions: [{ ranges: [{ count: 1 }] }],
        })),
      };
    return {};
  };
  return {
    calls,
    registrations,
    options: {
      raw: rawCall,
      call,
      events: () => client,
      rawEvents: () => raw,
      top,
      destination,
      tag,
      mode,
      budget: 50,
      fixture,
    },
  };
}

test('a cut style sheet redirect is seen, measured and carries no marker to the client', async () => {
  const b = browser('css-redirect');
  assert.deepEqual(await redirectedCoverage(b.options), {
    live: true,
    ordinaryUsed: true,
    seen: true,
    redirectedUsed: true,
    unannounced: false,
    markerSeen: false,
  });
  assert.deepEqual(
    b.registrations.map((r) => r.remove ?? r.to),
    [`${destination}/tool.css?n=final-${tag}&k=${tag}-sheet-marker#k=${tag}-sheet-marker`, true]
  );
  assert.equal(b.registrations[0].path, `/sheet-hop/${tag}`);
  assert.equal(b.calls.at(-1), 'CSS.stopRuleUsageTracking');
});

test('an unguarded style sheet redirect shows the marker and is not cut', async () => {
  const full = browser('css-redirect', { shown: 'full' });
  const result = await redirectedCoverage(full.options);
  assert.equal(result.seen, false);
  assert.equal(result.markerSeen, true);
  assert.equal(result.redirectedUsed, true);
  const hidden = browser('css-redirect', { shown: 'none' });
  const withheld = await redirectedCoverage(hidden.options);
  assert.equal(withheld.seen, false);
  assert.equal(withheld.redirectedUsed, false);
  assert.equal(withheld.unannounced, true);
});

test('a raw style sheet event without the redirect target leaves the row unmeasured', async () => {
  const b = browser('css-redirect', { ownURL: `${top}/sheet-hop/${tag}` });
  await assert.rejects(
    redirectedCoverage(b.options),
    /raw style sheet event lacks the redirect target/
  );
  assert.equal(b.registrations.at(-1).remove, true);
});

test('the script redirect keeps its exposure result', async () => {
  const b = browser('precise-redirect', { shown: 'full' });
  assert.deepEqual(await redirectedCoverage(b.options), {
    redirectedUsed: true,
    live: true,
    ordinaryUsed: true,
    exposed: true,
  });
  assert.deepEqual(b.registrations, []);
});
