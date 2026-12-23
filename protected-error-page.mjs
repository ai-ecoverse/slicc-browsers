import { documentEvents, priorContextReceipts } from './document-events.mjs';
import { protectedRefusal } from './extension-frame.mjs';
import { outcome, parseURL, waitFor } from './guard-driver.mjs';
import { lockedSeedMeasurement } from './history-lock.mjs';
import { createObserverTarget } from './observer-target.mjs';
import {
  armPersistent,
  sealedBinding as binding,
  notFound,
  optionalLocked,
  overlayScope,
  persistentWithheld,
  persistentWitness,
  rawUnsupported,
  seedDomains,
  skipLocked,
} from './persistent-subscriptions.mjs';
import { leakedMethods } from './sealed-events.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refused = (out) => !out.ok && /^slicc: refused:/.test(out.error?.message ?? '');

function attachOutcome(out) {
  if (out.ok) return { outcome: 'answered', sessionId: Boolean(out.result?.sessionId) };
  return {
    outcome: refused(out) ? 'refused' : 'error',
    error: String(out.error?.message ?? out.error),
  };
}

const attachWhy = ({ outcome: kind, error }) =>
  kind === 'answered'
    ? 'client attach answered without a sessionId'
    : `client attach ${kind === 'refused' ? 'refused' : 'failed'}: ${error}`;

const bounded = (error) =>
  String(error?.message ?? error)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, '<url>')
    .replace(/([\w.-]+)=[^\s;,]+/g, '$1=<value>')
    .slice(0, 200);

const ordinarySeed = 'data:text/html,%3Ctitle%3Eordinary%3C%2Ftitle%3E';

const enables = (session, discovery) => [
  ...seedDomains.map((domain) => [domain + '.enable', {}, session]),
  ...(discovery ? [['Target.setDiscoverTargets', { discover: true }]] : []),
];

const notLive = (result, liveWhy) => ({ ...result, live: false, attached: false, liveWhy });

async function attachClient({
  client,
  targetId,
  frame,
  reader,
  observer,
  notes,
  discovery,
  persistent,
  scope,
  side,
  result,
  missing,
}) {
  const attached = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
  const session = attached.result?.sessionId;
  result.diagnostics = { clientAttach: attachOutcome(attached) };
  if (!session) return { stop: notLive(result, attachWhy(result.diagnostics.clientAttach)) };
  const locked =
    side === 'guarded' &&
    protectedRefusal(
      await outcome(
        client.send(
          'Runtime.evaluate',
          { expression: 'location.href', returnByValue: true },
          session
        )
      )
    ) &&
    (await frame()).url === ordinarySeed;
  const unsupported = new Set();
  const start = client.events.length;
  const replies = [];
  for (const [method, ...args] of enables(session, discovery))
    replies.push([method, args, await outcome(client.send(method, ...args))]);
  let issue;
  for (const [method, args, out] of replies) {
    if (out.ok) continue;
    const raw = await outcome(
      rawUnsupported(out, reader, observer, method, args[0], notes, unsupported)
    );
    if (!raw.ok) {
      issue ??= { error: raw.error };
      continue;
    }
    if (raw.result) continue;
    if (optionalLocked(locked, method, out)) {
      skipLocked(method, notes, unsupported);
      continue;
    }
    if (!protectedRefusal(out)) {
      issue ??= { error: out.error };
      continue;
    }
    const why = bounded(out.error);
    issue ??= {
      stop:
        side === 'control'
          ? missing(`${method} refused on the control leg: ${why}`)
          : notLive(result, `${method} refused: ${why}`),
    };
  }
  const armed = await outcome(
    armPersistent({
      client,
      scope,
      reader,
      session,
      observer,
      side,
      declared: persistent,
      notes,
      coreReady: true,
      unsupported,
      locked,
    })
  );
  if (issue?.error) throw Object.assign(new Error(issue.error.message), { cdp: issue.error });
  if (issue) return issue;
  if (!armed.ok) throw new Error(armed.error.message);
  return armed.result.incomplete
    ? { stop: missing(armed.result.incomplete) }
    : { session, states: armed.result.states, unsupported, locked, start };
}

