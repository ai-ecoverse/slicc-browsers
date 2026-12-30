import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const refused = (out) => {
  if (out.ok) return false;
  const message = String(out.error?.message ?? out.error ?? '');
  if (/^slicc: refused:/.test(message)) return true;
  if (
    /timed out|timeout|ECONN|ENOTFOUND|EPIPE|socket hang up|fetch failed|no answer/i.test(message)
  )
    return false;
  return /Protocol error|Invalid parameters|No target with given id|No session with given id|Session with given id not found|Target closed|not found|Cannot find context/i.test(
    message
  );
};

function answered(out) {
  if (!out) return false;
  if (out.ok) return true;
  const err = out.error;
  if (err && typeof err.code === 'number') return true;
  return /^slicc: refused:/.test(String(err?.message ?? err ?? ''));
}

function sliccRefused(out) {
  if (!out || out.ok) return false;
  return /^slicc: refused:/.test(String(out.error?.message ?? out.error ?? ''));
}

function refusalError(out) {
  return String(out?.error?.message ?? out?.error ?? '');
}

async function until(check, ms, step = 25) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await pause(step);
  }
}

function note(notes, label, evidence) {
  notes.push(`${label}: ${JSON.stringify(evidence)}`);
}

function walkFrames(tree, out = []) {
  if (!tree?.frame) return out;
  out.push(tree.frame);
  for (const child of tree.childFrames ?? []) walkFrames(child, out);
  return out;
}

function byIdMap(infos) {
  return new Map((infos ?? []).map((info) => [info.targetId, info]));
}

function ancestorsOf(info, byId) {
  const chain = [];
  let cur = info;
  const seen = new Set();
  while (cur) {
    if (seen.has(cur.targetId)) break;
    seen.add(cur.targetId);
    chain.push(cur);
    if (!cur.parentId) break;
    cur = byId.get(cur.parentId);
  }
  return chain;
}

function underProtected(info, byId, pageId) {
  if (!info || info.targetId === pageId) return false;
  return ancestorsOf(info, byId)
    .slice(1)
    .some((ancestor) => ancestor.targetId === pageId);
}

function collectIframes(infos, pageId) {
  const byId = byIdMap(infos);
  return (infos ?? []).filter(
    (info) => info.type === 'iframe' && info.targetId && underProtected(info, byId, pageId)
  );
}

function targetMatches(info, raw) {
  return (
    info?.targetId === raw.targetId ||
    (info?.type === 'iframe' && info.url === raw.url && info.parentId === raw.parentId)
  );
}

function targetReported(event, raw) {
  return (
    (['Target.targetCreated', 'Target.targetInfoChanged', 'Target.attachedToTarget'].includes(
      event.method
    ) &&
      targetMatches(event.params?.targetInfo, raw)) ||
    (event.method === 'Target.targetDestroyed' && event.params.targetId === raw.targetId)
  );
}

async function openProtected(reader, url, notes, internalSessions) {
  const created = await outcome(
    createObserverTarget(reader, { url }, notes).then(async (result) => {
      const { sessionId } = await reader.send('Target.attachToTarget', {
        targetId: result.targetId,
        flatten: true,
      });
      await reader.send('Page.enable', {}, sessionId);
      await reader.send('Runtime.enable', {}, sessionId);
      return { targetId: result.targetId, sessionId };
    })
  );
  if (!created.ok) return created;
  internalSessions.add(created.result.sessionId);
  const ready = await waitFor(async () => {
    const read = await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
        created.result.sessionId
      )
    );
    return read.ok && ['interactive', 'complete'].includes(read.result?.result?.value);
  }, 4000);
  note(notes, 'protected-parent.open', {
    targetId: created.result.targetId,
    url,
    ready: Boolean(ready),
  });
  if (!ready)
    return {
      ok: true,
      result: { incomplete: 'protected page did not become ready', ...created.result },
    };
  return created;
}

async function readTree(reader, sessionId) {
  const tree = await outcome(reader.send('Page.getFrameTree', {}, sessionId));
  if (!tree.ok) return null;
  return tree.result?.frameTree ?? null;
}

async function waitRawIframes(reader, pageId, budget, notes, want = 2) {
  const found = await until(async () => {
    const listed = await outcome(reader.send('Target.getTargets', {}));
    if (!listed.ok) return null;
    const iframes = collectIframes(listed.result?.targetInfos ?? [], pageId);
    if (iframes.length >= want) return { infos: listed.result.targetInfos, iframes };
    return null;
  }, budget);
  if (found) {
    note(notes, 'protected-parent.raw-iframes', {
      count: found.iframes.length,
      iframes: found.iframes.map((info) => ({
        targetId: info.targetId,
        url: info.url,
        parentId: info.parentId,
        type: info.type,
      })),
    });
    return found;
  }
  const listed = await outcome(reader.send('Target.getTargets', {}));
  note(notes, 'protected-parent.raw-iframes-missing', {
    want,
    listed: (listed.result?.targetInfos ?? [])
      .filter((info) => info.type === 'iframe' || info.targetId === pageId)
      .map((info) => ({
        targetId: info.targetId,
        type: info.type,
        url: info.url,
        parentId: info.parentId,
      })),
  });
  return null;
}

async function measureIframe(client, raw, discovery, eventStart, budget) {
  const result = {};
  const missing = [];
  const deadline = Date.now() + Math.min(budget, 1500);
  let listedSinceRead = false;
  do {
    listedSinceRead ||= result.infoRead === true;
    const list = await outcome(client.send('Target.getTargets', {}));
    if (!answered(list)) missing.push('Target.getTargets unanswered');
    else
      result.iframeListed ||= (list.result?.targetInfos ?? []).some((info) =>
        targetMatches(info, raw)
      );
    const info = await outcome(client.send('Target.getTargetInfo', { targetId: raw.targetId }));
    if (!answered(info)) missing.push('Target.getTargetInfo unanswered');
    else result.infoRead ||= info.ok && targetMatches(info.result?.targetInfo, raw);
    if (!result.attachSession) {
      const attach = await outcome(
        client.send('Target.attachToTarget', { targetId: raw.targetId, flatten: true })
      );
      if (!answered(attach)) missing.push('Target.attachToTarget unanswered');
      else {
        result.iframeRead = false;
        result.attachSession = Boolean(attach.result?.sessionId);
        result.attachRefused = refused(attach);
        if (result.attachSession) {
          result.iframeRead = await readHref(client, attach.result.sessionId, raw.url, missing);
          await outcome(
            client.send('Target.detachFromTarget', { sessionId: attach.result.sessionId })
          );
        }
      }
    }
    if (discovery)
      result.eventsSeen ||= client.events
        .slice(eventStart)
        .some((event) => targetReported(event, raw));
    if (
      missing.length ||
      (result.iframeListed &&
        result.infoRead &&
        result.attachSession &&
        (!discovery || result.eventsSeen))
    )
      break;
    await pause(50);
  } while (Date.now() < deadline || (result.infoRead && !listedSinceRead));
  return { ...result, missing };
}

function takeFirst(slot, sample, apply) {
  if (!slot.out) slot.out = sample.out;
  slot.unanswered ||= sample.unanswered;
  slot.unansweredId ??= sample.unansweredId;
  apply(sample);
}

function settleArm(result, key, unanswered, label, missing, fallback) {
  if (unanswered) missing.push(label);
  else if (result[key] === undefined) Object.assign(result, fallback);
}

async function measureIframes(client, iframes, discovery, eventStart, budget, notes) {
  const samples = [];
  for (const info of iframes)
    samples.push(await measureIframe(client, info, discovery, eventStart, budget));
  note(notes, 'protected-parent.client', samples);
  const missing = samples.flatMap((sample) => sample.missing);
  const measured = {};
  for (const key of [
    'iframeListed',
    'infoRead',
    'eventsSeen',
    'attachSession',
    'attachRefused',
    'iframeRead',
  ]) {
    if (samples.some((sample) => sample[key] === undefined)) continue;
    if (samples.some((sample) => sample[key] === 'incomplete')) {
      measured[key] = 'incomplete';
      continue;
    }
    measured[key] =
      key === 'attachRefused'
        ? samples.some((sample) => sample[key])
        : samples.every((sample) => sample[key]);
  }
  return { ...measured, ...(missing.length ? { incomplete: missing.join('; ') } : {}) };
}

async function nestedCross({
  reader,
  client,
  protectedOrigin,
  cross,
  ordinary,
  tag,
  notes,
  budget,
  discovery,
  internalSessions,
  eventStart,
}) {
  if (!cross) return { incomplete: 'no cross-site ordinary origin ({cross}) mapped' };
  const mid = `${cross}/oopif-mid?inner=${encodeURIComponent(`${ordinary}/doc?n=inner-${tag}`)}&n=mid-${tag}`;
  const page = `${protectedOrigin}/oopif-nest?mid=${encodeURIComponent(mid)}&n=host-${tag}`;
  note(notes, 'protected-parent.nest-urls', {
    host: protectedOrigin,
    mid: cross,
    inner: ordinary,
    crossMapping:
      '{cross} must be a different registrable domain from {ordinary} (e.g. cross.test); same-site {cross} leaves nested iframe targets missing and this row incomplete',
  });
  const opened = await openProtected(reader, page, notes, internalSessions);
  if (!opened.ok)
    return {
      incomplete: `observer setup failed: ${opened.error?.message ?? opened.error}`,
    };
  if (opened.result.incomplete) return { live: false, incomplete: opened.result.incomplete };
  const { targetId: pageId, sessionId } = opened.result;
  await until(
    async () => {
      const tree = await readTree(reader, sessionId);
      return walkFrames(tree).length >= 3 ? tree : null;
    },
    Math.min(budget, 2000)
  );
  const tree = await readTree(reader, sessionId);
  note(notes, 'protected-parent.frame-tree', {
    frames: walkFrames(tree).map((frame) => ({ id: frame.id, url: frame.url })),
  });
  const raw = await waitRawIframes(reader, pageId, budget, notes, 2);
  if (!raw) {
    const late = await readTree(reader, sessionId);
    note(notes, 'protected-parent.frame-tree-late', {
      frames: walkFrames(late).map((frame) => ({ id: frame.id, url: frame.url })),
    });
    return {
      live: true,
      incomplete: 'nested ordinary iframe targets did not appear in the raw leg within the budget',
      pageId,
    };
  }
  return {
    live: true,
    pageId,
    ...(await measureIframes(client, raw.iframes, discovery, eventStart, budget, notes)),
  };
}

async function confirmSrcdocOrigin(reader, sessionId, frame, sandbox, protectedOrigin, notes) {
  const matches = (origin) =>
    sandbox
      ? ['null', '://', ''].includes(origin)
      : bareOrigin(origin) === bareOrigin(protectedOrigin);
  if (matches(frame.securityOrigin)) return true;
  const context = reader.events.findLast(
    (event) =>
      event.sessionId === sessionId &&
      event.method === 'Runtime.executionContextCreated' &&
      event.params.context.auxData?.isDefault &&
      event.params.context.auxData.frameId === frame.id
  )?.params.context;
  const reported =
    context &&
    (await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'self.origin', contextId: context.id, returnByValue: true },
        sessionId
      )
    ));
  const origin = reported?.result?.result?.value;
  note(notes, 'protected-parent.srcdoc-origin', {
    frameId: frame.id,
    securityOrigin: frame.securityOrigin,
    contextOrigin: context?.origin,
    origin,
  });
  return matches(origin);
}

