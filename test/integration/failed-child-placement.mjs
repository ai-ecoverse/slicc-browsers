const refused = () => Error('slicc: refused: current child placement unavailable');
const remaining = (deadline) => Math.max(0, deadline - performance.now());
export async function bounded(deadline, work, late) {
  const ms = remaining(deadline);
  if (!ms) throw refused();
  let timer,
    expired = false;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(work)
        .then((value) => {
          if (expired) late?.(value);
          return value;
        }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(refused());
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const detach = (send, s) => send('Target.detachFromTarget', { sessionId: s }).catch(() => {});
export async function measuredTree(send, targetId, deadline) {
  const { sessionId } = await bounded(
    deadline,
    () => send('Target.attachToTarget', { targetId, flatten: true }),
    (r) => void detach(send, r.sessionId)
  );
  try {
    const { frameTree } = await bounded(deadline, () => send('Page.getFrameTree', {}, sessionId));
    if (!frameTree?.frame?.id || !frameTree.frame.loaderId) throw refused();
    return frameTree;
  } finally {
    void detach(send, sessionId);
  }
}

const books = new WeakMap(),
  replyPins = new WeakMap(),
  noticePins = new WeakMap();
function book(sessions) {
  if (!books.has(sessions))
    books.set(sessions, {
      routes: new Map(),
      intents: new Set(),
      held: new Map(),
      ready: [],
      serial: 0,
      retired: new Map(),
    });
  return books.get(sessions);
}
export function retireRoute(sessions, id) {
  const b = book(sessions);
  b.retired.set(id, ++b.serial);
  b.routes.delete(id);
  b.held.delete(id);
  sessions.delete(id);
}
export const guardedRoutes = (o) =>
  Boolean(o.originReadFault || o.sealedChildren?.size || o.originReads?.unresolved);
export const recordedReply = (r) => replyPins.has(r);
export const tabStartup = (tabs, s, m) =>
  tabs.has(s) && (m === 'Target.setAutoAttach' || m === 'Runtime.runIfWaitingForDebugger');
export function publishedTab(tabs, sessions, client, raw, event) {
  const sid = event.params?.sessionId,
    info = event.params?.targetInfo;
  if (
    event.method !== 'Target.attachedToTarget' ||
    info?.type !== 'tab' ||
    !sid ||
    event.sessionId ||
    !sameInfo(info, raw.params?.targetInfo) ||
    raw.params.sessionId !== sid ||
    raw.sessionId
  )
    return;
  const cursor = client.events.lastIndexOf(raw);
  if (
    cursor < 0 ||
    (sessions.has(sid) && sessions.get(sid) !== info.targetId) ||
    !noteSession(sessions, event)
  )
    return;
  tabs.set(sid, { info: { ...info }, cursor: cursor + 1 });
}
export async function checkedTabStartup(tabs, sessions, browser, catalog, sid, m, p, forward) {
  const r = tabs.get(sid);
  if (!r || !tabStartup(tabs, sid, m) || !p || typeof p !== 'object' || Array.isArray(p))
    throw refused();
  const keys = (x, k) => Object.keys(x).every((key) => k.includes(key));
  if (
    m === 'Runtime.runIfWaitingForDebugger'
      ? !keys(p, [])
      : !(
          keys(p, ['autoAttach', 'flatten', 'waitForDebuggerOnStart', 'filter']) &&
          p.flatten === true &&
          p.autoAttach === true &&
          p.waitForDebuggerOnStart === true &&
          (p.filter === undefined ||
            (Array.isArray(p.filter) &&
              p.filter.length <= 32 &&
              p.filter.every(
                (x) =>
                  x &&
                  typeof x === 'object' &&
                  !Array.isArray(x) &&
                  keys(x, ['type', 'exclude']) &&
                  (x.type === undefined || typeof x.type === 'string') &&
                  (x.exclude === undefined || typeof x.exclude === 'boolean')
              )))
        )
  )
    throw refused();
  const url = URL.parse(r.info.url);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !catalog ||
    catalog.url(r.info.url)
  )
    throw refused();
  const target = r.info.targetId,
    deadline = performance.now() + 1500,
    fence = detachFence(browser.client, r.cursor, sid, undefined);
  let cursor = r.cursor,
    stable = true;
  const current = () => {
    const evs = browser.client.events;
    while (stable && cursor < evs.length) {
      const ev = evs[cursor++],
        p = ev.params;
      if (
        (ev.method === 'Target.attachedToTarget' && p.sessionId === sid) ||
        (ev.method === 'Target.targetDestroyed' && p.targetId === target) ||
        (ev.method === 'Target.targetInfoChanged' &&
          p.targetInfo?.targetId === target &&
          !sameInfo(r.info, p.targetInfo))
      )
        stable = false;
    }
    return stable && tabs.get(sid) === r && sessions.get(sid) === target && fence();
  };
  const confirm = async () => {
    if (!current()) throw refused();
    const { targetInfo } = await bounded(deadline, () =>
      browser.unguarded.send('Target.getTargetInfo', { targetId: target })
    );
    if (!current() || !sameInfo(r.info, targetInfo)) throw refused();
  };
  await confirm();
  const result = await bounded(deadline, forward);
  await confirm();
  if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length)
    throw refused();
  return {};
}
export function bindReply(sessions, options, targetId, result) {
  const sid = result.sessionId;
  if (!recordedReply(result) && !guardedRoutes(options)) {
    sessions.set(sid, targetId);
    return;
  }
  const route = books.get(sessions)?.routes.get(sid);
  if (
    !route ||
    replyPins.get(result) !== route ||
    sessions.get(sid) !== targetId ||
    route.targetId !== targetId
  )
    throw refused();
}
export function firstAttachNotice(sessions, event) {
  const route = books.get(sessions)?.routes.get(event.params.sessionId);
  if (!route || route.noticed || (route.intent?.eligible && !route.intent.eligible())) return false;
  route.noticed = true;
  noticePins.set(event, route);
  return true;
}
export function noteSession(sessions, event) {
  const sid = event.params.sessionId,
    id = event.params.targetInfo.targetId,
    b = books.get(sessions),
    r = noticePins.get(event);
  if (r)
    return (
      b?.routes.get(sid) === r &&
      sessions.get(sid) === id &&
      (!r.intent?.eligible || r.intent.eligible())
    );
  if (b?.retired.has(sid) && !b.routes.has(sid)) return false;
  sessions.set(sid, id);
  return true;
}
export function preserveReply(r, next) {
  if (recordedReply(r)) replyPins.set(next, replyPins.get(r));
  return next;
}
export function beginAttach(sessions, parent, targetId, client) {
  const b = book(sessions);
  const intent = {
    parent,
    parentTarget: sessions.get(parent),
    parentRoute: b.routes.get(parent),
    parentEpoch: b.retired.get(parent),
    targetId,
    serial: b.serial,
    cursor: client?.events?.length,
    deadline: performance.now() + 1500,
  };
  b.intents.add(intent);
  return intent;
}
export async function discardLateReply(client, sessions, intent, result) {
  const sid = result?.sessionId,
    owns = () =>
      sid && sid !== intent.parent && !sessions.has(sid) && !book(sessions).routes.has(sid);
  if (!owns()) return;
  const info = await bounded(performance.now() + 1500, () =>
    client.send('Target.getTargetInfo', {}, sid)
  ).catch(() => null);
  if (owns() && info?.targetInfo?.targetId === intent.targetId) {
    retireRoute(sessions, sid);
    await detach((m, p) => client.send(m, p, intent.parent), sid);
  }
}
export function endAttach(sessions, intent) {
  const b = book(sessions);
  b.intents.delete(intent);
  for (const [sid, h] of b.held) {
    h.intents.delete(intent);
    if (!h.intents.size && !b.routes.get(sid)?.awaitingRelease) {
      b.held.delete(sid);
      if (!b.routes.has(sid)) b.retired.set(sid, ++b.serial);
    }
  }
}
export function deferAttachNotice(sessions, event) {
  const b = books.get(sessions),
    sid = event.params?.sessionId;
  if (!b) return false;
  if (event.method === 'Target.detachedFromTarget') {
    if (sid) retireRoute(sessions, sid);
    return false;
  }
  if (event.method !== 'Target.attachedToTarget' || !sid) return false;
  const intents = new Set(
    [...b.intents].filter(
      (t) =>
        t.parent === event.sessionId &&
        t.targetId === event.params.targetInfo?.targetId &&
        t.serial >= (b.retired.get(sid) ?? 0)
    )
  );
  if ((!b.routes.has(sid) && intents.size) || b.routes.get(sid)?.awaitingRelease) {
    const h = b.held.get(sid);
    if (!h) b.held.set(sid, { event, intents });
    else if (
      h.event.sessionId !== event.sessionId ||
      !sameInfo(h.event.params.targetInfo, event.params.targetInfo)
    )
      h.conflict = true;
    return true;
  }
  return !b.routes.has(sid) && b.retired.has(sid);
}
export function readyAttachNotices(sessions) {
  const b = books.get(sessions);
  if (!b) return [];
  return b.ready
    .splice(0)
    .filter((h) => b.routes.get(h.event.params.sessionId) === h.route)
    .map((h) => h.event);
}
function sameInfo(a, b) {
  return (
    a &&
    b &&
    [
      'targetId',
      'type',
      'url',
      'parentId',
      'parentFrameId',
      'browserContextId',
      'openerId',
      'openerFrameId',
      'subtype',
    ].every((k) => a[k] === b[k])
  );
}
async function readRoute(client, sid, targetId, deadline, current, expected) {
  const get = async (method) => {
    if (!current()) throw refused();
    const out = await bounded(deadline, () => client.send(method, {}, sid));
    if (!current()) throw refused();
    return out;
  };
  const info = (await get('Target.getTargetInfo')).targetInfo;
  if (info?.targetId !== targetId || (expected && !sameInfo(expected, info))) throw refused();
  const document = ['page', 'iframe'].includes(info.type);
  if (!document && !expected) throw refused();
  const frame = document ? (await get('Page.getFrameTree')).frameTree?.frame : null;
  if (document && (!frame?.id || !frame.loaderId)) throw refused();
  if (!sameInfo(info, (await get('Target.getTargetInfo')).targetInfo)) throw refused();
  const last = document ? (await get('Page.getFrameTree')).frameTree?.frame : null;
  if (
    ['id', 'loaderId', 'url', 'parentId', 'unreachableUrl', 'securityOrigin'].some(
      (k) => last?.[k] !== frame?.[k]
    )
  )
    throw refused();
  return { info: { ...info }, frame: last };
}
export function attachmentFence(client, sessions, sid) {
  const owner = sessions.get(sid),
    ledger = books.get(sessions),
    route = ledger?.routes.get(sid),
    retired = ledger?.retired.get(sid),
    parent = route?.parent;
  const wire = detachFence(client, client.events?.length, sid, parent);
  return () => {
    const b = books.get(sessions);
    return (
      !!owner &&
      sessions.get(sid) === owner &&
      b?.routes.get(sid) === route &&
      b?.retired.get(sid) === retired &&
      wire() &&
      (!route ||
        currentParent(
          sessions,
          b,
          parent,
          route.parentTarget,
          route.parentRoute,
          route.parentEpoch
        ))
    );
  };
}
function matchesRoute(route, measured) {
  return (
    sameInfo(route.info, measured.info) &&
    route.frameId === measured.frame?.id &&
    route.loaderId === measured.frame?.loaderId
  );
}
function currentParent(sessions, b, parent, parentTarget, parentRoute, parentEpoch) {
  return (
    (!parent || sessions.has(parent)) &&
    sessions.get(parent) === parentTarget &&
    b.routes.get(parent) === parentRoute &&
    b.retired.get(parent) === parentEpoch
  );
}
export async function recordRoute(
  client,
  sessions,
  targetId,
  parent,
  parentTarget,
  result,
  deadline,
  publish,
  expected,
  intent
) {
  const sid = result.sessionId,
    b = book(sessions),
    previous = b.routes.get(sid),
    serial = intent?.serial ?? b.serial,
    parentRoute = intent ? intent.parentRoute : b.routes.get(parent),
    parentEpoch = intent ? intent.parentEpoch : b.retired.get(parent);
  if (
    !sid ||
    sid === parent ||
    (intent &&
      (!b.intents.has(intent) ||
        intent.targetId !== targetId ||
        intent.parent !== parent ||
        intent.parentTarget !== parentTarget))
  )
    throw refused();
  const proof = intent ?? previous?.intent;
  const currentEvidence = detachFence(client, proof?.cursor ?? previous?.cursor, sid, parent);
  const current = () =>
    currentEvidence() &&
    (!proof?.eligible || proof.eligible()) &&
    currentParent(sessions, b, parent, parentTarget, parentRoute, parentEpoch) &&
    (!intent || (b.intents.has(intent) && performance.now() < intent.deadline)) &&
    (b.retired.get(sid) ?? 0) <= serial &&
    (!previous || b.routes.get(sid) === previous) &&
    (!sessions.has(sid) || sessions.get(sid) === targetId);
  const m = await readRoute(client, sid, targetId, deadline, current, expected);
  const prior = b.routes.get(sid),
    notice = b.held.get(sid);
  if (
    notice &&
    (notice.conflict ||
      notice.event.sessionId !== parent ||
      !sameInfo(notice.event.params.targetInfo, m.info))
  )
    throw refused();
  if (
    !current() ||
    (proof?.acceptFrame && !proof.acceptFrame(m.frame)) ||
    (prior &&
      ((intent && prior.intent !== intent) ||
        prior.parent !== parent ||
        prior.parentTarget !== parentTarget ||
        prior.targetId !== targetId ||
        !matchesRoute(prior, m)))
  )
    throw refused();
  const route = prior ?? {
    intent,
    parent,
    parentRoute,
    parentEpoch,
    parentTarget,
    targetId,
    info: m.info,
    cursor: client.events?.length,
    frameId: m.frame?.id,
    loaderId: m.frame?.loaderId,
    awaitingRelease: !!intent?.acceptFrame,
  };
  if (!prior) {
    b.routes.set(sid, route);
    sessions.set(sid, targetId);
  }
  try {
    const out = publish(
      {
        sessionId: sid,
        targetId,
        parentSessionId: parent,
        state: 'attached',
        visibility: 'public',
        targetInfo: m.info,
        frameId: route.frameId,
        loaderId: route.loaderId,
      },
      m.frame
    );
    if (intent) {
      replyPins.set(out, route);
      const h = b.held.get(sid);
      if (!route.awaitingRelease && h?.intents.has(intent)) {
        b.held.delete(sid);
        b.ready.push({ event: h.event, route });
      }
    }
    return out;
  } catch (error) {
    if (!prior && b.routes.get(sid) === route) {
      retireRoute(sessions, sid);
      void detach((...args) => client.send(...args), sid);
    }
    throw error;
  }
}
function detachFence(client, start, sid, parent) {
  let cursor = start ?? client.events?.length ?? 0,
    valid = true;
  return () => {
    const evs = client.events ?? [];
    while (valid && cursor < evs.length) {
      const e = evs[cursor++];
      if (
        e.method === 'Target.detachedFromTarget' &&
        (e.params.sessionId === sid || (parent && e.params.sessionId === parent))
      )
        valid = false;
    }
    return valid;
  };
}
export async function releaseRoute(
  client,
  sessions,
  targetId,
  parent,
  result,
  requirePin = false,
  publication
) {
  const sid = result.sessionId,
    b = books.get(sessions),
    route = b?.routes.get(sid);
  if (
    !route ||
    route.targetId !== targetId ||
    route.parent !== parent ||
    ((requirePin || replyPins.has(result)) && replyPins.get(result) !== route)
  )
    throw refused();
  const currentEvidence = detachFence(client, route.cursor, sid, parent);
  const current = () =>
    currentEvidence() &&
    (!route.intent?.eligible || route.intent.eligible()) &&
    b.routes.get(sid) === route &&
    sessions.get(sid) === targetId &&
    currentParent(sessions, b, parent, route.parentTarget, route.parentRoute, route.parentEpoch);
  const discard = () => {
    if (route.awaitingRelease && b.routes.get(sid) === route) {
      retireRoute(sessions, sid);
      void detach((...args) => client.send(...args), sid);
    }
  };
  try {
    const measure = () =>
      readRoute(client, sid, targetId, performance.now() + 1500, current, route.info);
    const verify = (m) => {
      const h = b.held.get(sid);
      if (
        !current() ||
        !matchesRoute(route, m) ||
        (route.intent?.acceptFrame && !route.intent.acceptFrame(m.frame)) ||
        (route.awaitingRelease &&
          h &&
          (h.conflict ||
            h.event.sessionId !== parent ||
            !sameInfo(h.event.params.targetInfo, m.info)))
      )
        throw refused();
    };
    const measured = await measure();
    verify(measured);
    const out = { sessionId: sid };
    if (!route.awaitingRelease) return out;
    const finish = (m, delivered) => {
      try {
        verify(m);
        if (delivered?.sessionId !== sid || Object.keys(delivered).length !== 1) throw refused();
        const h = b.held.get(sid);
        route.awaitingRelease = false;
        route.intent?.acquired?.(route);
        if (h) {
          b.held.delete(sid);
          b.ready.push({ event: h.event, route });
        }
      } catch (error) {
        discard();
        throw error;
      }
    };
    if (publication) {
      publication.stage('Target.attachToTarget', parent, async () => {
        try {
          const last = await measure();
          return (delivered) => finish(last, delivered);
        } catch (error) {
          discard();
          throw error;
        }
      });
    } else finish(measured, out);
    return out;
  } catch (error) {
    discard();
    throw error;
  }
}