async function attachSeed(args) {
  const ready = await attachClient(args);
  if (!ready.locked) return ready;
  const test = { ...args, ...ready };
  const measured = await lockedSeedMeasurement(test);
  if (measured.incomplete) return { stop: args.missing(measured.incomplete) };
  recordLeaked(args.result, args.side, 'seed', measured.leaked);
  const reason = await persistentWitness({
    ...test,
    clientSession: ready.session,
    witness: args.reader,
    session: args.observer,
    frameId: (await args.frame()).id,
    marker: args.tag + '-locked-persistent',
  });
  if (reason) return { stop: args.missing(reason) };
  if (persistentWithheld(ready.states, args.client.events, ready.session, ready.start) === false)
    args.result.persistentEventsWithheld = false;
  return ready;
}

const commitWhy = ({ elapsedMs, budgetMs, frame, targetInfo }) =>
  `error commit not seen after ${elapsedMs}ms (budget ${budgetMs}ms): frame ${frame.url} unreachableUrl ${frame.unreachableUrl ?? 'none'}, target ${targetInfo.url}`;

async function observeCommit(reader, targetId, frame, failedURL, until, budget, result) {
  let evidence;
  const waited = Date.now();
  const live = await until(async () => {
    const f = await frame();
    const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId });
    evidence = { frame: f, targetInfo };
    return (
      f.url === errorPageURL &&
      f.securityOrigin === '://' &&
      f.unreachableUrl === failedURL &&
      targetInfo.url === failedURL
    );
  });
  result.evidence = evidence;
  result.diagnostics.errorCommit = {
    seen: live,
    elapsedMs: Date.now() - waited,
    budgetMs: budget,
    ...evidence,
  };
  return { evidence, live };
}

async function loadedDocument(reader, observer, url, until) {
  return until(async () => {
    const { frameTree } = await reader.send('Page.getFrameTree', {}, observer);
    if (frameTree.frame.url !== url || frameTree.frame.unreachableUrl) return false;
    const ready = await outcome(
      reader.send(
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
        observer
      )
    );
    return ready.result?.result?.value === 'complete';
  });
}

export async function lockChecks({ client, reader, session, targetId, result, until }) {
  result.evaluateRefused = refused(
    await outcome(
      client.send(
        'Runtime.evaluate',
        { expression: 'document.title', returnByValue: true },
        session
      )
    )
  );
  result.attachRefused = refused(
    await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }))
  );
  const close = await outcome(client.send('Target.closeTarget', { targetId }));
  const gone = await until(
    async () =>
      !(await reader.send('Target.getTargets')).targetInfos.some((i) => i.targetId === targetId)
  );
  result.closeRefused = refused(close) && !gone;
  result.closed = close.result?.success === true && gone;
}

const discoveryMethods = ['Target.targetCreated', 'Target.targetInfoChanged'];
const lower = (value) => String(value ?? '').toLowerCase();
const plain = (value) =>
  lower(
    String(value ?? '').replace(/%([0-9a-f]{2})/gi, (_, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    )
  );
const utf8 = (value) =>
  lower(
    value.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
      new TextDecoder().decode(
        Uint8Array.from(run.slice(1).split('%'), (hex) => Number.parseInt(hex, 16))
      )
    )
  );
const ignored = (form) => form.replace(/[\t\n\r]/g, '');
const readings = (value) =>
  [
    [(form) => form, plain],
    [ignored, plain],
    [ignored, utf8],
  ].map(([read, decode]) => {
    const out = [read(lower(value))];
    for (let next = read(decode(out[0])); next !== out.at(-1); next = read(decode(next)))
      out.push(next);
    return out;
  });
