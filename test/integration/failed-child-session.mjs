import { bounded } from './failed-child-placement.mjs';

export function documentNodes(node, frames, receipt) {
  const nodes = {},
    backendNodes = {};
  const walk = (n, frame) => {
    if (!n || !frame) return;
    const owner = ['IFRAME', 'FRAME', 'FENCEDFRAME', 'PORTAL'].includes(n.nodeName)
      ? frames.find((f) => f.id === n.frameId && f.parentId === frame.id)
      : frame;
    if (owner) {
      if (n.nodeId > 0)
        nodes[n.nodeId] = Object.hasOwn(nodes, n.nodeId)
          ? null
          : { ...receipt(owner), nodeId: n.nodeId, backendNodeId: n.backendNodeId };
      if (n.backendNodeId > 0)
        backendNodes[n.backendNodeId] = Object.hasOwn(backendNodes, n.backendNodeId)
          ? null
          : { ...receipt(owner), backendNodeId: n.backendNodeId };
    }
    for (const child of [...(n.children ?? []), ...(n.shadowRoots ?? []), n.templateContent])
      walk(child, frame);
    if (n.contentDocument)
      walk(
        n.contentDocument,
        frames.find((f) => f.id === n.frameId && f.parentId === frame.id)
      );
  };
  walk(node, frames[0]);
  return { nodes, backendNodes };
}

function realms(events, session, root) {
  const active = new Map();
  for (const { sessionId, method, params } of events) {
    if (sessionId !== session) continue;
    if (
      method === 'Runtime.executionContextsCleared' ||
      (['Page.frameNavigated', 'Page.documentOpened'].includes(method) &&
        params.frame?.id === root.id)
    )
      active.clear();
    if (method === 'Runtime.executionContextDestroyed')
      for (const [id, c] of active)
        if (params.executionContextId === id || params.executionContextUniqueId === c.uniqueId)
          active.delete(id);
    if (method === 'Runtime.executionContextCreated') {
      const c = params.context;
      active.delete(c.id);
      if (c.auxData?.frameId === root.id && c.uniqueId) active.set(c.id, c);
    }
  }
  return [...active.values()];
}

export function realmFence(client, session, root, realm, start) {
  let cursor = start,
    live = true;
  return () => {
    if (!realm?.uniqueId) return false;
    const events = client.events ?? [];
    while (live && cursor < events.length) {
      const ev = events[cursor++];
      if (ev.sessionId !== session) continue;
      const p = ev.params;
      if (
        ev.method === 'Runtime.executionContextsCleared' ||
        (ev.method === 'Runtime.executionContextDestroyed' &&
          (p.executionContextId === realm.id || p.executionContextUniqueId === realm.uniqueId)) ||
        (['Page.frameNavigated', 'Page.documentOpened'].includes(ev.method) &&
          p.frame?.id === root.id) ||
        (ev.method === 'Runtime.executionContextCreated' &&
          (p.context.id === realm.id) !== (p.context.uniqueId === realm.uniqueId))
      )
        live = false;
    }
    return (
      live &&
      realms(events, session, root).some(
        (c) =>
          c.id === realm.id &&
          c.uniqueId === realm.uniqueId &&
          c.origin === realm.origin &&
          !!c.auxData?.isDefault === realm.isDefault
      )
    );
  };
}

