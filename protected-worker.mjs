import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';

async function until(check, ms, step = 25) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, step));
  }
}

const kinds = {
  dedicated: {
    type: 'worker',
    path: '/worker.js',
    expression: (url) =>
      `(() => { window.__sliccW = new Worker(${JSON.stringify(url)}); return 'spawned'; })()`,
    exists: `typeof window.__sliccW === 'object' && window.__sliccW !== null`,
  },
  shared: {
    type: 'shared_worker',
    path: '/shared-worker.js',
    expression: (url) =>
      `(() => { window.__sliccW = new SharedWorker(${JSON.stringify(url)}); return 'spawned'; })()`,
    exists: `typeof window.__sliccW === 'object' && window.__sliccW !== null`,
  },
  service: {
    type: 'service_worker',
    path: '/sw.js',
    expression: (url) =>
      `(async()=>{ try { await navigator.serviceWorker.register(${JSON.stringify(url)},{scope:'/'}); return 'registered'; } catch(e){ return 'err:'+e.message; } })()`,
    exists: `(async()=>{ try { const r=await navigator.serviceWorker.getRegistration(); return !!(r&&String(r.scope||'').length); } catch { return false; } })()`,
  },
};

async function frameContext(reader, sessionId, frameId, budget) {
  const found = await until(
    () => {
      for (const event of reader.events) {
        if (event.sessionId !== sessionId) continue;
        if (event.method !== 'Runtime.executionContextCreated') continue;
        const context = event.params?.context;
        if (context?.auxData?.frameId === frameId && context.auxData?.isDefault) return context.id;
      }
      return null;
    },
    Math.min(budget, 1500)
  );
  if (found) return found;
  const worlds = await outcome(
    reader.send(
      'Page.createIsolatedWorld',
      { frameId, worldName: `slicc-pw-${frameId}` },
      sessionId
    )
  );
  if (!worlds.ok) return null;
  return worlds.result?.executionContextId ?? null;
}

async function framedEvaluate(reader, sessionId, pageUrl, budget, sessions, parent) {
  const from = reader.events.length;
  const framed = await outcome(
    reader.send(
      'Runtime.evaluate',
      {
        expression: `(() => { const f=document.createElement('iframe'); f.src=${JSON.stringify(pageUrl)}; document.body.append(f); return true; })()`,
        returnByValue: true,
      },
      sessionId
    )
  );
  if (!framed.ok || framed.result?.result?.value !== true)
    throw new Error(`protected worker iframe insert failed: ${framed.error?.message ?? 'unknown'}`);
  const iframeTarget = await until(async () => {
    const listed = await outcome(reader.send('Target.getTargets', {}));
    if (!listed.ok) return null;
    const candidates = listed.result.targetInfos.filter(
      (info) =>
        info.type === 'iframe' &&
        info.url === pageUrl &&
        info.targetId &&
        (!parent ||
          (info.parentFrameId
            ? info.parentFrameId === parent.id
            : reader.events
                .slice(from)
                .some((e) => ownerAttach(e, sessionId, info.targetId, 'iframe'))))
    );
    if (candidates.length > 1) throw Error('worker fixture iframe target is ambiguous');
    return candidates[0];
  }, budget);
  if (iframeTarget) {
    const attached = await outcome(
      reader.send('Target.attachToTarget', {
        targetId: iframeTarget.targetId,
        flatten: true,
      })
    );
    if (!attached.ok || !attached.result?.sessionId)
      throw new Error(
        `protected worker iframe attach failed: ${attached.error?.message ?? 'no session'}`
      );
    const iframeSession = attached.result.sessionId;
    sessions.push(iframeSession);
    await reader.send(
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'worker' }, { exclude: true }],
      },
      iframeSession
    );
    await outcome(reader.send('Runtime.runIfWaitingForDebugger', {}, iframeSession));
    await outcome(reader.send('Page.enable', {}, iframeSession));
    await outcome(reader.send('Runtime.enable', {}, iframeSession));
    const ready = await waitFor(async () => {
      const read = await outcome(
        reader.send(
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          iframeSession
        )
      );
      return read.ok && ['interactive', 'complete'].includes(read.result?.result?.value);
    }, budget);
    if (!ready) throw new Error('protected worker iframe document did not become ready');
    return {
      frameTargetId: iframeTarget.targetId,
      frameId: iframeTarget.targetId,
      readFrame: async () => (await pageFrameTree(reader, iframeSession, 'iframe'))?.frame,
      evaluate: (expression) =>
        reader.send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true },
          iframeSession
        ),
    };
  }
  const child = await until(async () => {
    const tree = await pageFrameTree(reader, sessionId, 'host page');
    if (!tree) return null;
    const children = (tree.childFrames ?? []).filter((node) => node.frame?.url === pageUrl);
    if (children.length > 1) throw Error('worker fixture frame is ambiguous');
    return children[0];
  }, budget);
  if (!child) throw new Error('protected worker iframe frame did not appear');
  const contextId = await frameContext(reader, sessionId, child.frame.id, budget);
  if (!contextId) throw new Error('protected worker iframe context missing');
  return {
    frameTargetId: undefined,
    frameId: child.frame.id,
    readFrame: async () =>
      (await pageFrameTree(reader, sessionId, 'host page'))?.childFrames?.find(
        (node) => node.frame.id === child.frame.id
      )?.frame,
    evaluate: (expression) =>
      reader.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, contextId },
        sessionId
      ),
  };
}