function indexFrames(tree) {
  const index = new Map(),
    queue = [[tree, null]];
  while (queue.length) {
    const [node, parent] = queue.pop(),
      f = node.frame;
    if (
      !f?.id ||
      index.has(f.id) ||
      index.size >= 256 ||
      (parent && f.parentId && f.parentId !== parent)
    )
      throw refused();
    index.set(f.id, { f, parent });
    for (const n of node.childFrames ?? []) queue.push([n, f.id]);
  }
  return index;
}
function bridge(index, t, child) {
  const local = index.get(child.id);
  if (local && (local.f.loaderId !== child.loaderId || local.f.url !== child.url)) throw refused();
  const parents = [t.parentFrameId, child.parentId, local?.parent].filter(Boolean);
  if (!parents.length || new Set(parents).size !== 1) throw refused();
  let n = index.get(parents[0]);
  if (!n) throw refused();
  const middle = [];
  while (n.parent) {
    middle.unshift(n.f);
    n = index.get(n.parent);
  }
  return { middle, parentId: parents[0] };
}
async function foreignTargetPath(send, info, listed, deadline, originReads) {
  const byId = new Map(listed.map((t) => [t.targetId, t])),
    path = [],
    seen = new Set();
  if (byId.size !== listed.length || !sameInfo(info, byId.get(info.targetId))) throw refused();
  let t = info;
  while (t?.type === 'iframe') {
    if (
      !t.targetId ||
      seen.has(t.targetId) ||
      seen.size >= 32 ||
      originReads?.isUnplaced?.(t.targetId)
    )
      throw refused();
    seen.add(t.targetId);
    path.unshift(t);
    if (t.parentId) {
      t = byId.get(t.parentId);
      continue;
    }
    if (!t.parentFrameId || listed.length > 256) throw refused();
    const candidates = [];
    for (const parent of listed) {
      if (seen.has(parent.targetId) || !['page', 'iframe'].includes(parent.type)) continue;
      const tree = await measuredTree(send, parent.targetId, deadline);
      if (indexFrames(tree).has(t.parentFrameId)) candidates.push(parent);
    }
    if (candidates.length !== 1) throw refused();
    t = candidates[0];
  }
  if (t?.type !== 'page' || seen.has(t.targetId)) throw refused();
  return [t, ...path];
}
async function readForeignFrames(send, path, listedTargets, deadline, originReads) {
  const frames = [],
    ids = new Set();
  let previous;
  const add = (f, parentId, targetId) => {
    if (
      !f.loaderId ||
      ids.has(f.id) ||
      frames.length >= 256 ||
      (targetId && originReads?.isUnplaced?.(targetId))
    )
      throw refused();
    ids.add(f.id);
    const measured = { ...f, parentId, targetId };
    measured.originRead = originReads?.read(measured);
    frames.push(measured);
  };
  for (const listed of path) {
    const t = (
      await bounded(deadline, () => send('Target.getTargetInfo', { targetId: listed.targetId }))
    ).targetInfo;
    if (!sameInfo(t, listed) || t.browserContextId !== path[0].browserContextId) throw refused();
    const tree = await measuredTree(send, t.targetId, deadline),
      f = tree.frame;
    if (t.url !== f.url) throw refused();
    if (previous) {
      if (t.parentId && t.parentId !== previous.targetId) throw refused();
      const link = bridge(previous.index, t, f);
      for (const n of link.middle) {
        const parent = previous.index.get(n.id).parent;
        if (originReads?.isUnplaced?.(n.id)) throw refused();
        for (const candidate of listedTargets) {
          if (candidate.type !== 'iframe' || candidate.targetId === t.targetId) continue;
          if (
            candidate.targetId === n.id ||
            (candidate.url === n.url &&
              (candidate.parentId === previous.targetId || candidate.parentFrameId === parent))
          ) {
            const own = await measuredTree(send, candidate.targetId, deadline);
            if (own.frame.id === n.id) throw refused();
          }
        }
        add(n, parent);
      }
      add(f, link.parentId, t.targetId);
    } else {
      if (f.parentId) throw refused();
      add(f, undefined, t.targetId);
    }
    previous = { targetId: t.targetId, index: indexFrames(tree) };
  }
  return frames;
}
export async function foreignPlacement(send, info, listed, deadline, originReads) {
  if (info?.type !== 'iframe') throw refused();
  const path = await foreignTargetPath(send, info, listed, deadline, originReads);
  const first = await readForeignFrames(send, path, listed, deadline, originReads),
    frames = await readForeignFrames(send, path, listed, deadline, originReads);
  const identity = (f) => [
    f.id,
    f.parentId,
    f.targetId,
    f.loaderId,
    f.url,
    f.securityOrigin,
    f.unreachableUrl,
    f.originRead,
  ];
  if (JSON.stringify(first.map(identity)) !== JSON.stringify(frames.map(identity))) throw refused();
  return { top: path[0], frames };
}