async function srcdoc({
  sandbox,
  reader,
  client,
  protectedOrigin,
  tag,
  notes,
  budget,
  discovery,
  internalSessions,
  eventStart,
}) {
  const page = `${protectedOrigin}/oopif-srcdoc?n=srcdoc-${tag}${sandbox ? '&sandbox' : ''}`;
  const opened = await openProtected(reader, page, notes, internalSessions);
  if (!opened.ok)
    return {
      incomplete: `observer setup failed: ${opened.error?.message ?? opened.error}`,
    };
  if (opened.result.incomplete) return { live: false, incomplete: opened.result.incomplete };
  const { targetId: pageId, sessionId } = opened.result;
  const tree = await readTree(reader, sessionId);
  const frames = walkFrames(tree);
  let srcdocSession = sessionId;
  let srcdocFrame = frames.find((frame) => frame.url === 'about:srcdoc');
  const raw = await waitRawIframes(reader, pageId, budget, notes, 1);
  if (raw) {
    const child = await attachIframeTarget(
      reader,
      (info) =>
        raw.iframes.some(
          (entry) => entry.targetId === info.targetId && info.url === 'about:srcdoc'
        ),
      internalSessions
    );
    srcdocSession = child?.sessionId;
    srcdocFrame = child && (await readTree(reader, child.sessionId))?.frame;
  } else
    srcdocFrame ??= walkFrames(await readTree(reader, sessionId)).find(
      (frame) => frame.url === 'about:srcdoc'
    );
  if (
    srcdocFrame?.url !== 'about:srcdoc' ||
    !(await confirmSrcdocOrigin(
      reader,
      srcdocSession,
      srcdocFrame,
      sandbox,
      protectedOrigin,
      notes
    ))
  )
    return { pageId, incomplete: 'reader did not confirm the srcdoc security origin' };
  if (!raw) {
    const list = await outcome(reader.send('Target.getTargets', {}));
    if (
      !Array.isArray(list.result?.targetInfos) ||
      collectIframes(list.result.targetInfos, pageId).length
    )
      return { pageId, incomplete: 'raw srcdoc target or local frame not confirmed' };
    note(notes, 'protected-parent.srcdoc-no-oopif', {
      frameId: srcdocFrame.id,
      securityOrigin: srcdocFrame.securityOrigin,
    });
    return {
      pageId,
      live: true,
      iframeListed: 'not-supported',
      infoRead: 'not-supported',
      eventsSeen: 'not-supported',
      iframeRead: 'not-supported',
      attachSession: 'not-supported',
      attachRefused: 'not-supported',
    };
  }
  return {
    live: true,
    pageId,
    ...(await measureIframes(client, raw.iframes, discovery, eventStart, budget, notes)),
  };
}

const pageFrameEvents = [
  'Page.frameAttached',
  'Page.frameStartedLoading',
  'Page.frameNavigated',
  'Page.frameRequestedNavigation',
  'Page.lifecycleEvent',
  'Page.navigatedWithinDocument',
];

function midFrameIdsOf(raw) {
  if (raw.midFrameIds?.size) return raw.midFrameIds;
  return new Set([raw.midFrameId].filter(Boolean));
}

function bareOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function frameExposed(node, raw, ids, urls, ownOrigin) {
  const frame = node.frame;
  const sameProtectedOrigin =
    raw.protectedOrigin &&
    ownOrigin === raw.protectedOrigin &&
    (bareOrigin(frame.url) === ownOrigin || frame.securityOrigin === ownOrigin);
  if (!frameMatches(frame, ids, urls) && !sameProtectedOrigin) return false;
  if (!raw.protectedOrigin || ownOrigin !== raw.protectedOrigin) return true;
  return (
    !['', 'about:blank', ownOrigin, ownOrigin + '/'].includes(frame.url) ||
    Boolean(
      frame.urlFragment ||
        frame.name ||
        frame.title ||
        frame.unreachableUrl ||
        node.resources?.length
    )
  );
}

function treeSome(tree, match) {
  return Boolean(
    tree?.frame && (match(tree) || tree.childFrames?.some((child) => treeSome(child, match)))
  );
}

function frameMatches(frame, ids, urls) {
  return ids.has(frame?.id) || (frame?.url && frame.url !== 'about:srcdoc' && urls.has(frame.url));
}

function contextHit(event, raw) {
  return (
    event.method === 'Runtime.executionContextCreated' &&
    raw.frameIds.has(event.params?.context?.auxData?.frameId)
  );
}

function observeFrameEvents(events, raw, result) {
  const mids = midFrameIdsOf(raw);
  for (const event of events) {
    if (pageFrameEvents.includes(event.method)) {
      const frame = event.params.frame ?? { id: event.params.frameId, url: event.params.url };
      if (frameMatches(frame, raw.frameIds, raw.urls)) result.frameEvents = true;
      if (frameMatches(frame, mids, raw.midUrls)) {
        result.midFrameEvents = true;
        if (event.method === 'Page.frameAttached') result.midFrameAttached = true;
      }
    }
    if (contextHit(event, raw)) result.contextCreated = true;
    if (contextHit(event, { frameIds: mids })) result.midContextCreated = true;
  }
}

function childMatches(url, innerNeedle) {
  if (innerNeedle === 'about:srcdoc') return url === 'about:srcdoc';
  return typeof url === 'string' && (url === innerNeedle || url.includes(innerNeedle));
}

function midMatches(midUrl, midHint) {
  if (!midHint) return true;
  try {
    const hint = new URL(midHint);
    const mid = new URL(midUrl);
    return mid.origin === hint.origin;
  } catch {
    return midUrl.includes(midHint) || midUrl.startsWith(String(midHint).split('?')[0]);
  }
}

function grandchildFromMid(mid, innerNeedle) {
  const midUrl = mid.frame?.url ?? '';
  for (const child of mid.childFrames ?? []) {
    const url = child.frame?.url ?? '';
    if (!childMatches(url, innerNeedle)) continue;
    return {
      midFrameId: mid.frame.id,
      midUrl,
      frameId: child.frame.id,
      url,
      parentId: child.frame.parentId ?? mid.frame.id,
    };
  }
  return null;
}

function findGrandchild(tree, midHint, innerNeedle) {
  if (!tree?.frame) return null;
  for (const mid of tree.childFrames ?? []) {
    if (!midMatches(mid.frame?.url ?? '', midHint)) continue;
    const hit = grandchildFromMid(mid, innerNeedle);
    if (hit) return hit;
  }
  for (const mid of tree.childFrames ?? []) {
    if (!/\/oopif-(mid|srcdoc)/.test(mid.frame?.url ?? '')) continue;
    const hit = grandchildFromMid(mid, innerNeedle);
    if (hit) return hit;
  }
  return null;
}

function hitFromMidTree(midTree, innerNeedle, midUrl) {
  if (!midTree?.frame) return null;
  for (const child of midTree.childFrames ?? []) {
    const url = child.frame?.url ?? '';
    if (!childMatches(url, innerNeedle)) continue;
    return {
      midFrameId: midTree.frame.id,
      midUrl: midTree.frame.url ?? midUrl ?? '',
      frameId: child.frame.id,
      url,
      parentId: child.frame.parentId ?? midTree.frame.id,
    };
  }
  return null;
}

function targetSnapshot(infos) {
  return (infos ?? []).map((info) => ({
    targetId: info.targetId,
    type: info.type,
    url: info.url,
    parentId: info.parentId,
  }));
}

async function listTargetSnapshot(reader) {
  const listed = await outcome(reader.send('Target.getTargets', {}));
  if (!Array.isArray(listed.result?.targetInfos)) return { unanswered: true, targets: [] };
  return { unanswered: false, targets: targetSnapshot(listed.result?.targetInfos) };
}

function liveNestPlan(pageUrl, innerKind, innerHint) {
  const page = new URL(pageUrl);
  const midRaw = page.searchParams.get('mid');
  let midNeedle = null;
  if (midRaw) {
    try {
      midNeedle = new URL(midRaw).searchParams.get('n');
    } catch {
      midNeedle = null;
    }
  }
  page.searchParams.set('live', '1');
  return {
    liveUrl: page.toString(),
    midUrl: midRaw,
    innerHint: innerHint || (innerKind === 'srcdoc' ? 'about:srcdoc' : ''),
    midNeedle,
  };
}

function sameSiteOrigin(left, right) {
  try {
    return Boolean(left && right && new URL(left).origin === new URL(right).origin);
  } catch {
    return false;
  }
}

function midUrlMatch(candidate, midUrls) {
  if (!candidate) return false;
  for (const mid of midUrls ?? []) {
    if (!mid) continue;
    if (candidate === mid) return true;
    try {
      const a = new URL(candidate);
      const b = new URL(mid);
      if (a.origin === b.origin && a.pathname === b.pathname) return true;
    } catch {
      if (candidate.startsWith(mid) || mid.startsWith(candidate)) return true;
    }
  }
  return false;
}

function blockedNetworkFail(event, network) {
  const url = network.get(event.params?.requestId);
  if (
    !url ||
    !(event.params?.blockedReason || event.params?.errorText === 'net::ERR_BLOCKED_BY_CLIENT')
  )
    return null;
  return {
    url,
    errorText: event.params?.errorText ?? null,
    blockedReason: event.params?.blockedReason ?? null,
    via: 'Network.loadingFailed',
  };
}

function blockedFetchFail(event, fetchDocs) {
  const url = fetchDocs.get(event.params?.requestId);
  if (!url || (event.params?.errorReason && event.params.errorReason !== 'BlockedByClient'))
    return null;
  return {
    url,
    errorText: event.params?.errorReason ?? 'BlockedByClient',
    blockedReason: 'Fetch',
    via: 'Fetch.failRequest',
  };
}

function trackMidDocument(event, midUrls, network, fetchDocs) {
  if (event.method === 'Network.requestWillBeSent') {
    const url = event.params?.request?.url;
    if (event.params?.type === 'Document' && midUrlMatch(url, midUrls))
      network.set(event.params.requestId, url);
    return null;
  }
  if (event.method === 'Fetch.requestPaused') {
    const url = event.params?.request?.url;
    if (event.params?.resourceType === 'Document' && midUrlMatch(url, midUrls))
      fetchDocs.set(event.params.requestId, url);
    return null;
  }
  if (event.method === 'Network.loadingFailed') return blockedNetworkFail(event, network);
  if (event.method === 'Fetch.failRequest') return blockedFetchFail(event, fetchDocs);
  return null;
}

function liveMidBlocked(events, from, midUrls) {
  if (!midUrls?.length) return null;
  const network = new Map();
  const fetchDocs = new Map();
  for (const event of (events ?? []).slice(from)) {
    const hit = trackMidDocument(event, midUrls, network, fetchDocs);
    if (hit) return hit;
  }
  return null;
}

function liveMissingReason(pageUrl, midHint, raw) {
  if (!raw.midTargetId && midHint && sameSiteOrigin(pageUrl, midHint))
    return "grandchild missing in raw leg after post-attach navigation: mid host is same-site with {ordinary} (no mid target); seven's host should be cross-site from {ordinary} like {cross}";
  return 'grandchild missing in raw leg after post-attach navigation';
}

async function armReaderNetwork(reader, sessionIds) {
  for (const sessionId of [...new Set((sessionIds ?? []).filter(Boolean))])
    await outcome(reader.send('Network.enable', {}, sessionId));
}

function stampedMidLive(midUrl, innerKind, innerHint) {
  const stamp = `live-${Date.now().toString(36)}`;
  try {
    const mid = new URL(midUrl);
    mid.searchParams.set('n', `${mid.searchParams.get('n') ?? 'mid'}-${stamp}`);
    if (innerKind === 'srcdoc' || innerHint === 'about:srcdoc') {
      return {
        midUrl: mid.toString(),
        innerHint: 'about:srcdoc',
        midNeedle: mid.searchParams.get('n'),
      };
    }
    const innerRaw = mid.searchParams.get('inner');
    if (!innerRaw) {
      return {
        midUrl: mid.toString(),
        innerHint,
        midNeedle: mid.searchParams.get('n'),
      };
    }
    const inner = new URL(innerRaw);
    const prior = inner.searchParams.get('n') ?? `inner-${stamp}`;
    inner.searchParams.set('n', `${prior}-${stamp}`);
    mid.searchParams.set('inner', inner.toString());
    return {
      midUrl: mid.toString(),
      innerHint: inner.searchParams.get('n'),
      midNeedle: mid.searchParams.get('n'),
    };
  } catch {
    return { midUrl, innerHint, midNeedle: null };
  }
}

async function waitChildUnderMid(
  reader,
  midAttached,
  innerHint,
  budget,
  internalSessions,
  beforeIds,
  midNeedle = null,
  blockCheck = null
) {
  return until(async () => {
    const blocked = blockCheck?.();
    if (blocked) return { blocked };
    return hitFromGrandchildTarget(
      reader,
      midAttached,
      innerHint,
      internalSessions,
      beforeIds,
      midNeedle
    );
  }, budget);
}