async function pageFrameTree(reader, sessionId, label) {
  const read = await outcome(reader.send('Page.getFrameTree', {}, sessionId));
  if (!read.ok)
    throw new Error(
      `Page.getFrameTree timed out on ${label} session ${sessionId}: ${read.error?.message ?? 'unknown'}`
    );
  return read.result?.frameTree;
}

export function workerProbeExpression(path, tag) {
  const tagged = `[?&]n=${String(tag).replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')}`;
  return `(() => { try { const href = String(self.location && self.location.href || ''); const tagged = new RegExp(${JSON.stringify(tagged)}).test(href); return (typeof WorkerGlobalScope === 'function' || tagged) && href.includes(${JSON.stringify(path)}); } catch { return false; } })()`;
}

const harnessProbeError = (error) => {
  const message = String(error?.message ?? error ?? '');
  if (
    /wasn't found|not allowed|refused|cannot find context|no target with given id|session closed|detached/i.test(
      message
    )
  )
    return false;
  return /timed out|timeout|ECONN|ENOTFOUND|EPIPE|socket hang up|fetch failed/i.test(message);
};

const probeMs = 3000;

export function probeHarnessIncomplete(side, incomplete) {
  if (side !== 'guarded' || !incomplete) return undefined;
  return incomplete;
}

async function probeSession(client, sessionId, path, tag) {
  await outcome(client.send('Runtime.runIfWaitingForDebugger', {}, sessionId));
  let timer;
  try {
    return await outcome(
      Promise.race([
        client.send(
          'Runtime.evaluate',
          { expression: workerProbeExpression(path, tag), returnByValue: true },
          sessionId
        ),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('CDP timed out: Runtime.evaluate')), probeMs);
        }),
      ])
    );
  } finally {
    clearTimeout(timer);
  }
}

export const persistentWorkerTypes = new Set(['shared_worker', 'service_worker']);
export const attachedWorkerTypes = new Set(['shared_worker', 'service_worker', 'worker']);

export function workerTypeForKind(kind) {
  return kinds[kind]?.type;
}