export function documentRealm(events, start, session, root) {
  const live = new Map();
  let frame,
    conflict = false;
  const byId = new Map(),
    byUnique = new Map();
  for (let i = start; i < events.length; i++) {
    const { sessionId, method, params } = events[i];
    if (sessionId !== session) continue;
    if (
      ['Page.frameNavigated', 'Page.documentOpened'].includes(method) &&
      params.frame?.id === root.id
    ) {
      frame = params.frame;
      live.clear();
      byId.clear();
      byUnique.clear();
      conflict = false;
    } else if (method === 'Runtime.executionContextsCleared') {
      live.clear();
      byId.clear();
      byUnique.clear();
      conflict = false;
    } else if (method === 'Runtime.executionContextDestroyed') {
      const matches = [...live].filter(
        ([, c]) =>
          (params.executionContextId === undefined || c.id === params.executionContextId) &&
          (params.executionContextUniqueId === undefined ||
            c.uniqueId === params.executionContextUniqueId)
      );
      if (
        matches.length === 1 &&
        (params.executionContextId !== undefined || params.executionContextUniqueId !== undefined)
      )
        live.delete(matches[0][0]);
      else if (
        [...live.values()].some(
          (c) =>
            c.id === params.executionContextId || c.uniqueId === params.executionContextUniqueId
        )
      )
        conflict = true;
    } else if (method === 'Runtime.executionContextCreated') {
      const c = params.context;
      const candidate = c?.auxData?.isDefault === true && c.auxData.frameId === root.id;
      if (c) {
        const tuple = JSON.stringify([
          c.id,
          c.uniqueId,
          c.origin,
          c.auxData?.frameId,
          c.auxData?.isDefault,
        ]);
        if (
          (byId.has(c.id) && byId.get(c.id) !== tuple) ||
          (byUnique.has(c.uniqueId) && byUnique.get(c.uniqueId) !== tuple)
        )
          conflict = true;
        byId.set(c.id, tuple);
        byUnique.set(c.uniqueId, tuple);
      }
      if (candidate) {
        if (
          !frame ||
          !Number.isSafeInteger(c.id) ||
          c.id <= 0 ||
          typeof c.uniqueId !== 'string' ||
          !c.uniqueId
        )
          conflict = true;
        else if (
          live.has(c.uniqueId) &&
          (live.get(c.uniqueId).id !== c.id || live.get(c.uniqueId).origin !== c.origin)
        )
          conflict = true;
        else live.set(c.uniqueId, c);
      } else if ([...live.values()].some((v) => v.id === c?.id || v.uniqueId === c?.uniqueId))
        conflict = true;
    }
  }
  const c = live.size === 1 && live.values().next().value;
  return !conflict &&
    frame?.loaderId === root.loaderId &&
    frame?.url === root.url &&
    frame?.parentId === root.parentId &&
    !frame?.unreachableUrl &&
    frame?.securityOrigin === root.securityOrigin &&
    c?.origin === URL.parse(root.url)?.origin
    ? c
    : undefined;
}

