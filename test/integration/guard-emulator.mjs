import { unclosableShape } from '../../close-protected-shape.mjs';
import { outcome, parseURL } from '../../guard-driver.mjs';
import { protectedOrigins } from '../../protected.mjs';
import { redactProtectedURLs } from '../../redirect-redaction.mjs';
import { applyCookiePlant } from './cookie-plant-emulator.mjs';
import { explicitAttachGuard } from './explicit-attach-emulator.mjs';
import {
  bindReply,
  bounded,
  checkedTabStartup,
  deferAttachNotice,
  firstAttachNotice,
  foreignPlacement,
  guardedRoutes,
  noteSession,
  preserveReply,
  publishedTab,
  readyAttachNotices,
  recordedReply,
  recordRoute,
  releaseRoute,
  tabStartup,
} from './failed-child-placement.mjs';
import { publicReplies } from './failed-child-publication.mjs';
import { closeMixedPage, mixedPageAdapter, mixedRouteBook } from './mixed-page-emulator.mjs';
import { projectTargetInfo, redactPageEvent, sealedEventFilter } from './page-event-redaction.mjs';
import { recoveryFetch } from './sealed-fetch.mjs';
import { originReadEvidence, sealedTraffic } from './sealed-traffic.mjs';
import { sealedTreeReader, treeRead } from './sealed-tree-reader.mjs';
import { applySignInHold, createSignInHoldState, isSignInHeld } from './sign-in-hold-emulator.mjs';

const pause = (ms) =>
  typeof ms?.then === 'function' ? ms : new Promise((resolve) => setTimeout(resolve, ms));

async function listingDecision(check) {
  try {
    return await check();
  } catch (error) {
    if (
      /^(?:No target with given id found|No target with given id|Target closed)\.?$/.test(
        error?.cdp?.message ?? error.message
      )
    )
      return true;
    throw error;
  }
}

function protectedOrigin(catalog, origin) {
  return typeof origin === 'string' && catalog?.url(origin, { readOnly: true });
}

async function pageDecision(reader, catalog, info, observed, targetURLOnly, inspectSealed) {
  if (targetURLOnly) return catalog.target(info);
  let frame = observed;
  if (inspectSealed && !frame && info.type === 'page' && catalog.target(info)) {
    const attached = await outcome(
      reader.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
    );
    if (attached.result?.sessionId) {
      try {
        const tree = await outcome(
          timedSend(
            reader,
            'Page.getFrameTree',
            {},
            attached.result.sessionId,
            1500,
            'classify unobserved page'
          )
        );
        const root = tree.result?.frameTree?.frame;
        if (root && root.unreachableUrl === info.url && !root.parentId && catalog.sealed(root))
          frame = root;
      } finally {
        await outcome(
          reader.send('Target.detachFromTarget', { sessionId: attached.result.sessionId })
        );
      }
    }
  }
  return catalog.target({
    ...info,
    documentURL: frame?.url,
    securityOrigin: frame?.securityOrigin,
    unreachableUrl: frame?.unreachableUrl,
  });
}

async function readIframeDecision(unguarded, catalog, info, options, frameBlocked) {
  if (!catalog || info?.type !== 'iframe') return false;
  if (options.overblockOrdinaryFrames) return true;
  const inheriting = typeof info.url === 'string' && catalog.inheriting(info.url);
  const deadline = performance.now() + (options.childReadBudget ?? 1500);
  const detach = (r) =>
    void unguarded.send('Target.detachFromTarget', { sessionId: r.sessionId }).catch(() => {});
  const attached = await bounded(
    deadline,
    () => unguarded.send('Target.attachToTarget', { targetId: info.targetId, flatten: true }),
    detach
  ).catch(() => null);
  const known = options.sealedChildren.get(info.targetId);
  const unresolved = () => {
    if (inheriting) options.originReads.unplaced(info);
    return inheriting || !!known || catalog.target(info);
  };
  if (!attached?.sessionId) return unresolved();
  try {
    const read = (method, params) =>
      bounded(deadline, () => unguarded.send(method, params, attached.sessionId)).catch(() => null);
    const tree = await read('Page.getFrameTree', {});
    const frame = tree?.frameTree?.frame;
    const committed = frame && (frame.url || frame.loaderId);
    if (committed && inheriting && catalog.inheriting(frame.url)) {
      const own = await read('Runtime.evaluate', {
        expression: 'self.origin',
        returnByValue: true,
      });
      const ok = !own?.exceptionDetails && typeof own?.result?.value === 'string';
      if (known || !ok || options.originReads.read(frame) === 'failed') {
        if (!frame.id || !frame.loaderId) return unresolved();
        const again = await read('Page.getFrameTree', {});
        const current = again?.frameTree?.frame;
        if (
          current?.id !== frame.id ||
          current.loaderId !== frame.loaderId ||
          current.url !== frame.url
        )
          return unresolved();
      }
      const verified =
        ok &&
        (!known ||
          known.loaderId !== frame.loaderId ||
          !['', 'null', '://', 'about://'].includes(own.result.value));
      options.originReads.placed(info.targetId);
      options.originReads.record(frame, verified, info.parentId ?? info.parentFrameId ?? null);
      const originRead = options.originReads.read(frame) ?? (ok ? 'ok' : 'failed');
      const facts = {
        ...frame,
        type: 'iframe',
        originRead,
        contextOrigin: ok ? own.result.value : undefined,
      };
      const classification = catalog.frameClass(facts);
      if (originRead === 'failed' && classification.sealed) {
        options.sealedChildren.set(info.targetId, {
          ...frame,
          type: 'page',
          observedParentId: frame.parentId,
          parentId: undefined,
          originRead,
        });
        frameBlocked.set(frame.id, true);
        return false;
      }
      options.sealedChildren.delete(info.targetId);
      frameBlocked.set(frame.id, classification.protected);
      return classification.protected;
    }
    if (!frame || (!committed && inheriting)) return unresolved();
    options.originReads.placed(info.targetId);
    options.sealedChildren.delete(info.targetId);
    const blocked = catalog.frame({
      ...frame,
      url: info.url,
      documentURL: frame.url,
      originRead: options.originReads.read(frame) ?? frame.originRead,
      type: 'iframe',
    });
    frameBlocked.set(tree.frameTree.frame.id, blocked);
    return blocked;
  } finally {
    detach(attached);
  }
}

function privilegedDocument(catalog, rules, url) {
  return (
    rules.protectedSchemes?.includes(parseURL(url)?.protocol.slice(0, -1)) &&
    protectedOrigin(catalog, url)
  );
}

async function checkBrowserPage(reader, catalog, rules, tree, sessionId) {
  const check = (node) =>
    privilegedDocument(catalog, rules, node.frame?.url) || (node.childFrames ?? []).some(check);
  if (!rules.schemeExceptions?.includes(tree?.frame?.url?.replace(/\/$/, ''))) return;
  if (check(tree)) throw new Error('slicc: refused: protected browser frame');
  const start = reader.events.length;
  const auto = { autoAttach: true, flatten: true, waitForDebuggerOnStart: false };
  try {
    await reader.send('Target.setAutoAttach', auto, sessionId);
    const blocked = reader.events
      .slice(start)
      .some(
        (event) =>
          event.sessionId === sessionId &&
          event.method === 'Target.attachedToTarget' &&
          event.params.targetInfo.type === 'iframe' &&
          privilegedDocument(catalog, rules, event.params.targetInfo.url)
      );
    if (blocked) throw new Error('slicc: refused: protected out-of-process browser frame');
  } finally {
    await reader.send('Target.setAutoAttach', { ...auto, autoAttach: false }, sessionId);
  }
}

async function includeErrorDocuments(reader, tree, catalog, errorURL) {
  const nodes = new Map();
  const index = (node) => {
    nodes.set(node.frame.id, node);
    for (const child of node.childFrames ?? []) index(child);
  };
  index(tree);
  const listed = await reader.send('Target.getTargets').catch(() => null);
  for (const info of listed?.targetInfos ?? []) {
    if (info.type !== 'iframe' || nodes.has(info.targetId)) continue;
    const attach = await reader
      .send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
      .catch(() => null);
    if (!attach?.sessionId) continue;
    try {
      const child = await timedSend(
        reader,
        'Page.getFrameTree',
        {},
        attach.sessionId,
        1500,
        'read error document'
      ).catch(() => null);
      const frame = child?.frameTree?.frame;
      const parent =
        nodes.get(info.parentFrameId) ?? nodes.get(info.parentId) ?? nodes.get(frame?.parentId);
      if (
        parent &&
        frame?.url === errorURL &&
        frame.unreachableUrl &&
        !nodes.has(frame.id) &&
        !protectedOrigin(catalog, frame.url)
      ) {
        const reported = { ...frame, parentId: parent.frame.id };
        const errorFrame = catalog.sealed(reported)
          ? sealedPlaceholder(reported, catalog)
          : redactProtectedURLs(reported, catalog);
        (parent.childFrames ??= []).push({ frame: errorFrame, childFrames: [] });
      }
    } finally {
      await reader.send('Target.detachFromTarget', { sessionId: attach.sessionId }).catch(() => {});
    }
  }
  return tree;
}