export async function releasePersistentWorkerSessions({
  client,
  reader,
  events,
  from = 0,
  tag,
  targets = [],
  attachSessions = [],
  types = attachedWorkerTypes,
  ownsTarget = () => true,
}) {
  const closer = reader ?? client;
  const seen = new Map();
  for (const event of events.slice(from)) {
    if (event.method !== 'Target.attachedToTarget') continue;
    const info = event.params?.targetInfo;
    if (!types.has(info?.type) || !ownsTarget(info.targetId, info)) continue;
    const sessionId = event.params?.sessionId;
    if (!sessionId || seen.has(sessionId)) continue;
    seen.set(sessionId, info?.targetId);
  }
  for (const [sessionId] of seen) {
    await outcome(client.send('Runtime.runIfWaitingForDebugger', {}, sessionId));
    await outcome(client.send('Target.detachFromTarget', { sessionId }));
  }
  const listed = await outcome(closer.send('Target.getTargets', {}));
  const byId = new Map((listed.result?.targetInfos ?? []).map((info) => [info.targetId, info]));
  for (const targetId of new Set(targets)) {
    if (!ownsTarget(targetId, byId.get(targetId)) || byId.get(targetId)?.type === 'iframe')
      continue;
    await outcome(closer.send('Target.closeTarget', { targetId }));
  }
  for (const info of listed.result?.targetInfos ?? []) {
    if (
      ownsTarget(info.targetId, info) &&
      types.has(info.type) &&
      typeof info.url === 'string' &&
      tag &&
      info.url.includes(tag)
    )
      await outcome(closer.send('Target.closeTarget', { targetId: info.targetId }));
  }
  for (const session of attachSessions)
    await outcome(
      client.send(
        'Target.setAutoAttach',
        { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
        session
      )
    );
}

export async function leftoverPersistentWorker(reader, { type, url, targetId } = {}) {
  if (!type && !url && !targetId) return undefined;
  const listed = await outcome(reader.send('Target.getTargets', {}));
  if (!listed.ok) return undefined;
  return (listed.result?.targetInfos ?? []).find((info) => {
    if (type && info.type !== type) return false;
    if (!url && !targetId) return true;
    if (targetId && info.targetId === targetId) return true;
    if (url && info.url === url) return true;
    return false;
  });
}

export async function probeWorkerSessions({ client, sessions, path, tag, detached = () => false }) {
  const ids = [...new Set(sessions.filter(Boolean))];
  if (!ids.length) return { reachable: false, probed: 0, sessions: [], probedIds: [] };
  let reachable = false;
  let probed = 0;
  let harnessErrors = 0;
  const probedIds = [];
  for (const sessionId of ids) {
    if (detached(sessionId)) {
      probedIds.push(sessionId);
      continue;
    }
    probed++;
    let out;
    try {
      out = await probeSession(client, sessionId, path, tag);
    } catch (error) {
      probedIds.push(sessionId);
      if (harnessProbeError(error)) harnessErrors++;
      continue;
    }
    probedIds.push(sessionId);
    if (!out.ok) {
      if (harnessProbeError(out.error)) harnessErrors++;
      continue;
    }
    if (out.result?.result?.value === true) reachable = true;
  }
  if (reachable) return { reachable: true, probed, sessions: ids, probedIds };
  if (harnessErrors > 0)
    return {
      reachable: false,
      probed,
      sessions: ids,
      probedIds,
      incomplete: 'probeSessions harness error without a reachable worker',
    };
  return { reachable: false, probed, sessions: ids, probedIds };
}

async function spawnContext(reader, kind, lifecycle) {
  if (!(kind === 'shared' || kind === 'service'))
    return { browserContextId: undefined, ownsContext: false };
  if (lifecycle)
    return { browserContextId: await lifecycle.allocate(reader, 'worker'), ownsContext: true };
  const opened = await outcome(reader.send('Target.createBrowserContext', {}));
  if (!opened.ok || !opened.result?.browserContextId)
    throw new Error(
      `protected worker context failed: ${opened.error?.message ?? 'no browserContextId'}`
    );
  return { browserContextId: opened.result.browserContextId, ownsContext: true };
}

const ownerAttach = (event, session, target, type) =>
  event.method === 'Target.attachedToTarget' &&
  event.sessionId === session &&
  !!event.params?.sessionId &&
  event.params.targetInfo?.targetId === target &&
  event.params.targetInfo.type === type;

const sameDocument = (frame, id, loader, url) =>
  !!id &&
  !!loader &&
  frame?.id === id &&
  frame.loaderId === loader &&
  frame.url === url &&
  !frame.unreachableUrl;

const blockedByClient = 'net::ERR_BLOCKED_BY_CLIENT';
const positiveId = (id) => typeof id === 'string' && id.length > 0;
const documentRequest = (event) =>
  event.method === 'Network.requestWillBeSent' && event.params?.type === 'Document';

function witnessedHostBlock(events, url, navigation, parent) {
  const hits = events.filter((e) => documentRequest(e) && e.params.request?.url === url);
  if (hits.length !== 1) return false;
  const hit = hits[0];
  const { frameId, loaderId, requestId, redirectResponse } = hit.params;
  if (![frameId, loaderId, requestId].every(positiveId) || redirectResponse) return false;
  if (navigation) {
    if (frameId !== navigation.frameId || loaderId !== navigation.loaderId) return false;
  } else {
    const attached = events.filter(
      (e) => e.method === 'Page.frameAttached' && e.params?.frameId === frameId
    );
    if (
      !positiveId(parent) ||
      frameId === parent ||
      attached.length !== 1 ||
      attached[0].params.parentFrameId !== parent ||
      events.indexOf(attached[0]) >= events.indexOf(hit)
    )
      return false;
  }
  if (
    events.some(
      (e) =>
        e !== hit &&
        documentRequest(e) &&
        (e.params.frameId === frameId || e.params.requestId === requestId)
    )
  )
    return false;
  const terminal = events.filter(
    (e) =>
      ['Network.loadingFinished', 'Network.loadingFailed'].includes(e.method) &&
      e.params?.requestId === requestId
  );
  if (
    terminal.length !== 1 ||
    terminal[0].method !== 'Network.loadingFailed' ||
    terminal[0].params.type !== 'Document' ||
    terminal[0].params.errorText !== blockedByClient ||
    events.indexOf(terminal[0]) <= events.indexOf(hit)
  )
    return false;
  return !events.some(
    (e) =>
      (e.method === 'Page.frameDetached' &&
        (e.params?.frameId === frameId || (parent && e.params?.frameId === parent))) ||
      (e.method === 'Page.frameNavigated' &&
        ((parent && e.params?.frame?.id === parent) ||
          (e.params?.frame?.id === frameId &&
            !(
              e.params.frame.loaderId === loaderId &&
              e.params.frame.url === 'chrome-error://chromewebdata/' &&
              e.params.frame.unreachableUrl === url
            ))))
  );
}

async function readyEvaluate(
  reader,
  sessionId,
  pageUrl,
  hostUrl,
  budget,
  sessions,
  pin,
  onHostBlocked,
  beforeNavigate
) {
  await reader.send('Page.enable', {}, sessionId);
  await reader.send('Runtime.enable', {}, sessionId);
  const network = onHostBlocked && (await outcome(reader.send('Network.enable', {}, sessionId))).ok;
  const observeBlock = (from, navigation, parent) => {
    if (
      network &&
      witnessedHostBlock(
        reader.events.slice(from).filter((e) => e.sessionId === sessionId),
        pageUrl,
        navigation,
        parent
      )
    )
      onHostBlocked();
  };
  await beforeNavigate?.();
  const from = reader.events.length;
  const nav = await outcome(reader.send('Page.navigate', { url: hostUrl ?? pageUrl }, sessionId));
  if (pin && nav.result?.errorText === blockedByClient) {
    if (!hostUrl) observeBlock(from, nav.result);
    throw Error('worker host Document navigation returned net::ERR_BLOCKED_BY_CLIENT');
  }
  if (!nav.ok || nav.result?.errorText)
    throw new Error(
      `protected worker page navigate failed: ${nav.error?.message ?? nav.result?.errorText ?? 'unknown'}`
    );
  const loaded = await waitFor(async () => {
    const read = await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
        sessionId
      )
    );
    return read.ok && ['interactive', 'complete'].includes(read.result?.result?.value);
  }, budget);
  if (!loaded) throw new Error('protected worker page did not become ready');
  await outcome(
    reader.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId
    )
  );
  const root = async () => (await pageFrameTree(reader, sessionId, 'host page'))?.frame;
  const currentRoot = async () =>
    sameDocument(await root(), nav.result.frameId, nav.result.loaderId, hostUrl ?? pageUrl);
  if (pin && !(await waitFor(currentRoot, budget)))
    throw Error('worker host document not witnessed');
  if (hostUrl) {
    const inserted = reader.events.length;
    let frame;
    try {
      frame = await framedEvaluate(
        reader,
        sessionId,
        pageUrl,
        budget,
        sessions,
        pin && { id: nav.result.frameId }
      );
    } catch (error) {
      if (network && (await outcome(currentRoot())).result === true)
        observeBlock(inserted, undefined, nav.result.frameId);
      throw error;
    }
    if (!pin) return frame;
    const loader = (await frame.readFrame())?.loaderId;
    const current = async () => {
      const child = await frame.readFrame();
      return (
        (await currentRoot()) &&
        child?.parentId === nav.result.frameId &&
        sameDocument(child, frame.frameId, loader, pageUrl)
      );
    };
    if (!(await current())) throw Error('worker frame document not witnessed');
    return { ...frame, current };
  }
  return {
    current: currentRoot,
    frameTargetId: undefined,
    frameId: undefined,
    evaluate: (expression) =>
      reader.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sessionId
      ),
  };
}

