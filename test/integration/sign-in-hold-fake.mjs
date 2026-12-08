import { createContext, runInContext } from 'node:vm';
import { SIGN_IN_HOLD_BODY } from '../../sign-in-hold.mjs';

export const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

export function signInFake({
  holdAnswer = 'held',
  markReadyMs = 0,
  markNever = false,
  commit = null,
  blockPopup = false,
  reannounce = false,
  createdUrl,
  infoChanged,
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
  const docState = new WeakMap();
  const freshDoc = (state) => {
    const doc = {};
    docState.set(doc, { state });
    return doc;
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
  const change = (tab, { title, url }) => {
    const committed = url !== undefined;
    const moved = committed && url !== tab.url;
    const retitled = title !== undefined && title !== tab.title;
    if (committed) tab.url = url;
    if (title !== undefined) tab.title = title;
    const reported =
      infoChanged === 'commit'
        ? committed
        : infoChanged === 'title'
          ? moved || retitled
          : committed || retitled;
    if (reported) discover('Target.targetInfoChanged', tab);
  };
  const flip = (tab) => {
    if (infoChanged === 'commit' && tab) discover('Target.targetInfoChanged', tab);
  };
  const markReady = (tab) => {
    if (!tab) return false;
    if (tab.markNever) return false;
    const delay = tab.markReadyMs ?? 0;
    if (!delay) return true;
    return Date.now() - (tab.createdAt ?? 0) >= delay;
  };
  const authorizeLike = (url) => Boolean(url?.includes('/held') || url?.includes('/ims/authorize'));
  const titleOf = (url) => (authorizeLike(url) ? `${SIGN_IN_HOLD_BODY}-title` : url);
  const readyOf = (tab) => {
    if (!authorizeLike(tab?.url) || tab?.markNever) return 'complete';
    return markReady(tab) ? 'complete' : 'loading';
  };
  const runPage = async (tab, expression) => {
    const doc = tab.doc;
    doc.readyState = docState.get(doc)?.state ?? readyOf(tab);
    let protocol = '';
    try {
      protocol = new URL(tab.url).protocol;
    } catch {}
    const marked = authorizeLike(tab.url) && markReady(tab);
    doc.title = marked ? `${SIGN_IN_HOLD_BODY}-title` : authorizeLike(tab.url) ? '' : tab.title;
    doc.body = { innerText: marked ? SIGN_IN_HOLD_BODY : '' };
    const context = createContext({
      document: doc,
      location: { href: tab.url ?? '', protocol },
      URL,
      window: {
        open(url) {
          if (blockPopup) return null;
          commitStats.popups += 1;
          const popup = addTab({
            targetId: `T${++next}`,
            type: 'page',
            url,
            title: titleOf(url),
            openerId: tab.targetId,
          });
          return {
            get closed() {
              return !tabs.has(popup.targetId);
            },
            location: {
              get href() {
                return popup.url;
              },
              set href(nextUrl) {
                popup.url = nextUrl;
                popup.title = titleOf(nextUrl);
                discover('Target.targetInfoChanged', popup);
              },
            },
            document: {
              get title() {
                return popup.title;
              },
              set title(value) {
                change(popup, { title: String(value) });
              },
            },
            history: {
              state: null,
              replaceState(_state, _unused, url) {
                change(popup, { url: String(url ?? popup.url) });
              },
            },
          };
        },
      },
      BroadcastChannel: class {
        postMessage({ marker }) {
          if (holdAnswer !== 'timeout') this.onmessage({ data: { marker, type: holdAnswer } });
        }
        close() {}
      },
      setTimeout: (fn) => setTimeout(fn, 0),
      clearTimeout,
    });
    const value = await runInContext(expression, context);
    return {
      result: {
        type: typeof value,
        value: value === undefined ? value : JSON.parse(JSON.stringify(value)),
      },
    };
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
    tab.title = titleOf(href);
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
    discover(
      'Target.targetCreated',
      createdUrl === undefined ? stamped : { ...stamped, url: createdUrl, title: '' }
    );
    if (infoChanged === undefined) discover('Target.targetInfoChanged', stamped);
    return stamped;
  };
  async function handle(conn, method, params = {}, sessionId) {
    await tick();
    if (commit) settleCommits();
    if (sessionId && !sessions.has(sessionId))
      throw new Error(`Session with given id not found: ${sessionId}`);
    if (method === 'Browser.getVersion') return { product: 'Fake/1', protocolVersion: '1.3' };
    if (method === 'Target.setDiscoverTargets') {
      const was = conn.discover;
      conn.discover = Boolean(params.discover);
      if (reannounce && conn.discover && !was)
        for (const tab of tabs.values())
          emit(conn, 'Target.targetCreated', { targetInfo: infoOf(tab) });
      return {};
    }
    if (method === 'Target.createTarget') {
      const url = params.url ?? 'about:blank';
      const plan = commit?.(url) ?? null;
      const tab = addTab({
        targetId: `T${++next}`,
        type: 'page',
        url: plan ? 'about:blank' : url,
        title: plan ? '' : titleOf(url),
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
      flip(tab);
      return { sessionId: id };
    }
    if (method === 'Target.detachFromTarget') {
      flip(tabs.get(sessions.get(params.sessionId)));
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
        tab.title = titleOf(params.url);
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
      if (current && (expression.includes('window.open') || expression.includes('document.'))) {
        if (current.pending && expression.includes('document.readyState'))
          commitStats.blankReads += 1;
        const result = await runPage(current, expression);
        if (result.result.value?.stale === true) commitStats.staleOpens += 1;
        return result;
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
    navigate(targetId, url, { state } = {}) {
      const tab = tabs.get(targetId);
      if (!tab) return false;
      tab.url = url;
      tab.title = titleOf(url);
      tab.doc = freshDoc(state);
      discover('Target.targetInfoChanged', tab);
      return true;
    },
    docOf: (targetId) => tabs.get(targetId)?.doc,
    setReady(targetId, state) {
      const doc = tabs.get(targetId)?.doc;
      if (doc) docState.set(doc, { state });
      return Boolean(doc);
    },
    restore(targetId, doc, url) {
      const tab = tabs.get(targetId);
      if (!tab) return false;
      tab.doc = doc;
      if (url) tab.url = url;
      discover('Target.targetInfoChanged', tab);
      return true;
    },
    commitStats: () => ({ ...commitStats }),
  };
}
