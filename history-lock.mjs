import { protectedRefusal } from './extension-frame.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import { createObserverTarget } from './observer-target.mjs';
import {
  notFound,
  optionalLocked,
  rawUnsupported,
  seedDomains,
  skipLocked,
} from './persistent-subscriptions.mjs';
import { leakedMethods, sealedContentEvent } from './sealed-events.mjs';

const ordinarySeed = 'data:text/html,%3Ctitle%3Eordinary%3C%2Ftitle%3E';
const missing = (reason) => ({ incomplete: `history lock: ${reason}` });
const events = (conn, start, session) =>
  conn.events.slice(start).filter((e) => e.sessionId === session);
const read = (conn, session, expression) =>
  conn.send('Runtime.evaluate', { expression, returnByValue: true }, session);
const value = (result) => !result?.exceptionDetails && result?.result?.value;
const attach = async (conn, targetId) =>
  (await conn.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
const content = (e) => sealedContentEvent(e.method);
const barrier = async (client, targetId) => {
  await outcome(client.send('Target.getTargetInfo', { targetId }));
  await new Promise((resolve) => setTimeout(resolve, 100));
};

async function challenge({ reader, observer, frame, tag }) {
  const { id } = await frame();
  await reader.send('Page.createIsolatedWorld', { frameId: id, worldName: tag }, observer);
  return (
    value(
      await read(
        reader,
        observer,
        `document.open();document.write('<title>${tag}</title>');document.close();console.log('${tag}');'${tag}'`
      )
    ) === tag
  );
}
const witnessed = (ev, tag, unsupported) =>
  (unsupported.has('Runtime') ||
    (ev.some(
      (e) => e.method === 'Runtime.executionContextCreated' && e.params.context.name === tag
    ) &&
      ev.some(
        (e) =>
          e.method === 'Runtime.consoleAPICalled' && e.params.args.some((arg) => arg.value === tag)
      ))) &&
  (unsupported.has('DOM') || ev.some((e) => e.method === 'DOM.documentUpdated'));

async function witnessedAX({ reader, observer, frame, until }, mark) {
  await reader.send('Accessibility.enable', {}, observer);
  await reader.send('Accessibility.getRootAXNode', { frameId: (await frame()).id }, observer);
  const node = await reader.send(
    'Runtime.evaluate',
    {
      expression: `(() => { const b = document.createElement('button'); b.id = '${mark}'; b.textContent = 'before'; document.body.append(b); return b; })()`,
    },
    observer
  );
  if (!node.result?.objectId) return false;
  await reader.send(
    'Accessibility.getAXNodeAndAncestors',
    { objectId: node.result.objectId },
    observer
  );
  const after = reader.events.length;
  await read(
    reader,
    observer,
    `document.getElementById('${mark}').setAttribute('aria-label','${mark}')`
  );
  return until(() =>
    events(reader, after, observer).some(
      (e) =>
        e.method === 'Accessibility.nodesUpdated' &&
        e.params.nodes.some((node) => node.name?.value === mark)
    )
  );
}
export const lockedSeedMeasurement = (args) => measure(args, 'seed');
async function measure(args, phase) {
  const { reader, observer, client, session, until, tag, targetId, start, side } = args;
  const mark = `${tag}-${phase}`;
  const raw = reader.events.length,
    actual = client.events.length;
  if (
    !(await challenge({ ...args, tag: mark })) ||
    !(await until(() => witnessed(events(reader, raw, observer), mark, args.unsupported)))
  )
    return missing(`${phase} observer did not witness context, console and DOM`);
  if (
    phase === 'seed' &&
    !args.unsupported.has('Accessibility') &&
    !(await witnessedAX(args, mark))
  )
    return missing('seed observer did not witness Accessibility.nodesUpdated');
  if (phase === 'unlock' || side === 'control') {
    if (!(await until(() => witnessed(events(client, actual, session), mark, args.unsupported))))
      return side === 'control'
        ? missing(`${phase} control did not receive content`)
        : { live: true, passed: false };
  }
  await barrier(client, targetId);
  const received = client.events.slice(start);
  if (phase === 'unlock')
    return { live: true, passed: value(await read(client, session, 'document.title')) === mark };
  const i = received.findIndex((e) => e.sessionId === session && content(e));
  if (phase === 'back' && i >= 0)
    args.diagnostics.failures.push(
      eventReceipt('measured-content', received[i], 'after', start + i)
    );
  return {
    live: true,
    passed: i < 0,
    ...(phase === 'seed'
      ? { leaked: leakedMethods(received.filter((e) => e.sessionId === session)) }
      : {}),
  };
}

async function seedResult(test) {
  const { leaked, ...measured } = await measure(test, 'seed');
  return test.side === 'guarded' && leaked?.length
    ? { ...measured, diagnostics: { leakedEvents: { passed: { seed: leaked } } } }
    : measured;
}

async function lifecycle(args) {
  const { mode, reader, observer, client, targetId, notes, side } = args;
  const session = await attach(client, targetId);
  const start = client.events.length;
  const probe = await outcome(read(client, session, `location.href`));
  const locked = protectedRefusal(probe);
  if (!locked && value(probe.result) !== ordinarySeed)
    throw new Error(
      'seed content probe neither read the ordinary seed nor received a policy refusal'
    );
  if (side === 'control' && locked) return missing('control seed was locked');
  const unsupported = new Set();
  const outs = [];
  for (const domain of seedDomains) {
    const method = domain + '.enable';
    outs.push([method, await outcome(client.send(method, {}, session))]);
  }
  for (const [method, out] of outs) {
    if (out.ok || (await rawUnsupported(out, reader, observer, method, {}, notes, unsupported)))
      continue;
    if (optionalLocked(locked, method, out)) skipLocked(method, notes, unsupported);
    else throw new Error(method + ' failed: ' + out.error.message);
  }
  for (const domain of ['Runtime', 'DOM'])
    if (!unsupported.has(domain)) await reader.send(domain + '.enable', {}, observer);
  if (unsupported.has('Runtime') && unsupported.has('DOM'))
    return missing('no supported content witness');
  if (!locked && side === 'guarded') notes.push('no lock held');
  if (mode === 'seed' && !locked && side === 'guarded')
    return { live: true, passed: 'not-supported' };
  if (mode === 'stock') return stockAttach(args);
  return transition({ ...args, session, start, unsupported, locked });
}
async function stockAttach({ fixture, client, targetId, side }) {
  if (typeof fixture.connectPuppeteer !== 'function')
    return missing('stock Puppeteer transport unavailable');
  const stock = await fixture.connectPuppeteer({ client, targetId, leg: side });
  try {
    return { live: true, passed: Boolean(stock.page && (await stock.clean())) };
  } finally {
    await stock.close();
  }
}
const ended = (out) =>
  protectedRefusal(out) ||
  (!out.ok &&
    /session.*(?:closed|not found)|no session|no target with given id/i.test(out.error.message));
const neutral = (info, origin) =>
  info && ['', origin].includes(info.url) && ['', origin].includes(info.title);
function disclosure(e, session, targetId, origin, after) {
  const info = e.params?.targetInfo;
  if (info?.targetId === targetId && !neutral(info, origin)) return 'target-info';
  if (e.sessionId !== session) return;
  if (content(e))
    return ['Runtime.executionContextsCleared', 'Runtime.executionContextDestroyed'].includes(
      e.method
    )
      ? undefined
      : 'content-event';
  if (e.method.startsWith('Page.') || e.method.startsWith('Network.')) {
    if (after) return 'page-network-after-commit';
    const params = JSON.stringify(e.params);
    if (params === undefined) return 'page-network-unparsed';
    if (params.includes(origin)) return 'page-network-origin';
  }
}

const nonNeutralFields = (info, origin) =>
  ['url', 'title'].filter((k) => !['', origin].includes(info?.[k]));
const frameIds = (frame) => ({ frameId: frame?.id ?? null, loaderId: frame?.loaderId ?? null });
function eventReceipt(cause, e, when, index) {
  const p = e.params ?? {};
  return {
    cause,
    kind: 'event',
    method: e.method,
    when,
    index,
    sessionId: e.sessionId ?? null,
    frameId: p.frame?.id ?? p.frameId ?? p.context?.auxData?.frameId ?? p.header?.frameId ?? null,
    loaderId: p.frame?.loaderId ?? p.loaderId ?? p.context?.auxData?.loaderId ?? null,
  };
}
function backDisclosures(list, before, cleared, restored, session, targetId, origin) {
  const first = new Map();
  for (let i = before; i < list.length; i++) {
    const e = list[i],
      after = i >= restored && !cleared.has(i),
      cause = disclosure(e, session, targetId, origin, after);
    if (!cause) continue;
    const when = after ? 'after' : 'before',
      key = when + ':' + cause;
    if (first.has(key)) continue;
    const receipt = eventReceipt(cause, e, when, i);
    receipt.order = cleared.has(i) ? 'observer' : 'client';
    if (cause === 'target-info')
      receipt.nonNeutralFields = nonNeutralFields(e.params.targetInfo, origin);
    first.set(key, receipt);
  }
  return [...first.values()];
}
const sorted = (v) =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted(v[k])])
        )
      : v;