function describeTargets(infos) {
  return (infos ?? [])
    .map((info) => {
      const parts = [
        info.type,
        `url=${String(info.url ?? '')}`,
        info.openerId ? `openerId=${info.openerId}` : 'openerId=',
        info.parentId ? `parentId=${info.parentId}` : 'parentId=',
        info.openerFrameId ? `openerFrameId=${info.openerFrameId}` : null,
      ].filter((part) => part !== null);
      return parts.join(',');
    })
    .join(' | ');
}

export function pickSpawnedWorker(
  infos,
  { type, path, tag, url, beforeIds, owners, attached, requireAttachment }
) {
  const matches = (infos ?? []).filter((info) => {
    if (info.type !== type || !info.targetId || beforeIds.has(info.targetId)) return false;
    const lineage = [info.parentId, info.parentFrameId, info.openerId, info.openerFrameId].filter(
      Boolean
    );
    if (lineage.some((id) => !owners?.has(id))) return false;
    if (info.url === '')
      return type === 'worker' && (attached ? attached(info.targetId) : lineage.length > 0);
    if (requireAttachment && !attached(info.targetId)) return false;
    if (url) return info.url === url;
    if (!URL.canParse(info.url)) return false;
    const script = new URL(info.url);
    return script.pathname === path && script.searchParams.get('n') === tag;
  });
  return matches.length === 1 ? matches[0] : null;
}