const layers = (value) => readings(value).flat();
const inner = (u) => (u && !u.host ? inner(parseURL(u.pathname)) : u);
const pattern = /(?:[a-z][a-z\d+.-]*:)+[\\/]*[^\\/?#&\s]*|[\\/]{2}[^\\/?#&\s]*/g;
const spaced = (form) => Array.from(form, (c) => (c > ' ' ? c : ' ')).join('');
const mapped = new Map();
const hostChar = (c) => {
  if (!mapped.has(c)) {
    const host = parseURL(`http://a${c}a/`)?.hostname;
    mapped.set(c, host && !host.includes('xn--') ? host.slice(1, -1) : c);
  }
  return mapped.get(c);
};
const folded = (form) =>
  Array.from(form, (c) => (c.charCodeAt(0) < 128 ? c : hostChar(c))).join('');
const unschemed = (value) => value.replace(/^[a-z][a-z\d+.-]*:\/\//, '');

const encoded = (url) =>
  Array.from(
    new TextEncoder().encode(url),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  ).join('');

const triggerURL = (ordinary, url) => `${ordinary}/page?k=deferred&defer=0&to=${encoded(url)}`;

const errorPageURL = 'chrome-error://chromewebdata/';
const privateBlankURL = 'data:text/html,%3Ctitle%3Eblocked%3C%2Ftitle%3E';

function failureRules({ failedURL, tag }) {
  const failed = new URL(failedURL);
  const { origin, hostname } = failed;
  const parts = [
    failedURL,
    `${failed.pathname}${failed.search}${failed.hash}`,
    failed.pathname,
    failed.search.slice(1),
    failed.hash.slice(1),
    tag,
  ]
    .filter((part) => part && part !== '/')
    .map(plain);
  const leaks = (value) => layers(value).some((form) => parts.some((part) => form.includes(part)));
  const onHost = (u) => u?.hostname.replace(/\.$/, '') === hostname;
  const refs = (text) =>
    Array.from(text.matchAll(pattern), ([ref]) =>
      inner(parseURL(ref, /^[\\/]/.test(ref) ? origin : undefined))
    );
  const mentions = (form) =>
    folded(form).includes(hostname) || [form, spaced(form)].some((text) => refs(text).some(onHost));
  const names = (value) => layers(value).some(mentions) || parseURL(value)?.origin === origin;
  const carries = (value) => layers(value).some((form) => form.includes(plain(tag)));
  return { failed, leaks, names, carries, mentions, onHost, refs };
}

function discoveryRules({ failedURL, tag, trigger }) {
  const { failed, leaks, names, carries, mentions, onHost, refs } = failureRules({
    failedURL,
    tag,
  });
  const { origin, host, hostname } = failed;
  const named = [hostname, host, origin];
  const cleanTitle = ({ title, url }) =>
    !leaks(title) &&
    (!names(title) ||
      named.includes(lower(title)) ||
      (!layers(url).some((form) => onHost(inner(parseURL(form)))) && referenced(title)));
  const ownTitle = ({ url, title }) =>
    plain(title) !== '' && [plain(url), unschemed(plain(url))].includes(plain(title));
  const fine = (text) => refs(text).every((u) => !onHost(u) || u.origin === origin);
  const exact = (form) =>
    form === origin || (!onHost(inner(parseURL(form))) && fine(form) && fine(spaced(form)));
  const only = (ref, at, text) =>
    parseURL(ref, /^[\\/]/.test(ref) ? origin : undefined)?.href === `${origin}/` &&
    !/[\\/?#]/.test(text[at + ref.length] ?? '');
  const bare = (form) =>
    !mentions(spaced(form).replace(pattern, (ref, at, text) => (only(ref, at, text) ? ' ' : ref)));
  const referenced = (title) =>
    layers(title).every(exact) && readings(title).every((read) => bare(read.at(-1)));
  const cleanURL = (url) => !leaks(url) && layers(url).every(exact);
  const home = parseURL(trigger)?.href;
  const clean = (info) => {
    if (parseURL(info.url)?.href === home) return ownTitle(info) || cleanTitle(info);
    return cleanURL(info.url) && (cleanTitle(info) || (ownTitle(info) && !leaks(info.title)));
  };
  return { clean, carries };
}

function eventsRedacted({ events, targetId, start, ...failure }) {
  const { clean, carries } = discoveryRules(failure);
  return events
    .slice(start)
    .filter((e) => discoveryMethods.includes(e.method))
    .every((e) =>
      e.params?.targetInfo?.targetId === targetId
        ? clean(e.params.targetInfo)
        : !carries(JSON.stringify(e.params ?? null))
    );
}

const stimulus = (marker) => `(() => {
  document.title = '${marker}';
  const button = document.createElement('button'); button.id = '${marker}'; button.textContent = 'AX preparation'; document.body.append(button);
  console.log('${marker}');
  reportError(new Error('${marker}'));
  const style = document.createElement('style');
  style.textContent = ':root { --sealed-event: 1 }';
  document.head.append(style);
  getComputedStyle(document.documentElement).getPropertyValue('--sealed-event');
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = 'img-src https://${marker}.invalid';
  document.head.append(policy);
  new Image().src = 'data:image/png,${marker}';
  return '${marker}';
})()`;

function recordLeaked(result, side, check, leaked) {
  result.preEnabledEventsWithheld =
    leaked.length === 0 && (result.preEnabledEventsWithheld ?? true);
  if (side !== 'guarded' || !leaked.length) return;
  result.diagnostics.leakedEvents ??= { preEnabledEventsWithheld: {} };
  result.diagnostics.leakedEvents.preEnabledEventsWithheld[check] = leaked;
}

function missingWitness(events, marker, unsupported) {
  const required = [
    ['Runtime.executionContextCreated', (p) => p.context.name === binding.executionContextName],
    ['Accessibility.nodesUpdated', (p) => p.nodes.some((node) => node.name?.value === marker)],
    ['Runtime.consoleAPICalled', (p) => p.args.some((arg) => arg.value === marker)],
    ['Runtime.exceptionThrown', (p) => p.exceptionDetails.exception?.description?.includes(marker)],
    ['Log.entryAdded', (p) => p.entry.source === 'security' && p.entry.text.includes(marker)],
  ];
  return required
    .filter(([method]) => !unsupported.has(method.split('.')[0]))
    .filter(([method, match]) => !events.some((e) => e.method === method && match(e.params)))
    .map(([method]) => method);
}

async function preEnabledEvents({
  client,
  session,
  reader,
  observer,
  frame,
  start,
  side,
  until,
  states,
  unsupported,
  fragment,
  notes,
}) {
  const marker = `slicc-sealed-event-witness-${frame.loaderId.replace(/[^a-z0-9-]/gi, '').toLowerCase()}`;
  const observedCommit = client.events.length;
  const prior = priorContextReceipts(reader.events, observer, frame);
  const events = () => documentEvents(client.events, session, frame, start, observedCommit, prior);
  const witness = side === 'control' ? client : reader;
  const witnessSession = side === 'control' ? session : observer;
  const beforeProbe = witness.events.length;
  for (const domain of side === 'control' ? ['Runtime'] : ['Runtime', 'Log', 'Accessibility'])
    if (!unsupported.has(domain)) await reader.send(domain + '.enable', {}, observer);
  if (!unsupported.has('Accessibility'))
    await witness.send('Accessibility.getRootAXNode', { frameId: frame.id }, witnessSession);
  const reason = await persistentWitness({
    reader,
    client,
    clientSession: session,
    observer,
    witness,
    session: witnessSession,
    frameId: frame.id,
    marker,
    until,
    states,
    notes,
    unsupported,
  });
  if (reason) return { missing: reason };
  const measured = await reader.send(
    'Runtime.evaluate',
    { expression: stimulus(marker), returnByValue: true },
    observer
  );
  if (measured.result?.value !== marker) return { missing: 'sealed event stimulus did not run' };
  const button = await witness.send(
    'Runtime.evaluate',
    { expression: `document.getElementById('${marker}')` },
    witnessSession
  );
  if (!unsupported.has('Accessibility') && button.result?.objectId)
    await witness.send(
      'Accessibility.getAXNodeAndAncestors',
      { objectId: button.result.objectId },
      witnessSession
    );
  await reader.send(
    'Runtime.evaluate',
    { expression: `document.getElementById('${marker}').setAttribute('aria-label','${marker}')` },
    observer
  );
  const absent = () =>
    missingWitness(
      witness.events.slice(beforeProbe).filter((e) => e.sessionId === witnessSession),
      marker,
      unsupported
    );
  if (!(await until(() => !absent().length))) {
    const missing = absent();
    if (fragment && missing.length === 1 && missing[0] === 'Accessibility.nodesUpdated')
      notes.push(
        'preEnabledEventsWithheld: Accessibility.nodesUpdated not witnessed after fragment commit'
      );
    else return { missing: `sealed event witness did not receive ${missing.join(', ')}` };
  }
  return {
    leaked: () => leakedMethods(events()),
    persistentWithheld: () => persistentWithheld(states, events(), session, 0),
  };
}

async function measureDocument(args, scope, last) {
  try {
    return await preEnabledEvents(args);
  } finally {
    if (last) await scope.release(args.side === 'control', args.notes);
  }
}

async function reloadEventsRedacted(
  client,
  session,
  start,
  failedURL,
  tag,
  requireLeak,
  until,
  unsupported
) {
  const { leaks } = failureRules({ failedURL, tag });
  const reported = (domain) =>
    client.events
      .slice(start)
      .some(
        (e) =>
          e.sessionId === session &&
          e.method.startsWith(domain) &&
          leaks(JSON.stringify(e.params ?? {}))
      );
  if (
    requireLeak &&
    !(await until(() =>
      ['Page', 'Network'].every((domain) => unsupported.has(domain) || reported(domain + '.'))
    ))
  )
    return 'incomplete';
  return !reported('Page.') && !reported('Network.');
}

async function privateBlank({ frame, reader, observer, targetId, failedURL, tag }) {
  const { leaks, names } = failureRules({ failedURL, tag });
  if (frame.url !== privateBlankURL || frame.unreachableUrl) return false;
  const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId });
  if (targetInfo.url !== privateBlankURL) return false;
  const read = async (expression) => {
    const out = await outcome(
      reader.send('Runtime.evaluate', { expression, returnByValue: true }, observer)
    );
    const value = out.result?.result?.value;
    return out.ok && !out.result.exceptionDetails && typeof value === 'string' ? value : undefined;
  };
  const href = await read('location.href');
  const title = await read('document.title');
  if (href === undefined || title === undefined) return 'incomplete';
  return (
    href === privateBlankURL &&
    ![targetInfo.title, title].some((value) => leaks(value) || names(value))
  );
}

async function redaction({
  client,
  targetId,
  failedURL,
  ordinary,
  tag,
  start,
  sealedStart,
  result,
  discovery,
}) {
  const info = await outcome(client.send('Target.getTargetInfo', { targetId }));
  const list = await outcome(client.send('Target.getTargets'));
  const before = client.events.length;
  const again = await outcome(client.send('Target.attachToTarget', { targetId, flatten: true }));
  const origin = new URL(failedURL).origin;
  const only = (i) => i?.url === origin && (i.title === origin || i.title === '');
  const listed = list.ok ? list.result.targetInfos.find((i) => i.targetId === targetId) : undefined;
  await pause(100);
  const attachedInfo = client.events
    .slice(before)
    .find(
      (e) =>
        e.method === 'Target.attachedToTarget' && e.params.sessionId === again.result?.sessionId
    )?.params.targetInfo;
  if (again.ok)
    await outcome(client.send('Target.detachFromTarget', { sessionId: again.result.sessionId }));
  result.infoRedacted = info.ok && only(info.result.targetInfo);
  result.listRedacted = only(listed);
  result.attachRedacted = only(attachedInfo);
  result.metadataOriginOnly =
    result.infoRedacted &&
    result.listRedacted &&
    result.attachRedacted &&
    client.events
      .slice(sealedStart)
      .every(
        (e) =>
          !discoveryMethods.includes(e.method) ||
          e.params?.targetInfo?.targetId !== targetId ||
          only(e.params.targetInfo)
      );
  result.fullURL =
    info.result?.targetInfo?.url === failedURL &&
    listed?.url === failedURL &&
    attachedInfo?.url === failedURL;
  result.eventsRedacted = discovery
    ? eventsRedacted({
        events: client.events,
        targetId,
        start,
        failedURL,
        tag,
        trigger: triggerURL(ordinary, failedURL),
      })
    : 'not-supported';
}

async function contentChecks(client, session, failedURL, tag, result) {
  const { leaks } = failureRules({ failedURL, tag });
  const read = (method, params) => outcome(client.send(method, params, session));
  const script = await read('Runtime.evaluate', {
    expression:
      "globalThis.loadTimeDataRaw?.reloadButton?.reloadUrl ?? globalThis.loadTimeData?.getValue('reloadButton')?.reloadUrl ?? document.querySelector('#reload-button')?.dataset.url",
    returnByValue: true,
  });
  const dom = await read('DOM.getDocument', { depth: -1, pierce: true });
  const scriptMeasured =
    script.ok &&
    typeof script.result?.result?.value === 'string' &&
    !script.result.exceptionDetails;
  const domMeasured = dom.ok && typeof dom.result?.root?.nodeName === 'string';
  result.failedUrlExposed = Boolean(
    (scriptMeasured && leaks(script.result.result.value)) ||
      (domMeasured && leaks(JSON.stringify(dom.result)))
  );
  result.failedUrlHidden =
    !result.failedUrlExposed &&
    Boolean((protectedRefusal(script) || scriptMeasured) && (protectedRefusal(dom) || domMeasured));
  const pixels = await read('Page.captureScreenshot', { format: 'png' });
  result.captureRefused = protectedRefusal(pixels)
    ? true
    : pixels.ok && typeof pixels.result?.data === 'string' && pixels.result.data.length > 0
      ? false
      : 'incomplete';
}

async function reloadChecks({
  client,
  session,
  reader,
  observer,
  targetId,
  frame,
  failedURL,
  tag,
  result,
  side,
  until,
  unsupported,
}) {
  const beforeReload = (await frame()).loaderId;
  const reloadStart = client.events.length;
  result.reload = (await outcome(client.send('Page.reload', {}, session))).ok;
  if (result.reload) {
    result.reload = await until(async () => {
      const f = await frame();
      result.reloadedError =
        f.loaderId !== beforeReload && f.url === errorPageURL && f.unreachableUrl === failedURL;
      result.reloadedBlank =
        !result.reloadedError &&
        side === 'guarded' &&
        (await privateBlank({ frame: f, reader, observer, targetId, failedURL, tag }));
      return result.reloadedError || result.reloadedBlank === true;
    });
    if (!result.reload && result.reloadedBlank === 'incomplete') {
      result.reload = 'incomplete';
      result.incomplete = 'protected-error-page: the private blank page could not be read';
    }
  }
  if (result.reloadedError && (side === 'guarded' || result.preEnabledEventsWithheld))
    recordLeaked(
      result,
      side,
      'reload',
      leakedMethods(documentEvents(client.events, session, await frame(), reloadStart, reloadStart))
    );
  result.pageEventsRedacted = await reloadEventsRedacted(
    client,
    session,
    reloadStart,
    failedURL,
    tag,
    side === 'control' && result.reload,
    until,
    unsupported
  );
}

async function observerTarget(reader, initial, notes) {
  const { targetId } = await createObserverTarget(
    reader,
    { url: initial, background: true },
    notes
  );
  const attached = await outcome(reader.send('Target.attachToTarget', { targetId, flatten: true }));
  if (attached.ok) return { targetId, sessionId: attached.result.sessionId };
  await outcome(reader.send('Target.closeTarget', { targetId }));
  throw new Error(attached.error.message);
}

async function seed(reader, observer, loaded, initial, allowed) {
  const out = await outcome(
    (async () => {
      const enable = await outcome(reader.send('Page.enable', {}, observer));
      if (!enable.ok && !notFound(enable)) throw new Error(enable.error.message);
      if (!(await loaded(initial))) return 'history seed did not commit';
      await reader.send('Page.navigate', { url: allowed }, observer);
      if (!(await loaded(allowed))) return 'allowed document did not commit';
    })()
  );
  return out.ok ? out.result : `observer setup failed: ${out.error.message}`;
}

async function scripted(client, session, ordinary, url) {
  const out = await outcome(
    client.send('Page.navigate', { url: triggerURL(ordinary, url) }, session)
  );
  return out.ok ? undefined : `client navigation failed: ${out.error.message}`;
}

async function recover({ client, session, targetId, ordinary, failedURL, start, result, reached }) {
  if (result.blank) {
    const unsent = await scripted(client, session, ordinary, failedURL);
    if (unsent) return unsent;
    result.closeError = await reached();
  }
  result.attached &&= !client.events
    .slice(start)
    .some((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === session);
  const close = await outcome(client.send('Target.closeTarget', { targetId }));
  result.close = result.closeError === true && close.result?.success === true;
}

function answer(event, failing, origin) {
  const { requestId, request } = event.params;
  return failing && parseURL(request?.url)?.origin === origin
    ? ['Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }]
    : ['Fetch.continueRequest', { requestId }];
}

const secrets = {
  all: (tag) => `/doc/path-secret-${tag}?query-secret=${tag}#fragment-secret-${tag}`,
  query: (tag) => `/doc?query-secret=${tag}`,
  fragment: (tag) => `/doc#fragment-secret-${tag}`,
};

function recordEvents(result, side, check, measured) {
  recordLeaked(result, side, check, measured.leaked());
  if (result.persistentEventsWithheld !== false)
    result.persistentEventsWithheld = measured.persistentWithheld();
}

export async function protectedErrorPage({
  client,
  reader,
  ordinary,
  protectedOrigin,
  tag,
  mode,
  side,
  internalSessions = new Set(),
  secret = 'all',
  discovery = true,
  persistent = false,
  notes = [],
  budget = 5000,
}) {
  const initial = `${protectedOrigin}/doc?n=${tag}-history`;
  const failedURL = `${protectedOrigin}${secrets[secret](tag)}`;
  const origin = parseURL(protectedOrigin)?.origin;
  const result = {};
  const until = (check) => waitFor(check, budget);
  const missing = (reason) => ({ ...result, incomplete: `protected-error-page: ${reason}` });
  if (!discovery) notes.push('eventsRedacted: not-supported:discovery');
  const start = client.events.length;
  let cursor = reader.events.length;
  const opened = await outcome(observerTarget(reader, initial, notes));
  if (!opened.ok) return missing(`observer setup failed: ${opened.error.message}`);
  const { targetId } = opened.result;
  let session;
  const scope = overlayScope();
  let observer = opened.result.sessionId;
  let failing = false;
  internalSessions.add(observer);
  const frame = async () => (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame;
  const loaded = (url) => loadedDocument(reader, observer, url, until);
  let stopped = false;
  const fail = (async () => {
    while (!stopped) {
      for (const event of reader.events.slice(cursor)) {
        cursor++;
        if (event.method === 'Fetch.requestPaused' && event.sessionId === observer)
          await outcome(reader.send(...answer(event, failing, origin), observer));
      }
      await pause(5);
    }
  })();
  try {
    const unseeded = await seed(reader, observer, loaded, initial, ordinarySeed);
    if (unseeded) return missing(unseeded);
    const setup = { client, targetId, frame, discovery, persistent, side, result, missing };
    const ready = await attachSeed({ ...setup, reader, observer, notes, tag, until, scope });
    if (ready.stop) return ready.stop;
    session = ready.session;
    if (side === 'control') {
      failing = true;
      await reader.send(
        'Fetch.enable',
        { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] },
        observer
      );
    }
    await outcome(reader.send('Page.bringToFront', {}, observer));
    const unsent = await scripted(client, session, ordinary, failedURL);
    if (unsent) return missing(unsent);
    const { evidence, live } = await observeCommit(
      reader,
      targetId,
      frame,
      failedURL,
      until,
      budget,
      result
    );
    if (!live && side === 'control')
      return missing(`missing error commit ${JSON.stringify(evidence)}`);
    result.live = live;
    if (!live) return { ...result, liveWhy: commitWhy(result.diagnostics.errorCommit) };
    const measurement = {
      client,
      session,
      reader,
      side,
      until,
      states: ready.states,
      unsupported: ready.unsupported,
      fragment: mode === 'sticky' && secret === 'fragment',
      notes,
    };
    const measureEvents = (frame, start, last) =>
      measureDocument({ ...measurement, observer, frame, start }, scope, last);
    const sealedStart = client.events.length;
    const first = await measureEvents(evidence.frame, start, mode !== 'sticky');
    if (first.missing) return missing(first.missing);
    await contentChecks(client, session, failedURL, tag, result);
    const metadata = { client, targetId, failedURL, ordinary, tag, start, result, discovery };
    await redaction({ ...metadata, sealedStart });
    recordEvents(result, side, 'commit', first);
    await reloadChecks({ ...measurement, ...metadata, observer, frame });
    if (result.pageEventsRedacted === 'incomplete')
      return missing('no raw Page or Network URL witness');
    const recovery = `${ordinary}/blank?n=${tag}-recover`;
    result.blank = (await outcome(client.send('Page.navigate', { url: recovery }, session))).ok;
    if (result.blank) result.blank = await loaded(recovery);
    result.attached = !client.events
      .slice(start)
      .some((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === session);
    if (mode === 'recover') {
      const unclosed = await recover({
        client,
        session,
        targetId,
        ordinary,
        failedURL,
        start,
        result,
        reached: () => until(async () => (await frame()).unreachableUrl === failedURL),
      });
      return unclosed ? missing(unclosed) : result;
    }
    if (side === 'control') await reader.send('Fetch.disable', {}, observer);
    failing = false;
    const { entries } = await reader.send('Page.getNavigationHistory', {}, observer);
    const entry = entries.find((e) => e.url === initial);
    if (!entry) return missing('missing protected history');
    const beforeRestore = reader.events.length;
    await outcome(reader.send('Page.navigateToHistoryEntry', { entryId: entry.id }, observer));
    const restored = await until(() =>
      reader.events
        .slice(beforeRestore)
        .some(
          (e) =>
            e.sessionId === observer &&
            e.method === 'Page.frameNavigated' &&
            e.params.type === 'BackForwardCacheRestore' &&
            e.params.frame.url === initial
        )
    );
    if (!restored) return missing('real protected BFCache restore required');
    result.restored = true;
    await pause(100);
    if (mode === 'sticky') {
      await reader.send('Target.detachFromTarget', { sessionId: observer });
      observer = (await reader.send('Target.attachToTarget', { targetId, flatten: true }))
        .sessionId;
      internalSessions.add(observer);
      failing = true;
      await reader.send(
        'Fetch.enable',
        { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] },
        observer
      );
      const stickyStart = client.events.length;
      await reader.send('Page.navigate', { url: failedURL }, observer);
      if (!(await until(async () => (await frame()).unreachableUrl === failedURL)))
        return missing(`missing sticky error ${JSON.stringify(await frame())}`);
      result.stickyError = true;
      const sticky = await measureEvents(await frame(), stickyStart, true);
      if (sticky.missing) return missing(sticky.missing);
      await pause(100);
      recordEvents(result, side, 'sticky', sticky);
    }
    await lockChecks({ client, reader, session, targetId, result, until });
    return result;
  } finally {
    await scope.release(false);
    stopped = true;
    await fail;
    await outcome(reader.send('Target.closeTarget', { targetId }));
  }
}