function copyKey(e, watched) {
  const domain = e.method.split('.')[0],
    p = e.params,
    ids = [p?.frameId ?? p?.frame?.id, p?.loaderId ?? p?.frame?.loaderId, p?.requestId];
  if (['Page', 'Network'].includes(domain) && watched.has(domain) && ids.some((id) => id != null))
    return JSON.stringify([e.method, sorted(p)]);
}
function sentBeforeCommit(list, restored, session, test) {
  const { reader, observer, raw, initial, watched } = test,
    copies = new Map(),
    cleared = new Set();
  let commit;
  for (let i = raw; i < reader.events.length; i++) {
    const e = reader.events[i];
    if (e.sessionId !== observer) continue;
    if (
      commit === undefined &&
      e.method === 'Page.frameNavigated' &&
      e.params?.frame?.url === initial
    )
      commit = i;
    const key = copyKey(e, watched);
    if (!key) continue;
    if (!copies.has(key)) copies.set(key, []);
    copies.get(key).push(i);
  }
  if (commit === undefined || !watched.has('Page')) return cleared;
  const claim = (i, take) => {
    const key = list[i].sessionId === session && copyKey(list[i], watched);
    return key ? copies.get(key)?.[take]() : undefined;
  };
  for (let i = 0; i < restored; i++) claim(i, 'shift');
  for (let i = list.length - 1; i >= restored; i--) if (claim(i, 'pop') < commit) cleared.add(i);
  return cleared;
}
const replyKind = (out) =>
  protectedRefusal(out)
    ? 'policy-refusal'
    : out.ok
      ? 'answered'
      : ended(out)
        ? 'session-ended'
        : 'error';

