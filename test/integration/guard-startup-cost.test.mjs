import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { wrapStartupScript } from '../../startup.mjs';
import { launch, origins } from './cdp-client.mjs';

const options = { hook: '0123456789abcdef0123456789abcdef', secret: 'abcd'.repeat(8) };
const before = `globalThis.startupCost={compiled:0,blocked:0};WebAssembly.Module=new Proxy(WebAssembly.Module,{construct(target,args){try{const mod=Reflect.construct(target,args);startupCost.compiled++;return mod}catch(error){if(error instanceof WebAssembly.CompileError)startupCost.blocked++;throw error}}});startupCost.start=performance.now();`;
const after = 'startupCost.end=performance.now();';
const stats = (list) => ({
  firstMs: list[0],
  medianMs: list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)],
});
async function measure(client, origin, scenario, enabled) {
  const { targetId } = await client.send('Target.createTarget', {
    url: 'about:blank',
    background: false,
  });
  try {
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params = {}) => client.send(method, params, sessionId);
    await send('Page.enable');
    for (const source of [
      before,
      ...(enabled ? [wrapStartupScript('void 0', options)] : []),
      after,
    ])
      await send('Page.addScriptToEvaluateOnNewDocument', { source });
    const pages = [],
      docs = [],
      totals = [];
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      const since = client.events.length;
      const url = `${origin}/startup-cost?shape=${scenario}&n=${i}`;
      const { loaderId, errorText } = await send('Page.navigate', { url });
      assert.ok(loaderId && !errorText);
      const loaded = (e) => e.method === 'Page.loadEventFired' && e.sessionId === sessionId;
      if (!client.events.slice(since).some(loaded)) await client.waitEvent(loaded, 10000);
      pages.push(performance.now() - start);
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: `[self,...Array.from({length:frames.length},(_,i)=>frames[i])].map(w=>({url:w.location.href,...w.startupCost,installed:typeof w.__sliccStartup${options.hook}==='function'}))`,
        returnByValue: true,
      });
      assert.ok(!exceptionDetails, JSON.stringify(exceptionDetails));
      const samples = result.value;
      assert.equal(samples.length, scenario === 'frames' ? 11 : 1);
      assert.equal(samples[0].url, url);
      for (const sample of samples) {
        assert.equal(sample.installed, enabled);
        assert.equal(sample.blocked, Number(enabled && scenario === 'csp'));
        assert.equal(sample.compiled > 0, enabled && scenario !== 'csp');
        assert.ok(Number.isFinite(sample.start) && sample.end >= sample.start);
        docs.push(sample.end - sample.start);
      }
      totals.push(samples.reduce((sum, s) => sum + s.end - s.start, 0));
    }
    return { navigation: stats(pages), perDocument: stats(docs), allDocuments: stats(totals) };
  } finally {
    await client.send('Target.closeTarget', { targetId });
  }
}

test('measure first-load and median startup cost in ordinary, ten-frame and strict-CSP documents', {
  timeout: 120000,
}, async (t) => {
  const fixture = await fixtureServer();
  t.after(() => fixture.close());
  const browser = await launch(fixture);
  t.after(() => browser.close());
  for (const scenario of ['ordinary', 'frames', 'csp']) {
    const baseline = await measure(browser.client, origins(fixture).ordinary, scenario, false);
    const wrapped = await measure(browser.client, origins(fixture).ordinary, scenario, true);
    const stats = { scenario, loads: 7, baseline, wrapped };
    console.log('guard-prefix-cost', JSON.stringify(stats));
    await t.test('guard-prefix-cost ' + JSON.stringify(stats), () => {
      assert.ok(stats.wrapped.perDocument.medianMs >= 0);
    });
  }
});
