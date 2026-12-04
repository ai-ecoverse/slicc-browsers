import { PNG } from 'pngjs';
import { engine } from '../../engine.mjs';

const captures = new Set(['Page.captureScreenshot', 'Page.printToPDF', 'Page.startScreencast']);
const required = (v) => {
  if (!v) throw new Error('slicc: refused: missing capture or owner measurement');
  return v;
};
const flatten = (node) => [node.frame, ...(node.childFrames ?? []).flatMap(flatten)];
export function maskRaster(data, rects) {
  if (!rects.length) return data;
  const image = PNG.sync.read(Buffer.from(data, 'base64'));
  for (const r of rects) {
    const left = Math.max(0, Math.floor(r.x)),
      right = Math.min(image.width, Math.ceil(r.x + r.width));
    if (right <= left) continue;
    for (
      let y = Math.max(0, Math.floor(r.y));
      y < Math.min(image.height, Math.ceil(r.y + r.height));
      y++
    ) {
      image.data.fill(255, 4 * (y * image.width + left), 4 * (y * image.width + right));
    }
  }
  return PNG.sync.write(image).toString('base64');
}

function surfaceParams(p, visual) {
  const c = p.clip;
  if (
    p.fromSurface !== false &&
    p.captureBeyondViewport === true &&
    c &&
    visual?.scale === 1 &&
    c.x >= visual.pageX &&
    c.y >= visual.pageY &&
    c.width > 0 &&
    c.height > 0 &&
    c.x + c.width <= visual.pageX + visual.clientWidth &&
    c.y + c.height <= visual.pageY + visual.clientHeight
  ) {
    return { ...p, captureBeyondViewport: false };
  }
  return p;
}

const unattributedPayload = (ev) =>
  [
    'Network.webSocketFrameReceived',
    'Network.webSocketFrameSent',
    'Network.eventSourceMessageReceived',
    'Network.dataReceived',
  ].includes(ev.method);
const httpEvent = (ev) =>
  ev.method === 'Network.requestWillBeSent' || ev.method === 'Network.responseReceived';
const fetchEvent = (ev) =>
  ev.method === 'Fetch.requestPaused' || ev.method === 'Fetch.authRequired';