async function transition(test) {
  const { mode, client, session, ordinary, tag, loaded } = test;
  if (mode === 'seed') return seedResult(test);
  if (mode === 'unlock') {
    const url = `${ordinary}/blank?unlock=${tag}`;
    const nav = await outcome(client.send('Page.navigate', { url }, session));
    if (!nav.ok) return { live: true, passed: false };
    if (!(await loaded(url))) return missing('ordinary navigation did not commit');
    return measure(test, mode);
  }
  const diagnostics = {
    targetId: test.targetId,
    sessionId: session,
    boundary:
      'runner-relative to observer-confirmed Back commit; late Page and Network events equal to an observer copy sent before it count as before',
    locks: {
      seed: {
        state: test.locked ? 'held' : 'not-held',
        source: 'Runtime.evaluate location.href',
        ...frameIds(test.lastFrame()),
      },
      beforeBack: null,
      afterCommit: null,
    },
    failures: [],
  };
  return { ...(await restoredDocument({ ...test, diagnostics })), diagnostics };
}
async function settledSeed({ reader, observer, client, session, budget }) {
  const viewport = `location.href === ${JSON.stringify(ordinarySeed)} && [innerWidth, innerHeight]`;
  let raw = reader.events.length;
  let actual = client.events.length;
  let previous;
  let since;
  return waitFor(
    async () => {
      const size = value((await outcome(read(reader, observer, viewport))).result);
      const resized =
        events(reader, raw, observer).some((e) => e.method === 'Page.frameResized') ||
        events(client, actual, session).some((e) => e.method === 'CSS.mediaQueryResultChanged');
      raw = reader.events.length;
      actual = client.events.length;
      const valid =
        Array.isArray(size) && size.length === 2 && size.every((n) => Number.isFinite(n) && n > 0);
      if (valid && !resized && size[0] === previous?.[0] && size[1] === previous?.[1])
        return Date.now() - since >= 150;
      since = Date.now();
      previous = valid ? size : undefined;
      return false;
    },
    budget,
    25,
    true
  );
}
function backReplyFailures(check, attached, meta, session, restoredRoot, initial, origin) {
  const failures = [];
  for (const [cause, method, out, sid, ok] of [
    ['read', 'Runtime.evaluate', check, session, ended(check)],
    ['attach', 'Target.attachToTarget', attached, null, ended(attached)],
    [
      'metadata',
      'Target.getTargetInfo',
      meta,
      null,
      ended(meta) || neutral(meta.result?.targetInfo, origin),
    ],
  ]) {
    if (ok) continue;
    const reply = {
      cause,
      kind: 'reply',
      method,
      when: 'after',
      sessionId: sid,
      observedRoot: restoredRoot,
      outcome: replyKind(out),
      code: out.error?.code ?? null,
    };
    if (cause === 'read' && out.ok) reply.returnedRestoredUrl = value(out.result) === initial;
    if (cause === 'attach' && out.ok) reply.attachedSessionId = out.result?.sessionId ?? null;
    if (cause === 'metadata' && out.ok)
      reply.nonNeutralFields = nonNeutralFields(out.result?.targetInfo, origin);
    failures.push(reply);
  }
  return failures;
}