export function sessionReceipts(browser, read) {
  const handles = new Map(),
    worlds = new Map(),
    frontend = new Map();
  const store = (map, session, rev) => {
    if (map.get(session)?.rev !== rev) map.set(session, { rev, items: {} });
    return map.get(session).items;
  };
  let serial = 0;
  const orders = new WeakMap();
  const producer = (session, key) => ({ items: store(handles, session, key), serial: ++serial });
  const lookup = (map, s, key) => {
    const entry = map.get(s);
    return entry?.rev === key ? entry.items : undefined;
  };
  const measureNodes = async (state, p, session, readDocument) => {
    const a = state.addressed,
      root = state.page.frames[0],
      h = p && lookup(handles, session, state.placementKey)?.[p.objectId];
    const candidate =
      h?.published === true &&
      h.subtype === 'node' &&
      !h.noPairedFiles &&
      h.objectId === p.objectId &&
      Number.isSafeInteger(p.backendNodeId) &&
      p.backendNodeId > 0 &&
      h.backendNodeId === p.backendNodeId &&
      h.frameId === root.id &&
      h.loaderId === root.loaderId &&
      h.sessionId === session;
    const deadline = performance.now() + 1500,
      wire = (method, params) =>
        bounded(deadline, () => browser.client.send(method, params, session)).catch(() => null),
      receiver = async () =>
        (await wire('DOM.describeNode', { objectId: p.objectId, depth: 0 }))?.node?.backendNodeId;
    const actual = candidate && (await receiver());
    const doc = await (p ? bounded(deadline, readDocument) : readDocument());
    a.backendNodes = documentNodes(doc.root, state.page.frames, state.receipt).backendNodes;
    if (!candidate || actual !== h.backendNodeId) return;
    const n = a.backendNodes[h.backendNodeId];
    if (!n || n.frameId !== h.frameId || n.loaderId !== h.loaderId || n.sessionId !== session)
      return;
    const f = (await wire('Page.getFrameTree', {}))?.frameTree?.frame;
    if (
      f?.id !== root.id ||
      f.loaderId !== root.loaderId ||
      f.parentId !== root.parentId ||
      f.url !== root.url ||
      (await receiver()) !== actual
    )
      return;
    if (
      realms(browser.client.events ?? [], session, root).some(
        (c) => c.id === h.id && c.uniqueId === h.uniqueId
      )
    ) {
      state.inputCurrent = () => lookup(handles, session, state.placementKey)?.[p.objectId] === h;
      a.fileInputReceiver = {
        ...state.receipt(root),
        uniqueId: h.uniqueId,
        objectId: h.objectId,
        backendNodeId: actual,
      };
    }
  };
  const bind = async (state, m, p, session) => {
    const a = state.addressed,
      root = state.page.frames[0],
      r = state.page.revision;
    a.targetId = state.targetId;
    delete a.realm;
    delete a.confinedWorld;
    if (p.targetId && m === 'Target.attachToTarget')
      a.targetInfo = (await read('Target.getTargetInfo', { targetId: p.targetId })).targetInfo;
    const currentNode = (h) => {
      const n = h && a.backendNodes?.[h.backendNodeId];
      return n && n.frameId === h.frameId && n.loaderId === h.loaderId;
    };
    const current = (map, predicate) =>
      Object.fromEntries(
        Object.entries(lookup(map, session, state.placementKey) ?? {})
          .filter(([, h]) => predicate(h))
          .map(([k, h]) => [k, { ...h, revision: r }])
      );
    a.nodes = current(frontend, currentNode);
    a.objects = current(
      handles,
      (h) => h.published === true && (h.subtype !== 'node' || currentNode(h))
    );
    const all = realms(browser.client.events ?? [], session, root),
      h = a.objects[p.objectId];
    state.liveWorlds = all.map((c) => c.uniqueId);
    const ctx = all.find((c) =>
      p.contextId != null
        ? c.id === p.contextId
        : p.executionContextId != null
          ? c.id === p.executionContextId
          : p.uniqueContextId
            ? c.uniqueId === p.uniqueContextId
            : h
              ? c.uniqueId === h.uniqueId
              : c.auxData.isDefault
    );
    if (ctx) {
      a.realm = {
        ...state.receipt(root),
        id: ctx.id,
        uniqueId: ctx.uniqueId,
        isDefault: !!ctx.auxData.isDefault,
        origin: ctx.origin,
        published: true,
      };
      if (!ctx.auxData.isDefault && worlds.get(session)?.get(ctx.uniqueId) === root.loaderId)
        a.confinedWorld = a.realm;
    }
    if (m.startsWith('Accessibility.get')) {
      const frame = p.frameId ? state.page.frames.find((f) => f.id === p.frameId) : root;
      if (frame) a.frame = state.receipt(frame);
    }
  };
  const save = async (
    state,
    m,
    p,
    result,
    session,
    before,
    producerTicket,
    noPairedFiles = false
  ) => {
    const a = state.addressed,
      root = state.page.frames[0];
    if (m === 'DOM.getDocument' && result.root)
      Object.assign(
        store(frontend, session, state.placementKey),
        documentNodes(result.root, state.page.frames, state.receipt).nodes
      );
    if (m === 'Page.createIsolatedWorld' && p.frameId === root.id && !p.grantUniveralAccess) {
      const c = realms(browser.client.events ?? [], session, root).find(
        (c) => c.id === result.executionContextId && !c.auxData.isDefault
      );
      if (c && !before.liveWorlds.includes(c.uniqueId)) {
        if (!worlds.has(session)) worlds.set(session, new Map());
        worlds.get(session).set(c.uniqueId, root.loaderId);
      }
    }
    const obj =
      m === 'DOM.resolveNode'
        ? result.object
        : ['Runtime.callFunctionOn', 'Runtime.evaluate'].includes(m)
          ? result.result
          : null;
    if (!obj?.objectId) return;
    const token = producerTicket ?? producer(session, state.placementKey),
      entries = lookup(handles, session, state.placementKey);
    if (entries !== token.items || (orders.get(entries?.[obj.objectId]) ?? 0) > token.serial)
      throw Error('slicc: refused: replaced handle generation');
    delete a.objects[obj.objectId];
    const pending = { published: false };
    entries[obj.objectId] = pending;
    orders.set(pending, token.serial);
    if (!a.realm || (!a.realm.isDefault && !a.confinedWorld)) return;
    let placement = a.frame,
      backendNodeId;
    if (obj.subtype === 'node') {
      const described = await browser.client.send(
        'DOM.describeNode',
        { objectId: obj.objectId, depth: 0 },
        session
      );
      backendNodeId = described.node?.backendNodeId;
      placement = a.backendNodes?.[backendNodeId];
      if (!placement || placement.frameId !== root.id) return;
    }
    const stored = {
      ...a.realm,
      ...placement,
      objectId: obj.objectId,
      subtype: obj.subtype,
      ...(noPairedFiles ? { noPairedFiles: true } : {}),
      backendNodeId,
    };
    a.objects[obj.objectId] = stored;
    const current = () =>
      lookup(handles, session, state.placementKey) === entries && entries[obj.objectId] === pending;
    const matches = (delivered) => {
      const remote = m === 'DOM.resolveNode' ? delivered.object : delivered.result;
      return (
        remote?.objectId === obj.objectId &&
        remote.subtype === obj.subtype &&
        remote.type === obj.type
      );
    };
    const publish = (delivered) => {
      if (!current() || !matches(delivered))
        throw Error('slicc: refused: object publication changed');
      orders.set(stored, token.serial);
      entries[obj.objectId] = stored;
    };
    if (producerTicket) return { current, matches, publish, stored };
    publish(result);
  };
  return { bind, save, measureNodes, producer };
}
