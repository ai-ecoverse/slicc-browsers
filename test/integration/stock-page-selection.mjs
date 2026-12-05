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
  function realmsChanged(r) {
    r.realmVersion++;
    r.objects.clear();
    const one = r.realms.size === 1 ? r.realms.values().next().value : null;
    r.realm = one && !one.conflict ? one : null;
  }
  function clearRealms(r) {
    r.realms.clear();
    realmsChanged(r);
  }
  function frame(r, f) {
    if (!same(r.frame, f)) {
      r.version++;
      if (r.frame) clearRealms(r);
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
        realms: new Map(),
        realmVersion: 0,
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
    if (['Page.frameNavigated', 'Page.documentOpened'].includes(method) && !p.frame?.parentId) {
      if (method === 'Page.documentOpened') clearRealms(r);
      frame(r, p.frame);
    }
    if (
      ['Page.frameDetached', 'Page.navigatedWithinDocument'].includes(method) &&
      r.frame?.id === p.frameId
    )
      frame(r, null);
    if (method === 'Runtime.executionContextCreated') {
      const c = p.context;
      const valid =
        c?.auxData?.isDefault === true && c.auxData.frameId === root.id && c.origin === root.origin;
      if (
        !Number.isSafeInteger(c?.id) ||
        c.id <= 0 ||
        typeof c.uniqueId !== 'string' ||
        !c.uniqueId
      ) {
        if (valid) overflow = true;
        return;
      }
      const k = JSON.stringify([c.id, c.uniqueId]);
      if (valid) {
        if (!r.realms.has(k)) {
          remember(r.realms, k, { id: c.id, unique: c.uniqueId });
          realmsChanged(r);
        }
      } else {
        for (const candidate of r.realms.values())
          if (candidate.id === c.id || candidate.unique === c.uniqueId) {
            candidate.conflict = true;
            realmsChanged(r);
          }
      }
    }
    if (method === 'Runtime.executionContextsCleared') clearRealms(r);
    if (method === 'Runtime.executionContextDestroyed') {
      const matches = [...r.realms].filter(
        ([, c]) =>
          (p.executionContextId === undefined || c.id === p.executionContextId) &&
          (p.executionContextUniqueId === undefined || c.unique === p.executionContextUniqueId)
      );
      if (
        matches.length === 1 &&
        (p.executionContextId !== undefined || p.executionContextUniqueId !== undefined)
      ) {
        r.realms.delete(matches[0][0]);
        realmsChanged(r);
      }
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
            clearRealms(r);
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
      version = r?.realmVersion,
      owned =
        realm &&
        route()?.[1] === r &&
        (p.contextId === realm.id ||
          p.executionContextId === realm.id ||
          p.uniqueContextId === realm.unique ||
          r.objects.get(p.objectId) === realm);
    if (ticket && (!owned || ticket.sid !== s || !ticket.valid())) throw missing();
    return (result) => {
      const current =
        owned &&
        route()?.[1] === r &&
        r.realm === realm &&
        r.realmVersion === version &&
        !result?.exceptionDetails;
      if (ticket && (checking !== ticket || !ticket.valid() || !current)) throw missing();
      if (current && result?.result?.objectId) remember(r.objects, result.result.objectId, realm);
      if (ticket) ticket.used = true;
    };
  }
  const listeners = new Set();
  const changed = () => {
    for (const f of listeners) f();
  };
  function state(browser) {
    const candidates = browser
        .contexts()
        .flatMap((c) => c.pages())
        .filter((p) => !p.isClosed() && p.url() === root.url),
      rows = [...routes].filter(([, r]) => r.type === 'page' && r.target === targetId),
      r = rows.length === 1 ? rows[0][1] : undefined;
    const facts = {
      candidates: Math.min(2, candidates.length),
      publicTargets: Math.min(2, [...pages.values()].filter((u) => u === root.url).length),
      sessions: Math.min(2, rows.length),
      urlBound: pages.get(targetId) === root.url,
      pageEnabled: !!r?.pageEnabled,
      runtimeEnabled: !!r?.runtimeEnabled,
      treeBound: !!same(r?.frame, root),
      realmBound: !!r?.realm,
      realmCandidates: Math.min(2, r?.realms.size ?? 0),
      overflow,
    };
    return { candidates, rows, facts };
  }
  async function select(browser, observation, fetchTree) {
    const candidates = () => state(browser).candidates,
      measured = state(browser),
      found = measured.candidates,
      rows = measured.rows;
    observation?.(measured.facts);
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
        observation?.(state(browser).facts);
      }
    }
    const pair = route();
    if (!pair || found.length !== 1) throw missing();
    const [sid, entry] = pair,
      page = found[0],
      version = entry.version,
      realm = entry.realm,
      realmVersion = entry.realmVersion;
    const valid = () => {
      const current = candidates();
      return (
        route()?.[1] === entry &&
        entry.version === version &&
        entry.realm === realm &&
        entry.realmVersion === realmVersion &&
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
  async function wait(browser, observation, fetchTree, ms = 8000) {
    const done = Promise.withResolvers(),
      contexts = browser.contexts(),
      watched = new Set();
    let selecting = false,
      ended = false;
    const update = () => {
      if (ended) return;
      const { facts, rows } = state(browser);
      observation?.(facts);
      if (
        facts.overflow ||
        facts.candidates > 1 ||
        facts.publicTargets > 1 ||
        facts.sessions > 1 ||
        (rows.length === 1 && rows[0][1].frame && !facts.treeBound)
      ) {
        ended = true;
        done.reject(missing());
        return;
      }
      if (
        !selecting &&
        facts.candidates === 1 &&
        facts.publicTargets === 1 &&
        facts.sessions === 1 &&
        facts.urlBound &&
        facts.pageEnabled &&
        facts.runtimeEnabled &&
        facts.realmBound &&
        (facts.treeBound || fetchTree)
      ) {
        selecting = true;
        select(
          browser,
          observation,
          fetchTree &&
            ((s) => {
              if (ended) throw missing();
              return fetchTree(s);
            })
        ).then(done.resolve, done.reject);
      }
    };
    const watch = (p) => {
      if (!watched.has(p)) {
        if (watched.size >= limit) {
          ended = true;
          done.reject(missing());
          return;
        }
        watched.add(p);
        p.on('framenavigated', update);
        p.on('close', update);
      }
      update();
    };
    const timer = setTimeout(() => {
      ended = true;
      done.reject(missing());
    }, ms);
    listeners.add(update);
    try {
      for (const c of contexts) {
        c.on('page', watch);
        for (const p of c.pages()) watch(p);
      }
      update();
      return await done.promise;
    } finally {
      ended = true;
      clearTimeout(timer);
      listeners.delete(update);
      for (const c of contexts) c.off('page', watch);
      for (const p of watched) {
        p.off('framenavigated', update);
        p.off('close', update);
      }
    }
  }
  return {
    event: (ev) => {
      event(ev);
      if (
        [
          'Target.attachedToTarget',
          'Target.detachedFromTarget',
          'Target.targetCreated',
          'Target.targetInfoChanged',
          'Target.targetDestroyed',
          'Runtime.executionContextCreated',
          'Runtime.executionContextDestroyed',
          'Runtime.executionContextsCleared',
          'Page.frameNavigated',
          'Page.frameDetached',
          'Page.documentOpened',
          'Page.navigatedWithinDocument',
        ].includes(ev.method)
      )
        changed();
    },
    request: (m, p, s) => {
      const apply = request(m, p, s);
      return (
        apply &&
        ((out) => {
          apply(out);
          changed();
        })
      );
    },
    select,
    wait,
  };
}