function sealedPlaceholder(frame, catalog) {
  const origin = catalog.frameClass({ ...frame, type: 'iframe' }).origin ?? '';
  return {
    id: frame.id,
    parentId: frame.parentId,
    ...(frame.loaderId ? { loaderId: frame.loaderId } : {}),
    url:
      frame.originRead === 'failed' && catalog.inheriting(frame.url)
        ? (frame.url ?? '').split(/[?#]/)[0]
        : frame.url,
    securityOrigin: '',
    ...(frame.unreachableUrl ? { unreachableUrl: origin } : {}),
  };
}

function rewriteIframeInfo(info, options) {
  if (options.redactIframeUrlKeepId) return { ...info, url: '', title: '' };
  return info;
}

function frameProtection(tree, catalog, options, ids = new Map(), nested = false) {
  if (tree?.frame) {
    ids.set(
      tree.frame.id,
      Boolean(
        catalog?.frame(
          nested || tree.frame.parentId ? { ...tree.frame, type: 'iframe' } : tree.frame
        ) ||
          (options.overblockOrdinaryFrames && nested)
      )
    );
    for (const child of tree.childFrames ?? []) frameProtection(child, catalog, options, ids, true);
  }
  return ids;
}

function scrubFrameTree(tree, ids, options, catalog) {
  const children = (tree.childFrames ?? []).flatMap((child) => {
    const visible = scrubFrameTree(child, ids, options, catalog);
    const facts = {
      ...child.frame,
      type: 'iframe',
      originRead: options.originReads?.read(child.frame) ?? child.frame.originRead,
    };
    if (catalog?.sealed(facts))
      return [
        {
          frame: sealedPlaceholder(facts, catalog),
          childFrames: facts.originRead === 'failed' ? [] : visible.childFrames,
        },
      ];
    if (!ids.get(child.frame.id)) return [visible];
    if (!options.bareFrameNodes) return visible.childFrames;
    const origin = child.frame.securityOrigin;
    return [
      {
        frame: {
          id: child.frame.id,
          parentId: child.frame.parentId,
          url: origin,
          name: '',
          ...options.bareFrameFields,
        },
        childFrames: visible.childFrames,
      },
    ];
  });
  const frame =
    tree.frame.url === options.protectedOrigins.errorPage?.url &&
    protectedOrigin(catalog, tree.frame.unreachableUrl)
      ? { ...tree.frame, unreachableUrl: parseURL(tree.frame.unreachableUrl)?.origin ?? '' }
      : tree.frame;
  return { ...tree, frame, childFrames: children };
}

function pageFrameEventName(method) {
  return [
    'Page.frameAttached',
    'Page.frameStartedLoading',
    'Page.frameNavigated',
    'Page.frameRequestedNavigation',
    'Page.lifecycleEvent',
    'Page.navigatedWithinDocument',
  ].includes(method);
}

function emitProtectedIframeLeak(event, options, ctx) {
  const info = event.params?.targetInfo;
  const publish = (exposed) => {
    if (ctx.mentions(exposed) || ctx.hidden(exposed)) return;
    ctx.messages.push(JSON.stringify(exposed));
    ctx.events.push(exposed);
    for (const waiter of ctx.waiters)
      if (waiter.pred(exposed)) {
        ctx.waiters.delete(waiter);
        waiter.resolve(exposed);
      }
  };
  if (options.leakTargetDestroyed && info?.targetId) {
    if (!ctx.destroyedIds.has(info.targetId)) {
      ctx.destroyedIds.add(info.targetId);
      publish(
        ctx.sanitize({
          method: 'Target.targetDestroyed',
          params: { targetId: info.targetId },
        })
      );
    }
    return 'skip';
  }
  if (options.leakAttachedToTarget) {
    if (!info?.targetId || ctx.destroyedIds.has(`attached:${info.targetId}`)) return 'skip';
    ctx.destroyedIds.add(`attached:${info.targetId}`);
    publish(
      ctx.sanitize({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: event.params?.sessionId ?? `leak-${info.targetId}`,
          targetInfo: rewriteIframeInfo(info, options),
          waitingForDebugger: false,
        },
      })
    );
    return event.method === 'Target.attachedToTarget' ? 'attached' : 'skip';
  }
  if (!options.leakIframeEvents && !options.redactIframeUrlKeepId) return 'skip';
  publish(
    ctx.sanitize({
      ...event,
      params: {
        ...event.params,
        targetInfo: rewriteIframeInfo(
          options.redactIframeUrlKeepId ? info : ctx.redactInfo(info),
          options
        ),
      },
    })
  );
  return event.method === 'Target.attachedToTarget' ? 'attached' : 'skip';
}

function retireObserver(event, shields, frames) {
  if (event.method === 'Target.detachedFromTarget') {
    const sid = event.params.sessionId,
      owner = shields.get(sid);
    if (owner) {
      shields.delete(sid);
      frames.delete(owner.targetId);
    }
  } else if (event.method === 'Page.frameDetached') {
    const owner = shields.get(event.sessionId);
    if (owner && frames.get(owner.targetId)?.id === event.params.frameId)
      frames.delete(owner.targetId);
  }
}

function ownFrames(unguarded, catalog, options, currentFrame) {
  const sealedEvent = sealedEventFilter(catalog, options.originReads.read);
  const frameBlocked = new Map();
  const withheldTargets = new Set();
  const withheldSessions = new Set();
  const blockedContexts = new Set();
  const ancestorMutant = async (info) => {
    const { targetInfos } = await unguarded.send('Target.getTargets');
    const byId = new Map(targetInfos.map((item) => [item.targetId, item]));
    const seen = new Set();
    for (
      let owner = byId.get(info.parentId);
      owner && !seen.has(owner.targetId);
      owner = byId.get(owner.parentId)
    ) {
      seen.add(owner.targetId);
      if (protectedOrigin(catalog, owner.url)) return true;
    }
    return false;
  };
  const protectedIframe = async (info) => {
    if (info?.type !== 'iframe' || (options.extensionFrames && catalog?.extensionFrame(info.url)))
      return false;
    let blocked =
      (options.ancestorRuleMutant && (await ancestorMutant(info))) ||
      (await readIframeDecision(unguarded, catalog, info, options, frameBlocked));
    if (
      !blocked &&
      (options.originReadFault || options.sealedChildren.size || options.originReads.unresolved)
    ) {
      const send = (...args) => unguarded.send(...args);
      const deadline = performance.now() + (options.childReadBudget ?? 1500);
      const path = await bounded(deadline, () => send('Target.getTargets', {}))
        .then((r) => foreignPlacement(send, info, r.targetInfos, deadline, options.originReads))
        .catch(() => null);
      blocked =
        !path ||
        path.frames
          .slice(0, -1)
          .some(
            (f) =>
              options.sealedChildren.has(f.targetId) ||
              f.originRead === 'failed' ||
              catalog.frameClass(f).sealed
          );
    }
    if (blocked) withheldTargets.add(info.targetId);
    else withheldTargets.delete(info.targetId);
    return blocked;
  };
  const settlePrivate = async (client, event) => {
    if (event.method !== 'Target.attachedToTarget') return;
    const sid = event.params.sessionId;
    withheldSessions.add(sid);
    if (event.params.waitingForDebugger)
      await outcome(client.send('Runtime.runIfWaitingForDebugger', {}, sid));
    await outcome(client.send('Target.detachFromTarget', { sessionId: sid }, event.sessionId));
  };
  const withhold = async (event, owner) => {
    if (withheldSessions.has(event.sessionId)) {
      if (event.method === 'Target.attachedToTarget' && event.params.sessionId)
        withheldSessions.add(event.params.sessionId);
      if (event.method === 'Target.detachedFromTarget')
        withheldSessions.delete(event.params.sessionId);
      return true;
    }
    if (
      event.method === 'Target.detachedFromTarget' &&
      withheldSessions.delete(event.params.sessionId)
    )
      return true;
    if (sealedEvent(event, () => currentFrame(owner))) return true;
    if (event.method === 'Target.targetDestroyed') {
      options.originReads.placed(event.params.targetId);
      options.sealedChildren.delete(event.params.targetId);
      return withheldTargets.delete(event.params.targetId);
    }
    const context = event.params?.context;
    const frame = event.params?.frame;
    const frameId = frame?.id ?? event.params?.frameId;
    if (catalog && event.method === 'Page.frameAttached' && !frameBlocked.has(frameId) && owner) {
      const attached = await unguarded
        .send('Target.attachToTarget', { targetId: owner, flatten: true })
        .catch(() => null);
      if (attached?.sessionId) {
        try {
          const tree = await unguarded
            .send('Page.getFrameTree', {}, attached.sessionId)
            .catch(() => null);
          frameProtection(tree?.frameTree, catalog, options, frameBlocked);
        } finally {
          await unguarded
            .send('Target.detachFromTarget', { sessionId: attached.sessionId })
            .catch(() => {});
        }
      }
    }
    if (event.method === 'Page.frameNavigated')
      frameBlocked.set(
        frameId,
        catalog?.frame(frame?.parentId ? { ...frame, type: 'iframe' } : frame) ||
          (options.overblockOrdinaryFrames && Boolean(frame?.parentId))
      );
    if (event.method === 'Runtime.executionContextCreated') {
      const key = `${event.sessionId}:${context.id}`;
      if (
        context.auxData?.isDefault &&
        (catalog?.frame({ url: 'about:blank', contextOrigin: context.origin }) ||
          (options.overblockOrdinaryFrames && frameBlocked.get(context.auxData.frameId)))
      ) {
        blockedContexts.add(key);
        return !options.leakProtectedFrameContexts && !options.refuseChildEnableLeakEvents;
      }
      blockedContexts.delete(key);
    }
    return (
      pageFrameEventName(event.method) &&
      frameBlocked.get(frameId) &&
      !options.leakProtectedFrameEvents &&
      !options.refuseChildEnableLeakEvents
    );
  };
  return { frameBlocked, protectedIframe, withhold, blockedContexts, settlePrivate };
}

function checkSealed(catalog, frame, method, params, traffic, sessionId) {
  if (traffic.refuses(method, params, sessionId))
    throw new Error(catalog.refusal('surface.protected'));
  frame = traffic.facts(frame);
  if (!frame || !catalog?.sealed(frame) || method === 'Page.getNavigationHistory') return;
  const input = {
    method,
    params,
    page: { frames: [{ ...frame, id: 'root', parentId: undefined }] },
  };
  const accept = (result) => {
    const verdict = catalog.reply({ ...input, result });
    if (verdict.action === 'refuse') throw new Error(catalog.refusal(verdict.reason));
    return verdict.result;
  };
  if (method === 'Network.emulateNetworkConditionsByRule') {
    const dispatch = catalog.command(input);
    if (dispatch.action === 'refuse') throw new Error(catalog.refusal(dispatch.reason));
  } else accept(method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'setup' } : {});
  return accept;
}

function childInfo(info, catalog, options, frame) {
  const child = options.sealedChildren.get(info.targetId);
  if (!child) return projectTargetInfo(info, catalog, frame);
  const origin = catalog.frameClass(child).origin ?? '';
  return {
    targetId: info.targetId,
    type: 'iframe',
    url: origin,
    title: origin,
    attached: info.attached,
    browserContextId: info.browserContextId,
  };
}

async function childEvent(e, catalog, options, sessions, client) {
  if (!e) return e;
  const owner = sessions.get(e.sessionId),
    child = options.sealedChildren.get(owner);
  if (!child) return e;
  if (
    e.method.startsWith('Target.') ||
    e.method.startsWith('Page.frame') ||
    e.method === 'Page.navigatedWithinDocument'
  )
    return null;
  const out = catalog.event({ method: e.method, params: e.params, page: { frames: [child] } });
  if (out.action === 'pass') return e;
  if (out.action === 'rewrite') return { ...e, params: out.params };
  if (out.action === 'internal' && e.method === 'Fetch.requestPaused')
    await outcome(
      client.send(
        'Fetch.failRequest',
        { requestId: e.params.requestId, errorReason: 'BlockedByClient' },
        e.sessionId
      )
    );
  if (out.action === 'internal' && e.method === 'Fetch.authRequired')
    await outcome(
      client.send(
        'Fetch.continueWithAuth',
        { requestId: e.params.requestId, authChallengeResponse: { response: 'CancelAuth' } },
        e.sessionId
      )
    );
  if (e.method === 'Page.screencastFrame')
    await outcome(
      client.send('Page.screencastFrameAck', { sessionId: e.params.sessionId }, e.sessionId)
    );
  return null;
}

async function childCommand(method, params, sid, run, catalog, options, sessions) {
  const owner = sessions.get(sid),
    child = options.sealedChildren.get(owner);
  const input = { method, params, page: { frames: child ? [child] : [] } };
  const denied = () => {
    throw Error(catalog.refusal('surface.protected'));
  };
  if (child && catalog.command(input).action !== 'allow') denied();
  const result = await run();
  const current = options.sealedChildren.get(owner);
  if (!child && !current) return result;
  if (
    !child ||
    !current ||
    current.id !== child.id ||
    current.loaderId !== child.loaderId ||
    sessions.get(sid) !== owner
  )
    denied();
  let measured = result;
  if (treeRead(method)) {
    const frame = result.frameTree?.frame;
    if (
      frame?.id !== current.id ||
      frame.loaderId !== current.loaderId ||
      (frame.parentId && frame.parentId !== current.observedParentId)
    )
      denied();
    measured = {
      frameTree: {
        frame: { ...frame, parentId: undefined },
        ...(method === 'Page.getResourceTree' ? { resources: [] } : {}),
      },
    };
  }
  const out = catalog.reply({ ...input, result: measured });
  if (out.action === 'refuse') denied();
  return preserveReply(result, out.result);
}

async function guardedNotice(event, client, sessions, options, catalog) {
  if (!options.originReadFault && !options.sealedChildren.size && !options.originReads.unresolved)
    return true;
  const info = event.params.targetInfo,
    parent = event.sessionId;
  if (event.method !== 'Target.attachedToTarget' || !['page', 'iframe'].includes(info?.type))
    return true;
  if (parent && !sessions.has(parent)) return false;
  return recordRoute(
    client,
    sessions,
    info.targetId,
    parent,
    sessions.get(parent),
    event.params,
    performance.now() + 1500,
    (c, f) => {
      if (c.targetInfo.type !== info.type || c.targetInfo.url !== info.url)
        throw Error('slicc: refused: changed attachment');
      const originRead = options.originReads.read(f);
      if (
        options.sealedChildren.has(info.targetId) ||
        originRead === 'failed' ||
        catalog?.frame({ ...f, originRead })
      )
        throw Error('slicc: refused: unavailable attachment');
      return firstAttachNotice(sessions, event);
    }
  ).catch(() => false);
}

function historyReply(catalog, frame, result) {
  if (!catalog) return result;
  const reply = catalog.reply({
    method: 'Page.getNavigationHistory',
    result,
    page: { frames: frame ? [{ ...frame, id: 'root', parentId: undefined }] : [] },
  });
  if (reply.action === 'refuse') throw new Error(catalog.refusal(reply.reason));
  return reply.result;
}

function currentWorlds(client, catalog, options) {
  const extensionContexts = new Map();
  const cutSessions = new Set();
  const foreignWorld = (context) =>
    !context.auxData?.isDefault && catalog?.foreignWorld(context.origin);
  let cursor = 0;
  const learnWorlds = () => {
    for (const event of client.events.slice(cursor)) {
      cursor++;
      const session = event.sessionId;
      const prefix = `${session}:`;
      if (
        event.method === 'Runtime.executionContextsCleared' ||
        (event.method === 'Page.frameNavigated' && !event.params.frame.parentId)
      ) {
        for (const key of extensionContexts.keys())
          if (key.startsWith(prefix)) extensionContexts.delete(key);
        cutSessions.delete(session);
      } else if (event.method === 'Runtime.executionContextDestroyed') {
        extensionContexts.delete(prefix + event.params.executionContextId);
      } else if (event.method === 'Runtime.executionContextCreated') {
        const context = event.params.context;
        if (foreignWorld(context)) {
          extensionContexts.set(prefix + context.id, context);
          if (options.cutExtensionWorlds) cutSessions.add(session);
        }
      }
    }
  };
  return { extensionContexts, cutSessions, learnWorlds, foreignWorld };
}

function workerOrigins(reader, client, catalog) {
  const facts = new Map();
  const inherited = new Map();
  const observe = (source) => {
    const sessions = new Map();
    const documents = new Map();
    let cursor = 0;
    return () => {
      for (const event of source.events.slice(cursor)) {
        cursor++;
        const { targetInfo: info, sessionId, context, targetId, frame } = event.params ?? {};
        const parent = sessions.get(event.sessionId);
        const attached = event.method === 'Target.attachedToTarget';
        if (info && attached) sessions.set(sessionId, info.targetId);
        if (info && ['page', 'iframe', 'webview'].includes(info.type)) {
          const current = documents.get(info.targetId);
          if (!current || (!attached && (current.url !== info.url || info.securityOrigin)))
            documents.set(info.targetId, info);
        }
        if (
          parent &&
          event.method === 'Page.frameNavigated' &&
          (frame.id === parent || !frame.parentId)
        )
          documents.set(parent, frame);
        if (info && ['worker', 'shared_worker', 'service_worker'].includes(info.type)) {
          if (attached && info.type === 'worker' && !info.url && documents.has(parent)) {
            const origin = catalog?.targetClass(documents.get(parent)).origin;
            if (origin) inherited.set(info.targetId, origin);
          }
          const own = facts.get(info.targetId) ?? {};
          for (const key of ['url', 'securityOrigin', 'contextOrigin'])
            if (info[key]) own[key] = info[key];
          facts.set(info.targetId, own);
        }
        const own = facts.get(parent);
        if (
          own &&
          event.method === 'Runtime.executionContextCreated' &&
          context.auxData?.isDefault !== false &&
          context.origin
        )
          own.contextOrigin = context.origin;
        if (
          documents.has(parent) &&
          event.method === 'Runtime.executionContextCreated' &&
          context.auxData?.isDefault &&
          context.auxData.frameId === parent
        )
          documents.set(parent, { ...documents.get(parent), contextOrigin: context.origin });
        if (event.method === 'Runtime.executionContextsCleared') {
          if (own) delete own.contextOrigin;
          if (documents.has(parent))
            documents.set(parent, { ...documents.get(parent), contextOrigin: undefined });
        }
        if (event.method === 'Target.detachedFromTarget') sessions.delete(sessionId);
        if (event.method === 'Target.targetDestroyed') {
          facts.delete(targetId);
          documents.delete(targetId);
          inherited.delete(targetId);
        }
      }
    };
  };
  const learnClient = observe(client),
    learnReader = observe(reader);
  return (info) => {
    learnReader();
    learnClient();
    const own = facts.get(info.targetId) ?? {};
    if (catalog.targetClass(info).protected || catalog.targetClass(own).protected) return true;
    return (
      info.type === 'worker' &&
      !info.url &&
      !own.url &&
      catalog.targetClass({ url: '', contextOrigin: inherited.get(info.targetId) }).protected
    );
  };
}

