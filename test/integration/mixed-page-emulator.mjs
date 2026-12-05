import { randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import { engine } from '../../engine.mjs';
import {
  attachmentFence,
  beginAttach,
  bounded,
  discardLateReply,
  endAttach,
  foreignPlacement,
  guardedRoutes,
  measuredTree,
  recordRoute,
  resourceOwner,
  verifiedResource,
} from './failed-child-placement.mjs';
import { objectProducer, pairedFiles, publicReplies } from './failed-child-publication.mjs';
import { auditDecision } from './failed-child-root-trace.mjs';
import { documentRealm, realmFence, sessionReceipts } from './failed-child-session.mjs';

const headless = 'HeadlessExperimental.beginFrame';
const captures = new Set([
  'Page.captureScreenshot',
  'Page.printToPDF',
  'Page.startScreencast',
  headless,
]);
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
  const live = new Map(),
    histories = new WeakMap();
  let serial = 0;
  const publish = (sessionId, targetId) => {
    if (sessionId && targetId && live.get(sessionId)?.targetId !== targetId) {
      const route = { sessionId, targetId, generation: String(++serial), published: true };
      live.set(sessionId, route);
      histories.set(route, []);
    }
  };
  const wrap = (client) => {
    const push = client.events.push.bind(client.events);
    client.events.push = (...items) => {
      const length = push(...items);
      for (const ev of items) {
        if (ev.method === 'Target.attachedToTarget' && (!ev.sessionId || live.has(ev.sessionId)))
          publish(ev.params.sessionId, ev.params.targetInfo.targetId);
        if (ev.method === 'Target.detachedFromTarget') live.delete(ev.params.sessionId);
        if (
          live.has(ev.sessionId) &&
          [
            'Runtime.executionContextCreated',
            'Runtime.executionContextDestroyed',
            'Runtime.executionContextsCleared',
            'Page.documentOpened',
            'Page.frameNavigated',
          ].includes(ev.method)
        ) {
          const history = histories.get(live.get(ev.sessionId));
          if (history && history.length < 1024) history.push(ev);
          else histories.delete(live.get(ev.sessionId));
        }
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
  return { live, wrap, history: (route) => histories.get(route) };
}

const adapters = new WeakMap();
export function closeMixedPage(client) {
  adapters.get(client)?.();
  adapters.delete(client);
}

export function mixedPageAdapter(browser, options, sessions, redactor = maskRaster) {
  const trackProducer = (m, p, s) =>
    objectProducer(m) &&
    !p.returnByValue &&
    sessions.has(s) &&
    !options.sealedChildren?.has(sessions.get(s)) &&
    browser.client.events?.some(
      (ev) => ev.sessionId === s && ev.method === 'Runtime.executionContextCreated'
    );
  if (!options.protectedFrameDrivable && !options.originReadFault) {
    if (!options.sealedChildren) return null;
    let measured;
    const active = () => options.sealedChildren.size || options.originReads.unresolved;
    const scoped = () =>
      (measured ??= mixedPageAdapter(
        browser,
        { ...options, originReadFault: true },
        sessions,
        redactor
      ));
    return {
      privatePauses: (decide) => decide,
      command: async (m, p, s, forward) => {
        if (
          pairedFiles(m, p) ||
          trackProducer(m, p, s) ||
          (active() &&
            (m === 'Target.attachToTarget' || !options.sealedChildren.has(sessions.get(s))))
        )
          return scoped().command(m, p, s, forward);
        const epoch = JSON.stringify(options.originReads.generation(sessions.get(s)));
        const out = await forward();
        if (
          epoch !== JSON.stringify(options.originReads.generation(sessions.get(s))) &&
          (captures.has(m) ||
            m.startsWith('DOM') ||
            m.startsWith('Accessibility.') ||
            m.startsWith('Runtime.') ||
            m === 'Page.getFrameTree' ||
            m === 'Page.getResourceTree')
        )
          throw Error('slicc: refused: failed child placement changed before release');
        return out;
      },
      event: (ev) =>
        active() && !options.sealedChildren.has(sessions.get(ev.sessionId))
          ? scoped().event(ev)
          : ev,
    };
  }
  const e = engine({ extraOrigins: options.extraOrigins ?? [] });
  const reader = browser.unguarded,
    connectionId = randomUUID(),
    ownedCreates = new Map(),
    ownedContexts = new Set(),
    casts = new Map(),
    subscriptions = new Set(),
    views = new Map(),
    networkStreams = new WeakMap(),
    networkAtArrival = new WeakMap(),
    arrivals = new WeakMap(),
    routeAtArrival = new WeakMap(),
    requests = new WeakMap(),
    httpAtArrival = new WeakMap(),
    failures = new Map(),
    epochs = new Map();
  let hopGeneration = 0;
  let reservedCreates = 0;
  const sweepCreates = () => {
    const events = browser.client.events ?? [];
    for (const [id, record] of ownedCreates) {
      if (
        events
          .slice(record.cursor)
          .some((e) => e.method === 'Target.targetDestroyed' && e.params.targetId === id)
      )
        ownedCreates.delete(id);
      else {
        if (
          events
            .slice(record.cursor)
            .some((e) => e.method === 'Target.targetCrashed' && e.params.targetId === id)
        )
          record.ambiguous = true;
        record.cursor = events.length;
      }
    }
  };
  const generationForTarget = (target) =>
    JSON.stringify([
      options.originReads?.generation?.(target),
      browser.failedChildGeneration?.(target),
    ]);
  const generation = (s) => generationForTarget(sessions.get(s));
  const begin = (ev, measure) => {
    const epoch = epochs.get(ev.sessionId) ?? 0;
    return observe(
      ev.sessionId,
      measure,
      false,
      undefined,
      undefined,
      false,
      false,
      httpEvent(ev) || unattributedPayload(ev)
    ).then(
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
  const noticeOwner = (p) => {
    const frame = p.frameId ?? downloadOwners.get(p.guid)?.frame;
    const hits = [...views].filter(([, v]) =>
      frame ? v.page.frames.some((f) => f.id === frame) : p.targetInfo?.targetId === v.targetId
    );
    return hits.length === 1 ? hits[0][0] : undefined;
  };
  const unsubscribe = browser.client.listen?.((ev) => {
    if (ev.method === 'Target.detachedFromTarget')
      options.eventRoutes.live.delete(ev.params.sessionId);
    const owner = ev.sessionId ?? (rootNotices.has(ev.method) ? noticeOwner(ev.params) : undefined);
    const route = options.eventRoutes.live.get(owner);
    if (route)
      routeAtArrival.set(ev, {
        route,
        sessionId: ev.sessionId,
        generation: generation(owner),
        epoch: epochs.get(owner) ?? 0,
      });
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
    if (ev.method === 'Page.screencastFrame' && casts.has(ev.sessionId) && options.originReadFault)
      arrivals.set(ev, begin(ev, 'capture'));
    if (
      (fetchEvent(ev) && subscriptions.has(ev.sessionId)) ||
      (stream && (unattributedPayload(ev) || httpEvent(ev)) && sessions.has(ev.sessionId))
    )
      arrivals.set(ev, begin(ev));
  });
  const send = (method, params, sessionId) => reader.send(method, params, sessionId);
  const handles = sessionReceipts(browser, send),
    publication = options.publicReplies ?? publicReplies();
  async function observe(
    session,
    measure,
    needNodes = false,
    routeMethod,
    filePair,
    readOnly = false,
    measureObject = false,
    localTree = false
  ) {
    if (routeMethod) options.stockRouteAudit?.(routeMethod, session, 'observer-attach');
    const targetId = required(sessions.get(session)),
      measurementGeneration = generation(session);
    const { sessionId: privateSession } = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    try {
      if (routeMethod) options.stockRouteAudit?.(routeMethod, session, 'renderer-tree');
      const { frameTree } = await send('Page.getFrameTree', {}, privateSession);
      if (routeMethod) options.stockRouteAudit?.(routeMethod, session, 'renderer-tree-ok');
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
      root.targetId = targetId;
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
      const verified = new Set(),
        unknown = [],
        deadline = performance.now() + (options.childReadBudget ?? 1500);
      for (;;) {
        const info = candidates.find(
          (t) =>
            !verified.has(t.targetId) &&
            frames.some((f) => f.id === parentOf(t)) &&
            !frames.some((f) => f.id === t.targetId && f.parentId === parentOf(t))
        );
        if (!info) break;
        verified.add(info.targetId);
        if (options.originReads?.isUnplaced?.(info.targetId)) {
          if (!readOnly) options.originReads.unplaced(info, targetId);
          unknown.push(info.targetId);
          continue;
        }
        if (localTree) {
          frames.push({
            id: info.targetId,
            parentId: parentOf(info),
            url: info.url,
            type: 'iframe',
          });
          continue;
        }
        try {
          const tree = await measuredTree(send, info.targetId, deadline);
          const additions = flatten(tree).map((f) => ({
            ...f,
            parentId: f.id === tree.frame.id ? parentOf(info) : f.parentId,
          }));
          for (const f of additions) {
            const existing = frames.find((v) => v.id === f.id);
            if (existing)
              required(existing.loaderId === f.loaderId && existing.parentId === f.parentId);
          }
          for (const f of additions) {
            const existing = frames.find((v) => v.id === f.id),
              placed = existing ?? f;
            if (f.id === tree.frame.id) placed.targetId = info.targetId;
            if (!existing) frames.push(placed);
          }
        } catch (error) {
          if (!guardedRoutes(options)) throw error;
          unknown.push(info.targetId);
          if (!readOnly) options.originReads?.unplaced?.(info, targetId);
        }
      }
      for (const f of frames) {
        const state = options.originReads?.read(f);
        if (state) f.originRead = state;
      }
      const startGeneration = generation(session);
      const placementKey = JSON.stringify([
        epochs.get(session) ?? 0,
        startGeneration,
        frames,
        unknown,
      ]);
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
        unknown,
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
        unplacedChild: unknown.length > 0,
        captureBlanking: options.captureBlanking === true,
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
      const verdict = e.page(page);
      const failedChild =
        !!unknown.length ||
        frames.some((f) => f.parentId && f.originRead === 'failed' && verdict.frames[f.id]?.sealed);
      const stamp = {
        targetId,
        listed: targetInfos,
        epoch: epochs.get(session) ?? 0,
        changedDuringMeasurement: measurementGeneration !== startGeneration,
        placementKey,
        page,
        addressed,
        mixed: verdict.mixed,
        failedChild,
        receipt,
        visual,
        startGeneration,
      };
      if (needNodes && (failedChild || filePair || measureObject))
        await handles.measureNodes(stamp, filePair, session, () =>
          send('DOM.getDocument', { depth: -1, pierce: true }, privateSession)
        );
      if (!readOnly) views.set(session, stamp);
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
        before.failedChild ||
        after.failedChild ||
        before.changedDuringMeasurement ||
        after.changedDuringMeasurement ||
        before.startGeneration !== generation(session),
      revision: before.page.revision,
    };
  }
  async function command(method, p, session, run) {
    options.stockRouteAudit?.(method, session, 'mixed');
    const forward = (...args) => {
      options.stockRouteAudit?.(method, session, 'forward');
      return run(...args);
    };
    if (method !== 'Target.attachToTarget' || !guardedRoutes(options))
      return dispatch(method, p, session, forward);
    const intent = beginAttach(sessions, session, p.targetId, browser.client);
    try {
      return await bounded(intent.deadline, () =>
        dispatch(
          method,
          p,
          session,
          (...args) =>
            bounded(
              intent.deadline,
              () => forward(...args),
              (result) => void discardLateReply(browser.client, sessions, intent, result)
            ),
          intent
        )
      );
    } finally {
      endAttach(sessions, intent);
    }
  }
  async function dispatch(method, p, session, forward, intent) {
    if (failures.has(session)) {
      const error = failures.get(session);
      failures.delete(session);
      throw error;
    }
    if (method === 'Network.enable' || method === 'Network.disable') {
      const route = options.eventRoutes.live.get(session);
      const reply = await forward();
      if (route) {
        if (method === 'Network.disable') networkStreams.delete(route);
        else if (!networkStreams.has(route)) networkStreams.set(route, {});
      }
      return reply;
    }
    if (method === 'Fetch.disable') subscriptions.delete(session);
    if (method === 'Page.stopScreencast') casts.delete(session);
    const filePair = pairedFiles(method, p) ? p : undefined;
    if (method === 'Browser.setDownloadBehavior') {
      const route = { connectionId, generation: 1, revision: connectionId };
      reject(
        e.command({
          method,
          params: p,
          page: { revision: route.revision, frames: [] },
          addressed: {
            ...route,
            level: session ? 'page' : 'browser',
            visibility: 'public',
            ...(session
              ? { sessionId: session }
              : { browserRoute: { ...route, kind: 'root', live: true } }),
          },
        })
      );
      return forward();
    }
    if (!session && method === 'Target.createBrowserContext' && guardedRoutes(options)) {
      const out = await forward();
      if (typeof out.browserContextId === 'string' && out.browserContextId)
        ownedContexts.add(out.browserContextId);
      return out;
    }
    if (
      !session &&
      method === 'Target.createTarget' &&
      ownedContexts.has(p.browserContextId) &&
      guardedRoutes(options)
    ) {
      sweepCreates();
      if (ownedCreates.size + reservedCreates >= 256) throw Error(e.refusal('surface.protected'));
      const request = {
        url: p.url,
        context: p.browserContextId,
        cursor: browser.client.events?.length ?? 0,
      };
      reservedCreates++;
      try {
        const out = await forward();
        if (out.targetId) {
          const previous = ownedCreates.get(out.targetId);
          if (previous) previous.ambiguous = true;
          else ownedCreates.set(out.targetId, request);
        }
        return out;
      } finally {
        reservedCreates--;
      }
    }
    if (!session && method === 'Target.disposeBrowserContext') {
      const out = await forward();
      ownedContexts.delete(p.browserContextId);
      for (const [id, record] of ownedCreates)
        if (record.context === p.browserContextId && !record.ambiguous) ownedCreates.delete(id);
      return out;
    }
    if (!session || !sessions.has(session)) {
      if (filePair) throw Error(e.refusal('session.changed'));
      if (!intent) return forward();
      const parentTarget = sessions.get(session),
        prior = (
          await bounded(performance.now() + 1500, () =>
            send('Target.getTargetInfo', { targetId: p.targetId })
          )
        ).targetInfo;
      if (session || prior?.targetId !== p.targetId) throw Error(e.refusal('surface.protected'));
      const record = ownedCreates.get(prior.targetId);
      if (record?.ambiguous) throw Error(e.refusal('surface.protected'));
      const ownedPage = prior.type === 'page' && ownedContexts.has(prior.browserContextId);
      const events = browser.client.events ?? [],
        cursor = events.length;
      const retired =
        record &&
        events
          .slice(record?.cursor ?? cursor)
          .some(
            (ev) =>
              ['Target.targetDestroyed', 'Target.targetCrashed'].includes(ev.method) &&
              ev.params.targetId === prior.targetId
          );
      const unowned = (i) =>
        ['parentId', 'parentFrameId', 'openerId', 'openerFrameId', 'subtype'].every(
          (k) => !Object.hasOwn(i, k)
        );
      const matchesPage = (i) =>
        i?.type === 'page' &&
        unowned(i) &&
        i.targetId === prior.targetId &&
        i.browserContextId === prior.browserContextId &&
        i.url === prior.url;
      let pendingCreate = !!record;
      const current = () =>
        (!pendingCreate ||
          (!record.ambiguous &&
            !retired &&
            ownedCreates.get(prior.targetId) === record &&
            ownedPage &&
            record.context === prior.browserContextId &&
            record.url === prior.url)) &&
        (pendingCreate || ownedCreates.get(prior.targetId) === undefined) &&
        (!ownedPage ||
          (ownedContexts.has(prior.browserContextId) &&
            matchesPage(prior) &&
            !(browser.client.events ?? [])
              .slice(cursor)
              .some(
                (ev) =>
                  (['Target.targetDestroyed', 'Target.targetCrashed'].includes(ev.method) &&
                    ev.params.targetId === prior.targetId) ||
                  (ev.method === 'Target.targetInfoChanged' &&
                    ev.params.targetInfo?.targetId === prior.targetId &&
                    !matchesPage(ev.params.targetInfo))
              ))) &&
        !options.signInHeld?.(prior.targetId) &&
        !options.sealedChildren?.has(prior.targetId) &&
        !options.originReads?.isUnplaced?.(prior.targetId);
      const admit = (frame) => {
        const classification =
          frame && e.frameClass({ ...frame, originRead: options.originReads?.read(frame) });
        const ordinary =
          current() &&
          ['http:', 'https:'].includes(URL.parse(prior.url)?.protocol) &&
          !e.url(prior.url) &&
          (frame
            ? frame.url === prior.url && !classification.protected && !classification.sealed
            : prior.type === 'tab');
        const route = {
          connectionId,
          generation: 1,
          revision: JSON.stringify([prior, frame?.id, frame?.loaderId]),
        };
        reject(
          e.command({
            method,
            params: p,
            page: { revision: route.revision, frames: [] },
            addressed: {
              ...route,
              level: 'browser',
              visibility: 'public',
              browserRoute: { ...route, kind: 'root', live: true },
              attachTarget: { ...route, targetId: prior.targetId, type: prior.type, ordinary },
            },
          })
        );
      };
      if (!current()) throw Error(e.refusal('surface.protected'));
      if (!['page', 'iframe'].includes(prior.type)) {
        admit();
        const result = await forward();
        return recordRoute(
          browser.client,
          sessions,
          p.targetId,
          session,
          parentTarget,
          result,
          performance.now() + 1500,
          (c) => {
            admit();
            return { sessionId: c.sessionId };
          },
          prior,
          intent
        );
      }
      const expected = (await measuredTree(send, p.targetId, intent.deadline)).frame;
      if (ownedPage) {
        intent.acquired = () => {
          if (record && ownedCreates.get(prior.targetId) === record)
            ownedCreates.delete(prior.targetId);
          pendingCreate = false;
        };
        const gen = generationForTarget(prior.targetId),
          navigation = browser.client.events?.length ?? 0;
        intent.eligible = () =>
          current() &&
          gen === generationForTarget(prior.targetId) &&
          options.originReads?.read(expected) !== 'failed' &&
          !(browser.client.events ?? [])
            .slice(navigation)
            .some(
              (ev) =>
                (['Page.frameNavigated', 'Page.documentOpened'].includes(ev.method) &&
                  ev.params.frame?.id === expected.id) ||
                (['Page.frameDetached', 'Page.navigatedWithinDocument'].includes(ev.method) &&
                  ev.params.frameId === expected.id)
            );
        intent.acceptFrame = (f) =>
          !!f &&
          f.id === expected.id &&
          f.loaderId === expected.loaderId &&
          f.url === prior.url &&
          !f.parentId &&
          !f.unreachableUrl &&
          f.securityOrigin === URL.parse(prior.url)?.origin &&
          options.originReads?.read(f) !== 'failed' &&
          !e.frameClass(f).protected &&
          !e.frameClass(f).sealed;
        const listing = (
          await bounded(intent.deadline, () => send('Target.getTargets', { filter: [{}] }))
        ).targetInfos;
        const found = listing?.filter((i) => i.targetId === prior.targetId);
        const confirmed = (
          await bounded(intent.deadline, () =>
            send('Target.getTargetInfo', { targetId: p.targetId })
          )
        ).targetInfo;
        const frameNow = (await measuredTree(send, p.targetId, intent.deadline)).frame;
        if (
          found?.length !== 1 ||
          !matchesPage(confirmed) ||
          !intent.acceptFrame(frameNow) ||
          !matchesPage(found[0]) ||
          !intent.acceptFrame(expected) ||
          !intent.eligible()
        )
          throw Error(e.refusal('surface.protected'));
      }
      if (prior.type === 'iframe') {
        const listed = (await bounded(intent.deadline, () => send('Target.getTargets', {})))
          .targetInfos;
        if (!Array.isArray(listed)) throw Error(e.refusal('surface.protected'));
        const { frames } = await foreignPlacement(
          send,
          prior,
          listed,
          intent.deadline,
          options.originReads
        );
        if (
          frames.at(-1).id !== expected.id ||
          frames.at(-1).loaderId !== expected.loaderId ||
          frames.some((f) => {
            const c = e.frameClass(f);
            return c.sealed || c.protected || f.originRead === 'failed';
          })
        )
          throw Error(e.refusal('surface.protected'));
      }
      admit(expected);
      const out = await forward();
      return recordRoute(
        browser.client,
        sessions,
        p.targetId,
        session,
        parentTarget,
        out,
        performance.now() + 1500,
        (c, f) => {
          if (
            prior.type !== c.targetInfo.type ||
            prior.url !== c.targetInfo.url ||
            expected.id !== c.frameId ||
            expected.loaderId !== c.loaderId ||
            (intent.acceptFrame && !intent.acceptFrame(f))
          )
            throw Error(e.refusal('surface.protected'));
          admit(f);
          return { sessionId: c.sessionId };
        },
        prior,
        intent
      );
    }
    const documentRequest = method === 'Runtime.evaluate' && p.expression === 'document';
    const guarded =
      documentRequest ||
      !!filePair ||
      !!intent ||
      guardedRoutes(options) ||
      trackProducer(method, p, session);
    const document =
      guarded &&
      [
        'DOM.getDocument',
        'DOM.getFlattenedDocument',
        'DOMSnapshot.captureSnapshot',
        'Accessibility.getFullAXTree',
        'Accessibility.getRootAXNode',
        'Page.getFrameTree',
        'Page.getResourceTree',
      ].includes(method);
    const attribution =
      guarded &&
      (method.startsWith('DOM.') ||
        method.startsWith('Runtime.') ||
        [
          'Page.createIsolatedWorld',
          'Page.getResourceContent',
          'Page.searchInResource',
          'Target.attachToTarget',
          'Target.getTargets',
          'Target.getTargetInfo',
        ].includes(method));
    const specialized =
      captures.has(method) || method.startsWith('Input.dispatch') || method === 'Fetch.enable';
    if (!guarded && !specialized) {
      const epoch = generation(session);
      const result = await forward();
      if (epoch !== generation(session)) throw Error(e.refusal('reply.unprojectable'));
      return result;
    }
    const measure = ['Input.dispatchKeyEvent', 'Input.insertText'].includes(method)
      ? 'focus'
      : method === 'Input.dispatchMouseEvent'
        ? { x: p.x, y: p.y }
        : captures.has(method)
          ? 'capture'
          : undefined;
    const needNodes =
      guarded &&
      (method.startsWith('DOM.') ||
        ['Runtime.callFunctionOn', 'Runtime.getProperties', 'Runtime.evaluate'].includes(method));
    const identity = attachmentFence(browser.client, sessions, session),
      cursor = browser.client.events?.length ?? 0,
      publicRoute = options.eventRoutes.live.get(session),
      published = options.eventRoutes.history(publicRoute),
      publicCursor = published?.length;
    const describeHandle = method === 'DOM.describeNode' && p.objectId !== undefined;
    const before = await observe(
      session,
      measure,
      needNodes,
      method,
      filePair,
      false,
      describeHandle
    );
    if (guarded && !specialized) {
      if (!document && !attribution && !before.failedChild) return forward();
      if (
        before.failedChild &&
        method === 'Page.createIsolatedWorld' &&
        p.grantUniveralAccess === true
      )
        p = { ...p, grantUniveralAccess: false };
      await handles.bind(before, method, p, session);
      let exactDocument;
      if (
        documentRequest &&
        before.failedChild &&
        ['contextId', 'uniqueContextId', 'executionContextId', 'objectId'].some(
          (k) => Object.hasOwn(p, k) && p[k] == null
        )
      )
        throw Error(e.refusal('world.unavailable'));
      if (documentRequest && before.mixed && p.returnByValue !== true && !before.failedChild) {
        const root = before.page.frames[0],
          origin = URL.parse(root.url)?.origin,
          classification = e.frameClass(root);
        const r = published && documentRealm(published, 0, session, root);
        const rawRealm = documentRealm(browser.client.events ?? [], 0, session, root);
        const keys = Object.keys(p);
        const hasNumber = Object.hasOwn(p, 'contextId'),
          hasUnique = Object.hasOwn(p, 'uniqueContextId');
        if (
          !keys.every((k) => ['expression', 'contextId', 'uniqueContextId'].includes(k)) ||
          (hasNumber && hasUnique) ||
          !r ||
          rawRealm?.id !== r.id ||
          rawRealm.uniqueId !== r.uniqueId ||
          (hasNumber && (!Number.isSafeInteger(p.contextId) || p.contextId !== r.id)) ||
          (hasUnique && p.uniqueContextId !== r.uniqueId) ||
          publicRoute.targetId !== before.targetId ||
          root.unreachableUrl ||
          classification.role !== 'ordinary' ||
          classification.sealed ||
          classification.protected ||
          root.securityOrigin !== origin ||
          before.changedDuringMeasurement
        )
          throw Error(e.refusal('world.unavailable'));
        const receipt = before.addressed.realm;
        if (
          receipt?.id !== r.id ||
          receipt.uniqueId !== r.uniqueId ||
          receipt.origin !== origin ||
          !receipt.isDefault
        )
          throw Error(e.refusal('world.unavailable'));
        const exposedLive = realmFence({ events: published }, session, root, receipt, publicCursor);
        let scan = cursor;
        exactDocument = () => {
          const raw = browser.client.events ?? [];
          while (scan < raw.length) {
            const ev = raw[scan++],
              c = ev.params?.context;
            if (
              ev.sessionId === session &&
              ev.method === 'Runtime.executionContextCreated' &&
              ((c?.auxData?.frameId === root.id && c.auxData.isDefault) ||
                c?.id === r.id ||
                c?.uniqueId === r.uniqueId) &&
              (c.id !== r.id ||
                c.uniqueId !== r.uniqueId ||
                c.origin !== r.origin ||
                c.auxData?.frameId !== root.id ||
                c.auxData?.isDefault !== true)
            )
              return false;
          }
          const current = documentRealm(published, 0, session, root);
          return (
            current?.id === r.id &&
            current.uniqueId === r.uniqueId &&
            exposedLive() &&
            options.eventRoutes.history(publicRoute) === published &&
            options.eventRoutes.live.get(session) === publicRoute
          );
        };
        p = { expression: p.expression, uniqueContextId: r.uniqueId };
      }
      const foreignLineage = async (state) => {
        const path = await foreignPlacement(
          send,
          state.addressed.targetInfo,
          state.listed,
          intent.deadline,
          options.originReads
        );
        if (
          path.frames.some((f) => {
            const c = e.frameClass(f);
            return c.protected || c.sealed;
          })
        )
          throw Error(e.refusal('surface.protected'));
        return path.frames.map((f) => ({
          id: f.id,
          parentId: f.parentId,
          targetId: f.targetId,
          url: f.url,
          loaderId: f.loaderId,
          origin: f.securityOrigin,
        }));
      };
      if (
        intent &&
        before.page.frames.some((f) => f.id === p.targetId && f.targetId !== p.targetId)
      )
        throw Error(e.refusal('surface.protected'));
      if (
        intent &&
        ['page', 'iframe'].includes(before.addressed.targetInfo?.type) &&
        !before.page.frames.some((f) => f.targetId === p.targetId)
      ) {
        if (before.addressed.targetInfo.type === 'iframe')
          intent.lineage = await foreignLineage(before);
        const f =
          intent.lineage?.at(-1) ?? (await measuredTree(send, p.targetId, intent.deadline)).frame;
        if (
          f.url !== before.addressed.targetInfo.url ||
          e.frameClass(f).protected ||
          e.frameClass(f).sealed
        )
          throw Error(e.refusal('surface.protected'));
        before.addressed.dispatchedTarget = {
          ...before.receipt(f),
          targetId: p.targetId,
          url: f.url,
        };
      }
      if (intent && ['page', 'iframe'].includes(before.addressed.targetInfo?.type)) {
        const a = before.addressed,
          info = a.targetInfo,
          root = before.page.frames[0],
          requester = (
            await bounded(intent.deadline, () =>
              browser.client.send('Target.getTargetInfo', {}, session)
            )
          ).targetInfo,
          document = (
            await bounded(intent.deadline, () =>
              browser.client.send('Page.getFrameTree', {}, session)
            )
          ).frameTree?.frame;
        if (
          !identity() ||
          requester?.targetId !== before.targetId ||
          !['page', 'iframe'].includes(requester.type) ||
          requester.url !== root.url ||
          !document ||
          document.id !== root.id ||
          document.loaderId !== root.loaderId ||
          document.url !== root.url
        )
          throw Error(e.refusal('session.changed'));
        const local = before.page.frames.find((f) => f.targetId === info.targetId),
          destination = local ?? a.dispatchedTarget,
          frameId = local?.id ?? destination?.frameId;
        if (
          info.targetId === p.targetId &&
          frameId &&
          destination.loaderId &&
          destination.url === info.url &&
          ['http:', 'https:'].includes(URL.parse(info.url)?.protocol) &&
          !options.sealedChildren?.has(info.targetId) &&
          !options.originReads?.isUnplaced?.(info.targetId)
        ) {
          let f = local;
          const seen = new Set();
          while (f) {
            const c = e.frameClass(f);
            if (
              seen.has(f.id) ||
              !f.loaderId ||
              c.protected ||
              c.sealed ||
              f.originRead === 'failed'
            )
              throw Error(e.refusal('surface.protected'));
            seen.add(f.id);
            if (f === root) break;
            f = required(before.page.frames.find((parent) => parent.id === f.parentId));
          }
          const generation = (intent.parentEpoch ?? 0) + 1;
          Object.assign(a, { connectionId, generation });
          a.attachTarget = {
            connectionId,
            generation,
            revision: a.revision,
            sessionId: session,
            targetId: info.targetId,
            type: info.type,
            ordinary: true,
            frameId,
            loaderId: destination.loaderId,
          };
        }
        if (
          !identity() ||
          before.epoch !== (epochs.get(session) ?? 0) ||
          before.startGeneration !== generation(session)
        )
          throw Error(e.refusal('session.changed'));
      }
      if (
        before.failedChild &&
        ['Page.getResourceContent', 'Page.searchInResource'].includes(method)
      )
        before.addressed.resource = resourceOwner(browser.client.events, session, p, before);
      if (
        filePair &&
        (before.changedDuringMeasurement ||
          before.epoch !== (epochs.get(session) ?? 0) ||
          before.startGeneration !== generation(session) ||
          sessions.get(session) !== before.targetId)
      )
        throw Error(e.refusal('session.changed'));
      const slot = filePair && before.inputCurrent;
      const realmLive = realmFence(
        browser.client,
        session,
        before.page.frames[0],
        before.addressed.realm,
        cursor
      );
      if (
        (filePair && (!identity() || !slot?.() || !realmLive())) ||
        (exactDocument && (!exactDocument() || !realmLive()))
      )
        throw Error(e.refusal('session.changed'));
      const admission = e.command({ method, params: p, ...before });
      auditDecision(options.failedChildAudit, 'dispatch', method, p, before, admission);
      if (admission.action === 'refuse')
        options.stockRouteAudit?.(method, session, 'admission-refused');
      reject(admission);
      const provisional = objectProducer(method);
      if (
        provisional &&
        (!identity() ||
          before.epoch !== (epochs.get(session) ?? 0) ||
          before.startGeneration !== generation(session) ||
          (exactDocument && (!exactDocument() || !realmLive())))
      )
        throw Error(e.refusal('session.changed'));
      const producer = provisional ? handles.producer(session, before.placementKey) : undefined;
      if (filePair) p = structuredClone(p);
      const result = await forward(p);
      const object = method === 'DOM.resolveNode' ? result?.object : result?.result;
      const after = await observe(
        session,
        measure,
        needNodes,
        undefined,
        filePair,
        false,
        describeHandle || (provisional && object?.subtype === 'node')
      );
      await handles.bind(after, method, p, session);
      if (
        exactDocument &&
        (!exactDocument() ||
          !realmLive() ||
          !identity() ||
          before.page.revision !== after.page.revision)
      )
        throw Error(e.refusal('reply.unprojectable'));
      if (filePair)
        after.addressed.dispatchedFileInputReceiver = before.addressed.fileInputReceiver;
      const deadline = intent?.deadline ?? performance.now() + 1500;
      if (
        intent?.lineage &&
        JSON.stringify(intent.lineage) !== JSON.stringify(await foreignLineage(after))
      )
        throw Error(e.refusal('surface.protected'));

      if (after.failedChild && ['Target.getTargetInfo', 'Target.getTargets'].includes(method)) {
        after.addressed.foreignPlacements = {};
        for (const info of result.targetInfos ?? [result.targetInfo]) {
          if (
            info?.type !== 'iframe' ||
            after.page.frames.some((f) => (f.targetId ?? f.id) === info.targetId)
          )
            continue;
          const placed = await foreignPlacement(
            send,
            info,
            after.listed,
            deadline,
            options.originReads
          ).catch(() => null);
          if (placed)
            after.addressed.foreignPlacements[info.targetId] = {
              targetId: info.targetId,
              revision: after.page.revision,
              sessionId: session,
              top: placed.top,
              page: { frames: placed.frames, revision: after.page.revision },
            };
        }
      }
      if (
        after.failedChild &&
        ['Page.getResourceContent', 'Page.searchInResource'].includes(method)
      ) {
        const owner = resourceOwner(browser.client.events, session, p, after);
        if (owner && owner.requestId === before.addressed.resource?.requestId) {
          const body = await bounded(deadline, () =>
            browser.client.send('Network.getResponseBody', { requestId: owner.requestId }, session)
          );
          after.addressed.dispatchedResource = before.addressed.resource;
          after.addressed.resource = {
            ...owner,
            verifiedResult: verifiedResource(method, p, body),
          };
        }
      }
      const publish = provisional
        ? await handles.save(after, method, p, result, session, before, producer, documentRequest)
        : undefined;
      if (
        after.failedChild &&
        (after.epoch !== (epochs.get(session) ?? 0) ||
          after.startGeneration !== generation(session) ||
          sessions.get(session) !== after.targetId)
      ) {
        options.stockRouteAudit?.(method, session, 'state-changed');
        throw Error(e.refusal('reply.unprojectable'));
      }
      const observed = interval(before, after, session);
      if (
        (intent || (observed.failedChild && attribution)) &&
        before.page.revision !== after.page.revision
      ) {
        options.stockRouteAudit?.(
          method,
          session,
          before.startGeneration === after.startGeneration &&
            JSON.stringify(before.page.frames) === JSON.stringify(after.page.frames)
            ? 'revision-only'
            : 'composition-changed'
        );
        throw Error(e.refusal('reply.unprojectable'));
      }
      const project = () => e.reply({ method, params: p, result, ...after, observed });
      if (intent)
        return recordRoute(
          browser.client,
          sessions,
          p.targetId,
          session,
          before.targetId,
          result,
          deadline,
          (c) => {
            if (
              after.epoch !== (epochs.get(session) ?? 0) ||
              generation(session) !== after.startGeneration
            )
              throw Error(e.refusal('reply.unprojectable'));
            const destination =
              before.page.frames.find((f) => f.targetId === p.targetId) ??
              before.addressed.dispatchedTarget;
            if (
              ['page', 'iframe'].includes(c.targetInfo.type) &&
              (!destination ||
                (destination.frameId ?? destination.id) !== c.frameId ||
                destination.loaderId !== c.loaderId)
            )
              throw Error(e.refusal('surface.protected'));
            after.addressed.dispatchedTarget = before.addressed.dispatchedTarget;
            after.addressed.child = { ...c, revision: after.page.revision };
            const out = project();
            reject(out);
            if (out.result.sessionId !== c.sessionId) throw Error(e.refusal('reply.unprojectable'));
            return { sessionId: c.sessionId };
          },
          before.addressed.targetInfo,
          intent
        );
      const filtered = project();
      auditDecision(options.failedChildAudit, 'release', method, p, after, filtered);
      if (filtered.action === 'refuse')
        options.stockRouteAudit?.(method, session, 'release-refused');
      reject(filtered);
      const remote = (v) => (method === 'DOM.resolveNode' ? v.object : v.result);
      if (
        filePair ||
        exactDocument ||
        publish ||
        (provisional && after.failedChild && remote(filtered.result)?.objectId)
      ) {
        const params = structuredClone(p),
          dispatched = before.addressed.fileInputReceiver && {
            ...before.addressed.fileInputReceiver,
          },
          realm = before.addressed.realm;
        const live = () =>
          identity() &&
          (!exactDocument || exactDocument()) &&
          realmLive() &&
          before.epoch === (epochs.get(session) ?? 0) &&
          before.startGeneration === generation(session) &&
          (!slot || slot()) &&
          (!publish || publish.current());
        publication.stage(method, session, async (final) => {
          const exposed = provisional && remote(final)?.objectId;
          if (provisional && !exposed && !exactDocument) return;
          const refuse = () => {
            throw Error(e.refusal('reply.unprojectable'));
          };
          if (
            !live() ||
            (exposed && !publish?.matches(final)) ||
            (exactDocument && remote(final)?.objectId !== remote(filtered.result)?.objectId)
          )
            refuse();
          const deadline = performance.now() + 1500,
            changes = browser.client.events?.length ?? 0;
          const end = await bounded(deadline, () =>
            observe(
              session,
              measure,
              needNodes,
              undefined,
              filePair ? params : undefined,
              true,
              publish?.stored.subtype === 'node'
            )
          );
          await bounded(deadline, () => handles.bind(end, method, params, session));
          if (slot) end.addressed.dispatchedFileInputReceiver = dispatched;
          if (publish) {
            const h = publish.stored;
            if (
              h.uniqueId !== realm?.uniqueId ||
              h.frameId !== realm?.frameId ||
              h.loaderId !== realm?.loaderId
            )
              refuse();
            if (h.subtype === 'node') {
              const n = end.addressed.backendNodes?.[h.backendNodeId];
              const owner = await bounded(deadline, () =>
                browser.client.send('DOM.describeNode', { objectId: h.objectId, depth: 0 }, session)
              );
              if (
                !n ||
                n.frameId !== h.frameId ||
                n.loaderId !== h.loaderId ||
                owner.node?.backendNodeId !== h.backendNodeId
              )
                refuse();
            }
            end.addressed.objects[h.objectId] = h;
          }
          if (
            end.page.revision !== before.page.revision ||
            end.changedDuringMeasurement ||
            (filePair &&
              (!end.inputCurrent?.() ||
                end.addressed.fileInputReceiver?.uniqueId !== dispatched?.uniqueId)) ||
            end.addressed.realm?.id !== realm?.id ||
            end.addressed.realm?.uniqueId !== realm?.uniqueId ||
            !live()
          )
            refuse();
          reject(
            e.reply({
              method,
              params,
              result: final,
              ...end,
              observed: interval(before, end, session),
            })
          );
          return () => {
            if (
              !live() ||
              ((filePair || publish?.stored.subtype === 'node') &&
                (browser.client.events ?? [])
                  .slice(changes)
                  .some(
                    (ev) =>
                      ev.sessionId === session &&
                      [
                        'DOM.documentUpdated',
                        'DOM.childNodeRemoved',
                        'DOM.childNodeInserted',
                        'DOM.setChildNodes',
                        'DOM.shadowRootPopped',
                        'DOM.shadowRootPushed',
                      ].includes(ev.method)
                  ))
            )
              refuse();
            publish?.publish(final);
          };
        });
      } else if (!provisional)
        await handles.save(after, method, p, filtered.result, session, before);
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
      if (
        method === headless &&
        result.screenshotData &&
        (observed.failedChild || observed.mixed)
      ) {
        try {
          const { width, height } = PNG.sync.read(Buffer.from(result.screenshotData, 'base64'));
          after.addressed.raster = { width, height };
        } catch {
          throw Error(e.refusal('reply.unprojectable'));
        }
      }
      const masked = e.reply({
        method,
        params: p,
        result,
        page: after.page,
        addressed: after.addressed,
        observed,
      });
      reject(masked);
      if (method === headless && masked.result.rects) {
        const data = await redactor(result.screenshotData, masked.result.rects);
        const release = await observe(session, 'capture');
        if (
          release.page.revision !== after.page.revision ||
          release.changedDuringMeasurement ||
          generation(session) !== after.startGeneration
        )
          throw Error(e.refusal('reply.unprojectable'));
        return { hasDamage: result.hasDamage, screenshotData: data };
      }
      if (method === headless && !p.screenshot) {
        if (result.screenshotData !== undefined) throw Error(e.refusal('reply.unprojectable'));
        return { hasDamage: masked.result.hasDamage };
      }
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
    const stampAtArrival = routeAtArrival.get(ev);
    const routed = ({ addressed }) => ({
      ...addressed,
      eventRoutes: true,
      eventArrival: stampAtArrival && {
        ...stampAtArrival.route,
        sessionId: stampAtArrival.sessionId,
      },
      eventRoute: {
        ...options.eventRoutes.live.get(addressed.sessionId),
        kind: s ? 'attached' : 'pageRoot',
        revision: addressed.revision,
        frameId: addressed.frame.frameId,
      },
    });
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
        context: { ...routed(after), observed, screencastParams: cast.params },
      });
      if (decision.action === 'pass') return ev;
      if (decision.action === 'rewrite') {
        const data = await redactor(p.data, decision.params.rects);
        const final = await observe(s, 'capture');
        if (
          routeAtArrival.get(ev)?.route === options.eventRoutes.live.get(s) &&
          final.page.revision === after.page.revision &&
          generation(s) === after.startGeneration &&
          final.epoch === (epochs.get(s) ?? 0)
        )
          return { ...ev, params: { ...p, data } };
      }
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
      const session = s ?? noticeOwner(p);
      const a = views.get(session);
      if (a && generation(session) !== a.startGeneration) return null;
      if (a?.failedChild) {
        const current = () =>
          stampAtArrival?.route === options.eventRoutes.live.get(session) &&
          !!stampAtArrival &&
          stampAtArrival.generation === generation(session) &&
          stampAtArrival.epoch === (epochs.get(session) ?? 0) &&
          a.epoch === stampAtArrival.epoch;
        if (!current()) return null;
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
        const owner = downloadOwners.get(p.guid);
        if (
          ev.method.endsWith('.downloadProgress') &&
          (!owner || owner.route !== stampAtArrival.route || owner.revision !== a.page.revision)
        )
          return null;
        if (!current()) return null;
        const f = a.page.frames.find((frame) => frame.id === (fid ?? owner?.frame));
        const context = {
          ...routed(a),
          frame: f ? a.receipt(f) : {},
          observed: { ...a.addressed.frame, mixed: a.mixed, failedChild: true },
        };
        const out = e.event({ method: ev.method, params: p, page: a.page, context });
        if (out.action === 'pass' && ev.method.endsWith('.downloadWillBegin') && f && p.guid)
          downloadOwners.set(p.guid, {
            frame: f.id,
            revision: a.page.revision,
            route: stampAtArrival.route,
          });
        if (out.action === 'rewrite') return { ...ev, params: out.params };
        return out.action === 'pass' ? ev : null;
      }
    }
    if (
      (options.originReadFault || options.sealedChildren?.size) &&
      ev.method.startsWith('DOM.') &&
      sessions.has(s)
    ) {
      const start = generation(s),
        a = await observe(s, undefined, true);
      if (
        start !== generation(s) ||
        (a.failedChild &&
          (!stampAtArrival ||
            stampAtArrival.route !== options.eventRoutes.live.get(s) ||
            stampAtArrival.generation !== start))
      )
        return null;
      if (!a.failedChild) return ev;
      await handles.bind(a, ev.method, p, s);
      for (const node of [p.node, ...(Array.isArray(p.nodes) ? p.nodes : [])]) {
        const place = a.addressed.backendNodes?.[node?.backendNodeId];
        if (place && node.nodeId > 0)
          a.addressed.nodes[node.nodeId] = { ...place, nodeId: node.nodeId };
      }
      const out = e.event({
        method: ev.method,
        params: p,
        page: a.page,
        context: {
          ...routed(a),
          observed: { ...a.addressed.frame, mixed: a.mixed, failedChild: true },
        },
      });
      return out.action === 'pass' ? ev : null;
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
    const after = await observe(
      s,
      undefined,
      false,
      undefined,
      undefined,
      false,
      false,
      http || payload
    );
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
      if (
        unmeasuredChild(before) ||
        unmeasuredChild(after) ||
        interval(before, after, s).failedChild
      )
        return null;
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
    const requestGeneration =
      hop?.generation ?? JSON.stringify([s, p.requestId, ev.method, before.page.revision]);
    const owner = before.receipt(f);
    const observed = {
      ...owner,
      generation: requestGeneration,
      ...interval(before, after, s),
      revision: arrival.epoch === (epochs.get(s) ?? 0) ? owner.revision : 'changed-before-delivery',
    };
    const request = {
      ...owner,
      generation: requestGeneration,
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
      context: { ...routed(after), observed, requestGeneration, request },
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
  return {
    command: options.publicReplies
      ? command
      : (m, p, s, forward) => publication.run(m, p, s, () => command(m, p, s, forward)),
    privatePauses,
    event: (ev) => event(ev).catch((error) => failed(ev, error)),
  };
}