const listedTargets = {
  filter: [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}],
};

async function spawnAndFind(
  reader,
  spec,
  kind,
  pageUrl,
  tag,
  budget,
  notes,
  owners,
  evaluate,
  ownerSession,
  pin,
  beat
) {
  const beforeListed = await outcome(reader.send('Target.getTargets', listedTargets));
  if (!Array.isArray(beforeListed.result?.targetInfos))
    throw Error('worker baseline not witnessed');
  const beforeInfos = beforeListed.result.targetInfos;
  const beforeIds = new Set(beforeInfos.map((info) => info.targetId).filter(Boolean));
  const script = new URL(spec.path, pageUrl);
  script.searchParams.set('n', tag);
  if (beat) script.searchParams.set('beat', '1');
  const from = reader.events.length;
  const find = async () => {
    const listed = await outcome(reader.send('Target.getTargets', listedTargets));
    return pickSpawnedWorker(listed.result?.targetInfos, {
      type: spec.type,
      url: script.href,
      beforeIds,
      owners,
      attached: (id) =>
        reader.events.slice(from).some((e) => ownerAttach(e, ownerSession, id, spec.type)),
      requireAttachment: pin,
    });
  };
  const spawn = await outcome(evaluate(spec.expression(script.href)));
  const value = spawn.result?.result?.value;
  if (!spawn.ok || (kind === 'service' ? value !== 'registered' : value !== 'spawned'))
    throw new Error(`protected worker spawn failed: ${spawn.error?.message ?? value ?? 'unknown'}`);
  const found = await until(find, budget);
  if (found) return { found, find };
  const afterListed = await outcome(reader.send('Target.getTargets', listedTargets));
  notes.push(
    `protected worker ${kind} getTargets before: ${describeTargets(beforeInfos) || '(none)'}`
  );
  notes.push(
    `protected worker ${kind} getTargets after: ${describeTargets(afterListed.result?.targetInfos) || '(none)'}`
  );
  throw new Error(`protected ${kind} worker target did not appear`);
}