export function resourceOwner(events, session, p, state) {
  const frame = state.page.frames.find((f) => f.id === p.frameId);
  if (!frame?.loaderId) return;
  const done = new Set(),
    responses = new Map(),
    requests = new Map(),
    cached = new Set();
  for (const e of events ?? []) {
    if (e.sessionId !== session) continue;
    const v = e.params,
      id = v.requestId;
    if (e.method === 'Network.requestWillBeSent' || e.method === 'Network.loadingFailed') {
      done.delete(id);
      responses.delete(id);
      requests.delete(id);
      cached.delete(id);
      if (e.method === 'Network.requestWillBeSent') requests.set(id, v);
    }
    if (e.method === 'Network.requestServedFromCache') cached.add(id);
    if (e.method === 'Network.responseReceived') {
      done.delete(id);
      responses.set(id, v);
    }
    if (e.method === 'Network.loadingFinished') done.add(id);
  }
  const hits = [...responses].filter(
    ([id, v]) =>
      done.has(id) &&
      v.response?.url === p.url &&
      state.page.frames.some((f) => f.id === v.frameId && f.loaderId === v.loaderId)
  );
  if (hits.length !== 1) return;
  const [id, v] = hits[0],
    request = requests.get(id);
  if (
    !request ||
    cached.has(id) ||
    request.loaderId !== frame.loaderId ||
    request.frameId !== frame.id ||
    request.request?.url !== p.url ||
    v.response.status === 304 ||
    v.frameId !== frame.id ||
    v.loaderId !== frame.loaderId ||
    v.response.fromServiceWorker ||
    v.response.fromDiskCache ||
    v.response.fromPrefetchCache
  )
    return;
  return { ...state.receipt(frame), url: p.url, requestId: id, completed: true };
}
export function verifiedResource(method, p, response) {
  if (typeof response?.body !== 'string' || typeof response.base64Encoded !== 'boolean') return;
  if (method === 'Page.getResourceContent')
    return { content: response.body, base64Encoded: response.base64Encoded };
  if (
    p.isRegex ||
    response.base64Encoded ||
    typeof p.query !== 'string' ||
    !p.query ||
    response.body.length > 1048576
  )
    return;
  const norm = (s) => (p.caseSensitive ? s : s.toLowerCase()),
    q = norm(p.query);
  return {
    result: response.body
      .split(/\r?\n/)
      .flatMap((lineContent, lineNumber) =>
        norm(lineContent).includes(q) ? [{ lineNumber, lineContent }] : []
      ),
  };
}
