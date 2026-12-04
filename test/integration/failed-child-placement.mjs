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

const routed = new WeakMap();
export function retireRoute(sessions, id) {
  routed.get(sessions)?.delete(id);
  sessions.delete(id);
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
  expectedTarget
) {
  const sid = result.sessionId;
  if (!routed.has(sessions)) routed.set(sessions, new Map());
  const routes = routed.get(sessions),
    matches = () => {
      const r = routes.get(sid);
      return (
        !r || (r.parent === parent && r.parentTarget === parentTarget && r.targetId === targetId)
      );
    };
  if (
    !sid ||
    sid === parent ||
    (parent && !sessions.has(parent)) ||
    (sessions.has(sid) && sessions.get(sid) !== targetId)
  )
    throw refused();
  const current = () =>
    matches() &&
    sessions.get(parent) === parentTarget &&
    (!sessions.has(sid) || sessions.get(sid) === targetId);
  if (!current()) throw refused();
  const info = (await bounded(deadline, () => client.send('Target.getTargetInfo', {}, sid)))
    .targetInfo;
  if (info?.targetId !== targetId || !current()) throw refused();
  const document = ['page', 'iframe'].includes(info.type);
  if (
    !document &&
    (!expectedTarget ||
      expectedTarget.targetId !== targetId ||
      expectedTarget.type !== info.type ||
      expectedTarget.url !== info.url)
  )
    throw refused();
  const f = document
    ? (await bounded(deadline, () => client.send('Page.getFrameTree', {}, sid))).frameTree?.frame
    : null;
  if ((document && (!f?.id || !f.loaderId)) || !current()) throw refused();
  const again = (await bounded(deadline, () => client.send('Target.getTargetInfo', {}, sid)))
    .targetInfo;
  if (
    !current() ||
    again?.targetId !== targetId ||
    again.type !== info.type ||
    again.parentId !== info.parentId ||
    again.parentFrameId !== info.parentFrameId ||
    again.browserContextId !== info.browserContextId ||
    again.url !== info.url
  )
    throw refused();
  const last = document
    ? (await bounded(deadline, () => client.send('Page.getFrameTree', {}, sid))).frameTree?.frame
    : null;
  if (!current() || last?.id !== f?.id || last?.loaderId !== f?.loaderId || last?.url !== f?.url)
    throw refused();
  const previous = routes.get(sid),
    already = !!previous;
  if (
    previous &&
    (previous.frameId !== f?.id ||
      previous.loaderId !== f?.loaderId ||
      previous.info.url !== again.url ||
      previous.info.type !== again.type)
  )
    throw refused();
  routes.set(sid, {
    parent,
    parentTarget,
    targetId,
    frameId: f?.id,
    loaderId: f?.loaderId,
    info: again,
  });
  sessions.set(sid, targetId);
  try {
    return publish(
      {
        sessionId: sid,
        targetId,
        parentSessionId: parent,
        state: 'attached',
        visibility: 'public',
        targetInfo: again,
        frameId: f?.id,
        loaderId: f?.loaderId,
      },
      f
    );
  } catch (error) {
    if (!already && sessions.get(sid) === targetId) {
      retireRoute(sessions, sid);
      void detach((...args) => client.send(...args), sid);
    }
    throw error;
  }
}

export async function releaseRoute(client, sessions, targetId, parent, result) {
  const sid = result.sessionId;
  if (!sid || sessions.get(sid) !== targetId) throw refused();
  const route = routed.get(sessions)?.get(sid),
    deadline = performance.now() + 1500;
  if (!route || route.targetId !== targetId || route.parent !== parent) throw refused();
  return recordRoute(
    client,
    sessions,
    targetId,
    parent,
    route.parentTarget,
    result,
    deadline,
    () => ({ sessionId: sid }),
    route.info
  );
}

export async function foreignPlacement(send, info, listed, deadline, originReads) {
  if (info?.type !== 'iframe') throw refused();
  const path = [],
    seen = new Set(),
    byId = new Map(listed.map((t) => [t.targetId, t]));
  let cursor = info;
  while (cursor?.type === 'iframe') {
    if (
      !cursor.targetId ||
      seen.has(cursor.targetId) ||
      seen.size >= 32 ||
      originReads?.isUnplaced?.(cursor.targetId)
    )
      throw refused();
    seen.add(cursor.targetId);
    path.unshift(cursor);
    cursor = byId.get(cursor.parentId) ?? byId.get(cursor.parentFrameId);
  }
  if (cursor?.type !== 'page' || seen.has(cursor.targetId)) throw refused();
  const top = cursor,
    frames = [];
  for (const t of [top, ...path]) {
    const tree = await measuredTree(send, t.targetId, deadline),
      f = tree.frame,
      previous = frames.at(-1);
    if (
      t.url !== f.url ||
      frames.some((p) => p.id === f.id) ||
      (previous &&
        ((t.parentFrameId && t.parentFrameId !== previous.id) ||
          (t.parentId && t.parentId !== previous.targetId) ||
          (f.parentId && f.parentId !== previous.id))) ||
      (!previous && f.parentId)
    )
      throw refused();
    frames.push({
      ...f,
      targetId: t.targetId,
      parentId: previous?.id,
      originRead: originReads?.read({ ...f, targetId: t.targetId }),
    });
  }
  for (const f of frames) {
    const t = (
      await bounded(deadline, () => send('Target.getTargetInfo', { targetId: f.targetId }))
    ).targetInfo;
    const listed = byId.get(f.targetId);
    if (
      !t ||
      t.targetId !== f.targetId ||
      t.url !== f.url ||
      t.type !== listed?.type ||
      t.browserContextId !== top.browserContextId ||
      t.browserContextId !== listed?.browserContextId ||
      t.parentId !== listed?.parentId ||
      t.parentFrameId !== listed?.parentFrameId
    )
      throw refused();
    const now = (await measuredTree(send, t.targetId, deadline)).frame;
    if (
      now.id !== f.id ||
      now.loaderId !== f.loaderId ||
      now.url !== f.url ||
      originReads?.isUnplaced?.(f.targetId)
    )
      throw refused();
  }
  return { top, frames };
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
