import assert from 'node:assert/strict';
import test from 'node:test';
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { launch, origins } from './cdp-client.mjs';

async function inspectCapture(data, rects) {
  const img = new Image();
  img.src = `data:image/png;base64,${data}`;
  await img.decode();
  const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
  ctx.drawImage(img, 0, 0);
  const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
  let marked = 0;
  let covered = 0;
  let outside = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = 4 * (y * img.width + x);
      const marker = pixels[i] > 245 && pixels[i + 1] < 10 && pixels[i + 2] > 245;
      const mask = rects.some(
        (r) =>
          x >= Math.floor(r.x) &&
          x < Math.ceil(r.x + r.width) &&
          y >= Math.floor(r.y) &&
          y < Math.ceil(r.y + r.height)
      );
      if (marker) marked++;
      if (marker && mask) covered++;
      if (mask && !marker) outside++;
    }
  }
  return { marked, covered, outside };
}

test('protected frame pixels match screenshot masks at default and pinch zoom in both modes', {
  timeout: 60000,
}, async (t) => {
  const fixture = await fixtureServer();
  t.after(() => fixture.close());
  const browser = await launch(fixture);
  t.after(() => browser.close());
  const c = browser.unguarded;
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => c.send(method, params, sessionId);
  const value = async (expression, contextId) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    assert.equal(reply.exceptionDetails, undefined, reply.exceptionDetails?.text);
    return reply.result.value;
  };
  const { vault, ...hosts } = origins(fixture);
  const top = hosts['ordinary-same-site'];
  const childURL = `${vault}/blank`;
  const url = `${top}/framed?url=${encodeURIComponent(childURL)}`;
  await send('Page.enable', {});
  await send('Page.bringToFront', {});
  await send('Emulation.setDeviceMetricsOverride', {
    width: 800,
    height: 600,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const [navigation] = await Promise.all([
    send('Page.navigate', { url }),
    c.waitEvent((e) => e.sessionId === sessionId && e.method === 'Page.loadEventFired', 10000),
  ]);
  const { frameTree } = await send('Page.getFrameTree', {});
  const root = frameTree.frame;
  assert.equal(root.loaderId, navigation.loaderId);
  const child = frameTree.childFrames.find((node) => node.frame.url === childURL).frame;
  assert.equal(child.securityOrigin, vault);
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: child.id });
  await value(
    `document.documentElement.style.background='#ff00ff';document.body.replaceChildren();true`,
    executionContextId
  );
  const { box, viewport } = await value(
    `(async()=>{const f=document.querySelector('iframe');f.style.cssText='position:fixed;left:50px;top:50px;width:100px;height:100px;border:0';await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const {x,y,width,height}=f.getBoundingClientRect();return {box:{x,y,width,height},viewport:{width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,scrollOffsetX:scrollX,scrollOffsetY:scrollY}}})()`
  );
  assert.equal(viewport.deviceScaleFactor, 2);
  const method = 'Page.captureScreenshot';
  const params = {
    format: 'png',
    fromSurface: false,
    clip: { x: 50, y: 50, width: 400, height: 300, scale: 0.5 },
  };
  const page = { frames: [root, { ...child, box }], revision: 'capture', viewport };
  const addressed = {
    sessionId,
    revision: page.revision,
    visibility: 'public',
    level: 'page',
    boundFrames: [root.id],
    frame: { sessionId, frameId: root.id, loaderId: root.loaderId, revision: page.revision },
  };
  const e = engine();
  for (const [zoom, opts, marked] of [
    [1, params, 10000],
    [2, { format: 'png', fromSurface: true }, 160000],
    [2, { format: 'png', fromSurface: false }, 40000],
    [2, { fromSurface: true, clip: { x: 40, y: 40, width: 200, height: 200, scale: 1 } }, 40000],
  ]) {
    await t.test(`pinch ${zoom}, surface ${opts.fromSurface}, clip ${!!opts.clip}`, async () => {
      await send('Emulation.setPageScaleFactor', { pageScaleFactor: zoom });
      await value('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
      const { cssVisualViewport: visual } = await send('Page.getLayoutMetrics', {});
      assert.equal(visual.scale, zoom);
      Object.assign(viewport, {
        pageScaleFactor: visual.scale,
        offsetX: visual.offsetX,
        offsetY: visual.offsetY,
      });
      assert.equal(e.command({ method, params: opts, page, addressed }).action, 'allow');
      const result = await send(method, opts);
      const current = (await send('Page.getLayoutMetrics', {})).cssVisualViewport;
      assert.deepEqual(
        [current.scale, current.offsetX, current.offsetY],
        [visual.scale, visual.offsetX, visual.offsetY]
      );
      const plan = e.reply({
        method,
        params: opts,
        result,
        page,
        observed: { revision: page.revision, mixed: true },
      });
      assert.ok(plan.result, JSON.stringify(plan));
      const counts = await value(
        `(${inspectCapture})(${JSON.stringify(result.data)},${JSON.stringify(plan.result.rects)})`
      );
      assert.equal(counts.marked, marked, 'raw capture must contain the entire marker');
      assert.equal(counts.covered, counts.marked, 'no marker pixels may survive the mask');
      assert.equal(counts.outside, 0, 'the surrounding page must remain visible');
    });
  }
});
