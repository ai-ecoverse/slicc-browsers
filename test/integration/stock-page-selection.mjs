const limit = 64;
const missing = () => Error('stock fixture page/session identity is incomplete');
const same = (f, r) =>
  f && r && f.id === r.id && f.loaderId === r.loaderId && f.url === r.url && !f.parentId;
export function publishedStockPage(targetId, root) {
  const routes = new Map(),
    pages = new Map();
  let overflow = false,
    checking;
  const remember = (map, k, v) => {
    if (map.has(k) || map.size < limit) map.set(k, v);
    else overflow = true;
  };
  function detach(s) {
    const ids = new Set([s]);
    for (let size = -1; size !== ids.size; ) {
      size = ids.size;
      for (const [id, r] of routes) if (ids.has(r.parent)) ids.add(id);
    }
    for (const id of ids) routes.delete(id);
  }
  function frame(r, f) {
    if (!same(r.frame, f)) {
      r.version++;
      if (r.frame) {
        r.realm = null;
        r.objects.clear();
      }
    }
    r.frame = f ? { id: f.id, loaderId: f.loaderId, url: f.url } : null;
  }
  function event({ method, sessionId: s, params: p }) {
    const info = p?.targetInfo;
    if (method === 'Target.attachedToTarget') {
      const id = p.sessionId;
      if (!id || !info?.targetId || routes.has(id)) {
        overflow = true;
        return;
      }
      remember(routes, id, {
        parent: s,
        target: info.targetId,
        type: info.type,
        version: 0,
        pageEnabled: false,
        runtimeEnabled: false,
        frame: null,
        realm: null,
        objects: new Map(),
      });
      if (info.type === 'page') remember(pages, info.targetId, info.url);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      detach(p.sessionId);
      return;
    }
    if (method === 'Target.targetDestroyed') {
      pages.delete(p.targetId);
      for (const [id, r] of routes) if (r.target === p.targetId) detach(id);
      return;
    }
    if (
      ['Target.targetCreated', 'Target.targetInfoChanged'].includes(method) &&
      info?.type === 'page'
    ) {
      remember(pages, info.targetId, info.url);
      return;
    }
    const r = routes.get(s);
    if (r?.type !== 'page') return;
    if (['Page.frameNavigated', 'Page.documentOpened'].includes(method) && !p.frame?.parentId)
      frame(r, p.frame);
    if (
      ['Page.frameDetached', 'Page.navigatedWithinDocument'].includes(method) &&
      r.frame?.id === p.frameId
    )
      frame(r, null);
    if (method === 'Runtime.executionContextCreated') {
      const c = p.context,
        valid =
          Number.isSafeInteger(c?.id) &&
          c.id > 0 &&
          !!c.uniqueId &&
          c.auxData?.isDefault &&
          c.auxData.frameId === root.id &&
          c.origin === root.origin;
      if (valid && (r.realm?.unique !== c.uniqueId || r.realm?.id !== c.id)) {
        r.realm = { id: c.id, unique: c.uniqueId };
        r.objects.clear();
      } else if (!valid && r.realm?.id === c?.id) {
        r.realm = null;
        r.objects.clear();
      }
    }
    if (
      method === 'Runtime.executionContextsCleared' ||
      (method === 'Runtime.executionContextDestroyed' &&
        r.realm &&
        (p.executionContextId === r.realm.id || p.executionContextUniqueId === r.realm.unique))
    ) {
      r.realm = null;
      r.objects.clear();
    }
  }
  function route() {
    if (
      overflow ||
      !root.id ||
      !root.loaderId ||
      !root.url ||
      !root.origin ||
      URL.parse(root.url)?.origin !== root.origin ||
      pages.get(targetId) !== root.url ||
      [...pages.values()].filter((u) => u === root.url).length !== 1
    )
      return;
    const hits = [...routes].filter(([, r]) => r.type === 'page' && r.target === targetId);
    if (
      hits.length === 1 &&
      hits[0][1].pageEnabled &&
      hits[0][1].runtimeEnabled &&
      same(hits[0][1].frame, root) &&
      hits[0][1].realm
    )
      return hits[0];
  }
  function request(method, p, s) {
    const r = routes.get(s);
    if (['Runtime.enable', 'Runtime.disable', 'Page.enable', 'Page.disable'].includes(method))
      return () => {
        if (r && routes.get(s) === r) {
          r[method.startsWith('Page.') ? 'pageEnabled' : 'runtimeEnabled'] =
            method.endsWith('.enable');
          if (method.endsWith('.disable')) {
            r.version++;
            r.realm = null;
            r.objects.clear();
          }
        }
      };
    if (method === 'Page.getFrameTree') {
      const at = r?.version;
      return (result) => {
        const f = result?.frameTree?.frame;
        if (
          r?.type === 'page' &&
          r === routes.get(s) &&
          at === r.version &&
          !f?.parentId &&
          f?.id &&
          f.loaderId
        )
          frame(r, f);
      };
    }
    if (!['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(method)) return;
    const ticket = checking,
      realm = r?.realm,
      owned =
        realm &&
        route()?.[1] === r &&
        (p.contextId === realm.id ||
          p.executionContextId === realm.id ||
          p.uniqueContextId === realm.unique ||
          r.objects.get(p.objectId) === realm);
    if (ticket && (!owned || ticket.sid !== s || !ticket.valid())) throw missing();
    return (result) => {
      const current = owned && route()?.[1] === r && r.realm === realm && !result?.exceptionDetails;
      if (ticket && (checking !== ticket || !ticket.valid() || !current)) throw missing();
      if (current && result?.result?.objectId) remember(r.objects, result.result.objectId, realm);
      if (ticket) ticket.used = true;
    };
  }
  async function select(browser, observation, fetchTree) {
    const candidates = () =>
      browser
        .contexts()
        .flatMap((c) => c.pages())
        .filter((p) => !p.isClosed() && p.url() === root.url);
    const report = () => {
      const rows = [...routes].filter(([, r]) => r.type === 'page' && r.target === targetId),
        r = rows.length === 1 ? rows[0][1] : undefined;
      observation?.({
        candidates: Math.min(candidates().length, 2),
        publicTargets: Math.min([...pages.values()].filter((u) => u === root.url).length, 2),
        sessions: Math.min(rows.length, 2),
        urlBound: pages.get(targetId) === root.url,
        pageEnabled: !!r?.pageEnabled,
        runtimeEnabled: !!r?.runtimeEnabled,
        treeBound: !!same(r?.frame, root),
        realmBound: !!r?.realm,
        overflow,
      });
      return rows;
    };
    const rows = report(),
      found = candidates();
    if (
      !route() &&
      fetchTree &&
      found.length === 1 &&
      !overflow &&
      rows.length === 1 &&
      pages.get(targetId) === root.url &&
      [...pages.values()].filter((u) => u === root.url).length === 1
    ) {
      const [sid, r] = rows[0];
      if (!r.frame && r.pageEnabled && r.runtimeEnabled && r.realm && (await root.verify())) {
        const receipt = request('Page.getFrameTree', {}, sid);
        receipt(await fetchTree(sid));
        report();
      }
    }
    const pair = route();
    if (!pair || found.length !== 1) throw missing();
    const [sid, entry] = pair,
      page = found[0],
      version = entry.version,
      realm = entry.realm;
    const valid = () => {
      const current = candidates();
      return (
        route()?.[1] === entry &&
        entry.version === version &&
        entry.realm === realm &&
        current.length === 1 &&
        current[0] === page
      );
    };
    if (!(await root.verify()) || !valid()) throw missing();
    return {
      page,
      valid,
      prove: async (work) => {
        if (checking || !valid() || !(await root.verify()) || !valid()) throw missing();
        const ticket = { sid, valid, used: false };
        checking = ticket;
        try {
          const v = await work();
          if (!ticket.used || !valid() || !(await root.verify()) || !valid()) throw missing();
          return v;
        } finally {
          checking = undefined;
        }
      },
    };
  }
  return { event, request, select };
}