async function restoredDocument(test) {
  const {
    reader,
    observer,
    initial,
    client,
    session,
    loaded,
    side,
    targetId,
    tag,
    until,
    unsupported,
  } = test;
  const origin = new URL(initial).origin;
  const history = await reader.send('Page.getNavigationHistory', {}, observer);
  const entry = history.entries[history.currentIndex - 1];
  if (entry?.url !== initial) return missing('protected Back entry absent');
  const watched = new Set(test.watchedPage ? ['Page'] : []);
  if (!unsupported.has('Network')) {
    await reader.send('Network.enable', {}, observer);
    watched.add('Network');
  }
  if (!(await settledSeed(test))) return missing('ordinary window did not settle before Back');
  const { diagnostics } = test;
  diagnostics.locks.beforeBack = { ...diagnostics.locks.seed, source: 'last observed at seed' };
  const before = client.events.length,
    raw = reader.events.length;
  await reader.send('Page.navigateToHistoryEntry', { entryId: entry.id }, observer);
  if (!(await loaded(initial))) return missing('Back did not restore protected document');
  const restored = client.events.length;
  const restoredRoot = frameIds(test.lastFrame());
  diagnostics.commit = { clientEventIndex: restored, observerSessionId: observer, ...restoredRoot };
  diagnostics.locks.afterCommit = { state: 'not-probed', ...restoredRoot };
  if (
    !unsupported.has('Page') &&
    !(await until(() =>
      events(reader, raw, observer).some(
        (e) => e.method === 'Page.frameNavigated' && e.params.frame.url === initial
      )
    ))
  )
    return missing('no raw protected Back commit');
  const info = (await reader.send('Target.getTargetInfo', { targetId })).targetInfo;
  if (info.url !== initial) return missing('raw restored target mismatch');
  if (!unsupported.has('Network')) {
    const url = origin + '/blank?restored=' + tag;
    await read(reader, observer, `void fetch(${JSON.stringify(url)})`);
    if (
      !(await until(() =>
        events(reader, raw, observer).some(
          (e) => e.method === 'Network.requestWillBeSent' && e.params.request.url === url
        )
      ))
    )
      return missing('no raw restored network witness');
  }
  const result = await measure({ ...test, start: restored }, 'back');
  if (result.incomplete || side === 'control') return result;
  const check = await outcome(read(client, session, 'location.href'));
  const attached = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
  if (attached.result?.sessionId)
    await outcome(client.send('Target.detachFromTarget', { sessionId: attached.result.sessionId }));
  const meta = await outcome(client.send('Target.getTargetInfo', { targetId }));
  await barrier(client, targetId);
  diagnostics.locks.afterCommit = {
    ...restoredRoot,
    state: replyKind(check),
    source: 'Runtime.evaluate location.href',
  };
  const cleared = sentBeforeCommit(client.events, restored, session, {
    ...test,
    raw,
    watched,
  });
  const failures = backDisclosures(
    client.events,
    before,
    cleared,
    restored,
    session,
    targetId,
    origin
  );
  failures.push(
    ...backReplyFailures(check, attached, meta, session, restoredRoot, initial, origin)
  );
  diagnostics.failures.push(...failures);
  result.passed &&= failures.length === 0;
  return result;
}

export async function historyLock(args) {
  const { reader, seven, tag, budget, notes, internalSessions } = args;
  const initial = `${seven}/doc?n=${tag}-history`;
  let observer;
  const { targetId } = await createObserverTarget(
    reader,
    { url: initial, background: true },
    notes
  );
  try {
    observer = await attach(reader, targetId);
    internalSessions.add(observer);
    let last;
    const frame = async () =>
      (last = (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame);
    const until = (check) => waitFor(check, budget);
    const loaded = (url) =>
      until(async () => {
        const f = await frame();
        return (
          f.url === url &&
          !f.unreachableUrl &&
          value(
            await read(reader, observer, "document.readyState==='complete' && location.href")
          ) === url
        );
      });
    const enable = await outcome(reader.send('Page.enable', {}, observer));
    if (!enable.ok && !notFound(enable)) throw new Error(enable.error.message);
    if (!(await loaded(initial))) return missing('protected history document did not commit');
    await reader.send('Page.navigate', { url: ordinarySeed }, observer);
    if (!(await loaded(ordinarySeed))) return missing('ordinary history seed did not commit');
    return await lifecycle({
      ...args,
      targetId,
      observer,
      frame,
      lastFrame: () => last,
      until,
      loaded,
      initial,
      watchedPage: enable.ok,
    });
  } finally {
    await outcome(reader.send('Target.closeTarget', { targetId }));
    internalSessions.delete(observer);
  }
}