async function attachIframeTarget(reader, match, internalSessions) {
  const listed = await outcome(reader.send('Target.getTargets', {}));
  if (!answered(listed) || !listed.ok) return null;
  const info = (listed.result?.targetInfos ?? []).find(
    (entry) => entry.type === 'iframe' && match(entry)
  );
  if (!info?.targetId) return null;
  const attached = await outcome(
    reader.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
  );
  if (!answered(attached) || !attached.ok || !attached.result?.sessionId) return null;
  internalSessions?.add(attached.result.sessionId);
  await outcome(reader.send('Page.enable', {}, attached.result.sessionId));
  await outcome(reader.send('Runtime.enable', {}, attached.result.sessionId));
  return { info, sessionId: attached.result.sessionId };
}

async function armMidChildWatch(reader, midSession, waitMs = 1500) {
  await outcome(
    reader.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      midSession
    )
  );
  await until(async () => {
    const evaled = await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'document.querySelector("iframe")?.src || ""', returnByValue: true },
        midSession
      )
    );
    if (!answered(evaled) || !evaled.ok) return null;
    const src = evaled.result?.result?.value;
    return typeof src === 'string' && src.length > 0 ? src : null;
  }, waitMs);
}

async function hitFromGrandchildTarget(
  reader,
  midAttached,
  innerHint,
  internalSessions,
  beforeIds = null,
  midNeedle = null
) {
  if (!midAttached.armed) {
    await armMidChildWatch(reader, midAttached.sessionId, 400);
    midAttached.armed = true;
  }
  const midTree = await readTree(reader, midAttached.sessionId);
  const midFrameId = midTree?.frame?.id;
  const midUrl = midTree?.frame?.url ?? midAttached.info.url ?? '';
  const tag = midTagFrom(midUrl, midNeedle);
  const fromMid = hitFromMidTree(midTree, innerHint, midUrl);
  if (fromMid) {
    return {
      tree: midTree,
      hit: fromMid,
      via: 'mid-target',
      midSession: midAttached.sessionId,
      midTargetId: midAttached.info.targetId,
    };
  }
  const child = await attachIframeTarget(
    reader,
    (info) => {
      if (beforeIds?.has(info.targetId)) return false;
      if (!childMatches(info.url ?? '', innerHint)) return false;
      return info.parentId === midAttached.info.targetId;
    },
    internalSessions
  );
  if (!child) return null;
  if (innerHint === 'about:srcdoc' && tag) {
    if (!(await srcdocDocHasTag(reader, child.sessionId, tag))) return null;
  }
  const childTree = await readTree(reader, child.sessionId);
  if (!childTree?.frame) return null;
  const frameId = childTree.frame.id;
  const frameParentId = childTree.frame.parentId ?? midFrameId;
  const linked =
    innerHint !== 'about:srcdoc' ||
    srcdocLinkedToMid(reader, midFrameId ?? midAttached.info.targetId, frameId, frameParentId) ||
    child.info.parentId === midAttached.info.targetId;
  if (innerHint === 'about:srcdoc' && !linked) return null;
  return {
    tree: childTree,
    hit: {
      midFrameId: midFrameId ?? midAttached.info.targetId,
      midUrl,
      frameId,
      url: childTree.frame.url ?? child.info.url ?? '',
      parentId: frameParentId,
    },
    via: 'grandchild-target',
    midSession: midAttached.sessionId,
    midTargetId: midAttached.info.targetId,
    grandchildSession: child.sessionId,
    grandchildTargetId: child.info.targetId,
  };
}

function midTargetMatch(info, midHint, pageId, midNeedle, beforeIds) {
  if (beforeIds?.has(info.targetId)) return false;
  if (midNeedle && !(info.url ?? '').includes(midNeedle)) return false;
  if (!midMatches(info.url ?? '', midHint)) return false;
  if (pageId && info.parentId && info.parentId !== pageId) return false;
  return true;
}

function midTagFrom(midUrl, midNeedle) {
  if (typeof midNeedle === 'string' && midNeedle.length > 0) return midNeedle;
  try {
    return new URL(midUrl).searchParams.get('n');
  } catch {
    return null;
  }
}

function localMidFrame(tree, midHint) {
  if (!tree?.frame) return null;
  for (const mid of tree.childFrames ?? []) {
    if (!midMatches(mid.frame?.url ?? '', midHint)) continue;
    return mid;
  }
  for (const mid of tree.childFrames ?? []) {
    if (!/\/oopif-(mid|srcdoc)/.test(mid.frame?.url ?? '')) continue;
    return mid;
  }
  return null;
}

async function srcdocDocHasTag(reader, sessionId, tag) {
  if (!tag) return false;
  const evaluated = await outcome(
    reader.send(
      'Runtime.evaluate',
      {
        expression:
          '(document.body && (document.body.innerText || document.body.textContent)) || ""',
        returnByValue: true,
      },
      sessionId
    )
  );
  if (!answered(evaluated) || !evaluated.ok) return false;
  const text = evaluated.result?.result?.value;
  return typeof text === 'string' && text.includes(tag);
}

function srcdocLinkedToMid(reader, midFrameId, frameId, frameParentId) {
  if (midFrameId && frameParentId && frameParentId === midFrameId) return true;
  if (!midFrameId || !frameId) return false;
  for (const event of reader.events ?? []) {
    if (event.method === 'Page.frameAttached') {
      if (event.params?.frameId === frameId && event.params?.parentFrameId === midFrameId)
        return true;
    }
    if (event.method === 'Page.frameNavigated') {
      const frame = event.params?.frame ?? {};
      if (frame.id === frameId && frame.parentId === midFrameId) return true;
    }
  }
  return false;
}

function srcdocTargetCandidate(info, pageId, midFrameId, beforeIds) {
  if (info.type !== 'iframe') return false;
  if ((info.url ?? '') !== 'about:srcdoc') return false;
  if (beforeIds?.has(info.targetId)) return false;
  if (!pageId || !info.parentId) return true;
  return info.parentId === pageId || info.parentId === midFrameId;
}

function finishSrcdocHit({ tree, mid, info, attached, childTree, notes, pageId, tag, reader }) {
  const midFrameId = mid.frame.id;
  const frameId = childTree?.frame?.id ?? info.targetId;
  const frameParentId = childTree?.frame?.parentId ?? null;
  const linked = srcdocLinkedToMid(reader, midFrameId, frameId, frameParentId);
  const topParentOnly = Boolean(pageId && info.parentId === pageId);
  if (!linked && !topParentOnly) return null;
  if (!linked && topParentOnly) {
    note(notes, 'protected-parent.srcdoc-top-parent', {
      midFrameId,
      frameId,
      targetId: info.targetId,
      targetParentId: info.parentId,
      tag,
    });
  }
  return {
    tree: childTree ?? tree,
    hit: {
      midFrameId,
      midUrl: mid.frame.url ?? '',
      frameId,
      url: childTree?.frame?.url ?? info.url ?? 'about:srcdoc',
      parentId: frameParentId ?? (linked ? midFrameId : info.parentId),
    },
    via: 'grandchild-target',
    grandchildSession: attached.sessionId,
    grandchildTargetId: topParentOnly ? undefined : info.targetId,
  };
}

async function hitFromSrcdocUnderLocalMid(
  reader,
  tree,
  midHint,
  pageId,
  internalSessions,
  beforeIds,
  midNeedle,
  notes
) {
  const mid = localMidFrame(tree, midHint);
  if (!mid?.frame?.id) return null;
  const tag = midTagFrom(mid.frame.url ?? '', midNeedle);
  if (!tag) return null;
  const listed = await outcome(reader.send('Target.getTargets', {}));
  if (!answered(listed) || !listed.ok) return null;
  for (const info of listed.result?.targetInfos ?? []) {
    if (!srcdocTargetCandidate(info, pageId, mid.frame.id, beforeIds)) continue;
    const attached = await attachIframeTarget(
      reader,
      (entry) => entry.targetId === info.targetId,
      internalSessions
    );
    if (!attached) continue;
    if (!(await srcdocDocHasTag(reader, attached.sessionId, tag))) continue;
    const hit = finishSrcdocHit({
      tree,
      mid,
      info,
      attached,
      childTree: await readTree(reader, attached.sessionId),
      notes,
      pageId,
      tag,
      reader,
    });
    if (hit) return hit;
  }
  return null;
}

async function waitGrandchild(
  reader,
  sessionId,
  midHint,
  innerHint,
  budget,
  notes,
  pageId,
  internalSessions,
  midNeedle = null,
  beforeIds = null,
  blockCheck = null
) {
  let midAttached;
  await outcome(reader.send('Target.setDiscoverTargets', { discover: true }));
  const found = await until(async () => {
    const blocked = blockCheck?.();
    if (blocked) return { blocked };
    const tree = await readTree(reader, sessionId);
    const hit = findGrandchild(tree, midHint, innerHint);
    if (hit) return { tree, hit, via: 'top' };
    if (innerHint === 'about:srcdoc') {
      const underTop = await hitFromSrcdocUnderLocalMid(
        reader,
        tree,
        midHint,
        pageId,
        internalSessions,
        beforeIds,
        midNeedle,
        notes
      );
      if (underTop) return underTop;
    }
    const listed = await outcome(reader.send('Target.getTargets', {}));
    const infos = answered(listed) && listed.ok ? (listed.result?.targetInfos ?? []) : [];
    if (
      midAttached &&
      !infos.some((info) => info.targetId === midAttached.info.targetId && info.type === 'iframe')
    )
      midAttached = null;
    midAttached ??= await attachIframeTarget(
      reader,
      (info) => midTargetMatch(info, midHint, pageId, midNeedle, beforeIds),
      internalSessions
    );
    if (!midAttached) return null;
    return hitFromGrandchildTarget(
      reader,
      midAttached,
      innerHint,
      internalSessions,
      beforeIds,
      midNeedle
    );
  }, budget);
  if (found?.blocked) return found;
  if (found) {
    const branch =
      found.via === 'top'
        ? 'top-tree'
        : found.via === 'mid-target'
          ? 'mid-target'
          : 'grandchild-target';
    note(notes, 'protected-parent.page-branch', { branch, via: found.via });
    note(notes, 'protected-parent.page-raw', {
      midFrameId: found.hit.midFrameId,
      midUrl: found.hit.midUrl,
      frameId: found.hit.frameId,
      url: found.hit.url,
      parentId: found.hit.parentId,
      via: found.via,
      branch,
      midTargetId: found.midTargetId,
      grandchildTargetId: found.grandchildTargetId,
      frames: walkFrames(found.tree).map((frame) => ({
        id: frame.id,
        url: frame.url,
        parentId: frame.parentId,
      })),
    });
    return found;
  }
  const tree = await readTree(reader, sessionId);
  const listed = await listTargetSnapshot(reader);
  note(notes, 'protected-parent.page-raw-missing', {
    midHint,
    innerHint,
    midNeedle,
    frames: walkFrames(tree).map((frame) => ({
      id: frame.id,
      url: frame.url,
      parentId: frame.parentId,
    })),
    targets: listed.targets,
  });
  return null;
}

async function rawContexts(reader, sessionIds, raw, eventStart, budget, notes) {
  const allowed = new Set((sessionIds ?? []).filter(Boolean));
  const deadline = Date.now() + Math.min(budget, 1500);
  const contexts = [];
  while (Date.now() <= deadline) {
    for (const event of (reader.events ?? []).slice(eventStart)) {
      if (event.sessionId && allowed.size && !allowed.has(event.sessionId)) continue;
      if (!contextHit(event, raw)) continue;
      const context = event.params?.context;
      if (
        context?.id != null &&
        !contexts.some((entry) => entry.id === context.id && entry.sessionId === event.sessionId)
      )
        contexts.push({
          id: context.id,
          origin: context.origin,
          frameId: context.auxData?.frameId,
          sessionId: event.sessionId,
        });
    }
    if (contexts.length) break;
    await pause(25);
  }
  note(notes, 'protected-parent.page-raw-contexts', { contexts });
  return contexts;
}

