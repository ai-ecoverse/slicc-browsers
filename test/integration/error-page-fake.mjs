import { keptDocument } from '../../close-protected-shape.mjs';
import { engine } from '../../engine.mjs';
import { sealedContentEvent } from '../../sealed-events.mjs';
import { failedReadFixture } from './failed-read-fixture.mjs';
import { projectTargetInfo, redactPageEvent, sealedEventFilter } from './page-event-redaction.mjs';
import { sealedTraffic } from './sealed-traffic.mjs';

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const originOf = (url) => URL.parse(url)?.origin;
const seven = (url) => URL.parse(url)?.hostname === 'seven.sliccy.ai';
const vault = (url) => {
  const host = URL.parse(url)?.hostname?.replace(/\.$/, '');
  return host === 'vault.sliccy.ai' || (host?.startsWith('vault-') && host.endsWith('.sliccy.ai'));
};
const protectedHost = (url) => seven(url) || vault(url) || keptDocument(url);

export function chrome({ denyShapes = false } = {}) {
  const tabs = new Map();
  const sessions = new Map();
  const paused = new Map();
  const connections = [];
  const commits = [];
  const interceptors = [];
  let next = 0;
  const info = (tab) => ({
    targetId: tab.targetId,
    type: 'page',
    url: tab.url,
    title: tab.title,
    attached: [...sessions.values()].some((s) => s.targetId === tab.targetId),
    browserContextId: 'B1',
    ...(tab.openerId ? { openerId: tab.openerId } : {}),
  });
  const emit = (conn, method, params, sessionId) => {
    const shown = params.targetInfo ? [conn.redact(params.targetInfo, method)].flat() : [null];
    for (const targetInfo of shown) {
      const event = {
        method,
        params: targetInfo ? { ...params, targetInfo } : params,
        ...(sessionId ? { sessionId } : {}),
      };
      conn.recordDelivery?.(event);
      conn.events.push(...[conn.pageEvent ? conn.pageEvent(event) : event].flat());
    }
  };
  const onTab = (tab, method, params) => {
    for (const [sessionId, s] of sessions)
      if (s.targetId === tab.targetId) emit(s.conn, method, params, sessionId);
  };
  const publish = (tab, method, params) => {
    for (const [sessionId, s] of sessions)
      if (s.targetId === tab.targetId && s.domains.has(method.split('.')[0]))
        emit(s.conn, method, params, sessionId);
  };
  const discovered = (method, tab) => {
    for (const conn of connections)
      if (conn.discover) emit(conn, method, { targetInfo: info(tab) });
  };
  const show = (tab, entry, type) => {
    Object.assign(tab, {
      frame: entry.frame,
      url: entry.url,
      title: entry.title,
      worlds: new Map(),
    });
    for (const s of sessions.values())
      if (s.targetId === tab.targetId) s.domains.delete('LayerTree');
    for (const hook of commits) hook(tab);
    onTab(tab, 'Page.frameNavigated', { frame: entry.frame, type });
    publish(tab, 'Runtime.executionContextCreated', {
      context: {
        id: next,
        uniqueId: `context-${next}`,
        origin: entry.frame.securityOrigin,
        name: '',
        auxData: { isDefault: true, frameId: tab.targetId },
      },
    });
    publish(tab, 'DOM.documentUpdated', {});
    publish(tab, 'Accessibility.loadComplete', { root: { name: { value: tab.title } } });
    discovered('Target.targetInfoChanged', tab);
  };
  const intercept = (conn, sessionId, url, targetId) =>
    new Promise((resolve) => {
      const requestId = `R${++next}`;
      paused.set(requestId, { resolve, targetId });
      emit(
        conn,
        'Fetch.requestPaused',
        { requestId, request: { url: url.split('#')[0], method: 'GET' }, resourceType: 'Document' },
        sessionId
      );
    });
  const commit = (tab, url, failed, replace, origin) => {
    const loaderId = `L${++next}`;
    const securityOrigin =
      origin ??
      (url === 'about:blank' || url.startsWith('blob:')
        ? (tab.frame?.securityOrigin ?? originOf(url) ?? '://')
        : (originOf(url) ?? '://'));
    const frame = failed
      ? {
          id: tab.targetId,
          loaderId,
          url: 'chrome-error://chromewebdata/',
          securityOrigin: '://',
          unreachableUrl: url,
        }
      : { id: tab.targetId, loaderId, url, securityOrigin };
    const entry = { id: ++next, url, title: url, frame, cached: !failed };
    if (replace) tab.entries[tab.index] = entry;
    else {
      tab.entries.splice(tab.index + 1, tab.entries.length, entry);
      tab.index = tab.entries.length - 1;
    }
    show(tab, entry, 'Navigation');
    onTab(tab, 'Page.loadEventFired', { timestamp: next });
    const page = URL.parse(url);
    if (!failed && page?.pathname === '/page' && page.searchParams.get('k') === 'deferred')
      setTimeout(
        () => navigate(tab, page.searchParams.get('to'), true),
        Number(page.searchParams.get('defer'))
      );
    if (!failed && !denyShapes && page?.pathname === '/blob-nav')
      setTimeout(() => navigate(tab, `blob:${originOf(url)}/${++next}`, true), 0);
    return {
      frameId: tab.targetId,
      loaderId,
      ...(failed ? { errorText: 'net::ERR_BLOCKED_BY_CLIENT' } : {}),
    };
  };
  const fault = failedReadFixture({ tabs, publish, show, next: () => ++next });
  const slowHolds = new Map();
  async function navigate(tab, url, replace = false) {
    if (!tabs.has(tab.targetId)) return {};
    if (denyShapes) {
      if (url.startsWith('view-source:')) url = url.slice('view-source:'.length);
      try {
        const stripped = new URL(url);
        if (stripped.username || stripped.password) {
          stripped.username = '';
          stripped.password = '';
          url = stripped.href;
        }
      } catch {
        undefined;
      }
      if (URL.parse(url)?.pathname === '/slow') return {};
    }
    let failed = false;
    const httpish = /^(https?:|view-source:)/.test(url);
    if (httpish) {
      tab.navigating = true;
      tab.navigationURL = url;
      publish(tab, 'Network.requestWillBeSent', { request: { url } });
      onTab(tab, 'Page.frameStartedNavigating', {
        frameId: tab.targetId,
        url,
        navigationType: 'differentDocument',
      });
      for (const [sessionId, s] of [...sessions])
        if (!failed && s.targetId === tab.targetId && s.fetch)
          failed = (await intercept(s.conn, sessionId, url, tab.targetId)) === 'fail';
      failed ||= interceptors.some((fails) => fails(tab, url));
    }
    const slow = URL.parse(url);
    if (!failed && slow?.pathname === '/slow') {
      const n = slow.searchParams.get('n') ?? '';
      await new Promise((resolve) => {
        slowHolds.set(n, resolve);
      });
      slowHolds.delete(n);
      if (!tabs.has(tab.targetId)) return {};
    }
    try {
      return commit(tab, url, failed, replace);
    } finally {
      tab.navigating = false;
      tab.navigationURL = undefined;
    }
  }
  const traverse = (tab, delta) => {
    const entry = tab.entries[tab.index + delta];
    if (!entry?.cached) return;
    tab.index += delta;
    show(tab, entry, 'BackForwardCacheRestore');
  };
  const openBlank = (parent) => {
    const created = {
      targetId: `T${++next}`,
      entries: [],
      index: -1,
      openerId: parent.targetId,
      url: 'about:blank',
      title: 'about:blank',
    };
    tabs.set(created.targetId, created);
    discovered('Target.targetCreated', created);
    commit(
      created,
      'about:blank',
      false,
      false,
      parent.frame?.securityOrigin ?? originOf(parent.url)
    );
    return created;
  };
  const evaluate = (tab, expression) => {
    if (expression.startsWith('document.open();document.write(')) {
      const mark = expression.match(/console\.log\('([^']+)'\)/)?.[1];
      if (mark) {
        publish(tab, 'Runtime.consoleAPICalled', { args: [{ value: mark }] });
        publish(tab, 'DOM.documentUpdated', {});
        return { result: { value: mark } };
      }
    }
    if (expression.startsWith('(() => { const b = document.createElement('))
      return { result: { objectId: 'seed-button' } };
    if (expression.includes('element.animate(')) {
      const marker = /console\.log\('([^']+)'\)/.exec(expression)[1];
      publish(tab, 'Runtime.consoleAPICalled', { args: [{ value: marker }] });
      publish(tab, 'Console.messageAdded', { message: { text: marker } });
      publish(tab, 'LayerTree.layerTreeDidChange', { layers: [{ layerId: 'visible' }] });
      publish(tab, 'Animation.animationStarted', { animation: { id: marker } });
      publish(tab, 'Media.playerCreated', { player: { playerId: marker } });
      return { result: { value: true } };
    }
    if (/^document\.getElementById\('[^']+'\)$/.test(expression))
      return { result: { type: 'object', objectId: 'ax-button' } };
    const ax = /\.setAttribute\('aria-label','([^']+)'\)/.exec(expression)?.[1];
    if (ax) {
      publish(tab, 'Accessibility.nodesUpdated', { nodes: [{ name: { value: ax } }] });
      return { result: { type: 'undefined' } };
    }
    const only = /^console\.log\('([^']+)'\)$/.exec(expression)?.[1];
    if (only) {
      publish(tab, 'Runtime.consoleAPICalled', { args: [{ value: only }] });
      publish(tab, 'Console.messageAdded', { message: { text: only } });
      return { result: { type: 'undefined' } };
    }
    const marker = /console\.log\('(slicc-sealed-event-witness-[a-z0-9-]+)'\)/.exec(
      expression
    )?.[1];
    if (marker) {
      publish(tab, 'Runtime.consoleAPICalled', { args: [{ value: marker }] });
      publish(tab, 'Console.messageAdded', { message: { text: marker } });
      publish(tab, 'Runtime.exceptionThrown', {
        exceptionDetails: { exception: { description: marker } },
      });
      publish(tab, 'CSS.styleSheetAdded', { header: { frameId: tab.targetId } });
      publish(tab, 'Log.entryAdded', {
        entry: { source: 'security', text: `img-src https://${marker}.invalid` },
      });
      return { result: { type: 'string', value: marker } };
    }
    if (expression.startsWith('globalThis.loadTimeDataRaw?.reloadButton?.reloadUrl'))
      return { result: { type: 'string', value: tab.frame?.unreachableUrl ?? '' } };
    if (expression === 'document.readyState')
      return { result: { type: 'string', value: 'complete' } };
    if (expression === 'document.title') return { result: { type: 'string', value: tab.title } };
    if (expression === 'location.href') return { result: { type: 'string', value: tab.frame.url } };
    if (expression === "window.open('')" || expression === "window.open(''); undefined") {
      if (!denyShapes) openBlank(tab);
      return { result: { type: 'undefined' } };
    }
    return { result: { type: 'undefined' } };
  };
  const tabOf = (sessionId, targetId) =>
    sessionId ? tabs.get(sessions.get(sessionId)?.targetId) : tabs.get(targetId);
  const detach = (sessionId) => {
    const s = sessions.get(sessionId);
    sessions.delete(sessionId);
    emit(s.conn, 'Target.detachedFromTarget', { sessionId, targetId: s.targetId });
  };
  async function handle(conn, method, params, sessionId) {
    await tick();
    if (sessionId && !sessions.has(sessionId))
      throw new Error(`Session with given id not found: ${sessionId}`);
    const tab = tabOf(sessionId, params.targetId);
    if (method === 'Target.createTarget') {
      const created = { targetId: `T${++next}`, entries: [], index: -1 };
      Object.assign(created, { url: 'about:blank', title: 'about:blank' });
      tabs.set(created.targetId, created);
      discovered('Target.targetCreated', created);
      await navigate(created, params.url);
      return { targetId: created.targetId };
    }
    if (method === 'Target.getTargets') return { targetInfos: [...tabs.values()].map(info) };
    if (method === 'Target.setDiscoverTargets') {
      conn.discover = params.discover;
      if (conn.discover)
        for (const t of tabs.values()) emit(conn, 'Target.targetCreated', { targetInfo: info(t) });
      return {};
    }
    if (method === 'Target.detachFromTarget') {
      if (!sessions.has(params.sessionId)) throw new Error('No session with given id');
      detach(params.sessionId);
      return {};
    }
    if (method.startsWith('Target.') && !tab) throw new Error('No target with given id found');
    if (method === 'Target.getTargetInfo') return { targetInfo: info(tab) };
    if (method === 'Target.attachToTarget') {
      const id = `S${++next}`;
      sessions.set(id, { targetId: tab.targetId, conn, fetch: false, domains: new Set() });
      emit(conn, 'Target.attachedToTarget', {
        sessionId: id,
        targetInfo: info(tab),
        waitingForDebugger: false,
      });
      return { sessionId: id };
    }
    if (method === 'Target.closeTarget') {
      for (const [requestId, entry] of [...paused]) {
        if (entry.targetId !== tab.targetId) continue;
        paused.delete(requestId);
        entry.resolve('fail');
      }
      tabs.delete(tab.targetId);
      for (const [id, s] of [...sessions]) if (s.targetId === tab.targetId) detach(id);
      for (const c of connections)
        if (c.discover) emit(c, 'Target.targetDestroyed', { targetId: tab.targetId });
      return { success: true };
    }
    const faultReply = fault.reply(method, params, tab);
    if (faultReply) return faultReply;
    if (method === 'Page.navigate') return navigate(tab, params.url);
    if (method === 'Page.reload') {
      await navigate(tab, tab.url, true);
      return {};
    }
    if (method === 'Overlay.disable') {
      sessions.get(sessionId).inspecting = false;
      sessions.get(sessionId).domains.delete('Overlay');
      return {};
    }
    if (method === 'Overlay.setInspectMode') {
      if (!params.highlightConfig) throw new Error('highlight configuration parameter is missing');
      sessions.get(sessionId).inspecting = params.mode === 'searchForNode';
      return {};
    }
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Escape') {
      for (const [id, s] of sessions)
        if (s.targetId === tab.targetId && s.inspecting)
          emit(s.conn, 'Overlay.inspectModeCanceled', {}, id);
    }
    if (method === 'Runtime.addBinding') {
      sessions.get(sessionId).binding = params;
      return {};
    }
    if (
      method === 'Runtime.evaluate' &&
      params.expression.startsWith('globalThis.sliccSealedWitness?.(')
    ) {
      const payload = params.expression.split("'")[1];
      for (const [sid, s] of sessions)
        if (
          s.targetId === tab.targetId &&
          s.binding?.name === 'sliccSealedWitness' &&
          s.binding.executionContextName === tab.worlds.get(params.contextId) &&
          s.domains.has('Runtime')
        )
          emit(
            s.conn,
            'Runtime.bindingCalled',
            { name: s.binding.name, payload, executionContextId: params.contextId },
            sid
          );
      return { result: { type: 'undefined' } };
    }
    if (method === 'Runtime.compileScript') {
      const scriptId = String(++next);
      publish(tab, 'Debugger.scriptParsed', {
        scriptId,
        url: params.sourceURL,
        executionContextId: params.executionContextId,
      });
      return { scriptId };
    }
    if (method === 'Page.createIsolatedWorld') {
      const executionContextId = ++next;
      tab.worlds.set(executionContextId, params.worldName);
      publish(tab, 'Runtime.executionContextCreated', {
        context: {
          id: executionContextId,
          uniqueId: `context-${executionContextId}`,
          origin: tab.frame.securityOrigin,
          name: params.worldName,
          auxData: { frameId: tab.targetId },
        },
      });
      return { executionContextId };
    }
    if (sessionId && method.endsWith('.enable'))
      sessions.get(sessionId).domains.add(method.split('.')[0]);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: tab.frame } };
    if (method === 'Page.getResourceTree')
      return { frameTree: { frame: tab.frame, resources: [{ url: tab.url, type: 'Document' }] } };
    if (method === 'Page.getNavigationHistory')
      return {
        currentIndex: tab.index,
        entries: tab.entries.map(({ id, url, title }) => ({ id, url, userTypedURL: url, title })),
      };
    if (method === 'Fetch.enable' || method === 'Fetch.disable') {
      sessions.get(sessionId).fetch = method === 'Fetch.enable';
      return {};
    }
    if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') {
      const entry = paused.get(params.requestId);
      if (!entry) throw new Error('Invalid InterceptionId.');
      paused.delete(params.requestId);
      entry.resolve(method === 'Fetch.failRequest' ? 'fail' : 'continue');
      return {};
    }
    if (method === 'Page.navigateToHistoryEntry') {
      const index = tab.entries.findIndex((entry) => entry.id === params.entryId);
      if (index < 0) throw new Error('No entry with passed id');
      setTimeout(() => traverse(tab, index - tab.index), 0);
      return {};
    }
    if (method === 'Runtime.evaluate') return evaluate(tab, params.expression);
    if (method === 'DOM.getDocument')
      return { root: { nodeName: '#document', documentURL: tab.frame?.unreachableUrl ?? tab.url } };
    if (method === 'Page.captureScreenshot') return { data: 'iVBORw0KGgo=' };
    return {};
  }
  const connect = (redact = (targetInfo) => targetInfo) => {
    const conn = { events: [], discover: false, redact };
    conn.raw = (method, params = {}, sessionId) => handle(conn, method, params, sessionId);
    conn.send = conn.raw;
    connections.push(conn);
    return conn;
  };
  const attached = (conn, targetId) =>
    [...sessions.values()].some((s) => s.conn === conn && s.targetId === targetId);
  return {
    connect,
    commits,
    interceptors,
    attached,
    tabOf,
    deliver(conn, message) {
      emit(conn, message.method, message.params, message.sessionId);
    },
    commitTree(targetId, frame) {
      const tab = tabs.get(targetId);
      tab.frame = frame;
      tab.url = frame.unreachableUrl ?? frame.url;
      onTab(tab, 'Page.frameNavigated', { frame });
    },
    originReadFor: fault.originReadFor,
    failOriginRead: fault.failOriginRead,
    releaseSlow: (n) => {
      const resolve = slowHolds.get(String(n ?? ''));
      if (!resolve) return false;
      resolve();
      return true;
    },
  };
}

