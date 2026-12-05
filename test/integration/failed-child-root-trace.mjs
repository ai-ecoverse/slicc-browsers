const limit = 64;
const fresh = () => ({
  fixtureRoot: false,
  guardRoot: false,
  preflight: 'not-run',
  admission: 'not-seen',
  release: 'not-seen',
  factory: 'not-entered',
  enableAttempt: false,
  enableAck: false,
  backendRootCreated: false,
  publicRootCreated: false,
  transportedRoot: false,
  stockSelectedRoot: false,
  stockRootPlaced: false,
  stockRealmBound: false,
  stockRefusal: null,
  wireFailures: [],
  selection: [],
  selectionAck: false,
  stockEvaluate: 'not-run',
  operations: { evaluate: 'not-run', click: 'not-run', fill: 'not-run', upload: 'not-run' },
  setupRoutes: [],
  pageSetup: [],
  pagePremise: null,
  overflow: false,
});
export function auditDecision(audit, phase, method, p, state, decision) {
  if (!audit || !['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(method)) return;
  const { frame, realm, revision, sessionId } = state.addressed,
    root = state.page.frames[0];
  audit({
    phase,
    method,
    filter: decision.replyFilter,
    mixed: state.mixed,
    failed: state.failedChild,
    target: state.targetId,
    frame: root.id,
    loader: root.loaderId,
    rootTitle:
      method === 'Runtime.evaluate' &&
      p.expression === 'document.title' &&
      !p.contextId &&
      !p.uniqueContextId,
    rootPlaced: !!frame.loaderId && frame.frameId === root.id && frame.loaderId === root.loaderId,
    realmBound:
      !!realm &&
      realm.frameId === root.id &&
      realm.loaderId === root.loaderId &&
      realm.sessionId === sessionId &&
      realm.revision === revision &&
      !!realm.uniqueId,
    context:
      p.contextId !== undefined ||
      p.executionContextId !== undefined ||
      p.uniqueContextId !== undefined,
    receiver: p.objectId !== undefined,
    refused: decision.action === 'refuse',
    unavailable: decision.reason === 'world.unavailable',
  });
}
export function noteRootDelivery(notify, event) {
  if (!notify) return;
  const { method, sessionId: s, params: p } = event;
  if (method === 'Target.attachedToTarget') {
    notify(
      'attached',
      s,
      p.targetInfo?.type,
      p.sessionId,
      p.targetInfo?.targetId,
      undefined,
      p.targetInfo?.url
    );
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    notify('detached', s, undefined, p.sessionId);
    return;
  }
  if (method === 'Runtime.executionContextCreated') {
    const c = p.context;
    notify('created', s, c.auxData?.frameId, c.id, c.uniqueId, c.auxData?.isDefault);
  } else if (method === 'Runtime.executionContextDestroyed')
    notify('destroyed', s, undefined, p.executionContextId, p.executionContextUniqueId);
  else if (method === 'Runtime.executionContextsCleared') notify('cleared', s);
  else if (method === 'Page.frameNavigated' || method === 'Page.documentOpened')
    notify('commit', s, p.frame?.id, undefined, undefined, undefined, p.frame?.loaderId);
}
export function stockFixtureClient(client, owned) {
  return {
    get events() {
      return client.events;
    },
    send: (...args) => client.send(...args),
    ...(owned ? { close: () => client.close?.() } : {}),
  };
}
const wireLabels = new Set([
  'Browser.getVersion',
  'Browser.getWindowForTarget',
  'Target.getBrowserContexts',
  'Target.setDiscoverTargets',
  'Target.setAutoAttach',
  'Target.attachToBrowserTarget',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
  'Target.getTargets',
  'Page.enable',
  'Page.getFrameTree',
  'Page.setLifecycleEventsEnabled',
  'Page.createIsolatedWorld',
  'Page.addScriptToEvaluateOnNewDocument',
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.runIfWaitingForDebugger',
  'Network.enable',
  'Network.setCacheDisabled',
  'Log.enable',
  'DOM.enable',
  'DOM.getDocument',
  'DOM.resolveNode',
  'DOM.describeNode',
  'DOM.setFileInputFiles',
]);
function errorKind(e) {
  const m = String(e?.message ?? '');
  if (m.startsWith('slicc: refused')) return 'refused';
  if (/closed|disconnected/i.test(m)) return 'closed';
  if (/timed out|timeout/i.test(m)) return 'timeout';
  return e?.cdp?.code === -32601 ? 'unsupported' : 'error';
}
export function rootStageReport(mode, vector, row, trace) {
  return {
    mode,
    control: row.control,
    live: row.live,
    guarded: row.guarded,
    setup: vector.setup[0].page,
    setupStages: (row.notes ?? []).filter((note) => note.includes('ordinary-fixture setup:')),
    stages: trace.snapshot(),
  };
}
export function rootTrace() {
  const legs = { control: fresh(), guarded: fresh() },
    placements = new Map(),
    refresh = {},
    pending = new Map();
  function routeAudit(method, sid, phase) {
    const r = pending.get(JSON.stringify([component(method), sid]));
    if (
      r &&
      !r.stages.includes(phase) &&
      [
        'guard-tab',
        'guard-mapped',
        'guard-unmapped',
        'mixed',
        'observer-attach',
        'renderer-tree',
        'renderer-tree-ok',
        'tab-forward',
        'state-changed',
        'revision-only',
        'composition-changed',
        'release-refused',
        'admission-refused',
        'forward',
      ].includes(phase)
    )
      r.stages.push(phase);
  }
  function component(m) {
    if (m === 'Page.enable') return 'page-enable';
    if (m === 'Page.getFrameTree') return 'frame-tree';
    if (m === 'Runtime.enable') return 'runtime-enable';
    return m === 'Target.setAutoAttach'
      ? 'auto-attach'
      : m === 'Runtime.runIfWaitingForDebugger'
        ? 'resume'
        : null;
  }
  function placed(target, frame) {
    if (placements.size < limit || placements.has(target))
      placements.set(target, { frame: frame.id, loader: frame.loaderId, url: frame.url });
  }
  function audit(a) {
    if (!a.failed) return;
    const selected = placements.get(a.target),
      bound = !!(
        selected &&
        a.rootPlaced &&
        selected.frame === a.frame &&
        selected.loader === a.loader
      );
    if (legs.guarded.factory !== 'not-entered') {
      if (a.phase === 'dispatch' && selected && (a.context || a.receiver)) {
        legs.guarded.stockRootPlaced ||= bound;
        legs.guarded.stockRealmBound ||= bound && a.realmBound;
        if (a.refused && !legs.guarded.stockRefusal)
          legs.guarded.stockRefusal = a.unavailable ? 'unavailable-context' : 'refused';
      }
      return;
    }
    if (!a.rootTitle) return;
    legs.guarded.guardRoot = bound;
    const value = a.refused
      ? a.unavailable
        ? 'unavailable-context'
        : 'refused'
      : a.phase === 'release'
        ? 'released'
        : a.filter === 'rootRemote'
          ? 'rootRemote'
          : 'admitted';
    if (a.phase === 'release') legs.guarded.release = value;
    else legs.guarded.admission = value;
  }
  const preflight = (side, outcome, target) => {
    legs[side].preflight = outcome;
    const r = placements.get(target);
    legs[side].fixtureRoot = !!(r?.frame && r.loader);
  };
  async function stock(args, backend, open) {
    const { client, leg, targetId } = args,
      stage = legs[leg],
      root = placements.get(targetId),
      enabled = new Set(),
      offered = new Map(),
      stale = new Set(),
      routes = new Map();
    stage.factory = 'entered';
    stage.fixtureRoot = Boolean(root?.frame && root.loader);
    const backendStart = backend.events.length,
      publicStart = client.events.length;
    const key = (s, id) => JSON.stringify([s, id]);
    const remember = (collection, k, value) => {
      if (collection.size >= limit && !collection.has(k)) {
        stage.overflow = true;
        return;
      }
      if (collection instanceof Set) collection.add(k);
      else collection.set(k, value);
    };
    const seen = (c, from) => {
      if (c.events.length - from > 1024) stage.overflow = true;
      for (let i = from; i < Math.min(c.events.length, from + 1024); i++) {
        const ev = c.events[i],
          ctx = ev.params?.context;
        if (
          root &&
          enabled.has(ev.sessionId) &&
          ev.method === 'Runtime.executionContextCreated' &&
          ctx?.auxData?.isDefault &&
          ctx.auxData.frameId === root.frame &&
          ctx.uniqueId
        )
          return true;
      }
      return false;
    };
    const summarize = () => {
      stage.backendRootCreated ||= seen(backend, backendStart);
      stage.publicRootCreated ||= seen(client, publicStart);
    };
    refresh[leg] = summarize;
    const delivered = (kind, s, frame, id, unique, isDefault, loader) => {
      if (kind === 'attached') {
        const parent = s ? (routes.get(s)?.label ?? 'unknown') : 'browser',
          type = ['page', 'iframe', 'tab', 'browser'].includes(frame) ? frame : 'other';
        remember(routes, id, {
          label: type,
          parent,
          fixture:
            unique === targetId
              ? 'target'
              : root?.url && loader === root.url
                ? 'url-match'
                : 'other',
        });
        return;
      }
      if (kind === 'detached') {
        routes.delete(id);
        return;
      }
      if (kind === 'commit' && root && frame === root.frame && loader !== root.loader)
        remember(stale, s);
      if (kind === 'created') {
        offered.delete(key(s, id));
        if (
          root &&
          frame === root.frame &&
          enabled.has(s) &&
          !stale.has(s) &&
          isDefault &&
          unique
        ) {
          stage.transportedRoot = true;
          remember(offered, key(s, id), { s, unique });
        }
        return;
      }
      for (const [k, v] of offered)
        if (
          v.s === s &&
          (kind === 'cleared' ||
            stale.has(s) ||
            (kind === 'destroyed' && (k === key(s, id) || v.unique === unique)))
        )
          offered.delete(k);
    };
    const wrapped = {
      ...client,
      send: async (m, p = {}, s) => {
        if (m === 'Runtime.enable') {
          stage.enableAttempt = true;
          remember(enabled, s);
        }
        const selector = p.contextId ?? p.executionContextId,
          numeric = selector !== undefined && offered.has(key(s, selector)),
          unique =
            !!p.uniqueContextId &&
            [...offered.values()].some((v) => v.s === s && v.unique === p.uniqueContextId),
          use = ['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(m) && (numeric || unique);
        if (use) stage.stockSelectedRoot = true;
        let setup, keyForSetup;
        const cmd = component(m),
          r = routes.get(s),
          startup = cmd === 'auto-attach' || cmd === 'resume',
          samples = startup ? stage.setupRoutes : stage.pageSetup;
        if (cmd && (startup || (r?.label === 'page' && r.fixture === 'target'))) {
          if (samples.length < (startup ? 24 : 12)) {
            setup = {
              command: cmd,
              parent: r?.parent ?? null,
              route: s ? (r?.label ?? 'unknown') : 'browser',
              fixture: r?.fixture ?? null,
              result: 'pending',
              stages: [],
            };
            samples.push(setup);
            keyForSetup = JSON.stringify([cmd, s]);
            if (leg === 'guarded') pending.set(keyForSetup, setup);
          } else stage.overflow = true;
        }
        let result;
        try {
          result = await client.send(m, p, s);
        } catch (error) {
          if (setup) setup.result = errorKind(error);
          const code = (wireLabels.has(m) ? m : 'other') + ':' + errorKind(error);
          if (!stage.wireFailures.includes(code)) {
            if (stage.wireFailures.length < 12) stage.wireFailures.push(code);
            else stage.overflow = true;
          }
          throw error;
        } finally {
          if (keyForSetup && pending.get(keyForSetup) === setup) pending.delete(keyForSetup);
        }
        if (setup) setup.result = 'ack';
        if (m === 'Runtime.enable') stage.enableAck = true;
        if (use && !result?.exceptionDetails) stage.selectionAck = true;
        return result;
      },
    };
    try {
      const selection = (label) => {
        if (
          ![
            'opening-browser',
            'browser-connected',
            'candidate',
            'extra-session',
            'extra-session-failed',
            'target-info-matched',
            'target-info-other',
            'target-info-failed',
            'extra-detached',
            'extra-detach-failed',
            'waiting-target',
            'target-selected',
            'checking-published-page',
            'published-page-selected',
            'page-acquired',
            'candidate-deadline',
          ].includes(label)
        )
          return;
        if (!stage.selection.includes(label)) stage.selection.push(label);
      };
      const stock = await open({
        ...args,
        client: wrapped,
        rootContextDelivered: delivered,
        rootSelection: selection,
        pagePremise: (x) => {
          stage.pagePremise = {
            candidates: x.candidates,
            publicTargets: x.publicTargets,
            sessions: x.sessions,
            urlBound: x.urlBound,
            pageEnabled: x.pageEnabled,
            runtimeEnabled: x.runtimeEnabled,
            treeBound: x.treeBound,
            realmBound: x.realmBound,
            realmCandidates: x.realmCandidates,
            overflow: x.overflow,
          };
        },
      });
      stage.factory = 'connected';
      const page = new Proxy(stock.page, {
        get(target, k) {
          if (k === 'evaluate')
            return async (...a) => {
              stage.stockEvaluate = 'sent';
              try {
                const v = await target.evaluate(...a);
                stage.stockEvaluate = 'answered';
                return v;
              } catch (error) {
                stage.stockEvaluate = 'failed';
                throw error;
              }
            };
          const v = Reflect.get(target, k, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      return {
        ...stock,
        page,
        close: async () => {
          try {
            await stock.close();
          } finally {
            summarize();
          }
        },
      };
    } catch (error) {
      stage.factory = 'failed';
      summarize();
      throw error;
    }
  }
  return {
    placed,
    routeAudit,
    step: (leg, name, state) => {
      const stage = legs[leg];
      if (
        !Object.hasOwn(stage.operations, name) ||
        !['started', 'observed', 'mismatch', 'incomplete'].includes(state)
      )
        return;
      const selected =
        stage.selection.includes('published-page-selected') ||
        stage.selection.includes('page-acquired');
      if (
        state === 'observed' &&
        (stage.factory !== 'connected' || !selected || stage.operations[name] !== 'started')
      ) {
        stage.operations[name] = 'not-run';
        return;
      }
      stage.operations[name] = state;
    },
    audit,
    preflight,
    stock,
    snapshot: () => {
      refresh.control?.();
      refresh.guarded?.();
      return { control: { ...legs.control }, guarded: { ...legs.guarded } };
    },
  };
}