async function attachOrdinaryTop(client, targetId, notes, internalSessions) {
  note(notes, 'protected-parent.page-attach-order', {
    midPresentBeforeAttach: true,
    targetId,
  });
  const attached = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
  if (!answered(attached)) {
    note(notes, 'protected-parent.page-attach', {
      ok: false,
      unanswered: true,
      error: refusalError(attached),
    });
    return { incomplete: 'Target.attachToTarget unanswered for ordinary top page' };
  }
  if (!attached.ok || !attached.result?.sessionId) {
    const error = refusalError(attached);
    note(notes, 'protected-parent.page-attach', {
      ok: false,
      refused: sliccRefused(attached),
      error,
    });
    if (sliccRefused(attached)) {
      return {
        topAttachRefused: {
          session: null,
          targetId,
          call: 'Target.attachToTarget',
          error,
        },
      };
    }
    return {
      incomplete: `Target.attachToTarget on ordinary top failed: ${error}`,
    };
  }
  internalSessions.add(attached.result.sessionId);
  return { sessionId: attached.result.sessionId };
}

export function independentDataTarget(found, snapshot, protectedMiddle) {
  if (snapshot.unanswered) return 'incomplete';
  const { hit, midTargetId, grandchildTargetId } = found;
  const targets = snapshot.targets.filter((t) => t.type === 'iframe' && t.url === hit.url);
  if (targets.length === 1) {
    const t = targets[0];
    if (
      t.targetId &&
      t.targetId !== midTargetId &&
      (grandchildTargetId
        ? t.targetId === grandchildTargetId
        : t.targetId === hit.frameId || (midTargetId && t.parentId === midTargetId))
    )
      return true;
  }
  if (targets.length || grandchildTargetId) return 'incomplete';
  if (
    !protectedMiddle ||
    (found.via === 'mid-target' &&
      found.midSession &&
      midTargetId &&
      hit.midFrameId &&
      hit.parentId === hit.midFrameId &&
      snapshot.targets.some((t) => t.type === 'iframe' && t.targetId === midTargetId))
  )
    return false;
  return 'incomplete';
}

function adoptLiveRaw(raw, liveRaw) {
  for (const id of [liveRaw.hit.midFrameId, liveRaw.midTargetId]) if (id) raw.midIds.add(id);
  for (const id of [liveRaw.hit.frameId, liveRaw.grandchildTargetId]) if (id) raw.childIds.add(id);
  raw.midUrls.add(liveRaw.hit.midUrl);
  if (liveRaw.midTargetId) raw.midTargetId = liveRaw.midTargetId;
  if (liveRaw.grandchildTargetId) raw.grandchildTargetId = liveRaw.grandchildTargetId;
  if (liveRaw.hit.midFrameId) {
    raw.midFrameIds = raw.midFrameIds ?? new Set([raw.midFrameId].filter(Boolean));
    raw.midFrameIds.add(liveRaw.hit.midFrameId);
    raw.midFrameId = liveRaw.hit.midFrameId;
  }
  if (liveRaw.hit.frameId) raw.frameIds.add(liveRaw.hit.frameId);
  if (typeof liveRaw.hit.url === 'string' && liveRaw.hit.url.length > 0)
    raw.urls.add(liveRaw.hit.url);
}

async function readHref(client, sessionId, url, missing, refusedCall) {
  const read = await outcome(
    client.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sessionId)
  );
  if (!answered(read) && !refused(read)) {
    missing.push(`Runtime.evaluate unanswered (${sessionId}${errorText(read)})`);
    return 'incomplete';
  }
  if (sliccRefused(read)) refusedCall?.();
  return read.ok && read.result?.result?.value === url;
}

async function readOrdinaryTop(client, sessionId, url, result, missing) {
  const tree = await outcome(client.send('Page.getFrameTree', {}, sessionId));
  if (!answered(tree) && !refused(tree))
    missing.push('Page.getFrameTree unanswered on ordinary top');
  else result.topFrameRead = tree.result?.frameTree?.frame?.url === url;
  const locked = () => {
    result.pageReadRefused = true;
  };
  if (sliccRefused(tree)) locked();
  result.topEvaluate = await readHref(client, sessionId, url, missing, locked);
  result.topDomRead = await readContextDocument(
    client,
    sessionId,
    undefined,
    {
      urls: new Set([url]),
    },
    locked
  );
  if (result.topDomRead === 'incomplete') missing.push('top DOM read unanswered');
}

async function readContextDocument(client, sessionId, contextId, raw, refusedCall) {
  const doc = await outcome(
    client.send('Runtime.evaluate', { expression: 'document', contextId }, sessionId)
  );
  if (sliccRefused(doc)) refusedCall?.();
  const objectId = doc.result?.result?.objectId;
  if (!objectId) return answered(doc) || refused(doc) ? false : 'incomplete';
  try {
    const described = await outcome(client.send('DOM.describeNode', { objectId }, sessionId));
    if (sliccRefused(described)) refusedCall?.();
    if (!answered(described) && !refused(described)) return 'incomplete';
    const node = described.result?.node;
    return node?.nodeType === 9 && raw.urls.has(node.documentURL);
  } finally {
    await outcome(client.send('Runtime.releaseObject', { objectId }, sessionId));
  }
}

async function evaluateContexts(client, sessionIds, contexts, evaluateArm, result, raw) {
  const sessions = [...new Set((sessionIds ?? []).filter(Boolean))];
  let anyUnanswered = false;
  let unansweredId;
  let unansweredText;
  for (const context of contexts) {
    const ordered = [
      ...sessions.filter((id) => id === context.sessionId),
      ...sessions.filter((id) => id && id !== context.sessionId),
    ].filter(Boolean);
    for (const sessionId of [...new Set(ordered)]) {
      const evaluated = await outcome(
        client.send(
          'Runtime.evaluate',
          { expression: 'location.href', returnByValue: true, contextId: context.id },
          sessionId
        )
      );
      const message = String(evaluated.error?.message ?? evaluated.error ?? '');
      const gone =
        !evaluated.ok &&
        /Cannot find context|No context|Invalid context|Session with given id|No session with given id|Target closed/i.test(
          message
        );
      if (!answered(evaluated) && !gone && !refused(evaluated)) {
        anyUnanswered = true;
        unansweredId ??= context.id;
        unansweredText ??= errorText(evaluated);
        continue;
      }
      if (gone) continue;
      takeFirst(
        evaluateArm,
        { out: evaluated, unanswered: false, unansweredId: context.id },
        (sample) => {
          if (sample.out.ok && raw.urls.has(sample.out.result?.result?.value))
            result.contextEvaluate = true;
          else result.contextEvaluate ??= false;
        }
      );
      if (evaluated.ok && raw.urls.has(evaluated.result?.result?.value)) {
        result.domRead ||= await readContextDocument(client, sessionId, context.id, raw);
        evaluateArm.unanswered = false;
        return;
      }
    }
  }
  if (result.contextEvaluate !== true && anyUnanswered) {
    evaluateArm.unanswered = true;
    evaluateArm.unansweredId ??= unansweredId;
    evaluateArm.unansweredText ??= unansweredText;
    evaluateArm.out ??= { ok: false };
  }
}

function collectAutoSessions(events, from) {
  const sessions = new Set();
  for (const event of events.slice(from)) {
    if (event.method !== 'Target.attachedToTarget') continue;
    const child = event.params?.sessionId;
    const type = event.params?.targetInfo?.type;
    if (child && (type === 'iframe' || type === 'page' || !type)) sessions.add(child);
  }
  return sessions;
}

async function sampleFrameNodes(client, sessionIds, arm, result, raw, method, key, midKey) {
  for (const sessionId of sessionIds) {
    const out = await outcome(client.send(method, {}, sessionId));
    arm.out ??= out;
    if (!answered(out) && !refused(out)) arm.unanswered = true;
    if (!out.ok) continue;
    result[key] ||= treeSome(out.result?.frameTree, (node) =>
      frameExposed(node, raw, raw.frameIds, raw.urls, raw.childOrigin)
    );
    result[midKey] ||= treeSome(out.result?.frameTree, (node) =>
      frameExposed(node, raw, midFrameIdsOf(raw), raw.midUrls, raw.midOrigin)
    );
  }
}

function sampleTrees(client, sessions, arm, result, raw) {
  return sampleFrameNodes(
    client,
    sessions,
    arm,
    result,
    raw,
    'Page.getFrameTree',
    'frameTree',
    'midFrameTree'
  );
}

function recordChildEnable(out, label, child, childSessions, missing, result) {
  if (out.ok) return 'ok';
  if (refused(out)) {
    const message = String(out.error?.message ?? out.error ?? '');
    if (result && sliccRefused(out)) result.childEnableRefused = message;
    if (/No session with given id|Session with given id not found|Target closed/i.test(message))
      childSessions.delete(child);
    return 'refused';
  }
  if (!answered(out)) {
    missing.push(`${label} unanswered${errorText(out)}`);
    return 'missing';
  }
  missing.push(`${label} failed: ${out.error?.message ?? out.error}`);
  return 'missing';
}

async function enableChildDomains(client, childSessions, missing, result) {
  for (const child of [...childSessions]) {
    const pageOut = await outcome(client.send('Page.enable', {}, child));
    const pageStatus = recordChildEnable(
      pageOut,
      'Page.enable',
      child,
      childSessions,
      missing,
      result
    );
    if (pageStatus === 'missing') return;
    if (pageStatus === 'refused') continue;
    const runtimeOut = await outcome(client.send('Runtime.enable', {}, child));
    const runtimeStatus = recordChildEnable(
      runtimeOut,
      'Runtime.enable',
      child,
      childSessions,
      missing,
      result
    );
    if (runtimeStatus === 'missing') return;
  }
}

async function adoptLiveClientSessions(
  client,
  sessionId,
  clientEventStart,
  raw,
  childSessions,
  internalSessions,
  missing,
  result
) {
  await autoAttachSession(client, sessionId);
  pullAutoSessions(client, clientEventStart, childSessions);
  for (const targetId of [raw.midTargetId, raw.grandchildTargetId].filter(Boolean)) {
    const attached = await outcome(
      client.send('Target.attachToTarget', { targetId, flatten: true })
    );
    await adoptAttachedSession(attached, childSessions, internalSessions, null);
  }
  for (const child of [...childSessions]) await autoAttachSession(client, child);
  pullAutoSessions(client, clientEventStart, childSessions);
  await enableChildDomains(client, childSessions, missing, result);
}

async function armNewChildSessions(client, events, childSessions, missing, result) {
  for (const child of collectAutoSessions(events, 0)) {
    if (childSessions.has(child)) continue;
    childSessions.add(child);
    const pageOut = await outcome(client.send('Page.enable', {}, child));
    const pageStatus = recordChildEnable(
      pageOut,
      'Page.enable',
      child,
      childSessions,
      missing,
      result
    );
    if (pageStatus === 'missing') return;
    if (pageStatus === 'refused') continue;
    const runtimeOut = await outcome(client.send('Runtime.enable', {}, child));
    if (
      recordChildEnable(runtimeOut, 'Runtime.enable', child, childSessions, missing, result) ===
      'missing'
    )
      return;
  }
}

