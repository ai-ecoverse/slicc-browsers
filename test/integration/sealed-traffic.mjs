const trackedIds = ['requestId', 'interceptionId'];
const methods = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);
const resourceTypes = new Set([
  'Document',
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'TextTrack',
  'XHR',
  'Fetch',
  'Prefetch',
  'EventSource',
  'WebSocket',
  'Manifest',
  'SignedExchange',
  'Ping',
  'CSPViolationReport',
  'Other',
]);
const origin = (url) => {
  const value = URL.parse(url)?.origin;
  return value && value !== 'null' ? value : '';
};

function metadata(input) {
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'headers') out.headers = {};
    else if (key === 'type' && resourceTypes.has(value)) out.type = value;
    else if (typeof value === 'string' && /url$/i.test(key)) out[key] = origin(value);
    else if (
      ['requestId', 'interceptionId', 'frameId', 'loaderId'].includes(key) &&
      typeof value === 'string'
    )
      out[key] = value;
    else if (
      [
        'timestamp',
        'wallTime',
        'status',
        'statusCode',
        'encodedDataLength',
        'dataLength',
        'opcode',
      ].includes(key) &&
      Number.isFinite(value)
    )
      out[key] = value;
    else if (
      ['canceled', 'mask', 'hasExtraInfo', 'redirectHasExtraInfo'].includes(key) &&
      typeof value === 'boolean'
    )
      out[key] = value;
    else if (key === 'method' && methods.has(value)) out.method = value;
    else if (
      ['request', 'response', 'redirectResponse'].includes(key) &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    )
      out[key] = metadata(value);
  }
  return out;
}

const dialog = (method) =>
  method === 'Page.javascriptDialogOpening' || method === 'Page.javascriptDialogClosed';
const traffic = (method) => method.startsWith('Network.') || dialog(method);

export function projectSealedTraffic(event) {
  const { method, params } = event;
  if (!traffic(method)) return undefined;
  if (method === 'Page.javascriptDialogClosed')
    return { ...event, params: { frameId: params.frameId, result: params.result, userInput: '' } };
  if (method === 'Page.javascriptDialogOpening') {
    const { frameId, type, hasBrowserHandler, url } = params;
    return {
      ...event,
      params: {
        frameId,
        type,
        hasBrowserHandler,
        url: origin(url),
        message: '',
        defaultPrompt: '',
      },
    };
  }
  const projected = metadata(params);
  const response =
    method === 'Network.responseReceived'
      ? projected.response
      : method === 'Network.requestWillBeSent'
        ? projected.redirectResponse
        : undefined;
  if (response) {
    response.statusText = '';
    response.headers = {};
  }
  if (method === 'Network.loadingFailed')
    projected.errorText = [
      'net::ERR_FAILED',
      'net::ERR_ABORTED',
      'net::ERR_INTERNET_DISCONNECTED',
      'net::ERR_BLOCKED_BY_CLIENT',
    ].includes(params.errorText)
      ? params.errorText
      : '';
  return { ...event, params: projected };
}

export function originReadEvidence(source) {
  const uncertain = new Map(),
    failures = new Map(),
    generations = new Map();
  return {
    generation: (target) => [generations.get(target) ?? 0, generations.get(null) ?? 0],
    isUnplaced: (id) => uncertain.has(id),
    get unresolved() {
      return uncertain.size;
    },
    unplaced(info, owner = info.parentId ?? null) {
      if (!uncertain.has(info.targetId)) uncertain.set(info.targetId, new Set());
      const owners = uncertain.get(info.targetId);
      if (!owners.has(owner)) {
        owners.add(owner);
        generations.set(owner, (generations.get(owner) ?? 0) + 1);
      }
    },
    placed(id) {
      for (const owner of uncertain.get(id) ?? [])
        generations.set(owner, (generations.get(owner) ?? 0) + 1);
      uncertain.delete(id);
    },
    record(frame, ok, target = null) {
      if (!frame.id || !frame.loaderId) return;
      if (!ok) {
        if (failures.get(frame.id) !== frame.loaderId)
          generations.set(target, (generations.get(target) ?? 0) + 1);
        failures.set(frame.id, frame.loaderId);
      } else if (failures.get(frame.id) === frame.loaderId) {
        failures.delete(frame.id);
        generations.set(target, (generations.get(target) ?? 0) + 1);
      }
    },
    read(frame) {
      return uncertain.has(frame.targetId ?? frame.id) ||
        (frame.loaderId && failures.get(frame.id) === frame.loaderId)
        ? 'failed'
        : source?.(frame);
    },
  };
}

