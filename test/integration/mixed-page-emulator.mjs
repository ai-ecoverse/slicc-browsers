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
const fetchEvent = (ev) =>
  ev.method === 'Fetch.requestPaused' || ev.method === 'Fetch.authRequired';

function currentDefaultRealm(events, session, root) {
  let realm;
  for (const { method, params, sessionId } of events ?? []) {
    if (sessionId !== session) continue;
    if (
      method === 'Runtime.executionContextsCleared' ||
      (['Page.frameNavigated', 'Page.documentOpened'].includes(method) &&
        params.frame?.id === root.id) ||
      (method === 'Runtime.executionContextDestroyed' &&
        (params.executionContextId === realm?.id ||
          params.executionContextUniqueId === realm?.uniqueId))
    )
      realm = undefined;
    if (
      method === 'Runtime.executionContextCreated' &&
      params.context.auxData?.isDefault &&
      params.context.auxData.frameId === root.id
    )
      realm = params.context;
  }
  return realm;
}
const adapters = new WeakMap();
export function closeMixedPage(client) {
  adapters.get(client)?.();
  adapters.delete(client);
}

export function mixedPageAdapter(browser, options, sessions, redactor = maskRaster) {
  if (!options.protectedFrameDrivable && !options.originReadFault) return null;
  const e = engine({ extraOrigins: options.extraOrigins ?? [] });
  const reader = browser.unguarded,
    casts = new Map(),
    subscriptions = new Set(),
    views = new Map(),
    objects = new Map(),
    nodes = new Map(),
    arrivals = new WeakMap(),
    failures = new Map(),
    epochs = new Map();
  const generation = (s) =>
    JSON.stringify([
      options.originReads?.generation?.(sessions.get(s)),
      browser.failedChildGeneration?.(sessions.get(s)),
    ]);
  const begin = (ev, measure) => {
    const epoch = epochs.get(ev.sessionId) ?? 0;
    return observe(ev.sessionId, measure).then(
      (snapshot) => ({ snapshot, epoch }),
      (error) => ({ error })
    );
  };
  const rootNotices = new Set([
    'Page.windowOpen',
    'Page.javascriptDialogOpening',
    'Page.javascriptDialogClosed',
    'Page.downloadWillBegin',
    'Page.downloadProgress',
    'Browser.downloadWillBegin',
    'Browser.downloadProgress',
    'Page.navigatedWithinDocument',
    'Target.targetInfoChanged',
  ]);
  const downloadOwners = new Map();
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
    if (ev.method === 'Page.screencastFrame' && casts.has(ev.sessionId) && options.originReadFault)
      arrivals.set(ev, begin(ev, 'capture'));
    if (
      (fetchEvent(ev) && subscriptions.has(ev.sessionId)) ||
      (unattributedPayload(ev) && sessions.has(ev.sessionId))
    )
      arrivals.set(ev, begin(ev));
  });
  const send = (method, params, sessionId) => reader.send(method, params, sessionId);
  async function observe(session, measure) {
    const targetId = required(sessions.get(session)),
      startGeneration = generation(session);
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
      const verified = new Set();
      for (;;) {
        const info = candidates.find(
          (t) => !verified.has(t.targetId) && frames.some((f) => f.id === parentOf(t))
        );
        if (!info) break;
        verified.add(info.targetId);
        const { sessionId: childSession } = await send('Target.attachToTarget', {
          targetId: info.targetId,
          flatten: true,
        });
        try {
          const { frameTree: tree } = await send('Page.getFrameTree', {}, childSession);
          required(tree.frame.id && tree.frame.loaderId);
          for (const f of flatten(tree)) {
            const parentId = f.id === tree.frame.id ? parentOf(info) : f.parentId,
              existing = frames.find((entry) => entry.id === f.id);
            if (existing)
              required(existing.loaderId === f.loaderId && existing.parentId === parentId);
            const placed = existing ?? { ...f, parentId };
            if (f.id === tree.frame.id) placed.targetId = info.targetId;
            if (!existing) frames.push(placed);
          }
        } finally {
          await send('Target.detachFromTarget', { sessionId: childSession });
        }
      }
      for (const f of frames) {
        const state = options.originReads?.read(f);
        if (state) f.originRead = state;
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
      const revision = JSON.stringify([
        epochs.get(session) ?? 0,
        startGeneration,
        frames,
        viewport,
      ]);
      const page = { frames, viewport, revision };
      const receipt = (frame) => ({
        frameId: frame?.id,
        loaderId: frame?.loaderId,
        sessionId: session,
        revision,
      });
      const addressed = {
        captureBlanking: options.captureBlanking === true,
        level: 'page',
        visibility: 'public',
        sessionId: session,
        revision,
        frame: receipt(root),
        boundFrames: frames.map((f) => f.id),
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
      const verdict = e.page(page);
      const failedChild = frames.some(
        (f) => f.parentId && f.originRead === 'failed' && verdict.frames[f.id]?.sealed
      );
      const stamp = {
        page,
        addressed,
        mixed: verdict.mixed,
        failedChild,
        receipt,
        visual,
        startGeneration,
      };
      if (nodes.get(session)?.revision === revision) addressed.nodes = nodes.get(session).items;
      if (objects.get(session)?.revision === revision)
        addressed.objects = objects.get(session).items;
      views.set(session, stamp);
      return stamp;
    } finally {
      await send('Target.detachFromTarget', { sessionId: privateSession });
    }
  }
  const reject = (decision) => {
    if (decision.action === 'refuse') throw new Error(e.refusal(decision.reason));
  };
  function interval(before, after, session) {
    return {
      mixed: before.mixed || after.mixed,
      failedChild:
        before.failedChild || after.failedChild || before.startGeneration !== generation(session),
      revision: before.page.revision,
    };
  }
  async function command(method, p, session, forward) {
    if (failures.has(session)) {
      const error = failures.get(session);
      failures.delete(session);
      throw error;
    }
    if (method === 'Fetch.disable') subscriptions.delete(session);
    if (method === 'Page.stopScreencast') casts.delete(session);
    if (!session || !sessions.has(session)) return forward();
    const document =
      options.originReadFault &&
      [
        'DOM.getDocument',
        'DOM.getFlattenedDocument',
        'DOMSnapshot.captureSnapshot',
        'Accessibility.getFullAXTree',
        'Accessibility.getRootAXNode',
        'Page.getFrameTree',
        'Page.getResourceTree',
      ].includes(method);
    const scoped =
      options.originReadFault &&
      [
        'Runtime.evaluate',
        'Runtime.getProperties',
        'DOM.querySelector',
        'DOM.querySelectorAll',
        'Input.insertText',
        'Emulation.setDeviceMetricsOverride',
        'Emulation.clearDeviceMetricsOverride',
        'Emulation.setEmulatedMedia',
        'Target.setAutoAttach',
        'Target.getTargets',
        'Target.getTargetInfo',
        'Target.attachToTarget',
        'Target.activateTarget',
        'Page.setDownloadBehavior',
        'Page.setInterceptFileChooserDialog',
      ].includes(method);
    if (
      !document &&
      !scoped &&
      !(captures.has(method) || method.startsWith('Input.dispatch') || method === 'Fetch.enable')
    )
      return forward();
    const measure = ['Input.dispatchKeyEvent', 'Input.insertText'].includes(method)
      ? 'focus'
      : method === 'Input.dispatchMouseEvent'
        ? { x: p.x, y: p.y }
        : captures.has(method)
          ? 'capture'
          : undefined;
    const before = await observe(session, measure);
    if (document || scoped) {
      if (scoped && !before.failedChild) return forward();
      const bind = (state) => {
        if (method === 'Runtime.getProperties') {
          const h = state.addressed.objects?.[p.objectId];
          if (h) state.addressed.realm = h;
        }
        if (method.startsWith('Accessibility.get')) {
          const target = state.page.frames.find((f) => f.id === p.frameId);
          required(target);
          state.addressed.frame = state.receipt(target);
        }
        return state;
      };
      const admission = e.command({ method, params: p, ...bind(before) });
      options.failedChildAudit?.({ method, filter: admission.replyFilter, mixed: before.mixed });
      reject(admission);
      const result = await forward();
      const after = await observe(session, measure);
      const observed = interval(before, after, session);
      if (
        (method.startsWith('Runtime.') || method.startsWith('DOM.query')) &&
        before.page.revision !== after.page.revision
      )
        throw Error(e.refusal('reply.unprojectable'));
      const filtered = e.reply({
        method,
        params: p,
        result,
        ...bind(after),
        observed,
      });
      reject(filtered);
      if (method === 'DOM.getDocument' && filtered.result.root) {
        const items = {};
        const walk = (n, f) => {
          if (!f || !n) return;
          if (n.nodeId > 0) items[n.nodeId] = { ...after.receipt(f), nodeId: n.nodeId };
          for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c, f);
          if (n.contentDocument)
            walk(
              n.contentDocument,
              after.page.frames.find((v) => v.id === n.frameId)
            );
        };
        walk(filtered.result.root, after.page.frames[0]);
        nodes.set(session, { revision: after.page.revision, items });
      }
      if (
        method === 'Runtime.evaluate' &&
        !p.uniqueContextId &&
        !p.contextId &&
        filtered.result.result?.objectId
      ) {
        const root = after.page.frames[0],
          ctx = currentDefaultRealm(browser.client.events, session, root);
        if (
          ctx?.uniqueId &&
          ctx.origin === root.securityOrigin &&
          filtered.result.result.className === 'Object'
        ) {
          const id = filtered.result.result.objectId;
          objects.set(session, {
            revision: after.page.revision,
            items: {
              ...after.addressed.objects,
              [id]: {
                ...after.receipt(root),
                id: ctx.id,
                uniqueId: ctx.uniqueId,
                origin: ctx.origin,
                isDefault: true,
                published: true,
                objectId: id,
              },
            },
          });
        }
      }
      return filtered.result;
    }
    if (!options.protectedFrameDrivable && !before.failedChild && !captures.has(method))
      return forward();
    reject(e.command({ method, params: p, ...before }));
    if (method === 'Page.startScreencast') {
      required(unsubscribe);
      casts.set(session, { ...before, params: p });
    }
    if (method === 'Fetch.enable') {
      required(unsubscribe);
      subscriptions.add(session);
    }
    try {
      const result = await forward(
        method === 'Page.captureScreenshot' && (before.mixed || before.failedChild)
          ? surfaceParams(p, before.visual)
          : p
      );
      if (!captures.has(method)) return result;
      const after = await observe(session, 'capture');
      const observed = interval(before, after, session);
      if (before.page.revision !== after.page.revision && options.protectedFrameDrivable)
        throw Error(e.refusal('reply.unprojectable'));
      const masked = e.reply({
        method,
        params: p,
        result,
        page: after.page,
        addressed: after.addressed,
        observed,
      });
      reject(masked);
      if (method === 'Page.captureScreenshot' && masked.result.rects)
        return { ...result, data: await redactor(result.data, masked.result.rects) };
      return result;
    } catch (error) {
      if (method === 'Page.startScreencast') {
        casts.delete(session);
        await browser.client.send('Page.stopScreencast', {}, session).catch(() => {});
      }
      throw error;
    }
  }
  async function event(ev) {
    const s = ev.sessionId,
      p = ev.params;
    if (ev.method === 'Page.screencastFrame' && casts.has(s)) {
      const cast = casts.get(s),
        arrival = await arrivals.get(ev);
      if (arrival?.error) throw arrival.error;
      const before = arrival?.snapshot ?? cast,
        after = await observe(s, 'capture');
      const observed = { ...before.addressed.frame, ...interval(before, after, s) };
      const decision = e.event({
        method: ev.method,
        params: p,
        page: after.page,
        context: { ...after.addressed, observed, screencastParams: cast.params },
      });
      if (decision.action === 'pass') return ev;
      if (decision.action === 'rewrite')
        return { ...ev, params: { ...p, data: await redactor(p.data, decision.params.rects) } };
      await browser.client.send('Page.screencastFrameAck', { sessionId: p.sessionId }, s);
      return null;
    }
    if (ev.method === 'Page.screencastFrame' && options.originReadFault && sessions.has(s)) {
      await browser.client
        .send('Page.screencastFrameAck', { sessionId: p.sessionId }, s)
        .catch(() => {});
      return null;
    }
    if (
      options.originReadFault &&
      (rootNotices.has(ev.method) ||
        ev.method.startsWith('Log.') ||
        ev.method.startsWith('Console.') ||
        ev.method === 'Runtime.consoleAPICalled')
    ) {
      const session =
        s ??
        [...views].find(([, v]) =>
          v.page.frames.some(
            (f) => f.id === (p.frameId ?? downloadOwners.get(p.guid) ?? p.targetInfo?.targetId)
          )
        )?.[0];
      const a = views.get(session);
      if (a && generation(session) !== a.startGeneration) return null;
      if (a?.failedChild) {
        const root = a.page.frames[0];
        let fid =
          p.frameId ?? (p.targetInfo?.targetId === sessions.get(session) ? root.id : undefined);
        if (ev.method === 'Page.windowOpen') {
          const matches = (t) =>
            t?.type === 'page' &&
            t.openerId === sessions.get(session) &&
            t.url === p.url &&
            t.openerFrameId;
          const popup = (await send('Target.getTargets', {})).targetInfos.filter(matches);
          if (popup.length === 1) fid = popup[0].openerFrameId;
          if (!popup.length && reader.waitEvent) {
            const hit = await reader
              .waitEvent(
                (e) =>
                  ['Target.targetCreated', 'Target.targetInfoChanged'].includes(e.method) &&
                  matches(e.params.targetInfo),
                700
              )
              .catch(() => null);
            fid = hit?.params.targetInfo.openerFrameId;
          }
        }
        if (ev.method.endsWith('.downloadWillBegin') && p.guid && fid)
          downloadOwners.set(p.guid, fid);
        const f = a.page.frames.find((frame) => frame.id === (fid ?? downloadOwners.get(p.guid)));
        const context = {
          ...a.addressed,
          frame: f ? a.receipt(f) : {},
          observed: { ...a.addressed.frame, mixed: a.mixed, failedChild: true },
        };
        const out = e.event({ method: ev.method, params: p, page: a.page, context });
        if (out.action === 'rewrite') return { ...ev, params: out.params };
        return out.action === 'pass' ? ev : null;
      }
    }
    const payload = unattributedPayload(ev) && sessions.has(s);
    if (!payload && (!fetchEvent(ev) || !subscriptions.has(s))) return ev;
    const stamp = arrivals.get(ev);
    required(stamp);
    const arrival = await stamp;
    if (arrival.error) throw arrival.error;
    const before = arrival.snapshot;
    const after = await observe(s);
    if (payload) {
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
        context: { ...after.addressed, observed, queued: true },
      });
      return decision.action === 'pass' ? ev : null;
    }
    const f = before.page.frames.find((f) => f.id === p.frameId);
    const generation = JSON.stringify([s, p.requestId, ev.method, before.page.revision]);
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
  const failed = async (ev, cause) => {
    const reason = 'mixed-page observation failed: ' + String(cause?.message ?? cause);
    failures.set(ev.sessionId, new Error(reason));
    if (ev.method === 'Page.screencastFrame')
      await browser.client
        .send('Page.screencastFrameAck', { sessionId: ev.params.sessionId }, ev.sessionId)
        .catch(() => {});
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
  return { command, event: (ev) => event(ev).catch((error) => failed(ev, error)) };
}