export function quarantining(
  browser,
  {
    refuseNavigation = () => false,
    refuseAttach = () => false,
    refuseURL = () => false,
    unanswered = () => false,
    exposeURL = false,
    pageEvent,
    discovery,
    evaluate = false,
    historyLock = false,
    block = true,
    closeProtected = false,
    refuseClose = false,
    allowKeptClose = false,
    reject = () => undefined,
  } = {}
) {
  const locked = new Map();
  const judge = engine();
  const raw = [];
  const traffic = sealedTraffic(judge, raw, browser.originReadFor);
  const redact = (targetInfo, method) => {
    if (discovery && ['Target.targetCreated', 'Target.targetInfoChanged'].includes(method))
      return discovery(targetInfo);
    if (exposeURL) return targetInfo;
    const frame = traffic.facts(browser.tabOf(undefined, targetInfo.targetId)?.frame);
    if (frame && judge.sealed(frame)) return projectTargetInfo(targetInfo, judge, frame);
    if (!protectedHost(targetInfo.url)) return targetInfo;
    return { ...targetInfo, url: originOf(targetInfo.url), title: originOf(targetInfo.url) };
  };
  const conn = browser.connect(redact);
  const seedLocked = (tab) =>
    historyLock && tab?.url.startsWith('data:') && tab.entries.some((e) => protectedHost(e.url));
  const withhold = sealedEventFilter(judge);
  conn.pageEvent = (event) => {
    raw.push(event);
    const frame = traffic.facts(browser.tabOf(event.sessionId)?.frame);
    const clean =
      (seedLocked(browser.tabOf(event.sessionId)) && sealedContentEvent(event.method)) ||
      withhold(event, () => frame)
        ? []
        : redactPageEvent(event, judge, {}, frame, traffic);
    return pageEvent ? pageEvent(clean, event) : clean;
  };
  const quarantined = (tab) =>
    tab.entries.some((entry) => protectedHost(entry.url)) ||
    keptDocument(tab.frame?.securityOrigin ?? '');
  browser.commits.push((tab) =>
    locked.set(
      tab.targetId,
      tab.frame.unreachableUrl
        ? false
        : protectedHost(tab.frame.url) ||
            keptDocument(tab.url) ||
            (tab.frame.url === 'about:blank' && keptDocument(tab.frame.securityOrigin))
    )
  );
  browser.interceptors.push(
    (tab, url) => block && protectedHost(url) && browser.attached(conn, tab.targetId)
  );
  const refuse = (why) => {
    throw new Error(`slicc: refused: ${why}`);
  };
  const keepClosed = (tab) => {
    if (!tab || allowKeptClose) return false;
    const blank = tab.url === 'about:blank' || tab.frame?.url === 'about:blank';
    const opener = tab.openerId ? browser.tabOf(undefined, tab.openerId) : undefined;
    const inherited =
      tab.frame?.securityOrigin ||
      opener?.frame?.securityOrigin ||
      (opener ? originOf(opener.url) : undefined);
    return (
      keptDocument(tab.url) ||
      keptDocument(tab.frame?.url) ||
      (blank && keptDocument(inherited)) ||
      (tab.navigating && (!tab.navigationURL || keptDocument(tab.navigationURL)))
    );
  };
  conn.send = async (method, params = {}, sessionId) => {
    const tab = browser.tabOf(sessionId, params.targetId);
    const rejected = reject(method, tab, quarantined, params, sessionId);
    if (rejected) throw rejected;
    if (traffic.refuses(method, params, sessionId)) refuse('sealed request body');
    const observed = traffic.facts(tab?.frame);
    if (
      sessionId &&
      observed &&
      judge.sealed(observed) &&
      (!evaluate || method !== 'Runtime.evaluate')
    ) {
      const verdict = judge.reply({
        method,
        params,
        result: {},
        page: { frames: [{ ...observed, id: 'root' }] },
      });
      if (verdict.action === 'refuse') throw new Error(judge.refusal(verdict.reason));
    }
    if (
      method === 'Runtime.evaluate' &&
      tab &&
      !evaluate &&
      (seedLocked(tab) || locked.get(tab.targetId) || (closeProtected && keepClosed(tab)))
    )
      refuse('protected document');
    if (method === 'Page.navigate' && protectedHost(params.url)) refuse('protected URL');
    if (method === 'Page.navigate' && refuseURL(params.url)) refuse('inherited origin');
    if (method === 'Page.navigate' && tab && unanswered(params.url))
      return { frameId: tab.targetId, loaderId: 'L0' };
    if (
      ['Page.navigate', 'Page.reload'].includes(method) &&
      tab &&
      refuseNavigation(tab, quarantined)
    )
      refuse('navigation in a quarantined tab');
    if (method === 'Target.attachToTarget' && tab && refuseAttach(tab, quarantined))
      refuse('attach to a quarantined tab');
    if (
      method === 'Target.attachToTarget' &&
      (locked.get(tab?.targetId) || (closeProtected && keepClosed(tab)))
    )
      refuse('protected target');
    if (
      method === 'Target.closeTarget' &&
      ((locked.get(tab?.targetId) && (!closeProtected || refuseClose)) ||
        (closeProtected && !refuseClose && keepClosed(tab)))
    )
      refuse('protected target');
    const result = await conn.raw(method, params, sessionId);
    if (method === 'Target.getTargetInfo') return { targetInfo: redact(result.targetInfo) };
    if (method === 'Target.getTargets') return { targetInfos: result.targetInfos.map(redact) };
    return result;
  };
  return conn;
}