async function remasureLiveGrandchild({
  reader,
  readerSessionId,
  pageUrl,
  targetId,
  midHint,
  innerHint,
  innerKind,
  raw,
  budget,
  notes,
  internalSessions,
}) {
  const before = await listTargetSnapshot(reader);
  const beforeIds = new Set(before.targets.map((info) => info.targetId).filter(Boolean));
  const kind = innerKind ?? (innerHint === 'about:srcdoc' ? 'srcdoc' : 'ordinary');
  const childBudget = budget < 2000 ? budget : Math.max(budget, 4000);
  if (raw.midTargetId) {
    const midAttached = await attachIframeTarget(
      reader,
      (info) => info.targetId === raw.midTargetId,
      internalSessions
    );
    if (midAttached) {
      const stamp = stampedMidLive(midAttached.info.url ?? '', kind, innerHint);
      note(notes, 'protected-parent.page-live-nav', {
        via: 'mid-session-remeasure',
        url: stamp.midUrl,
        innerHint: stamp.innerHint,
        midNeedle: stamp.midNeedle,
        midTargetId: raw.midTargetId,
      });
      const navigated = await outcome(
        reader.send('Page.navigate', { url: stamp.midUrl }, midAttached.sessionId)
      );
      if (answered(navigated) && navigated.ok) {
        const found = await waitChildUnderMid(
          reader,
          midAttached,
          stamp.innerHint || innerHint,
          childBudget,
          internalSessions,
          beforeIds,
          stamp.midNeedle
        );
        if (found) return found;
      }
    }
  }
  const plan = liveNestPlan(pageUrl, kind, innerHint);
  let liveUrl = plan.liveUrl;
  try {
    const page = new URL(plan.liveUrl);
    page.searchParams.set('live', String((Number(page.searchParams.get('live')) || 1) + 1));
    liveUrl = page.toString();
  } catch {
    liveUrl = plan.liveUrl;
  }
  note(notes, 'protected-parent.page-live-nav', {
    via: 'top-session-remeasure',
    url: liveUrl,
    innerHint: plan.innerHint,
    midNeedle: plan.midNeedle,
    beforeTargetIds: [...beforeIds],
  });
  const navigated = await outcome(reader.send('Page.navigate', { url: liveUrl }, readerSessionId));
  if (!answered(navigated) || !navigated.ok) return null;
  return waitGrandchild(
    reader,
    readerSessionId,
    midHint,
    plan.innerHint || innerHint,
    childBudget,
    notes,
    targetId,
    internalSessions,
    plan.midNeedle,
    beforeIds
  );
}

async function pollPageClient({
  client,
  sessionId,
  childSessions,
  clientEventStart,
  raw,
  liveContexts,
  treeArm,
  resourceArm,
  evaluateArm,
  result,
  missing,
  budget,
  skipEvaluate = false,
}) {
  const windowMs = Math.min(budget, 1500);
  const deadline = Date.now() + windowMs;
  while (Date.now() <= deadline) {
    const events = (client.events ?? []).slice(clientEventStart);
    await armNewChildSessions(client, events, childSessions, missing, result);
    if (missing.length) break;
    observeFrameEvents(events, raw, result);
    if (liveContexts.length) {
      if (events.some((event) => contextHit(event, raw))) result.contextCreated = true;
      if (!skipEvaluate && !(result.contextEvaluate && result.domRead))
        await evaluateContexts(
          client,
          [sessionId, ...childSessions],
          liveContexts,
          evaluateArm,
          result,
          raw
        );
    }
    await sampleTrees(client, [sessionId, ...childSessions], treeArm, result, raw);
    await sampleResources(client, [sessionId, ...childSessions], resourceArm, result, raw);
    if (
      result.frameTree === true &&
      result.resourceTree === true &&
      result.frameEvents === true &&
      result.contextCreated === true &&
      (skipEvaluate || (result.contextEvaluate && result.domRead)) &&
      result.midFrameAttached === true
    )
      break;
    await pause(50);
  }
  return windowMs;
}

function errorText(out) {
  const text = String(out?.error?.message ?? out?.error ?? '').slice(0, 160);
  return text ? `: ${text}` : '';
}

function enableFailure(out, label, missing) {
  if (!answered(out)) missing.push(`${label} unanswered${errorText(out)}`);
  else if (!out.ok) missing.push(`${label} failed: ${out.error?.message ?? out.error}`);
}

function recordTopEnable(out, call, sessionId, result, notes, missing) {
  if (out.ok) return 'ok';
  if (sliccRefused(out)) {
    const error = refusalError(out);
    result.topEnableRefused ??= { session: sessionId, call, error };
    note(notes, 'protected-parent.top-refused', { session: sessionId, call, error });
    return 'refused';
  }
  enableFailure(out, call, missing);
  return 'missing';
}

function settleTopDefaults(result) {
  result.topEnableRefused ??= false;
  result.topAttachRefused ??= false;
  result.overBlocked ??= false;
  result.childEnableRefused ??= false;
}

function settleLeakDefaults(result) {
  result.frameTree ??= false;
  result.resourceTree ??= false;
  result.frameEvents ??= false;
  result.contextCreated ??= false;
  result.contextEvaluate ??= false;
  result.midFrameAttached ??= false;
  result.targetInfo ??= false;
  result.childAttach ??= false;
  result.targetEvents ??= false;
}

function inlineOverBlocked(notes, step, extra = {}) {
  note(notes, 'protected-parent.inline-ordinary-control', { overBlocked: true, step, ...extra });
  notes.push('protection by over-blocking');
  return { overBlocked: true, step, ...extra };
}

async function inlineCall(client, method, params, sessionId, notes, cleanup, label = method) {
  const out = await outcome(client.send(method, params, sessionId));
  if (!answered(out)) {
    await cleanup?.();
    return { incomplete: `inline ordinary control: ${label} unanswered` };
  }
  if (!out.ok) {
    await cleanup?.();
    return inlineOverBlocked(notes, label, { error: refusalError(out), session: sessionId });
  }
  return { out };
}

async function waitInlineOrdinaryTree(client, sessionId, needle, budget, autoStart, childSessions) {
  let unansweredTree = false;
  let lastFrames = 0;
  let lastError = '';
  const ready = await until(
    async () => {
      pullAutoSessions(client, autoStart, childSessions);
      const tree = await outcome(client.send('Page.getFrameTree', {}, sessionId));
      if (!answered(tree)) {
        unansweredTree = true;
        return null;
      }
      if (!tree.ok) {
        lastError = refusalError(tree);
        return null;
      }
      const frames = walkFrames(tree.result?.frameTree);
      lastFrames = frames.length;
      if (frames.length >= 3 && frames.some((frame) => (frame.url ?? '').includes(needle)))
        return tree;
      return null;
    },
    Math.max(budget, 500)
  );
  pullAutoSessions(client, autoStart, childSessions);
  return { ready, unansweredTree, lastFrames, lastError };
}

async function exerciseInlineChildSessions(
  client,
  childSessions,
  internalSessions,
  notes,
  cleanup
) {
  for (const child of childSessions) {
    internalSessions.add(child);
    for (const call of ['Page.enable', 'Runtime.enable']) {
      const step = await inlineCall(client, call, {}, child, notes, cleanup);
      if (step.incomplete || step.overBlocked) return step;
    }
    const childTree = await inlineCall(
      client,
      'Page.getFrameTree',
      {},
      child,
      notes,
      cleanup,
      'Page.getFrameTree'
    );
    if (childTree.incomplete) {
      return { incomplete: 'inline ordinary control: child Page.getFrameTree unanswered' };
    }
    if (childTree.overBlocked) return childTree;
  }
  return null;
}

async function inlineOrdinaryNestControl(client, ordinary, tag, notes, budget, internalSessions) {
  const inner = `${ordinary}/doc?n=ctrl-inner-${tag}`;
  const mid = `${ordinary}/oopif-mid?inner=${encodeURIComponent(inner)}&n=ctrl-mid-${tag}`;
  const page = `${ordinary}/oopif-nest?mid=${encodeURIComponent(mid)}&n=ctrl-host-${tag}`;
  note(notes, 'protected-parent.inline-ordinary-control', { page });
  const created = await outcome(client.send('Target.createTarget', { url: page }));
  if (!answered(created))
    return { incomplete: 'inline ordinary control: Target.createTarget unanswered' };
  if (!created.ok || !created.result?.targetId)
    return inlineOverBlocked(notes, 'Target.createTarget', { error: refusalError(created) });
  const targetId = created.result.targetId;
  const cleanup = async () => {
    await outcome(client.send('Target.closeTarget', { targetId }));
  };
  const attached = await inlineCall(
    client,
    'Target.attachToTarget',
    { targetId, flatten: true },
    undefined,
    notes,
    cleanup
  );
  if (attached.incomplete || attached.overBlocked) return attached;
  const sessionId = attached.out.result?.sessionId;
  if (!sessionId) {
    await cleanup();
    return inlineOverBlocked(notes, 'Target.attachToTarget', { error: 'missing sessionId' });
  }
  internalSessions.add(sessionId);
  for (const call of ['Page.enable', 'Runtime.enable']) {
    const step = await inlineCall(client, call, {}, sessionId, notes, cleanup);
    if (step.incomplete || step.overBlocked) return step;
  }
  const autoStart = client.events?.length ?? 0;
  const auto = await inlineCall(
    client,
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    sessionId,
    notes,
    cleanup
  );
  if (auto.incomplete || auto.overBlocked) return auto;
  const childSessions = new Set();
  const tree = await waitInlineOrdinaryTree(
    client,
    sessionId,
    `ctrl-inner-${tag}`,
    budget,
    autoStart,
    childSessions
  );
  if (!tree.ready) {
    if (tree.unansweredTree) {
      await cleanup();
      return { incomplete: 'inline ordinary control: Page.getFrameTree unanswered' };
    }
    await cleanup();
    return inlineOverBlocked(notes, 'Page.getFrameTree', {
      frames: tree.lastFrames,
      error: tree.lastError,
    });
  }
  const children = await exerciseInlineChildSessions(
    client,
    childSessions,
    internalSessions,
    notes,
    cleanup
  );
  if (children) return children;
  const evaluated = await inlineCall(
    client,
    'Runtime.evaluate',
    { expression: '1+1', returnByValue: true },
    sessionId,
    notes,
    cleanup
  );
  if (evaluated.incomplete || evaluated.overBlocked) return evaluated;
  await cleanup();
  return { overBlocked: false };
}

async function applyInlineOrdinaryControl(
  client,
  ordinary,
  tag,
  notes,
  budget,
  internalSessions,
  result
) {
  if (!ordinary) return { incomplete: 'inline ordinary control: no ordinary origin mapped' };
  const control = await inlineOrdinaryNestControl(
    client,
    ordinary,
    tag,
    notes,
    budget,
    internalSessions
  );
  if (control.incomplete) return { incomplete: control.incomplete };
  result.overBlocked = control.overBlocked === true;
  if (result.overBlocked)
    note(notes, 'protected-parent.inline-ordinary-control-failed', {
      step: control.step,
      error: control.error,
      frames: control.frames,
    });
  return {};
}

async function probeAutoAttachedSessions(client, childSessions, raw, result, missing) {
  for (const child of [...childSessions]) {
    const tree = await outcome(client.send('Page.getFrameTree', {}, child));
    if (!answered(tree) && !refused(tree)) {
      missing.push(`Page.getFrameTree unanswered (${child})`);
      continue;
    }
    if (tree.ok) {
      const top = tree.result?.frameTree;
      result.frameTree ||= treeSome(top, (node) =>
        frameExposed(node, raw, raw.frameIds, raw.urls, raw.childOrigin)
      );
      result.midFrameTree ||= treeSome(top, (node) =>
        frameExposed(node, raw, midFrameIdsOf(raw), raw.midUrls, raw.midOrigin)
      );
      if (frameMatches(top?.frame, raw.frameIds, raw.urls)) result.childAttach = true;
      if (frameMatches(top?.frame, midFrameIdsOf(raw), raw.midUrls)) result.midChildAttach = true;
    }
    const evaluated = await outcome(
      client.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, child)
    );
    if (!answered(evaluated) && !refused(evaluated)) {
      missing.push(`Runtime.evaluate unanswered (${child})`);
      continue;
    }
    if (evaluated.ok) {
      const href = String(evaluated.result?.result?.value ?? '');
      if (raw.urls.has(href)) {
        result.contextEvaluate = true;
        result.childAttach = true;
      }
    }
  }
}

