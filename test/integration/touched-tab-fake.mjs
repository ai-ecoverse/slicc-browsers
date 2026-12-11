import vm from 'node:vm';
import catalog from '../../catalog.json' with { type: 'json' };
import { restoreChannels } from './touched-restore-fake.mjs';

const errorPage = 'chrome-error://chromewebdata/';
const refusal = catalog.protectedOrigins.refusal;
const httpOrigin = (url) => {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
};

export function fakeBrowser({
  isProtected,
  bfcache = true,
  opaqueScripts = true,
  flaky = 0,
  isolateSandboxed = false,
  remoteErrors = false,
  restoreBindings = true,
  closed = [],
  evict = [],
  lateShow = 0,
}) {
  const remotes = [];
  let serial = 0;
  const next = (prefix) => `${prefix}${++serial}`;
  const targets = new Map();
  const sessions = new Map();
  const contexts = new Map();
  const connections = [];
  const hooks = {
    request: () => false,
    quiet: () => false,
    document: () => {},
    committing: () => {},
  };
  let misses = flaky;
  let backs = 0;
  const channels = restoreChannels({ sessions, closed, frames: (root) => frames(root) });

  const emit = (target, flag, method, params) => {
    for (const s of sessions.values())
      if (s.target === target && s[flag]) s.conn.events.push({ method, params, sessionId: s.id });
  };
  const info = (frame) => ({
    id: frame.id,
    ...(frame.parent ? { parentId: frame.parent.id } : {}),
    loaderId: frame.doc.loaderId,
    url: frame.doc.url,
    securityOrigin: frame.doc.unreachableUrl ? '://' : (frame.doc.origin ?? '://'),
    name: frame.name,
    ...(frame.doc.unreachableUrl ? { unreachableUrl: frame.doc.unreachableUrl } : {}),
  });
  const node = (frame) => ({
    frame: info(frame),
    ...(frame.children.length ? { childFrames: frame.children.map(node) } : {}),
  });
  const announce = (target, ctx) =>
    emit(target, 'runtime', 'Runtime.executionContextCreated', {
      context: {
        id: ctx.id,
        uniqueId: `u${ctx.id}`,
        origin: ctx.doc.origin ?? '',
        name: '',
        auxData: { frameId: ctx.frame.id, isDefault: true },
      },
    });

  function install(ctx, name, session) {
    ctx.realm[name] = (payload) => {
      if (session.bindings.get(name) !== false)
        session.conn.events.push({
          method: 'Runtime.bindingCalled',
          params: { name, payload: String(payload), executionContextId: ctx.id },
          sessionId: session.id,
        });
    };
  }

  function run(ctx, source) {
    if (ctx.doc.sandbox && !opaqueScripts) return;
    vm.runInContext(source, ctx.realm);
  }

  function realm(target, frame, doc) {
    const sandbox = {};
    channels.extend(sandbox, target, frame, doc);
    Object.assign(sandbox, {
      self: sandbox,
      origin: doc.origin ?? 'null',
      setTimeout: (fn) => setTimeout(fn, 0),
      document: channels.document(target, frame, doc, adopt),
      history: { back: () => back(target) },
      console: {
        log: (...args) =>
          emit(target, 'runtime', 'Runtime.consoleAPICalled', {
            type: 'log',
            args: args.map((value) => ({ type: 'string', value: String(value) })),
            executionContextId: frame.context?.id,
          }),
      },
      fetch: (path) => {
        const url = new URL(path, doc.url).href;
        const requestId = next('request');
        emit(target, 'network', 'Network.requestWillBeSent', {
          requestId,
          frameId: frame.id,
          type: 'Fetch',
          request: { url },
        });
        emit(target, 'network', 'Network.responseReceived', {
          requestId,
          frameId: frame.id,
          type: 'Fetch',
          response: { url, status: 200 },
        });
        return Promise.resolve({ text: () => Promise.resolve('real') });
      },
      location: {
        get href() {
          return doc.url;
        },
        set href(url) {
          navigate(target, frame, url, doc.origin);
        },
        assign: (url) => navigate(target, frame, url, doc.origin),
      },
    });
    if (doc.marker) Object.assign(sandbox, doc.marker);
    return vm.createContext(sandbox);
  }

  function commit(target, frame, url, { origin, unreachableUrl, sandbox, restore, loaderId } = {}) {
    for (const child of frame.children) drop(child);
    frame.children = [];
    const marker = /\/bfcache$/.test(httpOrigin(url) ? new URL(url).pathname : '')
      ? {
          __bfcacheMarker: `bfcache-marker-${new URL(url).searchParams.get('n')}`,
          __bfcachePersisted: false,
        }
      : null;
    const doc = restore ?? {
      url,
      origin,
      unreachableUrl,
      sandbox,
      marker,
      loaderId: loaderId ?? next('loader'),
    };
    if (restore && lateShow)
      setTimeout(() => {
        doc.realm.__bfcachePersisted = true;
      }, lateShow);
    else if (restore) doc.realm.__bfcachePersisted = true;
    else {
      channels.init(target, doc);
      doc.realm = realm(target, frame, doc);
    }
    frame.doc = doc;
    hooks.committing(target, frame, doc);
    if (!restore) channels.loaded(doc);
    serial += 1;
    const ctx = { id: serial, frame, doc, realm: doc.realm };
    contexts.set(ctx.id, ctx);
    frame.context = ctx;
    emit(target, 'page', 'Page.frameNavigated', { frame: info(frame) });
    announce(target, ctx);
    if (!restore) {
      for (const s of sessions.values())
        if (s.target === target) {
          for (const [name, scope] of s.bindings)
            if (scope === 'wide' && s.runtime) install(ctx, name, s);
          for (const script of s.scripts) if (s.page) run(ctx, script);
        }
      hooks.document(target, frame, doc, ctx);
      const mid = httpOrigin(url) && new URL(url).searchParams.get('mid');
      if (/\/oopif-nest$/.test(httpOrigin(url) ? new URL(url).pathname : '') && mid)
        adopt(target, frame, { src: mid, attrs: {} });
    } else {
      for (const s of sessions.values())
        if (s.target === target && s.runtime && restoreBindings)
          for (const [name, scope] of s.bindings) if (scope === 'wide') install(ctx, name, s);
      hooks.document(target, frame, doc, ctx, true);
    }
    if (!frame.parent) {
      emit(target, 'page', 'Page.loadEventFired', {});
      channels.cast(target);
    }
    return doc;
  }

  function drop(frame) {
    for (const child of frame.children) drop(child);
    contexts.delete(frame.context?.id);
  }

  function request(target, frame, url, requestId, loaderId) {
    emit(target, 'network', 'Network.requestWillBeSent', {
      requestId,
      loaderId,
      frameId: frame.id,
      type: 'Document',
      request: { url },
    });
  }

  function navigate(target, frame, url, initiator) {
    emit(target, 'page', 'Page.frameStartedNavigating', { frameId: frame.id, url });
    if (!httpOrigin(url)) {
      commit(target, frame, url, { origin: initiator, sandbox: frame.sandbox });
      return { frameId: frame.id, loaderId: frame.doc.loaderId };
    }
    const requestId = next('request');
    const loaderId = next('loader');
    const quiet = hooks.quiet(target, frame, url);
    if (!quiet) request(target, frame, url, requestId, loaderId);
    if (hooks.request(target, frame, url)) {
      if (!quiet)
        emit(target, 'network', 'Network.loadingFailed', {
          requestId,
          type: 'Document',
          errorText: 'net::ERR_BLOCKED_BY_CLIENT',
        });
      if (remoteErrors && frame.parent) {
        drop(frame);
        frame.parent.children = frame.parent.children.filter((f) => f !== frame);
        return { frameId: frame.id, loaderId, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
      }
      commit(target, frame, errorPage, { unreachableUrl: url, loaderId });
      record(target, frame);
      return {
        frameId: frame.id,
        loaderId: frame.doc.loaderId,
        errorText: 'net::ERR_BLOCKED_BY_CLIENT',
      };
    }
    commit(target, frame, url, { origin: httpOrigin(url), sandbox: frame.sandbox, loaderId });
    record(target, frame);
    return { frameId: frame.id, loaderId };
  }

  function record(target, frame) {
    if (frame.parent || target.traversing) return;
    target.history.splice(target.index + 1);
    target.history.push(frame.doc);
    target.index = target.history.length - 1;
  }

  function back(target) {
    const entry = target.history[target.index - 1];
    if (!entry) return;
    backs += 1;
    target.traversing = true;
    try {
      target.index--;
      if (bfcache && !entry.unreachableUrl && entry.origin && !evict.includes(backs)) {
        emit(target, 'page', 'Page.frameStartedNavigating', {
          frameId: target.root.id,
          url: entry.url,
        });
        commit(target, target.root, entry.url, { restore: entry });
      } else {
        navigate(target, target.root, entry.unreachableUrl ?? entry.url, entry.origin);
        target.history[target.index] = target.root.doc;
        emit(target, 'page', 'Page.backForwardCacheNotUsed', {
          frameId: target.root.id,
          notRestoredExplanations: [{ type: 'Circumstantial', reason: 'CacheLimit' }],
        });
      }
    } finally {
      target.traversing = false;
    }
  }

  function adopt(target, parent, el) {
    const sandbox = el.attrs.sandbox !== undefined;
    const frame = { id: next('frame'), parent, name: el.name ?? '', children: [], sandbox };
    if (sandbox && isolateSandboxed) {
      const url = el.srcdoc === undefined ? 'about:blank' : 'about:srcdoc';
      remotes.push({ targetId: frame.id, type: 'iframe', url, parentFrameId: parent.id });
      return;
    }
    parent.children.push(frame);
    const inherited = sandbox ? 'null' : parent.doc.origin;
    if (el.srcdoc !== undefined)
      commit(target, frame, 'about:srcdoc', { origin: inherited, sandbox });
    else {
      commit(target, frame, 'about:blank', { origin: inherited, sandbox });
      if (el.src) navigate(target, frame, el.src, parent.doc.origin);
    }
  }

  function createTarget() {
    const id = next('target');
    const root = { id, parent: null, name: '', children: [] };
    const target = { id, root, history: [], index: -1 };
    targets.set(id, target);
    commit(target, root, 'about:blank', { origin: null });
    return target;
  }

  function frames(frame) {
    return [frame, ...frame.children.flatMap(frames)];
  }

  function listing(target, name) {
    const doc = target.root.doc;
    const url = doc.unreachableUrl ?? doc.url;
    const shown =
      closed.includes(name) && httpOrigin(url)
        ? { url: httpOrigin(url), title: '' }
        : { url, title: doc.title };
    return { targetId: target.id, type: 'page', attached: true, ...shown };
  }

  function evaluate(session, params) {
    const pick = params.contextId ?? params.uniqueContextId?.slice(1);
    if (pick !== undefined && misses > 0) {
      misses--;
      throw Object.assign(new Error('Cannot find context with specified id'), {
        cdp: { code: -32000, message: 'Cannot find context with specified id' },
      });
    }
    const ctx = pick === undefined ? session.target.root.context : contexts.get(Number(pick));
    if (!ctx || ctx.frame.doc !== ctx.doc || !frames(session.target.root).includes(ctx.frame))
      throw Object.assign(new Error('Cannot find context with specified id'), {
        cdp: { code: -32000, message: 'Cannot find context with specified id' },
      });
    try {
      return { value: vm.runInContext(params.expression, ctx.realm) };
    } catch (error) {
      return { exceptionDetails: { text: String(error.message) } };
    }
  }

  async function command(conn, method, params, sessionId) {
    const session = sessions.get(sessionId);
    if (sessionId && !session)
      throw Object.assign(new Error('Session not found'), {
        cdp: { code: -32001, message: 'Session not found' },
      });
    switch (method) {
      case 'Target.getTargets':
        return {
          targetInfos: [
            ...[...targets.values()].map((t) => listing(t, 'Target.getTargets')),
            ...remotes,
          ],
        };
      case 'Target.createTarget':
        return { targetId: createTarget().id };
      case 'Target.getTargetInfo': {
        const target = targets.get(params.targetId);
        if (!target) throw new Error('No target with given id found');
        return { targetInfo: listing(target, 'Target.getTargetInfo') };
      }
      case 'Target.attachToTarget': {
        const target = targets.get(params.targetId);
        if (!target) throw new Error('No target with given id found');
        const id = next('session');
        sessions.set(id, { id, conn, target, bindings: new Map(), scripts: [] });
        return { sessionId: id };
      }
      case 'Target.detachFromTarget':
        sessions.delete(params.sessionId);
        return {};
      case 'Target.closeTarget':
        for (const [id, s] of sessions) if (s.target.id === params.targetId) sessions.delete(id);
        targets.delete(params.targetId);
        return { success: true };
      case 'Page.enable':
        session.page = true;
        return {};
      case 'Network.enable':
        session.network = true;
        return {};
      case 'Runtime.enable':
        if (!session.runtime) {
          session.runtime = true;
          for (const frame of frames(session.target.root)) announce(session.target, frame.context);
        }
        return {};
      case 'Page.getNavigationHistory':
        return {
          currentIndex: session.target.index,
          entries: session.target.history.map((d, id) => ({ id, url: d.unreachableUrl ?? d.url })),
        };
      case 'Page.resetNavigationHistory':
        session.target.history = [session.target.root.doc];
        session.target.index = 0;
        return {};
      case 'Page.getFrameTree':
        return { frameTree: node(session.target.root) };
      case 'Page.navigate':
        return navigate(session.target, session.target.root, params.url, null);
      case 'Runtime.evaluate': {
        const out = evaluate(session, params);
        if (out.exceptionDetails) return { result: {}, exceptionDetails: out.exceptionDetails };
        const value = params.awaitPromise ? await out.value : out.value;
        return value === undefined
          ? { result: { type: 'undefined' } }
          : { result: { value: JSON.parse(JSON.stringify(value)) } };
      }
      case 'Runtime.addBinding': {
        if (params.executionContextId) {
          const ctx = contexts.get(params.executionContextId);
          session.bindings.set(params.name, session.bindings.get(params.name) ?? 'context');
          if (ctx) install(ctx, params.name, session);
          return {};
        }
        if (params.executionContextName) return {};
        session.bindings.set(params.name, 'wide');
        for (const frame of frames(session.target.root))
          install(frame.context, params.name, session);
        return {};
      }
      case 'Runtime.removeBinding':
        session.bindings.set(params.name, false);
        return {};
      case 'Page.addScriptToEvaluateOnNewDocument':
        session.scripts.push(params.source);
        return { identifier: next('script') };
      default:
        return (session && channels.command(session, method, params)) ?? {};
    }
  }

  function connect() {
    const conn = { events: [], forwarded: [] };
    conn.send = async (method, params = {}, sessionId) => {
      conn.forwarded.push({ method, params, sessionId });
      return command(conn, method, params, sessionId);
    };
    connections.push(conn);
    return conn;
  }

  const announceRequest = (target, url) =>
    request(target, target.root, url, next('request'), next('loader'));
  return { connect, hooks, targets, sessions, install, run, isProtected, announceRequest };
}

const keeping = ['withhold', 'leak', 'leak-events', 'leak-commands', 'leak-binding', 'channel'];
const listings = ['Target.getTargets', 'Target.getTargetInfo'];

export function touchedGuard(browser, raw, kind) {
  const open = typeof kind === 'object' ? kind : {};
  const mutant = typeof kind === 'object' ? 'channel' : kind;
  const opened = (e) => (open.events ?? []).some((prefix) => String(e.method).startsWith(prefix));
  const bare = (info) =>
    info && browser.isProtected(info.url)
      ? { ...info, url: new URL(info.url).origin, title: '' }
      : info;
  const sealed = new Map();
  const touched = new Set();
  const created = new Set();
  const names = new Map();
  const registered = new Map();
  const forwarded = [];
  const ordinary = (frame, doc) =>
    mutant === 'expose' ||
    (!frame.parent && Boolean(doc.origin) && !doc.unreachableUrl && !browser.isProtected(doc.url));
  const owned = (target) =>
    [...browser.sessions.values()].filter((s) => s.target === target && names.has(s.id));
  const emulate = (session, ctx, scripts = true) => {
    for (const [name] of names.get(session.id) ?? []) {
      browser.install(ctx, name, session);
      forwarded.push({
        method: 'Runtime.addBinding',
        params: { name, executionContextId: ctx.id },
      });
    }
    if (scripts) for (const source of registered.get(session.id) ?? []) browser.run(ctx, source);
  };
  const protectedRoot = (frame, doc) => !frame.parent && browser.isProtected(doc.url);
  browser.hooks.committing = (target, frame, doc) => {
    if (!keeping.includes(mutant) || mutant === 'leak' || !protectedRoot(frame, doc)) return;
    for (const s of owned(target)) if (!sealed.has(s.id)) sealed.set(s.id, raw.events.length);
  };
  browser.hooks.request = (target, frame, url) =>
    mutant !== 'commit' && touched.has(target.id) && browser.isProtected(url);
  browser.hooks.quiet = (target) => mutant === 'unreported' && touched.has(target.id);
  browser.hooks.document = (target, frame, doc, ctx, restore) => {
    for (const session of owned(target))
      if (
        ordinary(frame, doc) ||
        (restore && mutant === 'leak-binding' && protectedRoot(frame, doc))
      )
        emulate(session, ctx, !restore);
  };
  const refuse = (message) => {
    throw Object.assign(new Error(message), { cdp: { code: -32000, message } });
  };
  return {
    forwarded,
    get events() {
      if (mutant === 'leak-events') return raw.events;
      const named = (e) =>
        keeping.includes(mutant) &&
        mutant !== 'leak' &&
        [...JSON.stringify(e).matchAll(/https?:\/\/[^"]+/g)].some(([url]) =>
          browser.isProtected(url)
        );
      return raw.events.filter(
        (e, i) => opened(e) || (!(sealed.get(e.sessionId) <= i) && !named(e))
      );
    },
    async send(method, params = {}, sessionId) {
      const forward = () => {
        forwarded.push({ method, params, sessionId });
        return raw.send(method, params, sessionId);
      };
      const session = browser.sessions.get(sessionId);
      if (sealed.has(sessionId) && open.hang?.includes(method)) return new Promise(() => {});
      if (sealed.has(sessionId) && mutant !== 'leak-commands' && !open.commands?.includes(method))
        refuse(refusal);
      if (!sessionId && listings.includes(method) && mutant !== 'leak' && !open.listing) {
        const out = await forward();
        return out.targetInfos
          ? { ...out, targetInfos: out.targetInfos.map(bare) }
          : { ...out, targetInfo: bare(out.targetInfo) };
      }
      if (method === 'Target.attachToTarget') {
        const target = browser.targets.get(params.targetId);
        if (mutant === 'attach-refused' && !created.has(target?.id))
          refuse('slicc: refused: fixture attach');
        if (mutant === 'attach-error' && !created.has(target?.id))
          throw new Error('fixture attach broke');
        touched.add(params.targetId);
        if (
          !keeping.includes(mutant) &&
          target?.history.some((doc) => browser.isProtected(doc.unreachableUrl ?? doc.url))
        ) {
          target.history = [target.root.doc];
          target.index = 0;
        }
        const out = await forward();
        names.set(out.sessionId, new Map());
        return out;
      }
      if (method === 'Target.createTarget') {
        const out = await forward();
        touched.add(out.targetId);
        created.add(out.targetId);
        return out;
      }
      const registration = ['Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument'];
      if (
        mutant === 'register-refused' &&
        !created.has(session?.target.id) &&
        registration.includes(method)
      )
        refuse('slicc: refused: fixture registration');
      if (
        method === 'Runtime.addBinding' &&
        !params.executionContextId &&
        !params.executionContextName &&
        mutant !== 'forward'
      ) {
        names.get(sessionId).set(params.name, true);
        const ctx = session.target.root.context;
        if (ordinary(session.target.root, ctx.doc)) emulate(session, ctx);
        return {};
      }
      if (method === 'Runtime.removeBinding' && mutant !== 'kept') {
        names.get(sessionId)?.delete(params.name);
        return forward();
      }
      if (method === 'Runtime.removeBinding') return {};
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        registered.set(sessionId, [...(registered.get(sessionId) ?? []), params.source]);
        return { identifier: `guard-${registered.get(sessionId).length}` };
      }
      if (method === 'Page.navigate' && browser.isProtected(params.url) && mutant !== 'commit') {
        if (mutant === 'lying') browser.announceRequest(session.target, params.url);
        refuse(refusal);
      }
      return forward();
    },
  };
}