export function mixedRouteBook() {
  const live = new Map();
  let serial = 0;
  const publish = (sessionId, targetId) => {
    if (sessionId && targetId && live.get(sessionId)?.targetId !== targetId)
      live.set(sessionId, { sessionId, targetId, generation: String(++serial), published: true });
  };
  const wrap = (client) => {
    const push = client.events.push.bind(client.events);
    client.events.push = (...items) => {
      const length = push(...items);
      for (const ev of items) {
        if (ev.method === 'Target.attachedToTarget' && (!ev.sessionId || live.has(ev.sessionId)))
          publish(ev.params.sessionId, ev.params.targetInfo.targetId);
        if (ev.method === 'Target.detachedFromTarget') live.delete(ev.params.sessionId);
      }
      return length;
    };
    return {
      ...client,
      async send(method, params, parent) {
        const reply = await client.send(method, params, parent);
        if (method === 'Target.attachToTarget' && (!parent || live.has(parent)))
          publish(reply.sessionId, params.targetId);
        if (method === 'Target.detachFromTarget') live.delete(params.sessionId);
        return reply;
      },
    };
  };
  return { live, wrap };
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
    subscriptions = new Set(),
    networkStreams = new WeakMap(),
    networkAtArrival = new WeakMap(),
    arrivals = new WeakMap(),
    routeAtArrival = new WeakMap(),
    requests = new WeakMap(),
    httpAtArrival = new WeakMap(),
    failures = new Map(),
    epochs = new Map();
  let hopGeneration = 0;
  const begin = (ev) => {
    const epoch = epochs.get(ev.sessionId) ?? 0;
    return observe(ev.sessionId, undefined, !fetchEvent(ev)).then(
      (snapshot) => ({ snapshot, epoch }),
      (error) => ({ error })
    );
  };
  const unsubscribe = browser.client.listen?.((ev) => {
    if (ev.method === 'Target.detachedFromTarget')
      options.eventRoutes.live.delete(ev.params.sessionId);
    const route = options.eventRoutes.live.get(ev.sessionId);
    routeAtArrival.set(ev, route);
    const stream = route && networkStreams.get(route);
    if (stream) {
      networkAtArrival.set(ev, stream);
      if (httpEvent(ev)) {
        if (!requests.has(stream)) requests.set(stream, new Map());
        const hops = requests.get(stream),
          p = ev.params;
        if (ev.method === 'Network.requestWillBeSent') {
          hops.set(p.requestId, {
            frameId: p.frameId,
            loaderId: p.loaderId,
            url: p.request?.url,
            generation: String(++hopGeneration),
          });
        }
        httpAtArrival.set(ev, hops.get(p.requestId));
      } else if (ev.method === 'Network.loadingFinished' || ev.method === 'Network.loadingFailed') {
        requests.get(stream)?.delete(ev.params.requestId);
      }
    }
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
    if (
      (fetchEvent(ev) && subscriptions.has(ev.sessionId)) ||
      (stream && (unattributedPayload(ev) || httpEvent(ev)) && sessions.has(ev.sessionId))
    )
      arrivals.set(ev, begin(ev));
  });
  const send = (method, params, sessionId) => reader.send(method, params, sessionId);
  async function observe(session, measure, localTree = false) {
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
      const ownFrames = frames.map((f) => f.id);
      const root = frames[0];
      required(root.id && root.loaderId);
      let executionContextId, viewport, visual;
      if (measure) {
        ({ executionContextId } = await send(
          'Page.createIsolatedWorld',
          { frameId: root.id },
          privateSession
        ));
        const r = await send(
          'Runtime.evaluate',
          {
            contextId: executionContextId,
            expression:
              '({width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,scrollOffsetX:scrollX,scrollOffsetY:scrollY,offsetTop:0})',
            returnByValue: true,
          },
          privateSession
        );
        viewport = required(!r.exceptionDetails && r.result.value);
        ({ cssVisualViewport: visual } = await send('Page.getLayoutMetrics', {}, privateSession));
        Object.assign(viewport, {
          pageScaleFactor: visual?.scale,
          offsetX: visual?.offsetX,
          offsetY: visual?.offsetY,
        });
      }
      const { targetInfos } = await send('Target.getTargets', {});
      const candidates = targetInfos.filter((t) => t.type === 'iframe');
      const parentOf = (t) => t.parentFrameId ?? (t.parentId === targetId ? root.id : t.parentId);
      for (;;) {
        const info = candidates.find(
          (t) =>
            frames.some((f) => f.id === parentOf(t)) && !frames.some((f) => f.id === t.targetId)
        );
        if (!info) break;
        if (localTree) {
          frames.push({
            id: info.targetId,
            parentId: parentOf(info),
            url: info.url,
            type: 'iframe',
          });
          continue;
        }
        const { sessionId: childSession } = await send('Target.attachToTarget', {
          targetId: info.targetId,
          flatten: true,
        });
        try {
          const { frameTree: tree } = await send('Page.getFrameTree', {}, childSession);
          required(tree.frame.id === info.targetId && tree.frame.loaderId);
          frames.push(
            ...flatten(tree).map((f) => ({
              ...f,
              parentId: f.id === tree.frame.id ? parentOf(info) : f.parentId,
            }))
          );
        } finally {
          await send('Target.detachFromTarget', { sessionId: childSession });
        }
      }
      const frameOwners = new Map();
      for (const frame of measure ? frames.slice(1) : []) {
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
        const r = await send(
          'Runtime.callFunctionOn',
          {
            objectId: object.objectId,
            functionDeclaration:
              'function(){const {x,y,width,height}=this.getBoundingClientRect();return {x,y,width,height}}',
            returnByValue: true,
          },
          privateSession
        );
        frame.box = required(!r.exceptionDetails && r.result.value);
        frame.documentBox = {
          ...frame.box,
          x: frame.box.x + viewport.scrollOffsetX,
          y: frame.box.y + viewport.scrollOffsetY,
        };
        frameOwners.set(backendNodeId, frame);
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
        targetId,
        revision,
        frame: receipt(root),
        boundFrames: frames.map((f) => f.id),
        ownFrames,
      };
      if (measure === 'focus') {
        const focused = await send(
          'Runtime.evaluate',
          {
            contextId: executionContextId,
            expression:
              '(()=>{let n=document.activeElement;while(n?.shadowRoot?.activeElement)n=n.shadowRoot.activeElement;return n})()',
          },
          privateSession
        );
        if (focused.result?.objectId) {
          const { node } = await send(
            'DOM.describeNode',
            { objectId: focused.result.objectId, depth: 0 },
            privateSession
          );
          const owner = frameOwners.get(node.backendNodeId);
          if (owner && !frames.some((f) => f.parentId === owner.id))
            addressed.focus = receipt(owner);
          else if (
            !owner &&
            node.nodeType === 1 &&
            !['IFRAME', 'FRAME', 'FENCEDFRAME', 'PORTAL'].includes(node.nodeName)
          )
            addressed.focus = receipt(root);
        }
      } else if (measure && measure !== 'capture') {
        const hit = await send(
          'DOM.getNodeForLocation',
          { x: Math.floor(measure.x), y: Math.floor(measure.y) },
          privateSession
        ).catch(() => null);
        if (hit?.backendNodeId) {
          const owner =
            frameOwners.get(hit.backendNodeId) ?? frames.find((f) => f.id === hit.frameId);
          if (owner) addressed.hit = { ...receipt(owner), ...measure };
        }
      }
      return { page, addressed, mixed: e.page(page).mixed, receipt, visual };
    } finally {
      await send('Target.detachFromTarget', { sessionId: privateSession });
    }
  }
  const reject = (decision) => {
    if (decision.action === 'refuse') throw new Error(e.refusal(decision.reason));
  };
  async function command(method, p, session, forward) {
    if (failures.has(session)) {
      const error = failures.get(session);
      failures.delete(session);
      throw error;
    }
    if (method === 'Network.enable' || method === 'Network.disable') {
      const route = options.eventRoutes.live.get(session);
      const reply = await forward();
      if (route && options.eventRoutes.live.get(session) === route) {
        if (method === 'Network.disable') networkStreams.delete(route);
        else if (!networkStreams.has(route)) networkStreams.set(route, {});
      }
      return reply;
    }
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
          : captures.has(method)
            ? 'capture'
            : undefined;
    const before = await observe(session, measure);
    reject(e.command({ method, params: p, ...before }));
    if (method === 'Page.startScreencast') casts.set(session, { ...before, params: p });
    if (method === 'Fetch.enable') {
      required(unsubscribe);
      subscriptions.add(session);
    }
    const result = await forward(
      method === 'Page.captureScreenshot' && before.mixed ? surfaceParams(p, before.visual) : p
    );
    if (!captures.has(method)) return result;
    const after = await observe(session, 'capture');
    const observed = {
      mixed: before.mixed || after.mixed || before.page.revision !== after.page.revision,
      revision: before.page.revision,
    };
    const masked = e.reply({ method, params: p, result, page: after.page, observed });
    reject(masked);
    if (method === 'Page.captureScreenshot' && masked.result.rects)
      return { ...result, data: await redactor(result.data, masked.result.rects) };
    return result;
  }
  async function event(ev) {
    const s = ev.sessionId,
      p = ev.params;
    const routed = ({ addressed }) => ({
      ...addressed,
      eventArrival: routeAtArrival.get(ev),
      eventRoute: {
        ...options.eventRoutes.live.get(s),
        kind: 'attached',
        revision: addressed.revision,
        frameId: addressed.frame.frameId,
      },
    });
    if (ev.method === 'Page.screencastFrame' && casts.has(s)) {
      const before = casts.get(s),
        after = await observe(s, 'capture');
      const observed = { ...before.addressed.frame, mixed: before.mixed };
      const decision = e.event({
        method: ev.method,
        params: p,
        page: after.page,
        context: { ...routed(after), observed, screencastParams: before.params },
      });
      if (decision.action === 'pass') return ev;
      if (decision.action === 'rewrite')
        return { ...ev, params: { ...p, data: await redactor(p.data, decision.params.rects) } };
      await browser.client.send('Page.screencastFrameAck', { sessionId: p.sessionId }, s);
      return null;
    }
    const payload = unattributedPayload(ev);
    const http = httpEvent(ev);
    const stream = networkAtArrival.get(ev);
    const liveStream = () =>
      stream && networkStreams.get(options.eventRoutes.live.get(s)) === stream && sessions.has(s);
    if ((payload || http) && !liveStream()) return null;
    if (!payload && !http && (!fetchEvent(ev) || !subscriptions.has(s))) return ev;
    const hop = httpAtArrival.get(ev);
    if (
      http &&
      (!hop ||
        !sessions.has(s) ||
        !p.frameId ||
        !p.loaderId ||
        !p.requestId ||
        hop.frameId !== p.frameId ||
        hop.loaderId !== p.loaderId ||
        hop.url !== (ev.method === 'Network.requestWillBeSent' ? p.request : p.response)?.url)
    )
      return null;
    const stamp = arrivals.get(ev);
    required(stamp);
    const arrival = await stamp;
    if (arrival.error) throw arrival.error;
    const before = arrival.snapshot;
    if (
      http &&
      (!before.addressed.ownFrames.includes(p.frameId) ||
        before.page.frames.find((f) => f.id === p.frameId)?.loaderId !== p.loaderId)
    )
      return null;
    const after = await observe(s, undefined, http || payload);
    if ((http || payload) && !liveStream()) return null;
    if (
      http &&
      (!after.addressed.ownFrames.includes(p.frameId) ||
        after.page.frames.find((f) => f.id === p.frameId)?.loaderId !== p.loaderId)
    )
      return null;
    if (payload) {
      const unmeasuredChild = (snapshot) =>
        snapshot.page.frames.some((f) => !snapshot.addressed.ownFrames.includes(f.id));
      if (unmeasuredChild(before) || unmeasuredChild(after)) return null;
      const observed = {
        ...before.addressed.frame,
        mixed: before.mixed,
        revision:
          arrival.epoch === (epochs.get(s) ?? 0) ? before.page.revision : 'changed-before-delivery',
      };
      const decision = e.event({
        method: ev.method,
        params: p,
        page: after.page,
        context: { ...routed(after), observed, queued: true },
      });
      return decision.action === 'pass' ? ev : null;
    }
    const f = before.page.frames.find((f) => f.id === p.frameId);
    const generation =
      hop?.generation ?? JSON.stringify([s, p.requestId, ev.method, before.page.revision]);
    const owner = before.receipt(f);
    const observed = {
      ...owner,
      generation,
      mixed: before.mixed,
      revision: arrival.epoch === (epochs.get(s) ?? 0) ? owner.revision : 'changed-before-delivery',
    };
    const request = {
      ...owner,
      generation,
      requestId: p.requestId,
      kind: http ? 'network' : 'fetch',
      stage:
        ev.method === 'Fetch.authRequired'
          ? 'auth'
          : p.responseStatusCode != null || p.responseErrorReason != null
            ? 'response'
            : 'request',
      url: http ? hop.url : p.request.url,
    };
    const d = e.event({
      method: ev.method,
      params: p,
      page: after.page,
      context: { ...routed(after), observed, requestGeneration: generation, request },
    });
    if (d.action === 'pass') return ev;
    if (http) return d.action === 'rewrite' ? { ...ev, params: d.params } : null;
    await browser.client.send(
      ev.method === 'Fetch.authRequired' ? 'Fetch.continueWithAuth' : 'Fetch.continueRequest',
      ev.method === 'Fetch.authRequired'
        ? { requestId: p.requestId, authChallengeResponse: { response: 'CancelAuth' } }
        : { requestId: p.requestId },
      s
    );
    return null;
  }
  let unsubscribePrivate;
  const privatePauses = (decide) => {
    if (!reader.listen) return decide;
    const seen = new WeakMap();
    let tail = Promise.resolve();
    const settle = (ev) => {
      if (!seen.has(ev)) {
        const decision = tail.then(() => decide(ev));
        seen.set(ev, decision);
        tail = decision.catch(() => undefined);
      }
      return seen.get(ev);
    };
    unsubscribePrivate = reader.listen((ev) => {
      if (ev.method === 'Fetch.requestPaused') settle(ev);
    });
    return settle;
  };
  adapters.set(browser.client, () => {
    unsubscribe?.();
    unsubscribePrivate?.();
  });
  const failed = async (ev, cause) => {
    const reason =
      'mixed-page observation failed: ' +
      ev.method +
      ' session=' +
      ev.sessionId +
      ' target=' +
      (sessions.get(ev.sessionId) ?? 'unmapped') +
      ': ' +
      String(cause?.message ?? cause);
    failures.set(ev.sessionId, new Error(reason));
    if (fetchEvent(ev))
      await browser.client
        .send(
          ev.method === 'Fetch.authRequired' ? 'Fetch.continueWithAuth' : 'Fetch.failRequest',
          ev.method === 'Fetch.authRequired'
            ? { requestId: ev.params.requestId, authChallengeResponse: { response: 'CancelAuth' } }
            : { requestId: ev.params.requestId, errorReason: 'Aborted' },
          ev.sessionId
        )
        .catch(() => {});
    return { method: 'Slicc.probeIncomplete', sessionId: ev.sessionId, params: { reason } };
  };
  return { command, privatePauses, event: (ev) => event(ev).catch((error) => failed(ev, error)) };
}
