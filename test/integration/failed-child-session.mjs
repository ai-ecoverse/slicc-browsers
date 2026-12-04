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

export function sessionReceipts(browser, read) {
  const handles = new Map(),
    worlds = new Map(),
    frontend = new Map();
  const store = (map, session, rev) => {
    if (map.get(session)?.rev !== rev) map.set(session, { rev, items: {} });
    return map.get(session).items;
  };
  const measureNodes = async (state, p, session, readDocument) => {
    const a = state.addressed,
      root = state.page.frames[0],
      h = p && store(handles, session, state.placementKey)[p.objectId];
    const candidate =
      h?.published === true &&
      h.subtype === 'node' &&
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
    )
      a.fileInputReceiver = {
        ...state.receipt(root),
        uniqueId: h.uniqueId,
        objectId: h.objectId,
        backendNodeId: actual,
      };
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
        Object.entries(store(map, session, state.placementKey))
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
  const save = async (state, m, p, result, session, before, provisional = false) => {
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
    delete a.objects[obj.objectId];
    const entries = store(handles, session, state.placementKey),
      pending = { published: false };
    entries[obj.objectId] = pending;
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
      backendNodeId,
    };
    a.objects[obj.objectId] = stored;
    const publish = (delivered) => {
      const remote = m === 'DOM.resolveNode' ? delivered.object : delivered.result;
      if (
        handles.get(session)?.items === entries &&
        entries[obj.objectId] === pending &&
        remote?.objectId === obj.objectId &&
        remote.subtype === obj.subtype
      )
        entries[obj.objectId] = stored;
    };
    if (provisional) return publish;
    publish(result);
  };
  return { bind, save, measureNodes };
}
