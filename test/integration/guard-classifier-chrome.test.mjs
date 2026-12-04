import assert from 'node:assert/strict';
import test from 'node:test';
import { classifierSource } from '@ai-ecoverse/slicc-browsers/classifier';
import { engine } from '../../engine.mjs';
import { waitFor } from '../../guard-driver.mjs';
import vectors from '../../protected.json' with { type: 'json' };
import { wrapStartupScript } from '../../startup.mjs';
import { origins } from './cdp-client.mjs';
import { classifierCases } from './classifier-cases.mjs';
import { clientToolBrowser } from './client-tool-browser.mjs';

test('Chromium classifier roles and unreleased ordinary, inherited and opaque startup realms', {
  timeout: 60000,
}, async (t) => {
  const { fixture, browser } = await clientToolBrowser(t, { isolation: false });
  const raw = browser.unguarded;
  const { targetId } = await raw.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await raw.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (m, p = {}) => raw.send(m, p, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  const evaluate = async (expression, ctx) => {
    const r = await send('Runtime.evaluate', {
      expression,
      uniqueContextId: ctx,
      returnByValue: true,
      awaitPromise: true,
    });
    assert.ok(!r.exceptionDetails, JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const predicate = classifierSource(undefined, vectors.origins),
    full = engine({ extraOrigins: vectors.origins });
  const expected = classifierCases.map((u) => {
    const { protected: hidden, role } = full.urlClass(u);
    return { protected: hidden, role, unparseable: full.unparseable(u) };
  });
  for (const fallback of [false, true]) {
    const expression = `(()=>{const saved=globalThis.WebAssembly;try{if(${fallback})globalThis.WebAssembly=undefined;const classify=${predicate};return ${JSON.stringify(classifierCases)}.map(classify)}finally{globalThis.WebAssembly=saved}})()`;
    const actual = await evaluate(expression);
    assert.equal(actual.length, expected.length);
    for (const [i, want] of expected.entries())
      assert.deepEqual(actual[i], want, `${classifierCases[i]} (fallback=${fallback})`);
  }
  const options = { hook: '1'.repeat(32), secret: '2'.repeat(32) };
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: wrapStartupScript('globalThis.clientRan=true', options),
  });
  for (const [origin, permitted] of [
    [origins(fixture).ordinary, true],
    [origins(fixture)['ordinary-same-site'], false],
  ]) {
    const opt = origin + '/startup-opt-out';
    await send('Page.navigate', { url: opt });
    assert.ok(
      await waitFor(
        async () =>
          (await send('Page.getFrameTree')).frameTree.frame.url === opt &&
          (await evaluate('document.readyState === "complete"')),
        3000
      )
    );
    assert.equal(await evaluate('window.originAgentCluster'), false, opt);
    const installed = await evaluate(`typeof window.__sliccStartup${options.hook}==='function'`);
    assert.equal(installed, permitted, opt);
    if (permitted)
      await evaluate(
        `window.__sliccStartup${options.hook}(${JSON.stringify(options.secret)});true`
      );
    assert.equal(await evaluate('globalThis.clientRan===true'), permitted, opt);
  }
  const url = origins(fixture).vault + '/doc?n=opaque';
  await send('Page.navigate', { url });
  assert.ok(
    await waitFor(async () => {
      const { frameTree } = await send('Page.getFrameTree');
      return frameTree.frame.url === url && (await evaluate('document.readyState === "complete"'));
    }, 3000)
  );
  await evaluate(
    `(()=>{const blank=document.createElement('iframe');document.body.append(blank);const box=document.createElement('iframe');box.sandbox='allow-scripts';box.srcdoc="<body><script>const inner=document.createElement('iframe');inner.src=URL.createObjectURL(new Blob(['<p>child</p>'],{type:'text/html'}));document.body.append(inner)<\\/script>";document.body.append(box);return true})()`
  );
  let tree;
  assert.ok(
    await waitFor(async () => {
      ({ frameTree: tree } = await send('Page.getFrameTree'));
      return (
        tree.childFrames?.some((n) => n.frame.url === 'about:blank') &&
        tree.childFrames?.some(
          (n) =>
            n.frame.url === 'about:srcdoc' &&
            n.childFrames?.some((c) => c.frame.url.startsWith('blob:null/'))
        )
      );
    }, 4000)
  );
  const flat = (n) => [n.frame, ...(n.childFrames ?? []).flatMap(flat)];
  for (const frame of flat(tree)) {
    const ctx = raw.events.findLast(
      (e) =>
        e.sessionId === sessionId &&
        e.method === 'Runtime.executionContextCreated' &&
        e.params.context.auxData?.frameId === frame.id &&
        e.params.context.auxData?.isDefault
    )?.params.context;
    assert.ok(ctx?.uniqueId, frame.url);
    const result = await evaluate(
      `({origin:self.origin,ran:Object.hasOwn(globalThis,'clientRan'),hook:typeof globalThis.__sliccStartup${options.hook}})`,
      ctx.uniqueId
    );
    assert.equal(result.ran, false, frame.url);
    if (frame.url === url || frame.url === 'about:blank') {
      assert.equal(result.origin, origins(fixture).vault);
      assert.equal(result.hook, 'undefined');
    } else assert.equal(result.origin, 'null', frame.url);
  }
});