export function sealedTraffic(engine, raw, readOrigin) {
  const facts = (frame) => {
    const state = frame && readOrigin?.(frame);
    return state ? { ...frame, originRead: state } : frame;
  };
  let cursor = 0;
  const states = new Map();
  const owners = new Map();
  const targetRequests = new Map();
  const ownerKey = (id) => (owners.has(id) ? `target:${owners.get(id)}` : `session:${id}`);
  const sealedEvents = new WeakSet();
  const eventLoaders = new WeakMap();
  const session = (id) => {
    if (!states.has(id))
      states.set(id, { frames: new Map(), loaders: new Map(), inFlight: new Map() });
    return states.get(id);
  };
  const remember = (event, s) => {
    sealedEvents.add(event);
    if (event.method === 'Page.javascriptDialogOpening') s.dialog = true;
    if (event.method.startsWith('Network.')) {
      const owner = ownerKey(event.sessionId);
      for (const key of trackedIds)
        if (event.params[key]) {
          if (!targetRequests.has(owner)) targetRequests.set(owner, new Set());
          targetRequests.get(owner).add(`${key}:${event.params[key]}`);
        }
    }
  };
  const tracked = (sessionId, params) =>
    trackedIds.some(
      (key) =>
        params?.[key] && targetRequests.get(ownerKey(sessionId))?.has(`${key}:${params[key]}`)
    );
  const classify = (e) => {
    if (e.method === 'Target.attachedToTarget') {
      if (e.params.sessionId && e.params.targetInfo?.targetId)
        owners.set(e.params.sessionId, e.params.targetInfo.targetId);
      return;
    }
    if (e.method === 'Target.targetDestroyed') {
      targetRequests.delete(`target:${e.params.targetId}`);
      return;
    }
    if (e.method === 'Target.detachedFromTarget') {
      states.delete(e.params.sessionId);
      owners.delete(e.params.sessionId);
      targetRequests.delete(`session:${e.params.sessionId}`);
      return;
    }
    if (!e.sessionId) return;
    const s = session(e.sessionId);
    const p = e.params;
    if (e.method === 'Page.frameNavigated') {
      const f = p.frame;
      if (!f.parentId) {
        s.frames.clear();
        s.root = f.id;
      }
      const sealed = engine.sealed(facts(f));
      s.frames.set(f.id, { sealed, loaderId: f.loaderId });
      if (f.loaderId) s.loaders.set(f.loaderId, sealed);
      if (sealed) s.sawSeal = true;
    } else if (e.method === 'Page.frameDetached') s.frames.delete(p.frameId);
    else if (traffic(e.method)) {
      const known = s.frames.get(p.frameId);
      const root = s.frames.get(s.root);
      const start = ['Network.requestWillBeSent', 'Network.webSocketCreated'].includes(e.method);
      const source = p.loaderId || (!start && s.inFlight.get(p.requestId)) || known?.loaderId;
      const loader = source || root?.loaderId;
      eventLoaders.set(e, loader);
      if (start && p.requestId && loader) s.inFlight.set(p.requestId, loader);
      const sealed =
        s.loaders.get(source) ??
        (root?.sealed || (known?.sealed ?? [...s.frames.values()].some((frame) => frame.sealed)));
      if (
        tracked(e.sessionId, p) ||
        sealed ||
        (e.method === 'Page.javascriptDialogClosed' && s.dialog)
      )
        remember(e, s);
      else if (!source && s.sawSeal && e.method.endsWith('ExtraInfo')) sealedEvents.add(e);
      if (
        ['Network.loadingFinished', 'Network.loadingFailed', 'Network.webSocketClosed'].includes(
          e.method
        )
      )
        s.inFlight.delete(p.requestId);
      if (e.method === 'Page.javascriptDialogClosed') s.dialog = false;
    }
  };
  const sync = () => {
    if (engine) while (cursor < raw.length) classify(raw[cursor++]);
  };
  return {
    facts,
    event(e, current) {
      if (!engine || !traffic(e.method)) return undefined;
      sync();
      const loader = eventLoaders.get(e);
      if (
        !sealedEvents.has(e) &&
        current &&
        (!loader || loader === current.loaderId) &&
        engine.sealed(facts(current))
      )
        remember(e, session(e.sessionId));
      return sealedEvents.has(e) || tracked(e.sessionId, e.params)
        ? projectSealedTraffic(e)
        : undefined;
    },
    refuses(method, params, sessionId) {
      if (
        !(method.startsWith('Network.') || method === 'Audits.getEncodedResponse') ||
        !(params?.requestId || params?.interceptionId)
      )
        return false;
      sync();
      return tracked(sessionId, params);
    },
  };
}