export async function prepareWorkerHost({
  reader,
  kind,
  pageUrl,
  hostUrl,
  tag,
  context,
  ownedContexts,
  contextLifecycle,
  pin = false,
  beat = false,
  onCreate,
  onHostBlocked,
  beforeNavigate,
  notes = [],
  budget = 5000,
}) {
  const spec = kinds[kind];
  if (!spec) throw new Error(`unknown protected worker kind ${kind}`);
  if (!reader) throw new Error('protected worker needs an unguarded observer');
  const { browserContextId, ownsContext } = await spawnContext(reader, kind, contextLifecycle);
  const hostContext = browserContextId ?? (ownedContexts?.has(context) ? context : undefined);
  let pageTargetId;
  let sessionId;
  const sessions = [];
  const close = async () => {
    for (const sid of sessions)
      await outcome(reader.send('Target.detachFromTarget', { sessionId: sid }));
    if (sessionId) await outcome(reader.send('Target.detachFromTarget', { sessionId }));
  };
  const abort = async () => {
    if (ownsContext && contextLifecycle)
      await contextLifecycle.dispose(reader, { browserContextId });
    else if (ownsContext)
      await outcome(reader.send('Target.disposeBrowserContext', { browserContextId }));
    else if (pageTargetId && !onCreate)
      await outcome(reader.send('Target.closeTarget', { targetId: pageTargetId }));
  };
  try {
    const created = await createObserverTarget(
      reader,
      {
        url: 'about:blank',
        background: true,
        ...(hostContext ? { browserContextId: hostContext } : {}),
      },
      notes
    );
    pageTargetId = created.targetId;
    onCreate?.(pageTargetId);
    ({ sessionId } = await reader.send('Target.attachToTarget', {
      targetId: pageTargetId,
      flatten: true,
    }));
    const { evaluate, frameTargetId, frameId, current } = await readyEvaluate(
      reader,
      sessionId,
      pageUrl,
      hostUrl,
      budget,
      sessions,
      pin,
      onHostBlocked,
      beforeNavigate && (() => beforeNavigate(pageTargetId, sessionId))
    );
    const owners = new Set([pageTargetId, frameTargetId, frameId].filter(Boolean));
    const observerSessions = new Set([sessionId, ...sessions]);
    let witnessed;
    return {
      owner: frameTargetId ?? pageTargetId,
      observerSessions,
      close,
      present: async () => Boolean(witnessed && (await witnessed())),
      async start() {
        if (pin && !(await current())) throw Error('worker host document changed');
        const { found, find } = await spawnAndFind(
          reader,
          spec,
          kind,
          pageUrl,
          tag,
          budget,
          notes,
          owners,
          evaluate,
          sessions.at(-1) ?? sessionId,
          pin,
          beat
        );
        witnessed = async () =>
          (!pin || (await current())) && (await find())?.targetId === found.targetId;
        const exists = await outcome(evaluate(spec.exists));
        if (exists.result?.result?.value !== true || !(await witnessed()))
          throw new Error(`protected ${kind} worker existence check failed`);
        notes.push(
          `protected worker ${kind}${hostUrl ? ' framed' : ''}: page ${pageTargetId}, worker ${found.targetId}, url ${found.url ?? ''}`
        );
        return {
          exists: true,
          pageTargetId,
          workerTargetId: found.targetId,
          workerUrl: found.url,
          type: spec.type,
          framed: Boolean(hostUrl),
          ...(beat
            ? {
                beatUrl: new URL(`/data?n=${encodeURIComponent(`worker-beat-${tag}`)}`, pageUrl)
                  .href,
              }
            : {}),
          ...(ownsContext ? { browserContextId } : {}),
        };
      },
      abort,
    };
  } catch (error) {
    await close();
    await abort();
    throw error;
  }
}

export async function protectedWorker({ onStarted, ...options }) {
  const host = await prepareWorkerHost(options);
  try {
    const started = await host.start();
    onStarted?.(host);
    return started;
  } catch (error) {
    await host.abort();
    throw error;
  } finally {
    await host.close();
  }
}