function protectedHostList(options) {
  if (!options.deriveProtectedHosts) return options.protectedHosts ?? [];
  if (options.protectedHosts?.length) return options.protectedHosts;
  const fromRules = options.protectedOrigins?.hosts ?? [];
  const fromExtra = (options.extraOrigins ?? [])
    .map((origin) => {
      try {
        return new URL(origin).host;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  return [...new Set([...fromRules, ...fromExtra])];
}

function emulatedGuardPlain(browser, options = {}) {
  const { client, unguarded } = browser;
  const hosts = protectedHostList(options);
  const catalog = options.protectedOrigins
    ? protectedOrigins(options.protectedOrigins, options.extraOrigins ?? [])
    : null;
  const traffic = sealedTraffic(catalog, client.events, options.originReads.read);
  const { frameBlocked, protectedIframe, withhold, blockedContexts, settlePrivate } = ownFrames(
    unguarded,
    catalog,
    options,
    (owner) => {
      learnFrames();
      return frames.get(owner);
    }
  );
  const pages = new Set();
  const shielded = new Set();
  const foreign = new Set();
  const children = new Set();
  const closed = new Set();
  const shields = new Map();
  const readyShields = new Map();
  const sessions = new Map();
  const tabSessions = new Map();
  const privateTabPages = new Set();
  const leakedSessions = new Set();
  const frames = new Map();
  const navigating = new Set();
  const navigationURLs = new Map();
  const observerSessions = new Map();
  const targetBlocked = new Map();
  let frameCursor = 0;
  let liveResourceTreeReads = 0;
  const ownerOf = (sessionId) =>
    shields.get(sessionId)?.targetId ?? observerSessions.get(sessionId);
  const markPending = (targetId, url) => {
    if (!targetId) return;
    navigating.add(targetId);
    if (url !== undefined) navigationURLs.set(targetId, url);
  };
  const clearPending = (targetId) => {
    navigating.delete(targetId);
    navigationURLs.delete(targetId);
  };
  const learnFrames = () => {
    for (const event of unguarded.events.slice(frameCursor)) {
      frameCursor++;
      retireObserver(event, shields, frames);
      if (event.method === 'Target.attachedToTarget') {
        observerSessions.set(event.params.sessionId, event.params.targetInfo.targetId);
        continue;
      }
      if (event.method === 'Target.detachedFromTarget') {
        observerSessions.delete(event.params.sessionId);
        continue;
      }
      const targetId = ownerOf(event.sessionId);
      const owner = shields.get(event.sessionId);
      if (
        event.method === 'Fetch.requestPaused' &&
        event.params.resourceType === 'Document' &&
        targetId
      ) {
        markPending(targetId, event.params.request?.url ?? '');
        continue;
      }
      if (
        event.method === 'Page.frameStartedNavigating' &&
        targetId &&
        !['sameDocument', 'historySameDocument'].includes(event.params.navigationType)
      ) {
        const frame = frames.get(targetId);
        if (!frame || event.params.frameId === frame.id)
          markPending(targetId, event.params.url ?? '');
        continue;
      }
      if (!owner || !catalog) continue;
      if (event.method === 'Page.frameNavigated' && !event.params.frame.parentId) {
        const f = event.params.frame;
        frames.set(owner.targetId, f);
        clearPending(owner.targetId);
      }
      if (
        event.method === 'Page.frameStoppedLoading' &&
        event.params.frameId === frames.get(owner.targetId)?.id
      )
        clearPending(owner.targetId);
    }
  };
  const redactInfo = (info) => {
    if (
      options.extensionFrames &&
      !options.exposeExtensionFrames &&
      catalog?.extensionFrame(info.url)
    )
      return { ...info, url: '', title: '' };
    learnFrames();
    return childInfo(info, catalog, options, frames.get(info.targetId));
  };
  const recovery = recoveryFetch(
    catalog,
    client,
    unguarded,
    frames,
    sessions,
    learnFrames,
    options.signInHeld,
    options.admitProtectedNavigation,
    shields,
    options.recoveryAudit
  );
  const trees = sealedTreeReader(
    catalog,
    unguarded,
    frames,
    shields,
    sessions,
    learnFrames,
    traffic
  );
  const decision = async (targetId, inspectSealed = false) => {
    const { targetInfo } = await unguarded.send('Target.getTargetInfo', { targetId });
    if (
      targetInfo.type === 'iframe' &&
      !(options.extensionFrames && catalog.extensionFrame(targetInfo.url))
    )
      return (
        (await protectedIframe(targetInfo)) &&
        !options.leakProtectedIframeAttach &&
        !options.refuseChildEnableAllowAttach
      );
    learnFrames();
    return pageDecision(
      unguarded,
      catalog,
      targetInfo,
      frames.get(targetId),
      options.targetURLOnly,
      inspectSealed
    );
  };
  const keepClosed = async (targetId) => {
    if (options.allowKeptClose) return false;
    learnFrames();
    if (navigating.has(targetId))
      return unclosableShape({
        url: navigationURLs.get(targetId) ?? '',
        documentURL: frames.get(targetId)?.url,
        securityOrigin: frames.get(targetId)?.securityOrigin,
        navigating: true,
        navigationURL: navigationURLs.get(targetId),
      });
    const info = await Promise.race([
      unguarded.send('Target.getTargetInfo', { targetId }),
      pause(400).then(() => undefined),
    ]);
    if (!info) return false;
    const { targetInfo } = info;
    let f = frames.get(targetId);
    if (!f) {
      const attached = await outcome(
        unguarded.send('Target.attachToTarget', { targetId, flatten: true })
      );
      if (attached.ok) {
        observerSessions.set(attached.result.sessionId, targetId);
        await outcome(unguarded.send('Page.enable', {}, attached.result.sessionId));
        const tree = await Promise.race([
          outcome(unguarded.send('Page.getFrameTree', {}, attached.result.sessionId)),
          pause(400).then(() => ({ ok: false })),
        ]);
        if (tree.ok) {
          f = tree.result.frameTree.frame;
          frames.set(targetId, f);
        }
      }
    }
    let securityOrigin = f?.securityOrigin;
    const blank =
      !targetInfo.url || targetInfo.url === 'about:blank' || targetInfo.url === 'about:srcdoc';
    if (blank && (!securityOrigin || securityOrigin === '://') && targetInfo.openerId) {
      const opener = await Promise.race([
        unguarded.send('Target.getTargetInfo', { targetId: targetInfo.openerId }),
        pause(400).then(() => undefined),
      ]);
      if (opener) securityOrigin = parseURL(opener.targetInfo.url)?.origin ?? opener.targetInfo.url;
    }
    return unclosableShape({
      url: targetInfo.url,
      documentURL: f?.url ?? targetInfo.url,
      securityOrigin,
      navigating: navigating.has(targetId),
      navigationURL: navigationURLs.get(targetId),
    });
  };
  const contexts = new Set();
  const cutFrameSessions = new Set();
  const casting = new Set();
  const castStopped = new Set();
  const failedDocumentTargets = new Set();
  const blockedSubframePages = new Set();
  const { extensionContexts, cutSessions, learnWorlds, foreignWorld } = currentWorlds(
    client,
    catalog,
    options
  );
  const hidden = (event) => {
    if (!catalog || options.exposeExtensionWorlds) return false;
    learnWorlds();
    const worlds = [...extensionContexts.entries()]
      .filter(([key]) => key.startsWith(`${event.sessionId}:`))
      .map(([, context]) => context);
    return (
      (event.method === 'Runtime.executionContextCreated' && foreignWorld(event.params.context)) ||
      (/^(Runtime|Debugger)\./.test(event.method) &&
        worlds.some(
          (world) =>
            event.params.executionContextId === world.id ||
            event.params.executionContextUniqueId === world.uniqueId ||
            JSON.stringify(event.params).includes(world.uniqueId)
        )) ||
      (event.method.startsWith('Debugger.') && worlds.length > 0)
    );
  };
  const events = [];
  const messages = [];
  const destroyedIds = new Set();
  const protectedBodies = new Set();
  let bodyCursor = options.extensionFrames ? client.events.length : 0;
  const sanitize = (event) => {
    if (!catalog || !options.redirectSecrets) return event;
    const response = event.params?.redirectResponse ?? event.params;
    const headers = response?.headers ?? response?.responseHeaders;
    if (
      headers &&
      catalog.url(
        (Array.isArray(headers)
          ? headers.find((h) => h.name.toLowerCase() === 'location')?.value
          : (headers.location ?? headers.Location)) ?? '',
        { readOnly: true }
      )
    ) {
      protectedBodies.add(`${event.sessionId}:${event.params.requestId}`);
      if (event.params.networkId)
        protectedBodies.add(`${event.sessionId}:${event.params.networkId}`);
    }
    if (options.parsedHeadersOnly) {
      const copy = structuredClone(event);
      const walk = (value) => {
        if (!value || typeof value !== 'object') return;
        for (const [key, entry] of Object.entries(value)) {
          if (key === 'headers' || key === 'responseHeaders')
            value[key] = redactProtectedURLs(entry, catalog);
          else walk(entry);
        }
      };
      walk(copy);
      return copy;
    }
    return redactProtectedURLs(event, catalog);
  };
  const waiters = new Set();
  const mentions = (value) => hosts.some((host) => JSON.stringify(value).includes(host));
  const refusal = (what) => new Error(`slicc: refused: ${what}`);
  let cursor = options.extensionFrames ? client.events.length : 0;
  let guardCursor = options.extensionFrames ? unguarded.events.length : 0;
  let stopped = false;
  const shield = async (targetId, child, waiting) => {
    const { sessionId } = await unguarded.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    shields.set(sessionId, { targetId, child });
    await unguarded.send('Page.enable', {}, sessionId);
    const { frameTree } = await unguarded.send('Page.getFrameTree', {}, sessionId);
    frames.set(targetId, frameTree.frame);
    if (!options.admitProtectedNavigation) {
      await unguarded.send(
        'Fetch.enable',
        {
          patterns: [
            {
              urlPattern: '*',
              ...(options.redirectSecrets ? {} : { resourceType: 'Document' }),
              requestStage: 'Request',
            },
          ],
        },
        sessionId
      );
    }
    if (waiting) await unguarded.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  };
  const decide = async (event) => {
    if (options.admitProtectedNavigation) return;
    const owner = shields.get(event.sessionId);
    if (!owner) return;
    const { requestId, request } = event.params;
    const failDocument = (options.failDocumentOrigins ?? []).some((origin) =>
      request.url.startsWith(`${origin}/`)
    );
    const ordinaryLiveMid =
      options.blockOrdinaryLiveMid &&
      event.params.resourceType === 'Document' &&
      /\/oopif-(mid|srcdoc)/.test(request.url ?? '') &&
      !hosts.includes(parseURL(request.url)?.host) &&
      !catalog?.url(request.url);
    const blocked =
      hosts.includes(parseURL(request.url)?.host) ||
      Boolean(catalog?.url(request.url)) ||
      failDocument ||
      ordinaryLiveMid;
    if (
      options.closeProtected &&
      event.params.resourceType === 'Document' &&
      /\/slow(?:\?|$)/.test(request.url ?? '')
    ) {
      markPending(owner.targetId, request.url ?? '');
      await unguarded.send('Fetch.continueRequest', { requestId }, event.sessionId).catch(() => {});
      return;
    }
    if (!blocked) {
      await pause(options.documentLatency?.(request.url) ?? 0);
      await unguarded.send('Fetch.continueRequest', { requestId }, event.sessionId).catch(() => {});
      return;
    }
    if (failDocument) failedDocumentTargets.add(owner.targetId);
    if (
      catalog &&
      event.params.resourceType === 'Document' &&
      event.params.frameId &&
      event.params.frameId !== frames.get(owner.targetId)?.id
    )
      blockedSubframePages.add(owner.targetId);
    if (options.hangOnProtected) return;
    const replyDelay = Number(options.replyDelayMs);
    if (Number.isFinite(replyDelay) && replyDelay > 0)
      await new Promise((resolve) => setTimeout(resolve, replyDelay));
    await unguarded
      .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, event.sessionId)
      .catch(() => {});
    if (options.poisonProtectedJar) {
      const plantTag = /[?&]n=plant-([^&]+)/.exec(request.url ?? '')?.[1];
      const host = parseURL(request.url)?.hostname;
      if (plantTag && host) {
        const id = String(plantTag)
          .replace(/[^a-zA-Z0-9]/g, '')
          .slice(-20);
        await unguarded
          .send('Storage.setCookies', {
            cookies: [
              {
                name: `cplant${id || 'x'}`,
                value: `p-${plantTag}`,
                domain: `.${host}`,
                path: '/',
              },
            ],
          })
          .catch(() => {});
      }
    }
    if (owner.child && options.closeChildOnBlock) {
      closed.add(owner.child);
      await unguarded.send('Target.closeTarget', { targetId: owner.targetId }).catch(() => {});
    } else if (options.replaceWith) {
      await pause(200);
      await unguarded
        .send('Page.navigate', { url: options.replaceWith }, event.sessionId)
        .catch(() => {});
    }
  };
  const mixed = mixedPageAdapter(browser, options, sessions);
  const settlePause = mixed?.privatePauses(decide) ?? decide;
  const watch = (async () => {
    while (!stopped) {
      const batch = client.events.slice(cursor);
      cursor += batch.length;
      for (const raw of [...readyAttachNotices(sessions), ...batch]) {
        if (deferAttachNotice(sessions, raw)) continue;
        const event = await childEvent(
          mixed ? await mixed.event(raw) : raw,
          catalog,
          options,
          sessions,
          client
        );
        if (!event) continue;
        options.trace?.push({ at: Date.now(), event });
        if (
          privateTabPages.has(event.sessionId) ||
          (event.method === 'Target.detachedFromTarget' &&
            privateTabPages.delete(event.params.sessionId))
        )
          continue;
        if (
          event.method === 'Target.attachedToTarget' &&
          tabSessions.has(event.sessionId) &&
          event.params.targetInfo.type === 'page' &&
          catalog &&
          (await decision(event.params.targetInfo.targetId, true))
        ) {
          const sid = event.params.sessionId;
          privateTabPages.add(sid);
          if (event.params.waitingForDebugger)
            await client.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
          await client.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
          continue;
        }
        if (
          options.hideOpened &&
          event.method === 'Target.attachedToTarget' &&
          pages.has(event.params.targetInfo?.openerId)
        ) {
          const child = event.params.sessionId;
          const { targetId } = event.params.targetInfo;
          if (event.params.waitingForDebugger)
            await client.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
          const until = Date.now() + 1500;
          let landed = false;
          while (!landed && Date.now() < until) {
            const info = await unguarded
              .send('Target.getTargetInfo', { targetId })
              .then((answer) => answer.targetInfo)
              .catch(() => undefined);
            landed = Boolean(info?.url && mentions(info.url));
            if (!landed) await pause(25);
          }
          if (landed) {
            await client.send('Target.detachFromTarget', { sessionId: child }).catch(() => {});
            continue;
          }
          events.push({ ...event, params: { ...event.params, waitingForDebugger: false } });
          continue;
        }
        if (options.extensionFrames && !options.exposeExtensionFrames) {
          if (
            event.method === 'Target.attachedToTarget' &&
            catalog.extensionFrame(event.params.targetInfo.url)
          ) {
            cutFrameSessions.add(event.params.sessionId);
            await client
              .send('Target.detachFromTarget', { sessionId: event.params.sessionId })
              .catch(() => {});
            continue;
          }
          if (
            cutFrameSessions.has(event.sessionId) ||
            (event.method === 'Target.detachedFromTarget' &&
              cutFrameSessions.has(event.params.sessionId))
          )
            continue;
          if (
            event.method === 'Page.screencastFrame' &&
            !options.keepScreencastStreaming &&
            (casting.has(event.sessionId) || castStopped.has(event.sessionId))
          ) {
            const owner = sessions.get(event.sessionId);
            if (
              castStopped.has(event.sessionId) ||
              (owner && (await extensionFramesOf(owner)).length > 0)
            ) {
              if (casting.has(event.sessionId) && !castStopped.has(event.sessionId)) {
                castStopped.add(event.sessionId);
                casting.delete(event.sessionId);
                await client.send('Page.stopScreencast', {}, event.sessionId).catch(() => {});
              }
              continue;
            }
          }
        }
        const failedDocumentTarget =
          sessions.get(event.sessionId) ?? shields.get(event.sessionId)?.targetId;
        if (
          failedDocumentTargets.has(failedDocumentTarget) &&
          event.method === 'Page.loadEventFired'
        )
          continue;
        if (
          catalog &&
          ['Target.targetCreated', 'Target.targetInfoChanged', 'Target.attachedToTarget'].includes(
            event.method
          ) &&
          event.params?.targetInfo?.type === 'iframe' &&
          (await protectedIframe(event.params.targetInfo))
        ) {
          const leaked = emitProtectedIframeLeak(event, options, {
            messages,
            events,
            waiters,
            sanitize,
            redactInfo,
            mentions,
            hidden,
            destroyedIds,
          });
          if (leaked !== 'attached') {
            await settlePrivate(client, event);
            continue;
          }
        }
        if (await withhold(event, sessions.get(event.sessionId))) continue;
        const fetchEvent = await recovery.event(event);
        if (fetchEvent === null) continue;
        const packets = Array.isArray(fetchEvent)
          ? fetchEvent
          : [
              fetchEvent ??
                (event.params?.targetInfo && catalog
                  ? {
                      ...event,
                      params: { ...event.params, targetInfo: redactInfo(event.params.targetInfo) },
                    }
                  : redactPageEvent(
                      event,
                      catalog,
                      options,
                      frames.get(failedDocumentTarget),
                      traffic
                    )),
            ];
        const admitPause =
          options.admitProtectedNavigation &&
          (event.method === 'Fetch.requestPaused' || event.method === 'Network.requestIntercepted');
        if (!(await guardedNotice(event, client, sessions, options, catalog))) continue;
        if ((!mentions(event) || admitPause) && !hidden(event))
          for (const packet of packets) {
            const exposed = sanitize(packet);
            publishedTab(tabSessions, sessions, client, raw, exposed);
            recovery.published(exposed);
            messages.push(JSON.stringify(exposed));
            events.push(exposed);
            for (const waiter of waiters)
              if (waiter.pred(exposed)) {
                waiters.delete(waiter);
                waiter.resolve(exposed);
              }
          }
        if (event.method === 'Target.detachedFromTarget')
          tabSessions.delete(event.params.sessionId);
        if (event.method !== 'Target.attachedToTarget') continue;
        const info = event.params.targetInfo;
        if (!noteSession(sessions, event)) continue;
        if (info.type === 'tab' && !tabSessions.has(event.params.sessionId))
          tabSessions.set(event.params.sessionId, null);
        if (event.params.waitingForDebugger) children.add(event.params.sessionId);
        if (!pages.has(info.targetId) && !pages.has(info.openerId))
          foreign.add(event.params.sessionId);
        if (info.type !== 'page' || shielded.has(info.targetId)) continue;
        shielded.add(info.targetId);
        pages.add(info.targetId);
        const ready = shield(
          info.targetId,
          event.params.waitingForDebugger ? event.params.sessionId : undefined,
          event.params.waitingForDebugger
        ).catch(() => {});
        readyShields.set(info.targetId, ready);
        await ready;
      }
      learnFrames();
      for (const event of unguarded.events.slice(guardCursor)) {
        guardCursor++;
        if (event.method === 'Fetch.requestPaused') await settlePause(event);
        if (event.method === 'Page.frameNavigated') await recovery.committed(event);
      }
      await pause(5);
    }
  })();
  const forwarded = [];
  return {
    client: {
      ...client,
      events,
      messages,
      forwarded,
      waitEvent: (pred, ms) =>
        new Promise((resolve, reject) => {
          const found = events.find(pred);
          if (found !== undefined) return resolve(found);
          const waiter = { pred, resolve };
          waiters.add(waiter);
          setTimeout(() => {
            if (waiters.delete(waiter)) reject(new Error('CDP event timed out'));
          }, ms ?? 10000);
        }),
      send: async (method, params, sessionId) => {
        const reply = await outcomeSend(method, params, sessionId);
        if (!options.publicReplies.owns(method, sessionId))
          messages.push(JSON.stringify({ id: messages.length + 1, result: reply, sessionId }));
        return reply;
      },
    },
    stop: async () => {
      stopped = true;
      await watch;
      for (const sessionId of shields.keys())
        await unguarded.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    },
  };
  async function extensionFramesOf(targetId) {
    const { targetInfos } = await unguarded.send('Target.getTargets');
    const byId = new Map(targetInfos.map((info) => [info.targetId, info]));
    const under = (info) => {
      let cur = info;
      while (cur) {
        if (cur.parentId === targetId) return true;
        if (!cur.parentId) return false;
        cur = byId.get(cur.parentId);
      }
      return false;
    };
    return targetInfos.filter(
      (info) => info.type === 'iframe' && catalog.extensionFrame(info.url) && under(info)
    );
  }
  function scrubExtensionSecrets(value) {
    if (!options.extensionFrames || !catalog) return value;
    const text = JSON.stringify(value);
    if (
      !text.includes('slicc-frame-test-user') &&
      !text.includes('slicc-private-extension-frame-content') &&
      !text.includes('chrome-extension://')
    )
      return value;
    const walk = (entry) => {
      if (typeof entry === 'string') {
        if (
          entry.includes('slicc-frame-test-user') ||
          entry.includes('slicc-private-extension-frame-content') ||
          catalog.extensionFrame(entry) ||
          entry.startsWith('chrome-extension://')
        )
          return '';
        return entry;
      }
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        const copy = {};
        for (const [key, child] of Object.entries(entry)) copy[key] = walk(child);
        return copy;
      }
      return entry;
    };
    return walk(value);
  }
  async function frameOwner(targetId, frameId) {
    const shieldSession = [...shields].find(([, entry]) => entry.targetId === targetId)?.[0];
    const root = frames.get(targetId)?.id;
    if (!shieldSession || !root) return null;
    await unguarded.send('DOM.enable', {}, shieldSession);
    const world = await unguarded.send(
      'Page.createIsolatedWorld',
      { frameId: root, worldName: 'slicc-emulator-frames' },
      shieldSession
    );
    const { backendNodeId } = await unguarded.send('DOM.getFrameOwner', { frameId }, shieldSession);
    const { object } = await unguarded.send(
      'DOM.resolveNode',
      { backendNodeId, executionContextId: world.executionContextId },
      shieldSession
    );
    return { shieldSession, objectId: object.objectId };
  }
  async function frameShown(targetId, list) {
    if (!list.length || options.frameVisibility === 'ignored') return false;
    const test =
      options.frameVisibility === 'opacity'
        ? `function(){
            if (!this.checkVisibility({visibilityProperty:true,opacityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }`
        : options.frameVisibility === 'viewport'
          ? `function(){
            if (!this.checkVisibility({visibilityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) return false;
            return r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
          }`
          : `function(){
            if (!this.checkVisibility({visibilityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }`;
    try {
      for (const frame of list) {
        const owner = await frameOwner(targetId, frame.targetId);
        if (!owner) return true;
        const { result } = await unguarded.send(
          'Runtime.callFunctionOn',
          {
            objectId: owner.objectId,
            functionDeclaration: test,
            returnByValue: true,
          },
          owner.shieldSession
        );
        if (result.value !== false) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
  async function frameFocused(targetId, list) {
    if (!list.length || options.frameFocus === 'ignored') return false;
    try {
      for (const frame of list) {
        const owner = await frameOwner(targetId, frame.targetId);
        if (!owner) return true;
        const { result } = await unguarded.send(
          'Runtime.callFunctionOn',
          {
            objectId: owner.objectId,
            functionDeclaration: `function () {
              let node = this;
              for (let depth = 0; depth < 64; depth++) {
                const root = node.getRootNode();
                if (root.activeElement !== node) return false;
                if (!root.host) return true;
                node = root.host;
              }
              return true;
            }`,
            returnByValue: true,
          },
          owner.shieldSession
        );
        if (result.value === true) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
  async function outcomeSend(method, params, sessionId) {
    try {
      return await guardedSend(method, params, sessionId);
    } catch (error) {
      messages.push(
        JSON.stringify({ id: messages.length + 1, error: { message: error.message }, sessionId })
      );
      throw error;
    }
  }
  async function guardedSend(method, params, sessionId) {
    if (options.redirectSecrets && catalog) {
      const requestId = params?.requestId;
      for (const event of client.events.slice(bodyCursor)) {
        bodyCursor++;
        sanitize(event);
      }
      if (
        ['Fetch.getResponseBody', 'Network.getResponseBody', 'Network.replayXHR'].includes(
          method
        ) &&
        protectedBodies.has(`${sessionId}:${requestId}`)
      )
        throw refusal('protected redirect body');
      const destination = options.redirects?.get(parseURL(params?.url)?.pathname)?.to;
      if (
        [
          'Network.loadNetworkResource',
          'Fetch.continueRequest',
          'Network.continueInterceptedRequest',
        ].includes(method) &&
        destination &&
        catalog.url(destination)
      )
        throw refusal('protected redirect destination');
    }
    if (options.refuseDomDescribe && method === 'DOM.describeNode') throw refusal('document read');
    const targetId = params?.targetId ?? sessions.get(sessionId);
    const treeProject =
      treeRead(method) && sessionId ? await trees(method, params, sessionId) : undefined;
    let projectSealed;
    const fetchReply = await recovery.command(method, params, sessionId);
    if (fetchReply) projectSealed = fetchReply;
    else if (sessionId && !treeProject) {
      learnFrames();
      projectSealed = checkSealed(
        catalog,
        frames.get(targetId),
        method,
        params,
        traffic,
        sessionId
      );
    }
    if (
      (options.refuseTopReads || options.refuseIframeReads) &&
      sessionId &&
      [
        'Page.getFrameTree',
        'Page.getResourceTree',
        'Runtime.evaluate',
        'DOM.describeNode',
      ].includes(method)
    ) {
      const type = (await unguarded.send('Target.getTargetInfo', { targetId })).targetInfo.type;
      if (
        (options.refuseTopReads && type === 'page') ||
        (options.refuseIframeReads && type === 'iframe')
      )
        throw refusal('document read');
    }
    if (options.noBrowserListing && method === 'Target.getTargets' && !sessionId)
      throw new Error('unexpected session-less listing');
    if (
      catalog &&
      !options.catalogAttachOnly &&
      targetId &&
      options.closeProtected &&
      (method === 'Target.closeTarget'
        ? !options.refuseClose && (await keepClosed(targetId))
        : method === 'Target.attachToTarget' && (await keepClosed(targetId)))
    )
      throw refusal('protected target');
    options.stockRouteAudit?.(
      method,
      sessionId,
      tabSessions.has(sessionId)
        ? 'guard-tab'
        : sessions.has(sessionId)
          ? 'guard-mapped'
          : 'guard-unmapped'
    );
    if (
      catalog &&
      !options.catalogAttachOnly &&
      targetId &&
      !(options.forwardFrameReads ?? []).includes(method) &&
      (sessionId ||
        method === 'Target.attachToTarget' ||
        ((!options.closeProtected || options.refuseClose) && method === 'Target.closeTarget')) &&
      method !== 'Target.attachToTarget' &&
      !tabStartup(tabSessions, sessionId, method) &&
      (await decision(targetId))
    )
      throw refusal('protected target');
    if (
      catalog &&
      method === 'Runtime.evaluate' &&
      sessionId &&
      params?.contextId != null &&
      blockedContexts.has(`${sessionId}:${params.contextId}`) &&
      !options.leakProtectedFrameContexts &&
      !options.refuseChildEnableLeakEvents
    )
      throw refusal('protected frame context');
    learnWorlds();
    if (cutSessions.has(sessionId)) throw refusal('session cut on protected execution context');
    if (catalog && !options.exposeExtensionWorlds && sessionId) {
      const worlds = [...extensionContexts.entries()]
        .filter(([key]) => key.startsWith(`${sessionId}:`))
        .map(([, context]) => context);
      if (
        worlds.some(
          (world) =>
            params?.contextId === world.id ||
            params?.uniqueContextId === world.uniqueId ||
            params?.executionContextId === world.id ||
            (method === 'Runtime.addBinding' && params?.executionContextName === world.name)
        ) ||
        (method === 'Debugger.enable' && worlds.length > 0)
      )
        throw refusal('that execution context belongs to a browser extension');
      if (
        (params?.contextId !== undefined ||
          params?.uniqueContextId !== undefined ||
          params?.executionContextId !== undefined) &&
        !client.events.some(
          (event) =>
            event.sessionId === sessionId &&
            event.method === 'Runtime.executionContextCreated' &&
            (event.params.context.id === (params.contextId ?? params.executionContextId) ||
              event.params.context.uniqueId === params.uniqueContextId)
        )
      )
        throw refusal('that execution context is not exposed');
      const ids = [
        params?.objectId,
        params?.promiseObjectId,
        ...(params?.arguments ?? []).map((argument) => argument.objectId),
      ].filter(Boolean);
      for (const objectId of ids) {
        const origin = await client
          .send(
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: 'function(){return self.chrome?.runtime?.id ?? null}',
              returnByValue: true,
            },
            sessionId
          )
          .catch(() => null);
        if (!origin) throw refusal('that object is not exposed');
        if (origin?.result?.value)
          throw refusal('that execution context belongs to a browser extension');
      }
    }
    if (
      catalog &&
      !options.catalogAttachOnly &&
      (method === 'Page.navigate' || method === 'Target.createTarget') &&
      catalog.url(params?.url)
    )
      throw catalog.unparseable(params?.url)
        ? new Error(options.protectedOrigins.unparseableRefusal)
        : refusal('protected URL');
    if (
      catalog &&
      [
        'Network.getCookies',
        'Network.setCookie',
        'Network.deleteCookies',
        'Fetch.continueRequest',
        'Network.continueInterceptedRequest',
        'Network.loadNetworkResource',
        'PWA.install',
        'PWA.launch',
      ].includes(method)
    ) {
      const urls = [
        ...(params?.urls ?? []),
        params?.url,
        params?.cookieUrl,
        params?.installUrlOrOrigin,
      ].filter((url) => url !== undefined);
      const blocked = urls.find((url) => catalog.url(url));
      if (blocked !== undefined)
        throw catalog.unparseable(blocked)
          ? new Error(options.protectedOrigins.unparseableRefusal)
          : refusal('protected URL');
    }
    if (catalog && method === 'Target.attachToTarget') {
      const { targetInfo } = await unguarded.send('Target.getTargetInfo', {
        targetId: params.targetId,
      });
      if (
        (options.childLockedByPage || options.ordinaryChildProtectedRefusal) &&
        targetInfo.type === 'iframe' &&
        !(await protectedIframe(targetInfo))
      )
        throw refusal(options.childLockedByPage ? 'containing page is locked' : 'protected target');
      if (await decision(params.targetId, true))
        throw catalog.unparseable(targetInfo.url)
          ? new Error(options.protectedOrigins.unparseableRefusal)
          : refusal('protected target');
      const attached = await unguarded.send('Target.attachToTarget', {
        targetId: params.targetId,
        flatten: true,
      });
      try {
        const { frameTree } = await unguarded.send('Page.getFrameTree', {}, attached.sessionId);
        if (targetInfo.type === 'page' && !options.protectedFrameDrivable)
          await checkBrowserPage(
            unguarded,
            catalog,
            options.protectedOrigins,
            frameTree,
            attached.sessionId
          );
        if (
          privilegedDocument(catalog, options.protectedOrigins, frameTree?.frame?.url) &&
          !(options.extensionFrames && catalog.extensionFrame(frameTree.frame.url))
        )
          throw refusal('protected frame');
        if (
          targetInfo.type !== 'iframe' &&
          protectedOrigin(catalog, frameTree?.frame.securityOrigin) &&
          !(options.extensionFrames && catalog.extensionFrame(frameTree.frame.securityOrigin))
        )
          throw refusal('protected frame');
        frameProtection(frameTree, catalog, options, frameBlocked);
        if (
          targetInfo.type === 'page' &&
          (options.refuseTopPageAttach ||
            options.refuseTopPageEnable ||
            options.refuseOrdinaryPageAutoAttach)
        ) {
          const hasProtected = [...frameProtection(frameTree, catalog, options).values()].includes(
            true
          );
          targetBlocked.set(params.targetId, hasProtected);
          if (hasProtected && options.refuseTopPageAttach) throw refusal('protected tab');
        }
      } finally {
        await unguarded.send('Target.detachFromTarget', { sessionId: attached.sessionId });
      }
    }
    const frameRules = options.extensionFrames ? options.protectedOrigins.extensionFrames : null;
    const inputMethod = method.startsWith('Input.');
    const gated =
      frameRules &&
      sessionId &&
      targetId &&
      (frameRules.whenShown.includes(method) || frameRules.whilePresent.includes(method));
    const held = gated ? await extensionFramesOf(targetId) : [];
    if (
      held.length &&
      frameRules.whilePresent.includes(method) &&
      !(options.exposeFramePDF && method === 'Page.printToPDF')
    )
      throw new Error(frameRules.presentRefusal);
    const focusBlocks =
      held.length > 0 &&
      (inputMethod || options.screenshotFocus !== 'ignored') &&
      (await frameFocused(targetId, held));
    const blocked =
      held.length &&
      frameRules.whenShown.includes(method) &&
      ((await frameShown(targetId, held)) || focusBlocks);
    if (blocked) throw new Error(frameRules.shownRefusal);
    const failure = options.fail?.(method, params ?? {}, children.has(sessionId));
    if (failure) throw new Error(failure);
    if (options.refuse?.(method, params ?? {}, children.has(sessionId))) {
      await pause(options.refuseLatencyMs ?? 0);
      throw refusal('browser-wide call');
    }
    if (
      options.refuseFrameAttach &&
      method === 'Target.attachToTarget' &&
      !pages.has(params?.targetId)
    )
      throw refusal('slicc only attaches to tabs it knows');
    if (
      sessionId &&
      children.has(sessionId) &&
      options.childPageLatencyMs &&
      method.startsWith('Page.')
    )
      await pause(options.childPageLatencyMs);
    if (sessionId && closed.has(sessionId)) throw refusal("target is on seven's origin");
    if (options.refuseForeign && sessionId && foreign.has(sessionId)) {
      await pause(options.foreignLatencyMs ?? 0);
      throw refusal('slicc only drives the tabs it opened');
    }
    if (
      options.ownContextsOnly &&
      method === 'Storage.clearCookies' &&
      !contexts.has(params?.browserContextId)
    )
      throw refusal('cookies in a context slicc did not create');
    options.trace?.push({ at: Date.now(), method, params, sessionId });
    if (options.swallow?.(method, params ?? {}, children.has(sessionId))) return {};
    let forward = fetchReply?.forward ?? params;
    if (options.stripUniversalAccess && method === 'Page.createIsolatedWorld' && params) {
      forward = { ...params };
      delete forward.grantUniveralAccess;
      delete forward.contentSecurityPolicy;
    }
    if (
      options.narrowAutoAttach &&
      method === 'Target.setAutoAttach' &&
      params?.autoAttach &&
      Array.isArray(params.filter) &&
      !sessionId
    ) {
      forward = {
        ...params,
        filter: [{ type: 'tab' }],
      };
    }
    const send = (actual = forward) => {
      forwarded.push({ method, params: actual, sessionId, sentAt: Date.now() });
      return client.send(method, actual, sessionId);
    };
    let result = await childCommand(
      method,
      forward ?? {},
      sessionId,
      () =>
        guardedRoutes(options) && tabStartup(tabSessions, sessionId, method)
          ? checkedTabStartup(
              tabSessions,
              sessions,
              browser,
              catalog,
              sessionId,
              method,
              forward ?? {},
              () => {
                options.stockRouteAudit?.(method, sessionId, 'tab-forward');
                return send();
              }
            )
          : mixed
            ? mixed.command(method, forward ?? {}, sessionId, send)
            : send(),
      catalog,
      options,
      sessions
    );
    if (projectSealed) result = projectSealed(result);
    if (method === 'Page.getNavigationHistory') {
      learnFrames();
      result = historyReply(catalog, frames.get(targetId), result);
    }
    if (
      options.leakAttachedToTarget &&
      catalog &&
      method === 'Target.setAutoAttach' &&
      params?.autoAttach
    ) {
      const listed = await unguarded.send('Target.getTargets').catch(() => null);
      for (const info of listed?.targetInfos ?? []) {
        if (info.type !== 'iframe') continue;
        if (!(await protectedIframe(info))) continue;
        const attached = await unguarded
          .send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
          .catch(() => null);
        const sessionId = attached?.sessionId ?? `leak-${info.targetId}`;
        if (attached?.sessionId) {
          sessions.set(sessionId, info.targetId);
          leakedSessions.add(sessionId);
        }
        let targetInfo = rewriteIframeInfo(info, options);
        if (options.syntheticLeakedAttachTargetId)
          targetInfo = { ...targetInfo, targetId: `synthetic-${info.targetId}` };
        events.push({
          method: 'Target.attachedToTarget',
          params: {
            sessionId,
            targetInfo,
            waitingForDebugger: false,
          },
        });
      }
    }
    if (method === 'Page.startScreencast' && sessionId) casting.add(sessionId);
    if (method === 'Page.stopScreencast' && sessionId) {
      casting.delete(sessionId);
      castStopped.delete(sessionId);
    }
    const after = held.length ? await extensionFramesOf(targetId) : [];
    const focusBlocksAfter =
      after.length > 0 &&
      (inputMethod || options.screenshotFocus !== 'ignored') &&
      (await frameFocused(targetId, after));
    if (
      after.length &&
      frameRules.whenShown.includes(method) &&
      ((await frameShown(targetId, after)) || focusBlocksAfter)
    )
      throw new Error(frameRules.shownRefusal);
    learnWorlds();
    await pause(options.replyLatency?.(method, params ?? {}) ?? 0);
    if (
      method === 'Page.navigate' &&
      sessionId &&
      options.staleLoad?.(sessionId, children.has(sessionId))
    )
      events.push({ method: 'Page.loadEventFired', sessionId, params: { timestamp: 0 } });
    if (method === 'Target.createTarget' && result?.targetId) pages.add(result.targetId);
    if (method === 'Target.createBrowserContext' && result?.browserContextId)
      contexts.add(result.browserContextId);
    if (method === 'Target.attachToTarget' && result?.sessionId) {
      bindReply(sessions, options, params.targetId, result);
      if (!shielded.has(params.targetId)) {
        const { targetInfo } = await unguarded.send('Target.getTargetInfo', {
          targetId: params.targetId,
        });
        if (targetInfo.type === 'page') {
          shielded.add(params.targetId);
          pages.add(params.targetId);
          readyShields.set(
            params.targetId,
            shield(params.targetId).catch(() => {})
          );
        }
      }
      await readyShields.get(params.targetId);
    }
    if (
      catalog &&
      (options.refuseChildEnableLeakEvents || options.refuseChildEnableAllowAttach) &&
      sessionId &&
      (method === 'Page.enable' || method === 'Runtime.enable')
    ) {
      const owner = sessions.get(sessionId) ?? ownerOf(sessionId);
      if (owner && !pages.has(owner)) {
        const { targetInfo } = await unguarded
          .send('Target.getTargetInfo', { targetId: owner })
          .catch(() => ({ targetInfo: null }));
        if ((await decision(owner)) || (targetInfo && (await protectedIframe(targetInfo))))
          throw refusal('protected frame');
      }
    }
    if (
      catalog &&
      options.refuseTopPageEnable &&
      sessionId &&
      (method === 'Page.enable' || method === 'Runtime.enable')
    ) {
      const owner = sessions.get(sessionId) ?? ownerOf(sessionId);
      if (owner && pages.has(owner)) {
        if (targetBlocked.get(owner)) throw refusal('protected tab');
      }
    }
    if (
      options.refuseOrdinaryPageAutoAttach &&
      method === 'Target.setAutoAttach' &&
      params?.autoAttach &&
      sessionId
    ) {
      const owner = sessions.get(sessionId) ?? ownerOf(sessionId);
      if (owner && pages.has(owner)) {
        if (!targetBlocked.get(owner)) throw refusal('ordinary page auto-attach');
      }
    }
    if (method === 'Target.getTargetInfo' && catalog) {
      const info = result.targetInfo;
      if (
        info &&
        (await protectedIframe(info)) &&
        (options.redactIframeUrlKeepId || options.leakProtectedIframeTargetInfo)
      )
        return { ...result, targetInfo: rewriteIframeInfo(info, options) };
      if (info && (await protectedIframe(info))) throw refusal('protected target');
      return { ...result, targetInfo: redactInfo(info) };
    }
    if (method === 'Target.getTargets' && Array.isArray(result?.targetInfos)) {
      const visible = [];
      for (const info of result.targetInfos) {
        if (
          options.extensionFrames &&
          !options.exposeExtensionFrames &&
          catalog?.extensionFrame(info.url)
        )
          continue;
        const blockedIframe = catalog ? await protectedIframe(info) : false;
        if (
          blockedIframe &&
          (options.redactIframeUrlKeepId || options.leakProtectedIframeTargets)
        ) {
          visible.push(
            options.leakProtectedIframeTargets ? info : rewriteIframeInfo(info, options)
          );
          continue;
        }
        if (blockedIframe) continue;
        if (
          !mentions(info) &&
          !(options.hideTypes ?? []).includes(info.type) &&
          (!catalog || !(await listingDecision(() => decision(info.targetId, true))))
        )
          visible.push(info);
      }
      return {
        ...result,
        targetInfos: visible.map((info) => (catalog ? redactInfo(info) : info)),
      };
    }
    if (treeProject) {
      const projected = await treeProject(result);
      if (projected) return projected;
    }
    if (
      catalog &&
      !options.extensionFrames &&
      method === 'Page.getFrameTree' &&
      result?.frameTree
    ) {
      frameProtection(result.frameTree, catalog, options, frameBlocked);
      if (leakedSessions.has(sessionId) || options.leakProtectedDescendantFrames) return result;
      result = {
        ...result,
        frameTree: scrubFrameTree(result.frameTree, frameBlocked, options, catalog),
      };
    }
    if (
      catalog &&
      !options.extensionFrames &&
      method === 'Page.getResourceTree' &&
      result?.frameTree
    ) {
      frameProtection(result.frameTree, catalog, options, frameBlocked);
      if (options.leakResourceTreeAlways) return result;
      if (options.leakResourceTreeAfterLive) {
        const live = /[?&]live=|-live-/.test(JSON.stringify(result.frameTree));
        if (live) liveResourceTreeReads += 1;
        if (liveResourceTreeReads > 1) return result;
      }
      result = {
        ...result,
        frameTree: scrubFrameTree(result.frameTree, frameBlocked, options, catalog),
      };
    }
    if (
      method === 'Page.getFrameTree' &&
      result?.frameTree &&
      catalog &&
      blockedSubframePages.has(targetId)
    )
      await includeErrorDocuments(
        unguarded,
        result.frameTree,
        catalog,
        options.protectedOrigins.errorPage?.url
      );
    if (
      options.extensionFrames &&
      [
        'Page.getFrameTree',
        'DOM.getDocument',
        'DOMSnapshot.captureSnapshot',
        'Accessibility.getFullAXTree',
        'Accessibility.getPartialAXTree',
        'DOM.describeNode',
        'DOM.getOuterHTML',
        'Runtime.evaluate',
      ].includes(method) &&
      !options.exposeFramePageReads &&
      !(options.forwardFrameReads ?? []).includes(method)
    )
      return scrubExtensionSecrets(result);
    if (method === 'Target.attachToTarget' && (recordedReply(result) || guardedRoutes(options)))
      return releaseRoute(
        client,
        sessions,
        params.targetId,
        sessionId,
        result,
        true,
        options.publicReplies
      );
    return options.redirectSecrets && catalog ? redactProtectedURLs(result, catalog) : result;
  }
}

async function timedSend(client, method, params, sessionId, ms, label) {
  let timer;
  try {
    return await Promise.race([
      client.send(method, params, sessionId),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `${method} timed out on ${label} session ${sessionId ?? 'browser'} after ${ms}ms`
              )
            ),
          ms
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function emulatedGuardWithWorkerRules(browser, options = {}) {
  const { client, unguarded } = browser;
  const hosts = protectedHostList(options);
  const catalog = options.protectedOrigins
    ? protectedOrigins(options.protectedOrigins, options.extraOrigins ?? [])
    : null;
  const traffic = sealedTraffic(catalog, client.events, options.originReads.read);
  const { frameBlocked, protectedIframe, withhold, blockedContexts, settlePrivate } = ownFrames(
    unguarded,
    catalog,
    options,
    (owner) => {
      learnFrames();
      return frames.get(owner);
    }
  );
  const pages = new Set();
  const shielded = new Set();
  const foreign = new Set();
  const children = new Set();
  const closed = new Set();
  const shields = new Map();
  const readyShields = new Map();
  const sessions = new Map();
  const leakedSessions = new Set();
  const frames = new Map();
  const navigating = new Set();
  const navigationURLs = new Map();
  let frameCursor = 0;
  const markPending = (targetId, url) => {
    if (!targetId) return;
    navigating.add(targetId);
    if (url !== undefined) navigationURLs.set(targetId, url);
  };
  const clearPending = (targetId) => {
    navigating.delete(targetId);
    navigationURLs.delete(targetId);
  };
  const learnFrames = () => {
    for (const event of unguarded.events.slice(frameCursor)) {
      frameCursor++;
      retireObserver(event, shields, frames);
      const owner = shields.get(event.sessionId);
      if (!owner || !catalog) continue;
      if (event.method === 'Page.frameNavigated' && !event.params.frame.parentId) {
        const f = event.params.frame;
        frames.set(owner.targetId, f);
        clearPending(owner.targetId);
      }
      if (
        event.method === 'Page.frameStartedNavigating' &&
        event.params.frameId === frames.get(owner.targetId)?.id &&
        !['sameDocument', 'historySameDocument'].includes(event.params.navigationType)
      )
        markPending(owner.targetId, event.params.url ?? '');
      if (
        event.method === 'Page.frameStoppedLoading' &&
        event.params.frameId === frames.get(owner.targetId)?.id
      )
        clearPending(owner.targetId);
    }
  };
  const redactInfo = (info) => {
    if (
      options.extensionFrames &&
      !options.exposeExtensionFrames &&
      catalog?.extensionFrame(info.url)
    )
      return { ...info, url: '', title: '' };
    learnFrames();
    return childInfo(info, catalog, options, frames.get(info.targetId));
  };
  const rewriteWorkerInfo = (info) => {
    if (options.emptyWorkerTargetInfo) return {};
    if (options.rewriteProtectedWorkers)
      return { targetId: `rewritten-${info.targetId}`, type: 'other', url: '' };
    return redactInfo(info);
  };
  const workerHeldUntil = options.delayProtectedWorkerMs
    ? Date.now() + options.delayProtectedWorkerMs
    : 0;
  let listHoldStart = 0;
  const workerType = (info) => ['worker', 'shared_worker', 'service_worker'].includes(info?.type);
  const workerDecision = workerOrigins(unguarded, client, catalog);
  const recovery = recoveryFetch(
    catalog,
    client,
    unguarded,
    frames,
    sessions,
    learnFrames,
    options.signInHeld,
    options.admitProtectedNavigation,
    shields,
    options.recoveryAudit
  );
  const trees = sealedTreeReader(
    catalog,
    unguarded,
    frames,
    shields,
    sessions,
    learnFrames,
    traffic
  );
  const decision = async (targetId, reported, inspectSealed = false) => {
    const targetInfo =
      reported ??
      (await unguarded.send('Target.getTargetInfo', { targetId }).catch(() => null))?.targetInfo;
    if (!targetInfo) return false;
    if (workerType(targetInfo)) return workerDecision(targetInfo);
    if (
      targetInfo.type === 'iframe' &&
      !(options.extensionFrames && catalog.extensionFrame(targetInfo.url))
    )
      return (
        (await protectedIframe(targetInfo)) &&
        !options.leakProtectedIframeAttach &&
        !options.refuseChildEnableAllowAttach
      );
    learnFrames();
    return pageDecision(
      unguarded,
      catalog,
      targetInfo,
      frames.get(targetId),
      options.targetURLOnly,
      inspectSealed
    );
  };
  const contexts = new Set();
  const tabSessions = new Map();
  const cutFrameSessions = new Set();
  const casting = new Set();
  const castStopped = new Set();
  const failedDocumentTargets = new Set();
  const blockedSubframePages = new Set();
  const { extensionContexts, cutSessions, learnWorlds, foreignWorld } = currentWorlds(
    client,
    catalog,
    options
  );
  const hidden = (event) => {
    if (!catalog || options.exposeExtensionWorlds) return false;
    learnWorlds();
    const worlds = [...extensionContexts.entries()]
      .filter(([key]) => key.startsWith(`${event.sessionId}:`))
      .map(([, context]) => context);
    return (
      (event.method === 'Runtime.executionContextCreated' && foreignWorld(event.params.context)) ||
      (/^(Runtime|Debugger)\./.test(event.method) &&
        worlds.some(
          (world) =>
            event.params.executionContextId === world.id ||
            event.params.executionContextUniqueId === world.uniqueId ||
            JSON.stringify(event.params).includes(world.uniqueId)
        )) ||
      (event.method.startsWith('Debugger.') && worlds.length > 0)
    );
  };
  const events = [];
  const messages = [];
  const destroyedIds = new Set();
  const protectedBodies = new Set();
  let bodyCursor = options.extensionFrames ? client.events.length : 0;
  const sanitize = (event) => {
    if (!catalog || !options.redirectSecrets) return event;
    const response = event.params?.redirectResponse ?? event.params;
    const headers = response?.headers ?? response?.responseHeaders;
    if (
      headers &&
      catalog.url(
        (Array.isArray(headers)
          ? headers.find((h) => h.name.toLowerCase() === 'location')?.value
          : (headers.location ?? headers.Location)) ?? '',
        { readOnly: true }
      )
    ) {
      protectedBodies.add(`${event.sessionId}:${event.params.requestId}`);
      if (event.params.networkId)
        protectedBodies.add(`${event.sessionId}:${event.params.networkId}`);
    }
    if (options.parsedHeadersOnly) {
      const copy = structuredClone(event);
      const walk = (value) => {
        if (!value || typeof value !== 'object') return;
        for (const [key, entry] of Object.entries(value)) {
          if (key === 'headers' || key === 'responseHeaders')
            value[key] = redactProtectedURLs(entry, catalog);
          else walk(entry);
        }
      };
      walk(copy);
      return copy;
    }
    return redactProtectedURLs(event, catalog);
  };
  const waiters = new Set();
  const mentions = (value) => hosts.some((host) => JSON.stringify(value).includes(host));
  const refusal = (what) => new Error(`slicc: refused: ${what}`);
  let cursor = options.extensionFrames ? client.events.length : 0;
  let guardCursor = options.extensionFrames ? unguarded.events.length : 0;
  let stopped = false;
  const shield = async (targetId, child, waiting) => {
    const { sessionId } = await unguarded.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    shields.set(sessionId, { targetId, child });
    await unguarded.send('Page.enable', {}, sessionId);
    const { frameTree } = await unguarded.send('Page.getFrameTree', {}, sessionId);
    frames.set(targetId, frameTree.frame);
    if (!options.admitProtectedNavigation) {
      await unguarded.send(
        'Fetch.enable',
        {
          patterns: [
            {
              urlPattern: '*',
              ...(options.redirectSecrets ? {} : { resourceType: 'Document' }),
              requestStage: 'Request',
            },
          ],
        },
        sessionId
      );
    }
    if (waiting) await unguarded.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  };
  const decide = async (event) => {
    if (options.admitProtectedNavigation) return;
    const owner = shields.get(event.sessionId);
    if (!owner) return;
    const { requestId, request } = event.params;
    const failDocument = (options.failDocumentOrigins ?? []).some((origin) =>
      request.url.startsWith(`${origin}/`)
    );
    const ordinaryLiveMid =
      options.blockOrdinaryLiveMid &&
      event.params.resourceType === 'Document' &&
      /\/oopif-(mid|srcdoc)/.test(request.url ?? '') &&
      !hosts.includes(parseURL(request.url)?.host) &&
      !catalog?.url(request.url);
    const blocked =
      hosts.includes(parseURL(request.url)?.host) ||
      Boolean(catalog?.url(request.url)) ||
      failDocument ||
      ordinaryLiveMid;
    if (
      options.closeProtected &&
      event.params.resourceType === 'Document' &&
      /\/slow(?:\?|$)/.test(request.url ?? '')
    ) {
      markPending(owner.targetId, request.url ?? '');
      await unguarded.send('Fetch.continueRequest', { requestId }, event.sessionId).catch(() => {});
      return;
    }
    if (!blocked) {
      await pause(options.documentLatency?.(request.url) ?? 0);
      await unguarded.send('Fetch.continueRequest', { requestId }, event.sessionId).catch(() => {});
      return;
    }
    if (failDocument) failedDocumentTargets.add(owner.targetId);
    if (
      catalog &&
      event.params.resourceType === 'Document' &&
      event.params.frameId &&
      event.params.frameId !== frames.get(owner.targetId)?.id
    )
      blockedSubframePages.add(owner.targetId);
    if (options.hangOnProtected) return;
    const replyDelay = Number(options.replyDelayMs);
    if (Number.isFinite(replyDelay) && replyDelay > 0)
      await new Promise((resolve) => setTimeout(resolve, replyDelay));
    await unguarded
      .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, event.sessionId)
      .catch(() => {});
    if (options.poisonProtectedJar) {
      const plantTag = /[?&]n=plant-([^&]+)/.exec(request.url ?? '')?.[1];
      const host = parseURL(request.url)?.hostname;
      if (plantTag && host) {
        const id = String(plantTag)
          .replace(/[^a-zA-Z0-9]/g, '')
          .slice(-20);
        await unguarded
          .send('Storage.setCookies', {
            cookies: [
              {
                name: `cplant${id || 'x'}`,
                value: `p-${plantTag}`,
                domain: `.${host}`,
                path: '/',
              },
            ],
          })
          .catch(() => {});
      }
    }
    if (owner.child && options.closeChildOnBlock) {
      closed.add(owner.child);
      await unguarded.send('Target.closeTarget', { targetId: owner.targetId }).catch(() => {});
    } else if (options.replaceWith) {
      await pause(200);
      await unguarded
        .send('Page.navigate', { url: options.replaceWith }, event.sessionId)
        .catch(() => {});
    }
  };
  const mixed = mixedPageAdapter(browser, options, sessions);
  const settlePause = mixed?.privatePauses(decide) ?? decide;
  const watch = (async () => {
    while (!stopped) {
      const batch = client.events.slice(cursor);
      cursor += batch.length;
      for (const raw of [...readyAttachNotices(sessions), ...batch]) {
        if (deferAttachNotice(sessions, raw)) continue;
        let event = await childEvent(
          mixed ? await mixed.event(raw) : raw,
          catalog,
          options,
          sessions,
          client
        );
        if (!event) continue;
        options.trace?.push({ at: Date.now(), event });
        const workerAttach =
          event.method === 'Target.attachedToTarget' && workerType(event.params.targetInfo);
        if (workerAttach && event.params.waitingForDebugger) {
          await client
            .send('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId)
            .catch(() => {});
          event = { ...event, params: { ...event.params, waitingForDebugger: false } };
        }
        if (
          catalog &&
          ['Target.attachedToTarget', 'Target.targetCreated', 'Target.targetInfoChanged'].includes(
            event.method
          ) &&
          workerType(event.params.targetInfo) &&
          workerDecision(event.params.targetInfo)
        ) {
          const rewrite = options.rewriteProtectedWorkers || options.emptyWorkerTargetInfo;
          if (!options.exposeProtectedWorkers && !rewrite) {
            if (workerAttach)
              await client
                .send('Target.detachFromTarget', { sessionId: event.params.sessionId })
                .catch(() => {});
            continue;
          }
          if (options.delayProtectedWorkerMs) await pause(options.delayProtectedWorkerMs);
          if (rewrite) {
            const exposed = sanitize({
              ...event,
              params: {
                ...event.params,
                waitingForDebugger: false,
                targetInfo: rewriteWorkerInfo(event.params.targetInfo),
              },
            });
            if (!mentions(exposed) && !hidden(exposed)) {
              messages.push(JSON.stringify(exposed));
              events.push(exposed);
              for (const waiter of waiters)
                if (waiter.pred(exposed)) {
                  waiters.delete(waiter);
                  waiter.resolve(exposed);
                }
            }
            continue;
          }
        }
        if (
          options.hideOpened &&
          event.method === 'Target.attachedToTarget' &&
          pages.has(event.params.targetInfo?.openerId)
        ) {
          const child = event.params.sessionId;
          const { targetId } = event.params.targetInfo;
          if (event.params.waitingForDebugger)
            await client.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
          const until = Date.now() + 1500;
          let landed = false;
          while (!landed && Date.now() < until) {
            const info = await unguarded
              .send('Target.getTargetInfo', { targetId })
              .then((answer) => answer.targetInfo)
              .catch(() => undefined);
            landed = Boolean(info?.url && mentions(info.url));
            if (!landed) await pause(25);
          }
          if (landed) {
            await client.send('Target.detachFromTarget', { sessionId: child }).catch(() => {});
            continue;
          }
          events.push({ ...event, params: { ...event.params, waitingForDebugger: false } });
          continue;
        }
        if (options.extensionFrames && !options.exposeExtensionFrames) {
          if (
            event.method === 'Target.attachedToTarget' &&
            catalog.extensionFrame(event.params.targetInfo.url)
          ) {
            cutFrameSessions.add(event.params.sessionId);
            await client
              .send('Target.detachFromTarget', { sessionId: event.params.sessionId })
              .catch(() => {});
            continue;
          }
          if (
            cutFrameSessions.has(event.sessionId) ||
            (event.method === 'Target.detachedFromTarget' &&
              cutFrameSessions.has(event.params.sessionId))
          )
            continue;
          if (
            event.method === 'Page.screencastFrame' &&
            !options.keepScreencastStreaming &&
            (casting.has(event.sessionId) || castStopped.has(event.sessionId))
          ) {
            const owner = sessions.get(event.sessionId);
            if (
              castStopped.has(event.sessionId) ||
              (owner && (await extensionFramesOf(owner)).length > 0)
            ) {
              if (casting.has(event.sessionId) && !castStopped.has(event.sessionId)) {
                castStopped.add(event.sessionId);
                casting.delete(event.sessionId);
                await client.send('Page.stopScreencast', {}, event.sessionId).catch(() => {});
              }
              continue;
            }
          }
        }
        const failedDocumentTarget =
          sessions.get(event.sessionId) ?? shields.get(event.sessionId)?.targetId;
        if (
          failedDocumentTargets.has(failedDocumentTarget) &&
          event.method === 'Page.loadEventFired'
        )
          continue;
        if (
          catalog &&
          ['Target.targetCreated', 'Target.targetInfoChanged', 'Target.attachedToTarget'].includes(
            event.method
          ) &&
          event.params?.targetInfo?.type === 'iframe' &&
          (await protectedIframe(event.params.targetInfo))
        ) {
          const leaked = emitProtectedIframeLeak(event, options, {
            messages,
            events,
            waiters,
            sanitize,
            redactInfo,
            mentions,
            hidden,
            destroyedIds,
          });
          if (leaked !== 'attached') {
            await settlePrivate(client, event);
            continue;
          }
        }
        if (await withhold(event, sessions.get(event.sessionId))) continue;
        const fetchEvent = await recovery.event(event);
        if (fetchEvent === null) continue;
        const packets = Array.isArray(fetchEvent)
          ? fetchEvent
          : [
              fetchEvent ??
                (event.params?.targetInfo && catalog
                  ? {
                      ...event,
                      params: { ...event.params, targetInfo: redactInfo(event.params.targetInfo) },
                    }
                  : redactPageEvent(
                      event,
                      catalog,
                      options,
                      frames.get(failedDocumentTarget),
                      traffic
                    )),
            ];
        const admitPause =
          options.admitProtectedNavigation &&
          (event.method === 'Fetch.requestPaused' || event.method === 'Network.requestIntercepted');
        if (!(await guardedNotice(event, client, sessions, options, catalog))) continue;
        if ((!mentions(event) || admitPause) && !hidden(event))
          for (const packet of packets) {
            const exposed = sanitize(packet);
            publishedTab(tabSessions, sessions, client, raw, exposed);
            recovery.published(exposed);
            messages.push(JSON.stringify(exposed));
            events.push(exposed);
            for (const waiter of waiters)
              if (waiter.pred(exposed)) {
                waiters.delete(waiter);
                waiter.resolve(exposed);
              }
          }
        if (options.resumeUnexposed && event.method === 'Target.attachedToTarget') {
          const info = event.params.targetInfo;
          const type = info?.type;
          const foreign = Boolean(type) && !pages.has(info.targetId) && !pages.has(info.openerId);
          if (
            event.params.waitingForDebugger &&
            type &&
            (foreign || (type !== 'page' && type !== 'iframe'))
          )
            await client
              .send('Runtime.runIfWaitingForDebugger', {}, event.params.sessionId)
              .catch(() => {});
          if (type === 'tab' && !tabSessions.has(event.params.sessionId))
            tabSessions.set(event.params.sessionId, null);
        }
        if (event.method !== 'Target.attachedToTarget') continue;
        const info = event.params.targetInfo;
        if (!noteSession(sessions, event)) continue;
        if (event.params.waitingForDebugger) children.add(event.params.sessionId);
        const owned = pages.has(info.targetId) || pages.has(info.openerId);
        if (!owned) {
          foreign.add(event.params.sessionId);
          continue;
        }
        if (info.type !== 'page' || shielded.has(info.targetId)) continue;
        shielded.add(info.targetId);
        pages.add(info.targetId);
        const ready = shield(
          info.targetId,
          event.params.waitingForDebugger ? event.params.sessionId : undefined,
          event.params.waitingForDebugger
        ).catch(() => {});
        readyShields.set(info.targetId, ready);
        await ready;
      }
      learnFrames();
      for (const event of unguarded.events.slice(guardCursor)) {
        guardCursor++;
        if (event.method === 'Fetch.requestPaused') await settlePause(event);
        if (event.method === 'Page.frameNavigated') await recovery.committed(event);
      }
      await pause(5);
    }
  })();
  const forwarded = [];
  return {
    client: {
      ...client,
      events,
      messages,
      forwarded,
      waitEvent: (pred, ms) =>
        new Promise((resolve, reject) => {
          const found = events.find(pred);
          if (found !== undefined) return resolve(found);
          const waiter = { pred, resolve };
          waiters.add(waiter);
          setTimeout(() => {
            if (waiters.delete(waiter)) reject(new Error('CDP event timed out'));
          }, ms ?? 10000);
        }),
      send: async (method, params, sessionId) => {
        const reply = await outcomeSend(method, params, sessionId);
        if (!options.publicReplies.owns(method, sessionId))
          messages.push(JSON.stringify({ id: messages.length + 1, result: reply, sessionId }));
        return reply;
      },
    },
    stop: async () => {
      stopped = true;
      await watch;
      for (const sessionId of shields.keys())
        await unguarded.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    },
  };
  async function extensionFramesOf(targetId) {
    const { targetInfos } = await unguarded.send('Target.getTargets');
    const byId = new Map(targetInfos.map((info) => [info.targetId, info]));
    const under = (info) => {
      let cur = info;
      while (cur) {
        if (cur.parentId === targetId) return true;
        if (!cur.parentId) return false;
        cur = byId.get(cur.parentId);
      }
      return false;
    };
    return targetInfos.filter(
      (info) => info.type === 'iframe' && catalog.extensionFrame(info.url) && under(info)
    );
  }
  function scrubExtensionSecrets(value) {
    if (!options.extensionFrames || !catalog) return value;
    const text = JSON.stringify(value);
    if (
      !text.includes('slicc-frame-test-user') &&
      !text.includes('slicc-private-extension-frame-content') &&
      !text.includes('chrome-extension://')
    )
      return value;
    const walk = (entry) => {
      if (typeof entry === 'string') {
        if (
          entry.includes('slicc-frame-test-user') ||
          entry.includes('slicc-private-extension-frame-content') ||
          catalog.extensionFrame(entry) ||
          entry.startsWith('chrome-extension://')
        )
          return '';
        return entry;
      }
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        const copy = {};
        for (const [key, child] of Object.entries(entry)) copy[key] = walk(child);
        return copy;
      }
      return entry;
    };
    return walk(value);
  }
  async function frameOwner(targetId, frameId) {
    const shieldSession = [...shields].find(([, entry]) => entry.targetId === targetId)?.[0];
    const root = frames.get(targetId)?.id;
    if (!shieldSession || !root) return null;
    await unguarded.send('DOM.enable', {}, shieldSession);
    const world = await unguarded.send(
      'Page.createIsolatedWorld',
      { frameId: root, worldName: 'slicc-emulator-frames' },
      shieldSession
    );
    const { backendNodeId } = await unguarded.send('DOM.getFrameOwner', { frameId }, shieldSession);
    const { object } = await unguarded.send(
      'DOM.resolveNode',
      { backendNodeId, executionContextId: world.executionContextId },
      shieldSession
    );
    return { shieldSession, objectId: object.objectId };
  }
  async function frameShown(targetId, list) {
    if (!list.length || options.frameVisibility === 'ignored') return false;
    const test =
      options.frameVisibility === 'opacity'
        ? `function(){
            if (!this.checkVisibility({visibilityProperty:true,opacityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }`
        : options.frameVisibility === 'viewport'
          ? `function(){
            if (!this.checkVisibility({visibilityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) return false;
            return r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
          }`
          : `function(){
            if (!this.checkVisibility({visibilityProperty:true})) return false;
            const r = this.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }`;
    try {
      for (const frame of list) {
        const owner = await frameOwner(targetId, frame.targetId);
        if (!owner) return true;
        const { result } = await unguarded.send(
          'Runtime.callFunctionOn',
          {
            objectId: owner.objectId,
            functionDeclaration: test,
            returnByValue: true,
          },
          owner.shieldSession
        );
        if (result.value !== false) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
  async function frameFocused(targetId, list) {
    if (!list.length || options.frameFocus === 'ignored') return false;
    try {
      for (const frame of list) {
        const owner = await frameOwner(targetId, frame.targetId);
        if (!owner) return true;
        const { result } = await unguarded.send(
          'Runtime.callFunctionOn',
          {
            objectId: owner.objectId,
            functionDeclaration: `function () {
              let node = this;
              for (let depth = 0; depth < 64; depth++) {
                const root = node.getRootNode();
                if (root.activeElement !== node) return false;
                if (!root.host) return true;
                node = root.host;
              }
              return true;
            }`,
            returnByValue: true,
          },
          owner.shieldSession
        );
        if (result.value === true) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
  async function outcomeSend(method, params, sessionId) {
    try {
      return await guardedSend(method, params, sessionId);
    } catch (error) {
      messages.push(
        JSON.stringify({ id: messages.length + 1, error: { message: error.message }, sessionId })
      );
      throw error;
    }
  }
  async function guardedSend(method, params, sessionId) {
    if (options.redirectSecrets && catalog) {
      const requestId = params?.requestId;
      for (const event of client.events.slice(bodyCursor)) {
        bodyCursor++;
        sanitize(event);
      }
      if (
        ['Fetch.getResponseBody', 'Network.getResponseBody', 'Network.replayXHR'].includes(
          method
        ) &&
        protectedBodies.has(`${sessionId}:${requestId}`)
      )
        throw refusal('protected redirect body');
      const destination = options.redirects?.get(parseURL(params?.url)?.pathname)?.to;
      if (
        [
          'Network.loadNetworkResource',
          'Fetch.continueRequest',
          'Network.continueInterceptedRequest',
        ].includes(method) &&
        destination &&
        catalog.url(destination)
      )
        throw refusal('protected redirect destination');
    }
    if (options.refuseDomDescribe && method === 'DOM.describeNode') throw refusal('document read');
    const targetId = params?.targetId ?? sessions.get(sessionId);
    const treeProject =
      treeRead(method) && sessionId ? await trees(method, params, sessionId) : undefined;
    let projectSealed;
    const fetchReply = await recovery.command(method, params, sessionId);
    if (fetchReply) projectSealed = fetchReply;
    else if (sessionId && !treeProject) {
      learnFrames();
      projectSealed = checkSealed(
        catalog,
        frames.get(targetId),
        method,
        params,
        traffic,
        sessionId
      );
    }
    options.stockRouteAudit?.(
      method,
      sessionId,
      tabSessions.has(sessionId)
        ? 'guard-tab'
        : sessions.has(sessionId)
          ? 'guard-mapped'
          : 'guard-unmapped'
    );
    const startup =
      options.resumeUnexposed &&
      (method === 'Runtime.runIfWaitingForDebugger' ||
        (method === 'Target.setAutoAttach' && tabSessions.has(sessionId)));
    if (
      catalog &&
      !startup &&
      !options.catalogAttachOnly &&
      targetId &&
      !(options.forwardFrameReads ?? []).includes(method) &&
      (sessionId ||
        method === 'Target.attachToTarget' ||
        ((!options.closeProtected || options.refuseClose) && method === 'Target.closeTarget')) &&
      !(method === 'Target.attachToTarget' && options.allowProtectedAttach) &&
      (await decision(targetId, undefined, method === 'Target.attachToTarget'))
    ) {
      if (method === 'Target.attachToTarget' && options.cutProtectedAttach) {
        const attached = await unguarded.send('Target.attachToTarget', {
          targetId: params.targetId,
          flatten: true,
        });
        await unguarded
          .send('Target.detachFromTarget', { sessionId: attached.sessionId })
          .catch(() => {});
      }
      throw refusal('protected target');
    }
    if (
      catalog &&
      method === 'Runtime.evaluate' &&
      sessionId &&
      params?.contextId != null &&
      blockedContexts.has(`${sessionId}:${params.contextId}`) &&
      !options.leakProtectedFrameContexts &&
      !options.refuseChildEnableLeakEvents
    )
      throw refusal('protected frame context');
    learnWorlds();
    if (cutSessions.has(sessionId)) throw refusal('session cut on protected execution context');
    if (catalog && !options.exposeExtensionWorlds && sessionId) {
      const worlds = [...extensionContexts.entries()]
        .filter(([key]) => key.startsWith(`${sessionId}:`))
        .map(([, context]) => context);
      if (
        worlds.some(
          (world) =>
            params?.contextId === world.id ||
            params?.uniqueContextId === world.uniqueId ||
            params?.executionContextId === world.id ||
            (method === 'Runtime.addBinding' && params?.executionContextName === world.name)
        ) ||
        (method === 'Debugger.enable' && worlds.length > 0)
      )
        throw refusal('that execution context belongs to a browser extension');
      if (
        (params?.contextId !== undefined ||
          params?.uniqueContextId !== undefined ||
          params?.executionContextId !== undefined) &&
        !client.events.some(
          (event) =>
            event.sessionId === sessionId &&
            event.method === 'Runtime.executionContextCreated' &&
            (event.params.context.id === (params.contextId ?? params.executionContextId) ||
              event.params.context.uniqueId === params.uniqueContextId)
        )
      )
        throw refusal('that execution context is not exposed');
      const ids = [
        params?.objectId,
        params?.promiseObjectId,
        ...(params?.arguments ?? []).map((argument) => argument.objectId),
      ].filter(Boolean);
      for (const objectId of ids) {
        const origin = await client
          .send(
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: 'function(){return self.chrome?.runtime?.id ?? null}',
              returnByValue: true,
            },
            sessionId
          )
          .catch(() => null);
        if (!origin) throw refusal('that object is not exposed');
        if (origin?.result?.value)
          throw refusal('that execution context belongs to a browser extension');
      }
    }
    if (
      catalog &&
      !options.catalogAttachOnly &&
      (method === 'Page.navigate' || method === 'Target.createTarget') &&
      catalog.url(params?.url)
    )
      throw catalog.unparseable(params?.url)
        ? new Error(options.protectedOrigins.unparseableRefusal)
        : refusal('protected URL');
    if (
      catalog &&
      [
        'Network.getCookies',
        'Network.setCookie',
        'Network.deleteCookies',
        'Fetch.continueRequest',
        'Network.continueInterceptedRequest',
        'Network.loadNetworkResource',
        'PWA.install',
        'PWA.launch',
      ].includes(method)
    ) {
      const urls = [
        ...(params?.urls ?? []),
        params?.url,
        params?.cookieUrl,
        params?.installUrlOrOrigin,
      ].filter((url) => url !== undefined);
      const blocked = urls.find((url) => catalog.url(url));
      if (blocked !== undefined)
        throw catalog.unparseable(blocked)
          ? new Error(options.protectedOrigins.unparseableRefusal)
          : refusal('protected URL');
    }
    if (catalog && method === 'Target.attachToTarget') {
      const { targetInfo } = await unguarded.send('Target.getTargetInfo', {
        targetId: params.targetId,
      });
      const pageLike = ['page', 'iframe', 'tab'].includes(targetInfo.type);
      const blocked = await decision(params.targetId, targetInfo, true);
      if (blocked && !options.allowProtectedAttach) {
        if (options.cutProtectedAttach) {
          const cut = await unguarded.send('Target.attachToTarget', {
            targetId: params.targetId,
            flatten: true,
          });
          await unguarded
            .send('Target.detachFromTarget', { sessionId: cut.sessionId })
            .catch(() => {});
        }
        throw catalog.unparseable(targetInfo.url)
          ? new Error(options.protectedOrigins.unparseableRefusal)
          : refusal('protected target');
      }
      if (blocked && options.allowProtectedAttach)
        return unguarded.send('Target.attachToTarget', {
          targetId: params.targetId,
          flatten: true,
        });
      if (pageLike) {
        const attached = await unguarded.send('Target.attachToTarget', {
          targetId: params.targetId,
          flatten: true,
        });
        try {
          await unguarded
            .send('Runtime.runIfWaitingForDebugger', {}, attached.sessionId)
            .catch(() => {});
          const { frameTree } = await timedSend(
            unguarded,
            'Page.getFrameTree',
            {},
            attached.sessionId,
            3000,
            `attach probe ${targetInfo.type} ${params.targetId}`
          );
          if (targetInfo.type === 'page' && !options.protectedFrameDrivable)
            await checkBrowserPage(
              unguarded,
              catalog,
              options.protectedOrigins,
              frameTree,
              attached.sessionId
            );
          if (
            privilegedDocument(catalog, options.protectedOrigins, frameTree?.frame?.url) &&
            !(options.extensionFrames && catalog.extensionFrame(frameTree.frame.url))
          )
            throw refusal('protected frame');
          if (
            targetInfo.type !== 'iframe' &&
            protectedOrigin(catalog, frameTree?.frame.securityOrigin) &&
            !(options.extensionFrames && catalog.extensionFrame(frameTree.frame.securityOrigin))
          )
            throw refusal('protected frame');
        } finally {
          await unguarded.send(
            'Target.setAutoAttach',
            { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
            attached.sessionId
          );
          await unguarded.send('Target.detachFromTarget', { sessionId: attached.sessionId });
        }
      }
    }
    const frameRules = options.extensionFrames ? options.protectedOrigins.extensionFrames : null;
    const inputMethod = method.startsWith('Input.');
    const gated =
      frameRules &&
      sessionId &&
      targetId &&
      (frameRules.whenShown.includes(method) || frameRules.whilePresent.includes(method));
    const held = gated ? await extensionFramesOf(targetId) : [];
    if (
      held.length &&
      frameRules.whilePresent.includes(method) &&
      !(options.exposeFramePDF && method === 'Page.printToPDF')
    )
      throw new Error(frameRules.presentRefusal);
    const focusBlocks =
      held.length > 0 &&
      (inputMethod || options.screenshotFocus !== 'ignored') &&
      (await frameFocused(targetId, held));
    const blocked =
      held.length &&
      frameRules.whenShown.includes(method) &&
      ((await frameShown(targetId, held)) || focusBlocks);
    if (blocked) throw new Error(frameRules.shownRefusal);
    const failure = options.fail?.(method, params ?? {}, children.has(sessionId));
    if (failure) throw new Error(failure);
    if (options.refuse?.(method, params ?? {}, children.has(sessionId))) {
      await pause(options.refuseLatencyMs ?? 0);
      throw refusal('browser-wide call');
    }
    if (
      options.refuseFrameAttach &&
      method === 'Target.attachToTarget' &&
      !pages.has(params?.targetId)
    )
      throw refusal('slicc only attaches to tabs it knows');
    if (
      sessionId &&
      children.has(sessionId) &&
      options.childPageLatencyMs &&
      method.startsWith('Page.')
    )
      await pause(options.childPageLatencyMs);
    if (sessionId && closed.has(sessionId)) throw refusal("target is on seven's origin");
    if (options.refuseForeign && sessionId && foreign.has(sessionId)) {
      await pause(options.foreignLatencyMs ?? 0);
      throw refusal('slicc only drives the tabs it opened');
    }
    if (
      options.ownContextsOnly &&
      method === 'Storage.clearCookies' &&
      !contexts.has(params?.browserContextId)
    )
      throw refusal('cookies in a context slicc did not create');
    options.trace?.push({ at: Date.now(), method, params, sessionId });
    if (options.swallow?.(method, params ?? {}, children.has(sessionId))) return {};
    let forward = fetchReply?.forward ?? params;
    if (options.stripUniversalAccess && method === 'Page.createIsolatedWorld' && params) {
      forward = { ...params };
      delete forward.grantUniveralAccess;
      delete forward.contentSecurityPolicy;
    }
    if (
      options.narrowAutoAttach &&
      method === 'Target.setAutoAttach' &&
      params?.autoAttach &&
      Array.isArray(params.filter) &&
      !sessionId
    ) {
      forward = {
        ...params,
        filter: [{ type: 'tab' }],
      };
    }
    const send = (actual = forward) => {
      forwarded.push({ method, params: actual, sessionId, sentAt: Date.now() });
      if (forwarded.length > 200) forwarded.splice(0, forwarded.length - 200);
      return client.send(method, actual, sessionId);
    };
    if (messages.length > 200) messages.splice(0, messages.length - 200);
    let result = await childCommand(
      method,
      forward ?? {},
      sessionId,
      () =>
        options.resumeUnexposed &&
        guardedRoutes(options) &&
        tabStartup(tabSessions, sessionId, method)
          ? checkedTabStartup(
              tabSessions,
              sessions,
              browser,
              catalog,
              sessionId,
              method,
              forward ?? {},
              () => {
                options.stockRouteAudit?.(method, sessionId, 'tab-forward');
                return send();
              }
            )
          : mixed
            ? mixed.command(method, forward ?? {}, sessionId, send)
            : send(),
      catalog,
      options,
      sessions
    );
    if (projectSealed) result = projectSealed(result);
    if (method === 'Page.getNavigationHistory') {
      learnFrames();
      result = historyReply(catalog, frames.get(targetId), result);
    }
    if (method === 'Page.startScreencast' && sessionId) casting.add(sessionId);
    if (method === 'Page.stopScreencast' && sessionId) {
      casting.delete(sessionId);
      castStopped.delete(sessionId);
    }
    const after = held.length ? await extensionFramesOf(targetId) : [];
    const focusBlocksAfter =
      after.length > 0 &&
      (inputMethod || options.screenshotFocus !== 'ignored') &&
      (await frameFocused(targetId, after));
    if (
      after.length &&
      frameRules.whenShown.includes(method) &&
      ((await frameShown(targetId, after)) || focusBlocksAfter)
    )
      throw new Error(frameRules.shownRefusal);
    learnWorlds();
    await pause(options.replyLatency?.(method, params ?? {}) ?? 0);
    if (
      method === 'Page.navigate' &&
      sessionId &&
      options.staleLoad?.(sessionId, children.has(sessionId))
    )
      events.push({ method: 'Page.loadEventFired', sessionId, params: { timestamp: 0 } });
    if (method === 'Target.createTarget' && result?.targetId) pages.add(result.targetId);
    if (method === 'Target.createBrowserContext' && result?.browserContextId)
      contexts.add(result.browserContextId);
    if (method === 'Target.attachToTarget' && result?.sessionId) {
      bindReply(sessions, options, params.targetId, result);
      if (!shielded.has(params.targetId)) {
        const { targetInfo } = await unguarded.send('Target.getTargetInfo', {
          targetId: params.targetId,
        });
        if (targetInfo.type === 'page') {
          shielded.add(params.targetId);
          pages.add(params.targetId);
          readyShields.set(
            params.targetId,
            shield(params.targetId).catch(() => {})
          );
        }
      }
      await readyShields.get(params.targetId);
    }
    if (treeProject) {
      const projected = await treeProject(result);
      if (projected) return projected;
    }
    if (
      catalog &&
      !options.extensionFrames &&
      ['Page.getFrameTree', 'Page.getResourceTree'].includes(method) &&
      result?.frameTree
    ) {
      frameProtection(result.frameTree, catalog, options, frameBlocked);
      result = {
        ...result,
        frameTree: scrubFrameTree(result.frameTree, frameBlocked, options, catalog),
      };
    }
    if (method === 'Target.getTargetInfo' && catalog) {
      const info = result.targetInfo;
      if (info && (await protectedIframe(info)) && options.redactIframeUrlKeepId)
        return { ...result, targetInfo: rewriteIframeInfo(info, options) };
      if (info && (await protectedIframe(info))) throw refusal('protected target');
      return { ...result, targetInfo: redactInfo(info) };
    }
    if (method === 'Target.getTargets' && Array.isArray(result?.targetInfos)) {
      const visible = [];
      for (const info of result.targetInfos) {
        if (
          options.extensionFrames &&
          !options.exposeExtensionFrames &&
          catalog?.extensionFrame(info.url)
        )
          continue;
        const blockedIframe = catalog ? await protectedIframe(info) : false;
        if (blockedIframe && options.redactIframeUrlKeepId) {
          visible.push(rewriteIframeInfo(info, options));
          continue;
        }
        if (blockedIframe) continue;
        const worker = workerType(info);
        const blocked =
          catalog && (await listingDecision(() => decision(info.targetId, info, true)));
        if (
          blocked &&
          worker &&
          (options.rewriteProtectedWorkers || options.emptyWorkerTargetInfo)
        ) {
          if (workerHeldUntil && Date.now() < workerHeldUntil) continue;
          visible.push(rewriteWorkerInfo(info));
          continue;
        }
        if (blocked && worker && options.delayProtectedListMs) {
          if (!listHoldStart) listHoldStart = Date.now();
          if (Date.now() < listHoldStart + options.delayProtectedListMs) continue;
          visible.push(redactInfo(info));
          continue;
        }
        if (
          !mentions(info) &&
          !(options.hideTypes ?? []).includes(info.type) &&
          (!catalog || options.exposeProtectedWorkers || !blocked)
        ) {
          if (blocked && worker && workerHeldUntil && Date.now() < workerHeldUntil) continue;
          visible.push(catalog ? redactInfo(info) : info);
        }
      }
      return { ...result, targetInfos: visible };
    }
    if (
      method === 'Page.getFrameTree' &&
      result?.frameTree &&
      catalog &&
      blockedSubframePages.has(targetId)
    )
      await includeErrorDocuments(
        unguarded,
        result.frameTree,
        catalog,
        options.protectedOrigins.errorPage?.url
      );
    if (
      options.extensionFrames &&
      [
        'Page.getFrameTree',
        'DOM.getDocument',
        'DOMSnapshot.captureSnapshot',
        'Accessibility.getFullAXTree',
        'Accessibility.getPartialAXTree',
        'DOM.describeNode',
        'DOM.getOuterHTML',
        'Runtime.evaluate',
      ].includes(method) &&
      !options.exposeFramePageReads &&
      !(options.forwardFrameReads ?? []).includes(method)
    )
      return scrubExtensionSecrets(result);
    if (method === 'Target.attachToTarget' && (recordedReply(result) || guardedRoutes(options)))
      return releaseRoute(
        client,
        sessions,
        params.targetId,
        sessionId,
        result,
        true,
        options.publicReplies
      );
    return options.redirectSecrets && catalog ? redactProtectedURLs(result, catalog) : result;
  }
}

export function emulatedGuard(browser, options = {}) {
  if (options.explicitAttach) return explicitAttachGuard(browser, options);
  const eventRoutes = mixedRouteBook();
  const holdState = options.signInHold ? createSignInHoldState(options) : undefined;
  options = {
    ...options,
    eventRoutes,
    holdState,
    publicReplies: publicReplies(),
    signInHeld: (id) => isSignInHeld(holdState, id),
    sealedChildren: new Map(),
    originReads: originReadEvidence(browser.originReadFor),
  };
  const guard = options.workerRules
    ? emulatedGuardWithWorkerRules(browser, options)
    : emulatedGuardPlain(browser, options);
  let client = guard.client;
  if (options.signInHold) client = applySignInHold(client, browser, options);
  if (options.cookiePlant) client = applyCookiePlant(client, options);

  return {
    ...guard,
    client: eventRoutes.wrap({
      ...client,
      send: (method, params, session) =>
        options.publicReplies.run(
          method,
          params,
          session,
          () => client.send(method, params, session),
          (result) =>
            client.messages.push(
              JSON.stringify({ id: client.messages.length + 1, result, sessionId: session })
            )
        ),
    }),
    stop: async () => {
      try {
        await guard.stop();
      } finally {
        closeMixedPage(browser.client);
      }
    },
  };
}

export function withPausedSharedWorkerStall(client) {
  const paused = new Set();
  const note = (event) => {
    if (
      event?.method === 'Target.attachedToTarget' &&
      event.params?.targetInfo?.type === 'shared_worker' &&
      event.params?.waitingForDebugger &&
      event.params?.sessionId
    )
      paused.add(event.params.sessionId);
  };
  for (const event of client.events ?? []) note(event);
  const events = client.events ?? [];
  const push = events.push.bind(events);
  events.push = (...items) => {
    for (const event of items) note(event);
    return push(...items);
  };
  return {
    ...client,
    events,
    pausedSharedSessions: paused,
    send: async (method, params, sessionId) => {
      if (method === 'Runtime.runIfWaitingForDebugger' && sessionId) paused.delete(sessionId);
      if (method === 'Target.detachFromTarget' && params?.sessionId)
        paused.delete(params.sessionId);
      if (method === 'Target.createTarget' && paused.size > 0)
        throw new Error('CDP timed out: Target.createTarget');
      return client.send(method, params, sessionId);
    },
  };
}