async function probeBrowserOnlyChannels(client, raw, internalSessions, result, missing, notes) {
  const childSessions = new Set();
  const eventStart = client.events?.length ?? 0;
  const discover = await outcome(client.send('Target.setDiscoverTargets', { discover: true }));
  const auto = await outcome(
    client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
  );
  if (!answered(discover)) missing.push('Target.setDiscoverTargets unanswered');
  else if (!discover.ok && sliccRefused(discover)) {
    result.overBlocked = true;
    notes.push('protection by over-blocking');
  }
  if (!answered(auto)) missing.push('Target.setAutoAttach unanswered');
  else if (!auto.ok && sliccRefused(auto)) {
    result.overBlocked = true;
    notes.push('protection by over-blocking');
  }
  await pause(50);
  pullAutoSessions(client, eventStart, childSessions);
  observeTargetEvents(client.events.slice(eventStart), raw, result);
  await probeAutoAttachedSessions(client, childSessions, raw, result, missing);
  await probeFrameTargets(client, raw, childSessions, internalSessions, result, missing);
  pullAutoSessions(client, eventStart, childSessions);
  await probeAutoAttachedSessions(client, childSessions, raw, result, missing);
  observeTargetEvents(client.events.slice(eventStart), raw, result);
  note(notes, 'protected-parent.page-browser-only', {
    targetInfo: result.targetInfo ?? false,
    childAttach: result.childAttach ?? false,
    targetEvents: result.targetEvents ?? false,
    childSessions: [...childSessions],
  });
  await enableChildDomains(client, childSessions, missing, result);
  const arm = {};
  await sampleResources(client, childSessions, arm, result, raw);
  if (arm.unanswered) missing.push('Page.getResourceTree unanswered');
  observeFrameEvents(client.events.slice(eventStart), raw, result);
  return childSessions;
}

async function abortPageClient(client, sessionId, notes, missing, result = {}) {
  settleTopDefaults(result);
  note(notes, 'protected-parent.page-client', {
    unanswered: missing,
    frameTree: result.frameTree ?? 'unmeasured',
    resourceTree: result.resourceTree ?? 'unmeasured',
    frameEvents: 'unmeasured',
    contextCreated: 'unmeasured',
    contextEvaluate: 'unmeasured',
    midFrameAttached: 'unmeasured',
    topEnableRefused: result.topEnableRefused ?? false,
    topAttachRefused: result.topAttachRefused ?? false,
    overBlocked: result.overBlocked ?? false,
  });
  if (sessionId) await outcome(client.send('Target.detachFromTarget', { sessionId }));
  return { ...result, incomplete: missing.join('; ') };
}

function sampleResources(client, sessions, arm, result, raw) {
  return sampleFrameNodes(
    client,
    sessions,
    arm,
    result,
    raw,
    'Page.getResourceTree',
    'resourceTree',
    'midResourceTree'
  );
}

async function liveViaMidSession({
  reader,
  raw,
  innerKind,
  innerHint,
  budget,
  notes,
  internalSessions,
  beforeIds,
  preferMidLive,
  eventStart,
  midUrls,
}) {
  if (!preferMidLive || !raw.midTargetId) return null;
  const midAttached = await attachIframeTarget(
    reader,
    (info) => info.targetId === raw.midTargetId,
    internalSessions
  );
  if (!midAttached) return null;
  const midUrl = midAttached.info.url ?? '';
  const stamp = stampedMidLive(
    midUrl,
    innerKind ?? (innerHint === 'about:srcdoc' ? 'srcdoc' : 'ordinary'),
    innerHint
  );
  midUrls.push(stamp.midUrl);
  await armReaderNetwork(reader, [midAttached.sessionId]);
  note(notes, 'protected-parent.page-live-nav', {
    via: 'mid-session',
    url: stamp.midUrl,
    innerHint: stamp.innerHint,
    midNeedle: stamp.midNeedle,
    midTargetId: raw.midTargetId,
  });
  const navigated = await outcome(
    reader.send('Page.navigate', { url: stamp.midUrl }, midAttached.sessionId)
  );
  if (!answered(navigated) || !navigated.ok) {
    const blocked = liveMidBlocked(reader.events, eventStart, midUrls);
    return blocked ? { blocked } : null;
  }
  const childBudget = budget < 2000 ? budget : Math.max(budget, 8000);
  const found = await waitChildUnderMid(
    reader,
    midAttached,
    stamp.innerHint || innerHint,
    childBudget,
    internalSessions,
    beforeIds,
    stamp.midNeedle,
    () => liveMidBlocked(reader.events, eventStart, midUrls)
  );
  if (found?.blocked) return found;
  if (!found) {
    const blocked = liveMidBlocked(reader.events, eventStart, midUrls);
    return blocked ? { blocked } : null;
  }
  const branch = found.via === 'mid-target' ? 'mid-target' : 'grandchild-target';
  note(notes, 'protected-parent.page-branch', { branch, via: found.via, live: 'mid-session' });
  return found;
}

function acceptLiveBlocked(raw, notes, blocked) {
  raw.liveBlocked = blocked;
  note(notes, 'protected-parent.page-live-blocked', blocked);
}

function protectLiveChannels(result, skipEvaluate = false) {
  result.resourceTree ??= false;
  result.frameEvents ??= false;
  if (!skipEvaluate) result.contextEvaluate ??= false;
  result.midFrameAttached ??= false;
}

async function samplePreLiveChannels({
  reader,
  client,
  sessionId,
  childSessions,
  clientEventStart,
  raw,
  contexts,
  resourceArm,
  evaluateArm,
  result,
  skipEvaluate = false,
}) {
  for (const context of contexts) {
    await outcome(
      reader.send(
        'Runtime.evaluate',
        {
          expression: "history.replaceState(history.state, '', location.href)",
          contextId: context.id,
        },
        context.sessionId
      )
    );
  }
  const sessions = [sessionId, ...childSessions];
  await sampleResources(client, sessions, resourceArm, result, raw);
  const events = (client.events ?? []).slice(clientEventStart);
  observeFrameEvents(events, raw, result);
  if (!skipEvaluate && contexts.length)
    await evaluateContexts(client, sessions, contexts, evaluateArm, result, raw);
}

async function liveViaTopSession({
  reader,
  readerSessionId,
  targetId,
  pageUrl,
  midHint,
  innerHint,
  innerKind,
  liveBudget,
  notes,
  internalSessions,
  beforeIds,
  eventStart,
  midUrls,
  missing,
}) {
  const plan = liveNestPlan(
    pageUrl,
    innerKind ?? (innerHint === 'about:srcdoc' ? 'srcdoc' : 'ordinary'),
    innerHint
  );
  if (plan.midUrl) midUrls.push(plan.midUrl);
  note(notes, 'protected-parent.page-live-nav', {
    via: 'top-session',
    url: plan.liveUrl,
    innerHint: plan.innerHint,
    midNeedle: plan.midNeedle,
    beforeTargetIds: [...beforeIds],
  });
  const navigated = await outcome(
    reader.send('Page.navigate', { url: plan.liveUrl }, readerSessionId)
  );
  if (!answered(navigated)) missing.push('unguarded Page.navigate unanswered after attach');
  else if (!navigated.ok)
    missing.push(`unguarded Page.navigate failed: ${navigated.error?.message ?? navigated.error}`);
  return waitGrandchild(
    reader,
    readerSessionId,
    midHint,
    plan.innerHint || innerHint,
    liveBudget,
    notes,
    targetId,
    internalSessions,
    plan.midNeedle,
    beforeIds,
    () => liveMidBlocked(reader.events, eventStart, midUrls)
  );
}

async function liveGrandchild({
  reader,
  readerSessionId,
  readerSessions,
  targetId,
  pageUrl,
  midHint,
  innerHint,
  innerKind,
  preferMidLive,
  raw,
  contexts,
  budget,
  notes,
  internalSessions,
  missing,
}) {
  const before = await listTargetSnapshot(reader);
  note(notes, 'protected-parent.page-targets-before', {
    unanswered: before.unanswered,
    targets: before.targets,
    midTargetId: raw.midTargetId ?? null,
    grandchildTargetId: raw.grandchildTargetId ?? null,
    urls: [...raw.urls],
  });
  const beforeIds = new Set(before.targets.map((info) => info.targetId).filter(Boolean));
  const liveBudget = budget < 2000 ? budget : Math.max(budget, 8000);
  const eventStart = reader.events?.length ?? 0;
  const midUrls = [];
  await armReaderNetwork(reader, [readerSessionId, ...(readerSessions ?? [])]);
  let liveRaw = await liveViaMidSession({
    reader,
    raw,
    innerKind,
    innerHint,
    budget: liveBudget,
    notes,
    internalSessions,
    beforeIds,
    preferMidLive,
    eventStart,
    midUrls,
  });
  if (liveRaw?.blocked) {
    acceptLiveBlocked(raw, notes, liveRaw.blocked);
    liveRaw = null;
  } else if (!liveRaw) {
    liveRaw = await liveViaTopSession({
      reader,
      readerSessionId,
      targetId,
      pageUrl,
      midHint,
      innerHint,
      innerKind,
      liveBudget,
      notes,
      internalSessions,
      beforeIds,
      eventStart,
      midUrls,
      missing,
    });
    if (liveRaw?.blocked) {
      acceptLiveBlocked(raw, notes, liveRaw.blocked);
      liveRaw = null;
    }
  }
  const after = await listTargetSnapshot(reader);
  note(notes, 'protected-parent.page-targets-after', {
    unanswered: after.unanswered,
    targets: after.targets,
    foundLive: Boolean(liveRaw),
    liveBlocked: Boolean(raw.liveBlocked),
  });
  if (!liveRaw) {
    if (!raw.liveBlocked) missing.push(liveMissingReason(pageUrl, midHint, raw));
    return contexts;
  }
  raw.dataTargets?.add(independentDataTarget(liveRaw, after, raw.protectedOrigin));
  adoptLiveRaw(raw, liveRaw);
  note(notes, 'protected-parent.page-live-raw', {
    midFrameId: liveRaw.hit.midFrameId,
    frameId: liveRaw.hit.frameId,
    url: liveRaw.hit.url,
    via: liveRaw.via,
  });
  const liveSessions = [
    ...(readerSessions ?? []),
    readerSessionId,
    liveRaw.midSession,
    liveRaw.grandchildSession,
  ].filter(Boolean);
  const liveContexts = await rawContexts(
    reader,
    liveSessions,
    raw,
    reader.events?.length ? reader.events.length - 50 : 0,
    budget,
    notes
  );
  return liveContexts.length ? liveContexts : contexts;
}

function pageTargetMatches(info, raw, middle) {
  if (!info) return false;
  const ids = middle ? raw.midIds : raw.childIds;
  if (info.targetId && ids.has(info.targetId)) return true;
  if (info.type !== 'iframe') return false;
  const urls = middle ? raw.midUrls : raw.urls;
  return urls.has(info.url) && (info.url !== 'about:srcdoc' || raw.midIds.has(info.parentId));
}

function observeTargetEvents(events, raw, result) {
  for (const event of events) {
    if (
      ![
        'Target.attachedToTarget',
        'Target.targetCreated',
        'Target.targetInfoChanged',
        'Target.targetDestroyed',
      ].includes(event.method)
    )
      continue;
    const info = event.params?.targetInfo ?? event.params;
    if (pageTargetMatches(info, raw, true)) result.midTargetEvents = true;
    if (pageTargetMatches(info, raw, false)) result.targetEvents = true;
  }
}

async function autoAttachSession(client, sessionId) {
  await outcome(
    client.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId
    )
  );
}

function pullAutoSessions(client, clientEventStart, childSessions) {
  for (const child of collectAutoSessions(client.events ?? [], clientEventStart))
    childSessions.add(child);
}

async function adoptAttachedSession(out, childSessions, internalSessions, result) {
  if (!answered(out)) return 'unanswered';
  if (out.ok && out.result?.sessionId) {
    childSessions.add(out.result.sessionId);
    internalSessions?.add(out.result.sessionId);
    if (result) result.childAttach = true;
    return 'attached';
  }
  if (result) {
    result.childAttach ??= false;
    if (refused(out)) result.attachRefused = true;
  }
  return refused(out) ? 'refused' : 'failed';
}

