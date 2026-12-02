import { engine } from '../../engine.mjs';

const captures = new Set(['Page.captureScreenshot', 'Page.printToPDF', 'Page.startScreencast']);
const required = (v) => {
  if (!v) throw new Error('slicc: refused: missing capture or owner measurement');
  return v;
};
const flatten = (node) => [node.frame, ...(node.childFrames ?? []).flatMap(flatten)];
async function maskRaster(data, rects) {
  const image = new Image();
  image.src = `data:image/png;base64,${data}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  ctx.fillStyle = '#fff';
  for (const r of rects) {
    const x = Math.floor(r.x),
      y = Math.floor(r.y);
    ctx.fillRect(x, y, Math.ceil(r.x + r.width) - x, Math.ceil(r.y + r.height) - y);
  }
  return canvas.toDataURL('image/png').split(',')[1];
}

const adapters = new WeakMap();
export function closeMixedPage(client) {
  adapters.get(client)?.();
  adapters.delete(client);
}

export function mixedPageAdapter(browser, options, sessions, redactor = maskRaster) {
  if (!options.protectedFrameDrivable) return null;
  const e = engine({ extraOrigins: options.extraOrigins ?? [] });
  const reader = browser.unguarded,
    casts = new Map(),
    subscriptions = new Map(),
    epochs = new Map();
  const unsubscribe = browser.client.listen?.((ev) => {
    if (
      [
        'Page.frameAttached',
        'Page.frameDetached',
        'Page.frameNavigated',
        'Page.documentOpened',
        'Page.frameResized',
      ].includes(ev.method)
    )
      epochs.set(ev.sessionId, (epochs.get(ev.sessionId) ?? 0) + 1);
  });
  const send = (method, params, sessionId) => reader.send(method, params, sessionId);
  async function observe(session, measure) {
    const targetId = required(sessions.get(session));
    const { sessionId: privateSession } = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    try {
      const { frameTree } = await send('Page.getFrameTree', {}, privateSession);
      const frames = flatten(frameTree).map(
        ({ id, loaderId, parentId, url, securityOrigin, unreachableUrl }) => ({
          id,
          loaderId,
          parentId,
          url,
          securityOrigin,
          unreachableUrl,
        })
      );
      const root = frames[0];
      required(root.id && root.loaderId);
      const { executionContextId } = await send(
        'Page.createIsolatedWorld',
        { frameId: root.id },
        privateSession
      );
      const evaluate = async (expression) => {
        const r = await send(
          'Runtime.evaluate',
          { contextId: executionContextId, expression, returnByValue: true, awaitPromise: true },
          privateSession
        );
        required(!r.exceptionDetails && Object.hasOwn(r.result, 'value'));
        return r.result.value;
      };
      const viewport = await evaluate(
        '({width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,scrollOffsetX:scrollX,scrollOffsetY:scrollY,pageScaleFactor:visualViewport.scale,offsetTop:0})'
      );
      const owners = new Map();
      for (const frame of frames.slice(1)) {
        if (frame.parentId !== root.id) continue;
        const { backendNodeId } = await send(
          'DOM.getFrameOwner',
          { frameId: frame.id },
          privateSession
        );
        const { object } = await send(
          'DOM.resolveNode',
          { backendNodeId, executionContextId },
          privateSession
        );
        const args =
          measure === 'focus' ? [] : [{ value: measure?.x ?? 0 }, { value: measure?.y ?? 0 }];
        const fn = `function(x,y){const {x:left,y:top,width,height}=this.getBoundingClientRect();return {box:{x:left,y:top,width,height},selected:${measure === 'focus' ? 'document.activeElement===this' : 'document.elementFromPoint(x,y)===this'}}}`;
        const r = await send(
          'Runtime.callFunctionOn',
          {
            objectId: object.objectId,
            arguments: args,
            functionDeclaration: fn,
            returnByValue: true,
          },
          privateSession
        );
        required(!r.exceptionDetails && r.result.value?.box);
        frame.box = r.result.value.box;
        if (r.result.value.selected) owners.set(frame.id, true);
      }
      const revision = JSON.stringify([epochs.get(session) ?? 0, frames, viewport]);
      const page = { frames, viewport, revision };
      const receipt = (frame) => ({
        frameId: frame?.id,
        loaderId: frame?.loaderId,
        sessionId: session,
        revision,
      });
      const addressed = {
        level: 'page',
        visibility: 'public',
        sessionId: session,
        revision,
        frame: receipt(root),
        boundFrames: frames.map((f) => f.id),
      };
      if (measure && frames.length === 2 && frames[1].box && owners.size <= 1) {
        const selected = owners.size ? frames[1] : root;
        if (measure === 'focus') addressed.focus = receipt(selected);
        else if (
          owners.size ||
          (await evaluate(
            `Boolean(document.elementFromPoint(${JSON.stringify(measure.x)},${JSON.stringify(measure.y)}))`
          ))
        )
          addressed.hit = { ...receipt(selected), ...measure };
      }
      return { page, addressed, mixed: e.page(page).mixed, receipt };
    } finally {
      await send('Target.detachFromTarget', { sessionId: privateSession });
    }
  }
  async function raster(data, rects) {
    if (!rects.length) return data;
    const { targetId } = await send('Target.createTarget', {
      url: 'about:blank',
      background: true,
    });
    try {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const out = await send(
        'Runtime.evaluate',
        {
          expression: `(${redactor})(${JSON.stringify(data)},${JSON.stringify(rects)})`,
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId
      );
      return required(!out.exceptionDetails && out.result.value);
    } finally {
      await send('Target.closeTarget', { targetId });
    }
  }
  const reject = (decision) => {
    if (decision.action === 'refuse') throw new Error(e.refusal(decision.reason));
  };
  async function command(method, p, session, forward) {
    if (method === 'Fetch.disable') subscriptions.delete(session);
    if (method === 'Page.stopScreencast') casts.delete(session);
    if (
      !session ||
      !sessions.has(session) ||
      !(captures.has(method) || method.startsWith('Input.dispatch') || method === 'Fetch.enable')
    )
      return forward();
    const measure =
      method === 'Input.dispatchKeyEvent'
        ? 'focus'
        : method === 'Input.dispatchMouseEvent'
          ? { x: p.x, y: p.y }
          : undefined;
    const before = await observe(session, measure);
    reject(e.command({ method, params: p, ...before }));
    if (method === 'Page.startScreencast') casts.set(session, { ...before, params: p });
    if (method === 'Fetch.enable') subscriptions.set(session, before);
    const result = await forward();
    if (!captures.has(method)) return result;
    const after = await observe(session);
    const observed = {
      mixed: before.mixed || after.mixed || before.page.revision !== after.page.revision,
      revision: before.page.revision,
    };
    const masked = e.reply({ method, params: p, result, page: after.page, observed });
    reject(masked);
    if (method === 'Page.captureScreenshot' && masked.result.rects)
      return { ...result, data: await raster(result.data, masked.result.rects) };
    return result;
  }
  async function event(ev) {
    const s = ev.sessionId,
      p = ev.params;
    if (ev.method === 'Page.screencastFrame' && casts.has(s)) {
      const before = casts.get(s),
        after = await observe(s);
      const observed = { ...before.addressed.frame, mixed: before.mixed };
      const decision = e.event({
        method: ev.method,
        params: p,
        page: after.page,
        context: { ...after.addressed, observed, screencastParams: before.params },
      });
      if (decision.action === 'pass') return ev;
      if (decision.action === 'rewrite')
        return { ...ev, params: { ...p, data: await raster(p.data, decision.params.rects) } };
      await browser.client.send('Page.screencastFrameAck', { sessionId: p.sessionId }, s);
      return null;
    }
    if (!['Fetch.requestPaused', 'Fetch.authRequired'].includes(ev.method) || !subscriptions.has(s))
      return ev;
    const before = subscriptions.get(s);
    const after = await observe(s);
    const f = before.page.frames.find((f) => f.id === p.frameId);
    const generation = JSON.stringify([s, p.requestId, ev.method, before.page.revision]);
    const owner = before.receipt(f);
    const observed = { ...owner, generation, mixed: before.mixed };
    const request = {
      ...owner,
      generation,
      requestId: p.requestId,
      kind: 'fetch',
      stage:
        ev.method === 'Fetch.authRequired'
          ? 'auth'
          : p.responseStatusCode != null || p.responseErrorReason != null
            ? 'response'
            : 'request',
      url: p.request.url,
    };
    const d = e.event({
      method: ev.method,
      params: p,
      page: after.page,
      context: { ...after.addressed, observed, requestGeneration: generation, request },
    });
    if (d.action === 'pass') return ev;
    await browser.client.send(
      ev.method === 'Fetch.authRequired' ? 'Fetch.continueWithAuth' : 'Fetch.continueRequest',
      ev.method === 'Fetch.authRequired'
        ? { requestId: p.requestId, authChallengeResponse: { response: 'CancelAuth' } }
        : { requestId: p.requestId },
      s
    );
    return null;
  }
  adapters.set(browser.client, () => unsubscribe?.());
  return { command, event };
}
