import { SIGN_IN_HOLD_BODY, SIGN_IN_HOLD_MARK } from '../../sign-in-hold.mjs';

export const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

export function signInFake({
  holdAnswer = 'held',
  markReadyMs = 0,
  markNever = false,
  commit = null,
} = {}) {
  const tabs = new Map();
  const sessions = new Map();
  const connections = [];
  const commitStats = {
    blankReads: 0,
    lostReads: 0,
    dropped: 0,
    opens: 0,
    earlyOpens: 0,
    staleOpens: 0,
    popups: 0,
  };
  let next = 0;
  let docs = 0;
  const freshDoc = () => ({ id: ++docs, token: undefined });
  const canonical = (url) => {
    try {
      return new URL(url).href;
    } catch {
      return String(url ?? '');
    }
  };
  const constOf = (expression, name) => {
    const match = new RegExp(`const ${name} = ("[^"]*")`).exec(expression);
    return match ? JSON.parse(match[1]) : undefined;
  };
  const pageOf = (tab, expression) => {
    const want = constOf(expression, 'want');
    const token = constOf(expression, 'token');
    const href = tab?.url ?? '';
    const here = canonical(href);
    const committed = here === want;
    const initial = !here || here.startsWith('about:');
    return { want, token, href, committed, initial };
  };
  const infoOf = (tab) => ({
    targetId: tab.targetId,
    type: tab.type,
    url: tab.url,
    title: tab.title ?? tab.url,
    browserContextId: 'B1',
    ...(tab.openerId ? { openerId: tab.openerId } : {}),
  });
  const emit = (conn, method, params, sessionId) => {
    conn.events.push({ method, params, ...(sessionId ? { sessionId } : {}) });
  };
  const discover = (method, tab) => {
    for (const conn of connections)
      if (conn.discover) emit(conn, method, { targetInfo: infoOf(tab) });
  };
  const markReady = (tab) => {
    if (!tab) return false;
    if (tab.markNever) return false;
    const delay = tab.markReadyMs ?? 0;
    if (!delay) return true;
    return Date.now() - (tab.createdAt ?? 0) >= delay;
  };
  const authorizeLike = (url) => Boolean(url?.includes('/held') || url?.includes('/ims/authorize'));
  const readyOf = (tab) => {
    if (!authorizeLike(tab?.url) || tab?.markNever) return 'complete';
    return markReady(tab) ? 'complete' : 'loading';
  };
  const lostContext = () => {
    const error = new Error('Cannot find context with specified id');
    error.cdp = { code: -32000, message: error.message };
    return error;
  };
  const commitTab = (tab, at) => {
    const { href, dropMs } = tab.pending;
    delete tab.pending;
    tab.url = href;
    tab.title = href;
    tab.doc = freshDoc();
    tab.lostUntil = at + dropMs;
    commitStats.dropped += 1;
    discover('Target.targetInfoChanged', tab);
  };
  const settleCommits = () => {
    const now = Date.now();
    for (const tab of tabs.values())
      if (tab.pending && now >= tab.pending.at) commitTab(tab, tab.pending.at);
  };
  const addTab = (tab) => {
    const stamped = {
      createdAt: Date.now(),
      markReadyMs,
      markNever,
      doc: freshDoc(),
      ...tab,
    };
    tabs.set(stamped.targetId, stamped);
    discover('Target.targetCreated', stamped);
    discover('Target.targetInfoChanged', stamped);
    return stamped;
  };
  const markerOf = (expression) => {
    const match = /slicc-sign-in-' \+ marker|slicc-sign-in-\$\{|#slicc-sign-in-/.exec(expression);
    const named = /const marker = "([^"]+)"/.exec(expression);
    return named?.[1] ?? (match ? 'x' : null);
  };
  const heldUrlOf = (expression) => {
    const match = /const heldUrl = ("[^"]+")/.exec(expression);
    return match ? JSON.parse(match[1]) : null;
  };
  const openUrlOf = (expression) => {
    const match = /window\.open\(("[^"]+")/.exec(expression);
    return match ? JSON.parse(match[1]) : null;
  };

  async function handle(conn, method, params = {}, sessionId) {
    await tick();
    if (commit) settleCommits();
    if (sessionId && !sessions.has(sessionId))
      throw new Error(`Session with given id not found: ${sessionId}`);
    if (method === 'Browser.getVersion') return { product: 'Fake/1', protocolVersion: '1.3' };
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = Boolean(params.discover);
      return {};
    }
    if (method === 'Target.createTarget') {
      const url = params.url ?? 'about:blank';
      const plan = commit?.(url) ?? null;
      const tab = addTab({
        targetId: `T${++next}`,
        type: 'page',
        url: plan ? 'about:blank' : url,
        title: plan ? '' : authorizeLike(url) ? `${SIGN_IN_HOLD_BODY}-title` : url,
        ...(plan
          ? {
              pending: {
                href: plan.href ?? url,
                at: Date.now() + (plan.afterMs ?? Infinity),
                dropMs: plan.dropMs ?? 0,
              },
            }
          : {}),
      });
      return { targetId: tab.targetId };
    }
    if (method === 'Target.attachToTarget') {
      const tab = tabs.get(params.targetId);
      if (!tab) throw new Error('No target with given id');
      const id = `S${++next}`;
      sessions.set(id, tab.targetId);
      emit(conn, 'Target.attachedToTarget', {
        sessionId: id,
        targetInfo: infoOf(tab),
        waitingForDebugger: false,
      });
      return { sessionId: id };
    }
    if (method === 'Target.detachFromTarget') {
      sessions.delete(params.sessionId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      tabs.delete(params.targetId);
      return { success: true };
    }
    if (method === 'Target.getTargets')
      return { targetInfos: [...tabs.values()].map((tab) => infoOf(tab)) };
    if (method === 'Target.getTargetInfo') {
      const tab = tabs.get(params.targetId) ?? tabs.get(sessions.get(sessionId));
      if (!tab) throw new Error('No target with given id');
      return { targetInfo: infoOf(tab) };
    }
    if (method === 'Page.enable' || method === 'Runtime.enable') return {};
    if (method === 'Page.getFrameTree') {
      const targetId = sessions.get(sessionId);
      const tab = tabs.get(targetId);
      let securityOrigin = '';
      try {
        if (tab?.url && /^https?:/i.test(tab.url)) securityOrigin = new URL(tab.url).origin;
      } catch {}
      return {
        frameTree: {
          frame: {
            id: targetId,
            url: tab?.url ?? '',
            securityOrigin,
          },
        },
      };
    }
    if (method === 'Page.navigate') {
      const targetId = sessions.get(sessionId);
      const tab = tabs.get(targetId);
      if (tab) {
        tab.url = params.url;
        tab.title = authorizeLike(params.url) ? `${SIGN_IN_HOLD_BODY}-title` : params.url;
        tab.doc = freshDoc();
        discover('Target.targetInfoChanged', tab);
      }
      return { frameId: targetId };
    }
    if (method === 'Runtime.evaluate') {
      const expression = params.expression ?? '';
      const current = tabs.get(sessions.get(sessionId));
      if (current && Date.now() < (current.lostUntil ?? 0)) {
        commitStats.lostReads += 1;
        throw lostContext();
      }
      if (expression.includes('window.open')) commitStats.opens += 1;
      if (current?.pending && expression.includes('window.open')) {
        commitStats.earlyOpens += 1;
        commitTab(current, Date.now());
        throw lostContext();
      }
      const bound = constOf(expression, 'key') !== undefined;
      if (bound && !expression.includes('window.open')) {
        if (current?.pending) commitStats.blankReads += 1;
        const page = pageOf(current, expression);
        if (current && page.committed && current.doc.token === undefined)
          current.doc.token = page.token;
        return {
          result: {
            type: 'object',
            value: {
              ready: readyOf(current),
              href: page.href,
              initial: page.initial,
              committed: page.committed,
              bound: current?.doc.token === page.token,
            },
          },
        };
      }
      if (expression.includes('document.readyState') && expression.includes('location.href')) {
        if (current?.pending) commitStats.blankReads += 1;
        return {
          result: { type: 'object', value: { ready: readyOf(current), href: current?.url ?? '' } },
        };
      }
      if (expression === 'document.readyState')
        return { result: { type: 'string', value: readyOf(current) } };
      if (expression.includes('document.title')) {
        const targetId = sessions.get(sessionId);
        const tab = tabs.get(targetId);
        const ready = markReady(tab);
        const title =
          authorizeLike(tab?.url) && ready
            ? `${SIGN_IN_HOLD_BODY}-title`
            : authorizeLike(tab?.url)
              ? ''
              : (tab?.title ?? '');
        const body = authorizeLike(tab?.url) ? (ready ? SIGN_IN_HOLD_BODY : '') : 'ordinary';
        return { result: { type: 'string', value: `${title} ${body}` } };
      }
      if (bound && expression.includes('window.open')) {
        const page = pageOf(current, expression);
        const same = current?.doc.token === page.token;
        if (!page.committed || !same) {
          commitStats.staleOpens += 1;
          return {
            result: {
              type: 'object',
              value: {
                stale: true,
                opened: false,
                href: page.href,
                initial: page.initial,
                committed: page.committed,
                bound: same,
              },
            },
          };
        }
      }
      if (expression.includes('window.open')) {
        commitStats.popups += 1;
        const openerId = sessions.get(sessionId);
        const marker = markerOf(expression);
        const heldUrl = heldUrlOf(expression);
        const openUrl = openUrlOf(expression);
        let tab;
        if (expression.includes('slicc-held') && marker) {
          tab = addTab({
            targetId: `T${++next}`,
            type: 'page',
            url: `about:blank#${SIGN_IN_HOLD_MARK}${marker}`,
            title: 'about:blank',
            openerId,
          });
          if ((holdAnswer === 'held' || holdAnswer === 'timeout') && heldUrl) {
            tab.url = heldUrl;
            tab.title = `${SIGN_IN_HOLD_BODY}-title`;
            discover('Target.targetInfoChanged', tab);
          }
          return {
            result: {
              type: 'object',
              value: { answer: holdAnswer, opened: true },
            },
          };
        }
        if (expression.includes(SIGN_IN_HOLD_MARK) && marker) {
          tab = addTab({
            targetId: `T${++next}`,
            type: 'page',
            url: `about:blank#${SIGN_IN_HOLD_MARK}${marker}`,
            title: 'about:blank',
            openerId,
          });
          return {
            result: {
              type: 'object',
              value: { answer: 'pending', opened: true, marker },
            },
          };
        }
        const url = openUrl ?? heldUrl ?? 'about:blank';
        tab = addTab({
          targetId: `T${++next}`,
          type: 'page',
          url,
          title: url.includes('/held') ? `${SIGN_IN_HOLD_BODY}-title` : url,
          openerId,
        });
        return {
          result: {
            type: 'object',
            value: { answer: 'none', opened: true },
          },
        };
      }
      return { result: { type: 'undefined' } };
    }
    return {};
  }

  const connect = () => {
    const conn = { events: [], discover: false, close: async () => {} };
    conn.send = (method, params, sessionId) => handle(conn, method, params, sessionId);
    conn.jsonList = async () => {
      const listed = await conn.send('Target.getTargets', {});
      return (listed?.targetInfos ?? []).map((info) => ({
        id: info.targetId,
        type: info.type,
        url: info.url,
        title: info.title,
      }));
    };
    connections.push(conn);
    return conn;
  };
  return {
    connect,
    client: connect(),
    unguarded: connect(),
    tabs,
    addTab,
    navigate(targetId, url) {
      const tab = tabs.get(targetId);
      if (!tab) return false;
      tab.url = url;
      tab.title = url;
      tab.doc = freshDoc();
      discover('Target.targetInfoChanged', tab);
      return true;
    },
    commitStats: () => ({ ...commitStats }),
  };
}