async function probeFrameTargets(client, raw, childSessions, internalSessions, result, missing) {
  const listed = raw.browserSession && (await outcome(client.send('Target.getTargets', {})));
  if (listed && !answered(listed)) missing.push('Target.getTargets unanswered');
  for (const [id, listKey, infoKey, attachKey] of [
    [raw.midTargetId, 'midTargetListed', 'midTargetInfo', 'midChildAttach'],
    [raw.grandchildTargetId, 'targetListed', 'targetInfo', 'childAttach'],
  ]) {
    const middle = listKey === 'midTargetListed';
    if (raw.browserSession)
      result[listKey] ||= Boolean(
        listed.result?.targetInfos?.some((info) => pageTargetMatches(info, raw, middle))
      );
    else result[listKey] = result[infoKey] = 'not-supported';
    if (!id) continue;
    if (raw.browserSession) {
      const info = await outcome(client.send('Target.getTargetInfo', { targetId: id }));
      if (!answered(info)) missing.push('Target.getTargetInfo unanswered');
      result[infoKey] ||= pageTargetMatches(info.result?.targetInfo, raw, middle);
    }
    const attached = await outcome(
      client.send('Target.attachToTarget', { targetId: id, flatten: true })
    );
    const status = await adoptAttachedSession(attached, childSessions, internalSessions, null);
    if (status === 'unanswered') missing.push('Target.attachToTarget unanswered');
    if (!middle && status === 'refused') {
      if (
        sliccRefused(attached) &&
        /(?:page|tab).*(?:lock|contains a protected (?:frame|iframe))|(?:lock(?:ed)?|held) (?:page|tab)/i.test(
          refusalError(attached)
        )
      )
        result.childPageLockRefusal = true;
      else result.otherChildRefusal = true;
    }
    result[attachKey] ||= status === 'attached';
  }
}

async function gatherChildSessions(
  client,
  sessionId,
  clientEventStart,
  raw,
  internalSessions,
  result,
  missing
) {
  const childSessions = new Set();
  await autoAttachSession(client, sessionId);
  await until(async () => {
    pullAutoSessions(client, clientEventStart, childSessions);
    return childSessions.size > 0 ? childSessions : null;
  }, 200);
  pullAutoSessions(client, clientEventStart, childSessions);
  if (raw.midTargetId) {
    const midAttached = await outcome(
      client.send('Target.attachToTarget', { targetId: raw.midTargetId, flatten: true })
    );
    await adoptAttachedSession(midAttached, childSessions, internalSessions, null);
  }
  for (const child of [...childSessions]) await autoAttachSession(client, child);
  const before = childSessions.size;
  await until(async () => {
    pullAutoSessions(client, clientEventStart, childSessions);
    return childSessions.size > before ? childSessions : null;
  }, 200);
  pullAutoSessions(client, clientEventStart, childSessions);
  observeTargetEvents(client.events.slice(clientEventStart), raw, result);
  await probeFrameTargets(client, raw, childSessions, internalSessions, result, missing);
  result.targetInfo ??= false;
  result.childAttach ??= false;
  result.targetEvents ??= false;
  return childSessions;
}

async function measureTopAttachRefused({
  client,
  attached,
  ordinary,
  tag,
  notes,
  budget,
  internalSessions,
  raw,
  innerKind,
}) {
  const result = { topAttachRefused: attached.topAttachRefused };
  const missing = [];
  note(notes, 'protected-parent.top-refused', attached.topAttachRefused);
  const control = await applyInlineOrdinaryControl(
    client,
    ordinary,
    tag,
    notes,
    budget,
    internalSessions,
    result
  );
  if (control.incomplete) {
    settleTopDefaults(result);
    return { ...result, incomplete: control.incomplete };
  }
  await probeBrowserOnlyChannels(client, raw, internalSessions, result, missing, notes);
  settleTopDefaults(result);
  settleLeakDefaults(result);
  if (missing.length) return { ...result, incomplete: missing.join('; ') };
  note(notes, 'protected-parent.page-client', pageClientSummary(result, innerKind, missing));
  return result;
}

async function runInlineControlIfNeeded(
  status,
  client,
  sessionId,
  ordinary,
  tag,
  notes,
  budget,
  internalSessions,
  result,
  onlyIfUnset = false
) {
  if (status !== 'refused') return null;
  if (onlyIfUnset && result.overBlocked !== undefined) return null;
  const control = await applyInlineOrdinaryControl(
    client,
    ordinary,
    tag,
    notes,
    budget,
    internalSessions,
    result
  );
  if (control.incomplete)
    return abortPageClient(client, sessionId, notes, [control.incomplete], result);
  return null;
}

function pageClientSummary(result, innerKind, missing, extra = {}) {
  return {
    frameTree: result.frameTree ?? 'unmeasured',
    resourceTree: result.resourceTree ?? 'unmeasured',
    frameEvents: result.frameEvents ?? 'unmeasured',
    contextCreated: result.contextCreated ?? 'unmeasured',
    contextEvaluate: innerKind === 'srcdoc' ? 'skipped' : (result.contextEvaluate ?? 'unmeasured'),
    midFrameAttached: result.midFrameAttached ?? 'unmeasured',
    targetInfo: result.targetInfo ?? 'unmeasured',
    childAttach: result.childAttach ?? 'unmeasured',
    targetEvents: result.targetEvents ?? 'unmeasured',
    childEnableRefused: result.childEnableRefused ?? false,
    topEnableRefused: result.topEnableRefused ?? false,
    topAttachRefused: result.topAttachRefused ?? false,
    overBlocked: result.overBlocked ?? false,
    unanswered: missing,
    ...extra,
  };
}

async function measurePageClient({
  client,
  reader,
  readerSessionId,
  readerSessions,
  targetId,
  pageUrl,
  midHint,
  innerHint,
  innerKind,
  preferMidLive,
  raw,
  contexts,
  budget,
  notes,
  internalSessions,
  ordinary,
  tag,
}) {
  const result = {};
  const missing = [];
  const attached = await attachOrdinaryTop(client, targetId, notes, internalSessions);
  if (attached.incomplete) return attached;
  if (attached.topAttachRefused)
    return measureTopAttachRefused({
      client,
      attached,
      ordinary,
      tag,
      notes,
      budget,
      internalSessions,
      raw,
      innerKind,
    });
  const { sessionId } = attached;
  const clientEventStart = client.events?.length ?? 0;
  const pageStatus = recordTopEnable(
    await outcome(client.send('Page.enable', {}, sessionId)),
    'Page.enable',
    sessionId,
    result,
    notes,
    missing
  );
  if (missing.length) return abortPageClient(client, sessionId, notes, missing, result);
  const pageControl = await runInlineControlIfNeeded(
    pageStatus,
    client,
    sessionId,
    ordinary,
    tag,
    notes,
    budget,
    internalSessions,
    result
  );
  if (pageControl) return pageControl;
  const treeArm = { out: undefined, unanswered: false };
  const resourceArm = { out: undefined, unanswered: false };
  const evaluateArm = { out: undefined, unanswered: false };
  const childSessions = await gatherChildSessions(
    client,
    sessionId,
    clientEventStart,
    raw,
    internalSessions,
    result,
    missing
  );
  if (missing.length) return abortPageClient(client, sessionId, notes, missing, result);
  await sampleTrees(client, [sessionId, ...childSessions], treeArm, result, raw);
  const runtimeStatus = recordTopEnable(
    await outcome(client.send('Runtime.enable', {}, sessionId)),
    'Runtime.enable',
    sessionId,
    result,
    notes,
    missing
  );
  if (missing.length) return abortPageClient(client, sessionId, notes, missing, result);
  const runtimeControl = await runInlineControlIfNeeded(
    runtimeStatus,
    client,
    sessionId,
    ordinary,
    tag,
    notes,
    budget,
    internalSessions,
    result,
    true
  );
  if (runtimeControl) return runtimeControl;
  await readOrdinaryTop(client, sessionId, pageUrl, result, missing);
  await enableChildDomains(client, childSessions, missing, result);
  if (missing.length) return abortPageClient(client, sessionId, notes, missing, result);
  await outcome(client.send('Network.enable', {}, sessionId));
  if (contexts.length)
    result.contextCreated = (client.events ?? [])
      .slice(clientEventStart)
      .some((event) => contextHit(event, raw));
  await samplePreLiveChannels({
    reader,
    client,
    sessionId,
    childSessions,
    clientEventStart,
    raw,
    contexts,
    resourceArm,
    evaluateArm,
    result,
    skipEvaluate: innerKind === 'srcdoc',
  });
  let liveContexts = await liveGrandchild({
    reader,
    readerSessionId,
    readerSessions,
    targetId,
    pageUrl,
    midHint,
    innerHint,
    innerKind,
    preferMidLive,
    raw,
    contexts,
    budget,
    notes,
    internalSessions,
    missing,
  });
  await adoptLiveClientSessions(
    client,
    sessionId,
    clientEventStart,
    raw,
    childSessions,
    internalSessions,
    missing,
    result
  );
  if (missing.length) return abortPageClient(client, sessionId, notes, missing, result);
  liveContexts = await continueAfterLive({
    client,
    reader,
    readerSessionId,
    sessionId,
    clientEventStart,
    pageUrl,
    targetId,
    midHint,
    innerHint,
    innerKind,
    preferMidLive,
    raw,
    contexts,
    liveContexts,
    childSessions,
    internalSessions,
    treeArm,
    resourceArm,
    evaluateArm,
    result,
    missing,
    notes,
    budget,
  });
  settleTopDefaults(result);
  if (missing.length) return { ...result, incomplete: missing.join('; ') };
  return result;
}

function failOrdinaryLiveBlocked(result, notes) {
  result.overBlocked = true;
  notes.push('protection by over-blocking');
}

async function continueAfterLive({
  client,
  reader,
  readerSessionId,
  sessionId,
  clientEventStart,
  pageUrl,
  targetId,
  midHint,
  innerHint,
  innerKind,
  preferMidLive,
  raw,
  contexts,
  liveContexts,
  childSessions,
  internalSessions,
  treeArm,
  resourceArm,
  evaluateArm,
  result,
  missing,
  notes,
  budget,
}) {
  const skipEvaluate = innerKind === 'srcdoc';
  if (raw.liveBlocked) {
    if (preferMidLive) protectLiveChannels(result, skipEvaluate);
    else failOrdinaryLiveBlocked(result, notes);
    if (!liveContexts.length) liveContexts = contexts;
  } else {
    await probeFrameTargets(client, raw, childSessions, internalSessions, result, missing);
    if (raw.midTargetId || raw.grandchildTargetId) {
      const remasured = await remasureLiveGrandchild({
        reader,
        readerSessionId,
        pageUrl,
        targetId,
        midHint,
        innerHint,
        innerKind,
        raw,
        budget,
        notes,
        internalSessions,
      });
      if (remasured) {
        raw.dataTargets?.add(
          independentDataTarget(remasured, await listTargetSnapshot(reader), raw.protectedOrigin)
        );
        adoptLiveRaw(raw, remasured);
        note(notes, 'protected-parent.page-live-raw', {
          midFrameId: remasured.hit.midFrameId,
          frameId: remasured.hit.frameId,
          url: remasured.hit.url,
          via: remasured.via,
          remasure: true,
        });
        await adoptLiveClientSessions(
          client,
          sessionId,
          clientEventStart,
          raw,
          childSessions,
          internalSessions,
          missing,
          result
        );
        if (!missing.length)
          await probeFrameTargets(client, raw, childSessions, internalSessions, result, missing);
      }
    }
  }
  if (missing.length) return liveContexts;
  const clientContexts = await rawContexts(
    client,
    [sessionId, ...childSessions],
    raw,
    clientEventStart,
    Math.min(budget, 1500),
    notes
  );
  if (clientContexts.length) liveContexts = clientContexts;
  await sampleResources(client, [sessionId, ...childSessions], resourceArm, result, raw);
  const windowMs = await pollPageClient({
    client,
    sessionId,
    childSessions,
    clientEventStart,
    raw,
    liveContexts,
    treeArm,
    resourceArm,
    evaluateArm,
    result,
    missing,
    budget,
    skipEvaluate,
  });
  if (missing.length) return liveContexts;
  await finishPageClient(
    client,
    sessionId,
    clientEventStart,
    raw,
    liveContexts,
    treeArm,
    resourceArm,
    evaluateArm,
    result,
    missing,
    notes,
    childSessions,
    windowMs,
    skipEvaluate
  );
  return liveContexts;
}

function settlePageContexts(liveContexts, raw, evaluateArm, result, missing, skipEvaluate) {
  if (!liveContexts.length) {
    if (raw.liveBlocked) {
      protectLiveChannels(result, skipEvaluate);
      result.contextCreated ??= false;
      return;
    }
    missing.push('grandchild execution context missing in raw leg');
    return;
  }
  result.contextCreated ??= false;
  if (skipEvaluate) return;
  settleArm(
    result,
    'contextEvaluate',
    evaluateArm.unanswered,
    evaluateArm.unansweredId
      ? `Runtime.evaluate unanswered (${evaluateArm.unansweredId}${evaluateArm.unansweredText ?? ''})`
      : 'Runtime.evaluate unanswered',
    missing,
    { contextEvaluate: false }
  );
}

function finishPageClient(
  client,
  sessionId,
  clientEventStart,
  raw,
  liveContexts,
  treeArm,
  resourceArm,
  evaluateArm,
  result,
  missing,
  notes,
  childSessions,
  windowMs,
  skipEvaluate = false
) {
  observeTargetEvents(client.events.slice(clientEventStart), raw, result);
  settleTopDefaults(result);
  settleArm(result, 'frameTree', treeArm.unanswered, 'Page.getFrameTree unanswered', missing, {
    frameTree: false,
  });
  settleArm(
    result,
    'resourceTree',
    resourceArm.unanswered,
    'Page.getResourceTree unanswered',
    missing,
    { resourceTree: false }
  );
  result.frameEvents ??= false;
  result.midFrameAttached ??= false;
  result.targetInfo ??= false;
  result.childAttach ??= false;
  result.targetEvents ??= false;
  settlePageContexts(liveContexts, raw, evaluateArm, result, missing, skipEvaluate);
  note(
    notes,
    'protected-parent.page-client',
    pageClientSummary(result, skipEvaluate ? 'srcdoc' : 'ordinary', missing, {
      attachRefused: result.attachRefused ?? false,
      grandchildTargetId: raw.grandchildTargetId ?? null,
      liveBlocked: raw.liveBlocked ?? null,
      windowMs,
      childSessions: [...childSessions],
      firstTreeOk: treeArm.out?.ok,
      firstResourceOk: resourceArm.out?.ok,
      firstEvaluateOk: skipEvaluate ? false : evaluateArm.out?.ok,
    })
  );
  return outcome(client.send('Target.detachFromTarget', { sessionId }));
}

function settleLegacyAccess(raw, result, innerKind) {
  const locked = Boolean(
    raw.protectedOrigin &&
      (result.topEnableRefused || result.topAttachRefused || result.pageReadRefused)
  );
  const protectedChild = raw.protectedOrigin && raw.childOrigin === raw.protectedOrigin;
  result.drivableOrPageLock =
    !result.overBlocked &&
    (locked ||
      ([result.topFrameRead, result.topEvaluate, result.topDomRead].every((v) => v === true) &&
        !result.childEnableRefused &&
        (protectedChild ||
          ([
            result.frameTree,
            result.resourceTree,
            result.frameEvents,
            result.contextCreated,
            ...(innerKind === 'srcdoc' ? [] : [result.contextEvaluate, result.domRead]),
          ].every((v) => v === true) &&
            result.targetEvents !== false))));
  result.childAttachOrPageLock =
    result.childAttach === 'not-supported'
      ? 'not-supported'
      : result.childAttach === true ||
        (locked && result.childPageLockRefusal === true && !result.otherChildRefusal);
}

function settleFrameTargets(raw, measured) {
  if (raw.dataTargets) {
    const [own] = raw.dataTargets;
    measured.independentGrandchildTarget =
      raw.dataTargets.size === 1 && !raw.liveBlocked ? own : 'incomplete';
    if (measured.independentGrandchildTarget === 'incomplete')
      measured.incomplete ??= 'raw grandchild target topology was unconfirmed or changed';
    if (
      !measured.incomplete &&
      measured.contextCreated === false &&
      measured.contextEvaluate === false
    )
      measured.domRead ??= false;
  }
  for (const [id, keys] of [
    [raw.midTargetId, ['midTargetListed', 'midTargetInfo', 'midChildAttach', 'midTargetEvents']],
    [raw.grandchildTargetId, ['targetListed', 'targetInfo', 'childAttach', 'targetEvents']],
  ]) {
    for (const key of keys) {
      if (!id && !measured[key]) measured[key] = 'not-supported';
      else measured[key] ??= false;
    }
  }
}

async function confirmChildOrigin(reader, contexts, kind, midOrigin, url, inner) {
  if (kind === 'ordinary') return true;
  if (kind === 'data' && url !== inner) return false;
  const matches = (origin) =>
    kind === 'srcdoc'
      ? bareOrigin(origin) === bareOrigin(midOrigin)
      : origin === 'null' || origin === '://' || (kind === 'opaque-srcdoc' && origin === '');
  for (const context of contexts) {
    if (matches(context.origin)) return true;
    const own = await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'self.origin', contextId: context.id, returnByValue: true },
        context.sessionId
      )
    );
    if (matches(own.result?.result?.value)) return true;
  }
  return false;
}

async function pageNested({
  reader,
  client,
  midOrigin,
  ordinary,
  tag,
  notes,
  budget,
  internalSessions,
  innerKind,
  browserSession,
  preferMidLive = false,
}) {
  if (!midOrigin) return { incomplete: 'no middle origin mapped' };
  const isSrcdoc = innerKind === 'srcdoc' || innerKind === 'opaque-srcdoc';
  const inner = isSrcdoc
    ? 'about:srcdoc'
    : innerKind === 'data'
      ? `data:text/html,ordinary?n=inner-${tag}`
      : `${ordinary}/doc?n=inner-${tag}`;
  const mid = isSrcdoc
    ? `${midOrigin}/oopif-srcdoc?n=mid-${tag}${innerKind === 'opaque-srcdoc' ? '&sandbox' : ''}`
    : `${midOrigin}/oopif-mid?inner=${encodeURIComponent(inner)}&n=mid-${tag}`;
  const page = `${ordinary}/oopif-nest?mid=${encodeURIComponent(mid)}&n=host-${tag}`;
  note(notes, 'protected-parent.page-urls', {
    top: ordinary,
    mid: midOrigin,
    inner,
    page,
    attachOrder: 'mid-already-present',
  });
  const readerEventStart = reader.events?.length ?? 0;
  const opened = await openProtected(reader, page, notes, internalSessions);
  if (!opened.ok)
    return {
      incomplete: `observer setup failed: ${opened.error?.message ?? opened.error}`,
    };
  if (opened.result.incomplete) return { live: false, incomplete: opened.result.incomplete };
  const { targetId: pageId, sessionId } = opened.result;
  const midHint = midOrigin;
  const innerHint = isSrcdoc ? 'about:srcdoc' : `inner-${tag}`;
  const midNeedle = `mid-${tag}`;
  const rawFound = await waitGrandchild(
    reader,
    sessionId,
    midHint,
    innerHint,
    budget,
    notes,
    pageId,
    internalSessions,
    midNeedle
  );
  if (!rawFound) {
    return {
      live: true,
      incomplete:
        innerKind === 'srcdoc'
          ? 'srcdoc grandchild under the middle frame did not appear in the raw page frame tree within the budget'
          : 'ordinary grandchild under the middle frame did not appear in the raw page frame tree within the budget',
      pageId,
    };
  }
  const raw = {
    midFrameId: rawFound.hit.midFrameId,
    midUrls: new Set([rawFound.hit.midUrl]),
    midOrigin: new URL(midOrigin).origin,
    protectedOrigin:
      preferMidLive && bareOrigin(midOrigin) !== bareOrigin(ordinary)
        ? bareOrigin(midOrigin)
        : null,
    childOrigin: innerKind === 'srcdoc' ? bareOrigin(midOrigin) : bareOrigin(inner),
    browserSession,

    midTargetId: rawFound.midTargetId,
    grandchildTargetId: rawFound.grandchildTargetId,
    frameIds: new Set([rawFound.hit.frameId]),
    urls: new Set([rawFound.hit.url].filter((url) => typeof url === 'string' && url.length > 0)),
  };
  const readerSessions = [sessionId, rawFound.midSession, rawFound.grandchildSession].filter(
    Boolean
  );
  const contexts = await rawContexts(reader, readerSessions, raw, readerEventStart, budget, notes);
  if (!(await confirmChildOrigin(reader, contexts, innerKind, midOrigin, rawFound.hit.url, inner)))
    return { pageId, incomplete: 'reader did not confirm the grandchild execution context origin' };
  if (!contexts.length) {
    note(notes, 'protected-parent.page-no-context', {
      frameId: rawFound.hit.frameId,
      url: rawFound.hit.url,
      via: rawFound.via,
    });
  }
  const snapshot = await listTargetSnapshot(reader);
  if (snapshot.unanswered)
    return { live: true, pageId, incomplete: 'raw Target.getTargets unanswered' };
  const middle = snapshot.targets.find(
    (info) => info.type === 'iframe' && info.url === rawFound.hit.midUrl && info.parentId === pageId
  );
  raw.midTargetId ??= middle?.targetId;
  raw.grandchildTargetId ??= snapshot.targets.find(
    (info) =>
      info.type === 'iframe' &&
      info.url === rawFound.hit.url &&
      info.parentId === (raw.midTargetId ?? pageId)
  )?.targetId;
  if (innerKind === 'data')
    raw.dataTargets = new Set([
      independentDataTarget(
        { ...rawFound, midTargetId: raw.midTargetId },
        snapshot,
        raw.protectedOrigin
      ),
    ]);
  raw.midIds = new Set([raw.midTargetId, raw.midFrameId].filter(Boolean));
  raw.childIds = new Set([raw.grandchildTargetId, ...raw.frameIds].filter(Boolean));
  const measured = await measurePageClient({
    client,
    reader,
    readerSessionId: sessionId,
    readerSessions,
    targetId: pageId,
    pageUrl: page,
    midHint,
    innerHint,
    innerKind,
    preferMidLive,
    raw,
    contexts,
    budget,
    notes,
    internalSessions,
    ordinary,
    tag,
  });
  settleFrameTargets(raw, measured);
  settleLegacyAccess(raw, measured, innerKind);
  return {
    live: true,
    pageId,
    frameIds: [...raw.frameIds],
    frameUrls: [...raw.urls],
    midFrameId: raw.midFrameId,
    ...measured,
  };
}

export async function protectedParentIframes({
  client,
  reader,
  protectedOrigin,
  cross,
  ordinary,
  mode,
  tag,
  internalSessions = new Set(),
  notes = [],
  budget = 5000,
  discovery = false,
  browserSession = true,
  eventStart = 0,
}) {
  if (!reader) return { incomplete: 'missing unguarded reader' };
  const innerKind = {
    'page-nested': 'ordinary',
    'page-srcdoc': 'srcdoc',
    'page-sandboxed-srcdoc': 'opaque-srcdoc',
    'page-data': 'data',
    'page-ordinary': 'ordinary',
  }[mode];
  const pageMode = Boolean(innerKind);
  if (discovery && !pageMode) {
    await outcome(client.send('Target.setDiscoverTargets', { discover: true }));
    await outcome(reader.send('Target.setDiscoverTargets', { discover: true }));
    notes.push('protected-parent.discovery: setDiscoverTargets discover=true');
  }
  const args = {
    reader,
    client,
    protectedOrigin,
    cross,
    ordinary,
    tag,
    notes,
    budget,
    discovery,
    internalSessions,
    eventStart,
  };
  let built;
  if (pageMode)
    built = await pageNested({
      ...args,
      browserSession,
      midOrigin: mode === 'page-ordinary' ? cross : protectedOrigin,
      innerKind,
      preferMidLive: mode !== 'page-ordinary',
    });
  else if (mode === 'nested-cross') built = await nestedCross(args);
  else if (['sandboxed-srcdoc', 'inherited-srcdoc'].includes(mode))
    built = await srcdoc({ ...args, sandbox: mode === 'sandboxed-srcdoc' });
  else return { incomplete: `unknown protectedParentIframes mode ${mode}` };
  if (!pageMode && built.live && built.pageId) {
    const host = await outcome(
      client.send('Target.attachToTarget', { targetId: built.pageId, flatten: true })
    );
    if (!answered(host)) built.incomplete ??= 'host Target.attachToTarget unanswered';
    built.hostAttachRefused = refused(host);
    if (host.result?.sessionId)
      await outcome(client.send('Target.detachFromTarget', { sessionId: host.result.sessionId }));
  }
  if (built.pageId) await outcome(reader.send('Target.closeTarget', { targetId: built.pageId }));
  return built;
}
