import { documentEvents, priorContextReceipts } from './document-events.mjs';
import { engine } from './engine/engine-js.mjs';
import { outcome, waitFor } from './guard-driver.mjs';
import {
  armPersistent,
  notFound,
  overlayScope,
  persistentWithheld,
  persistentWitness,
} from './persistent-subscriptions.mjs';
import { sealedContentEvent } from './sealed-events.mjs';
import { sealedRecovery } from './sealed-recovery.mjs';
import { eventTranscript, openTranscript, within } from './transcript-replay.mjs';

const domains = ['Page', 'Network', 'Runtime', 'Log', 'DOM', 'CSS', 'Audits'];
const types = [
  'Runtime.executionContextCreated',
  'Log.entryAdded',
  'CSS.styleSheetAdded',
  'DOM.documentUpdated',
  'Audits.issueAdded',
];
const missing = (reason) => ({ incomplete: `sealed attach: ${reason}` });
const slice = (conn, start, sid) => conn.events.slice(start).filter((e) => e.sessionId === sid);

const fixtureFailsNavigation = (side, mode) => side === 'control' || mode === 'child';

async function failNavigation(reader, session, failedURL, until, control) {
  const from = reader.events.length;
  if (control)
    await reader.send(
      'Fetch.enable',
      { patterns: [{ resourceType: 'Document', urlPattern: new URL(failedURL).origin + '/*' }] },
      session
    );
  try {
    const nav = outcome(reader.send('Page.navigate', { url: failedURL }, session));
    if (control) {
      const paused = () =>
        slice(reader, from, session).find(
          (e) => e.method === 'Fetch.requestPaused' && e.params.request.url === failedURL
        );
      if (!(await until(paused))) return false;
      await reader.send(
        'Fetch.failRequest',
        { requestId: paused().params.requestId, errorReason: 'BlockedByClient' },
        session
      );
    }
    if (!(await nav).ok) return false;
    return until(async () => {
      const { frameTree } = await reader.send('Page.getFrameTree', {}, session);
      return (
        frameTree.frame.url === 'chrome-error://chromewebdata/' &&
        frameTree.frame.unreachableUrl === failedURL
      );
    });
  } finally {
    if (control) await reader.send('Fetch.disable', {}, session);
  }
}

const prime = (tag) => `(() => {
  const style = document.createElement('style'); style.textContent='html { --sealed-attach: 1 }'; document.head.append(style);
  getComputedStyle(document.documentElement).getPropertyValue('--sealed-attach');
  const meta = document.createElement('meta'); meta.httpEquiv='Content-Security-Policy'; meta.content='img-src https://${tag}.invalid'; document.head.append(meta);
  new Image().src='https://blocked-${tag}.invalid/fixture.png'; return true;
})()`;

async function burstEnables({ client, reader, raw, test, notes }) {
  const absent = new Set();
  let failed = false;
  for (const domain of domains) {
    const m = domain + '.enable';
    const control = await outcome(reader.send(m, {}, raw));
    const actual = await outcome(client.send(m, {}, test));
    if (notFound(control) && notFound(actual)) {
      absent.add(domain);
      notes.push('browser-unsupported:' + domain);
    } else if (!control.ok || !actual.ok) failed = true;
  }
  return { absent, failed };
}
let staleDocument;

const sameSeal = (frame, root, failed) =>
  frame?.id === root.id &&
  frame.loaderId === root.loaderId &&
  frame.parentId === undefined &&
  frame.url === 'chrome-error://chromewebdata/' &&
  frame.securityOrigin === '://' &&
  frame.unreachableUrl === failed;

const projectedRoot = (frame, root, origin) =>
  frame?.id === root.id &&
  frame.loaderId === root.loaderId &&
  frame.parentId === undefined &&
  frame.unreachableUrl === origin &&
  ((frame.url === origin && frame.securityOrigin === '') ||
    (frame.url === 'chrome-error://chromewebdata/' && frame.securityOrigin === '://'));

async function burstFence(client, reader, test, raw, root, failed, side, budget) {
  const deadline = Date.now() + budget;
  const run = async () => {
    const read = () => client.send('Page.getFrameTree', {}, test);
    let out = await outcome(read());
    if (
      !out.ok &&
      side === 'guarded' &&
      out.error?.code === -32000 &&
      out.error.message === (staleDocument ??= engine().refusal('session.changed')) &&
      Date.now() < deadline
    )
      out = await outcome(read());
    if (!out.ok) throw new Error(out.error.message);
    const frame = out.result?.frameTree?.frame;
    const origin = new URL(failed).origin;
    if (side === 'control' ? !sameSeal(frame, root, failed) : !projectedRoot(frame, root, origin))
      throw new Error('sealed burst fence did not return the current sealed root');
    const current = await reader.send('Page.getFrameTree', {}, raw);
    if (!sameSeal(current.frameTree?.frame, root, failed) || Date.now() > deadline)
      throw new Error('sealed burst fence lost the current document');
  };
  await within(run(), budget, 'sealed burst fence');
}

export async function enableBurst({
  client,
  reader,
  targetId,
  observer,
  until,
  side,
  tag,
  ordinary,
  failedURL,
  budget,
  persistentHidden,
  notes,
}) {
  const attach = async (conn) =>
    (await conn.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const logMark = `burst-${tag}`;
  const from = reader.events.length;
  const prepared = new Set();
  for (const d of ['Log', 'Audits']) {
    const out = await outcome(reader.send(d + '.enable', {}, observer));
    if (out.ok) prepared.add(d);
    else if (!notFound(out)) throw new Error(out.error.message);
  }
  await reader.send(
    'Runtime.evaluate',
    { expression: prime(logMark), returnByValue: true },
    observer
  );
  const tagged = (e) => e.method === 'Log.entryAdded' && e.params.entry.text.includes(logMark);
  const issue = (e, mark) =>
    e.method === 'Audits.issueAdded' &&
    e.params.issue.code === 'ContentSecurityPolicyIssue' &&
    JSON.stringify(e.params.issue.details).includes(mark);
  if (
    !(await until(() => {
      const ev = slice(reader, from, observer);
      return (
        (!prepared.has('Log') || ev.some(tagged)) &&
        (!prepared.has('Audits') || ev.some((e) => issue(e, logMark)))
      );
    }))
  )
    return missing(
      `buffered CSP witness missing: log=${slice(reader, from, observer).some(tagged)}, issue=${slice(reader, from, observer).some((e) => issue(e, logMark))}`
    );
  const a = reader.events.length;
  const raw = await attach(reader);
  const b = client.events.length;
  const test = await attach(client);
  try {
    const events = () => slice(client, b, test);
    const { absent, failed } = await burstEnables({ reader, client, raw, test, notes });
    if (failed) return { live: true, sealedEnableBurstWithheld: false, subscriptionsActive: false };
    const required = types.filter((method) => !absent.has(method.split('.')[0]));
    if (!required.length) return missing('no supported enable burst');
    const root = (await reader.send('Page.getFrameTree', {}, raw)).frameTree?.frame;
    if (!root?.id || !root.loaderId || !sameSeal(root, root, failedURL))
      return missing('no sealed root before document.open');
    const openedAt = reader.events.length;
    const rewritten = await reader.send(
      'Runtime.evaluate',
      {
        expression:
          "document.open();document.write('<title>sealed attach</title>');document.close();true",
        returnByValue: true,
      },
      observer
    );
    if (rewritten.result?.value !== true) return missing('DOM update did not execute');
    const witnessed = (ev) =>
      (absent.has('Log') || ev.some(tagged)) &&
      (absent.has('Audits') || ev.some((e) => issue(e, logMark))) &&
      required.every((method) => ev.some((e) => e.method === method));
    if (!(await until(() => witnessed(slice(reader, a, raw)))))
      return missing(
        `raw enable replay missing: ${types.filter((method) => !slice(reader, a, raw).some((e) => e.method === method)).join(', ') || 'tagged CSP marker'}`
      );
    if (
      !(await until(() =>
        slice(reader, openedAt, raw).some(
          (e) => e.method === 'Page.documentOpened' && sameSeal(e.params.frame, root, failedURL)
        )
      ))
    )
      return missing('same sealed root Page.documentOpened not witnessed');
    if (side === 'control' && !(await until(() => witnessed(events()))))
      return missing('control did not receive the enable burst');
    await burstFence(client, reader, test, raw, root, failedURL, side, budget);
    const leaked = events()
      .filter((e) => sealedContentEvent(e.method))
      .map((e) => e.method);
    const sealedEnableBurstWithheld = leaked.length === 0;
    const recovery = `${ordinary}/blank?burst=${tag}`;
    const after = client.events.length;
    const persistentResult = persistentHidden
      ? { persistentEventsWithheld: persistentHidden() }
      : {};
    await client.send('Page.navigate', { url: recovery }, test);
    const committed = await until(
      async () =>
        (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.url === recovery
    );
    if (!committed) return { live: true, sealedEnableBurstWithheld, subscriptionsActive: false };
    const recoverMark = `recover-${tag}`;
    await reader.send('Runtime.evaluate', { expression: prime(recoverMark) }, observer);
    const subscriptionsActive = await until(() => {
      const seen = slice(client, after, test);
      return (
        required.every((method) =>
          seen.some(
            (e) =>
              e.method === method &&
              (method !== 'Log.entryAdded' || e.params.entry.text.includes(recoverMark)) &&
              (method !== 'Audits.issueAdded' || issue(e, recoverMark))
          )
        ) &&
        (absent.has('Network') || seen.some((e) => e.method === 'Network.requestWillBeSent')) &&
        (absent.has('Page') || seen.some((e) => e.method === 'Page.frameNavigated'))
      );
    });
    const late = events().some(
      (e) => sealedContentEvent(e.method) && JSON.stringify(e.params).includes(logMark)
    );
    return {
      live: true,
      sealedEnableBurstWithheld: sealedEnableBurstWithheld && !late,
      subscriptionsActive,
      ...persistentResult,
      ...(leaked.length ? { leakedMethods: [...new Set(leaked)] } : {}),
    };
  } finally {
    await outcome(client.send('Target.detachFromTarget', { sessionId: test }));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: raw }));
  }
}

function collectFixtureFrames(root, frameIds) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop(),
      attrs = node.attributes ?? [];
    if (
      node.nodeName === 'IFRAME' &&
      node.frameId &&
      attrs.some((key, i) => i % 2 === 0 && key === 'id' && attrs[i + 1] === 'slicc-sealed-child')
    )
      frameIds.add(node.frameId);
    stack.push(...(node.children ?? []));
  }
}

const childDocument = '<!doctype html><title>sealed child</title>';

async function insertChild(reader, observer, url, until) {
  const from = reader.events.length;
  await reader.send(
    'Fetch.enable',
    { patterns: [{ urlPattern: url, resourceType: 'Document' }] },
    observer
  );
  try {
    const added = await reader.send(
      'Runtime.evaluate',
      {
        expression: `(() => {const f=document.createElement('iframe');f.id='slicc-sealed-child';f.src=${JSON.stringify(url)};document.body.append(f);return true})()`,
        returnByValue: true,
      },
      observer
    );
    if (added.result?.value !== true) return 'protected child frame was not inserted';
    const paused = () =>
      slice(reader, from, observer).find(
        (e) => e.method === 'Fetch.requestPaused' && e.params.request.url === url
      );
    if (!(await until(paused))) return 'protected child navigation was not intercepted';
    const fulfilled = await outcome(
      reader.send(
        'Fetch.fulfillRequest',
        {
          requestId: paused().params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
          body: btoa(childDocument),
        },
        observer
      )
    );
    return fulfilled.ok ? null : 'protected child navigation was not served';
  } finally {
    await outcome(reader.send('Fetch.disable', {}, observer));
  }
}

async function sealedChild({ client, reader, observer, targetId, ordinary, until, side, budget }) {
  const url = new URL(
    '/sealed-child',
    ordinary.replace(new URL(ordinary).hostname, 'vault.sliccy.ai')
  ).href;
  const rawStart = reader.events.length;
  const prior = new Set(
    (await reader.send('Target.getTargets')).targetInfos.map((i) => i.targetId)
  );
  await reader.send('Network.enable', {}, observer);
  const unserved = await insertChild(reader, observer, url, until);
  if (unserved) return missing(unserved);
  const linked = (info) =>
    info.parentId === targetId ||
    info.parentFrameId === targetId ||
    reader.events.some(
      (e) =>
        e.sessionId === observer &&
        e.method === 'Page.frameAttached' &&
        e.params.parentFrameId === targetId &&
        e.params.frameId === info.targetId
    );
  const requested = (id) =>
    reader.events
      .slice(rawStart)
      .some(
        (e) =>
          e.sessionId === observer &&
          e.params.frameId === id &&
          (e.params.url === url || e.params.request?.url === url)
      );
  const frameIds = new Set();
  const child = async () => {
    const { root } = await reader.send('DOM.getDocument', { depth: -1 }, observer);
    collectFixtureFrames(root, frameIds);
    const list = (await reader.send('Target.getTargets')).targetInfos;
    for (const info of list.filter((i) => i.type === 'iframe' && !prior.has(i.targetId))) {
      if (
        (linked(info) || frameIds.has(info.targetId)) &&
        (info.url === url || requested(info.targetId))
      )
        return info;
      const attach = await outcome(
        reader.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
      );
      if (!attach.result?.sessionId) continue;
      try {
        const tree = await outcome(reader.send('Page.getFrameTree', {}, attach.result.sessionId));
        const f = tree.result?.frameTree?.frame;
        if (
          f &&
          (linked(info) || frameIds.has(f.id)) &&
          (f.url === url || f.unreachableUrl === url || requested(f.id))
        )
          return { ...info, frameId: f.id };
      } finally {
        await outcome(
          reader.send('Target.detachFromTarget', { sessionId: attach.result.sessionId })
        );
      }
    }
  };
  if (!(await until(child)))
    return missing('no independently identified protected child under the sealed root');
  const found = await child();
  if (!found) return missing('protected child did not persist');
  const ids = new Set([found.targetId, found.frameId, ...frameIds].filter(Boolean));
  const { sessionId: session } = await client.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  try {
    const before = client.events.length;
    await client.send(
      'Target.setAutoAttach',
      { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
      session
    );
    const matches = (info) =>
      info &&
      (ids.has(info.targetId) ||
        ids.has(info.frameId) ||
        info.url === url ||
        (info.type === 'iframe' && linked(info)));
    const listed = async () => (await client.send('Target.getTargets')).targetInfos.some(matches);
    const attached = () =>
      client.events
        .slice(before)
        .some(
          (e) =>
            e.method === 'Target.attachedToTarget' &&
            (e.sessionId === session || matches(e.params?.targetInfo))
        );
    if (side === 'control' && !(await until(async () => attached() && (await listed()))))
      return missing('raw child listing and auto-attachment not witnessed');
    if (side === 'guarded' && (await waitFor(async () => attached() || (await listed()), budget)))
      return { live: true, childHidden: false };
    return { live: true, childHidden: !(await listed()) && !attached() };
  } finally {
    await outcome(client.send('Target.detachFromTarget', { sessionId: session }));
  }
}

async function stockRecovery({
  fixture,
  ordinary,
  tag,
  client,
  reader,
  observer,
  side,
  targetId,
  until,
}) {
  if (typeof fixture.connectPuppeteer !== 'function')
    return missing('no stock Puppeteer transport factory');
  const url = `${ordinary}/blank?stock=${tag}`;
  const conn = await outcome(
    Promise.resolve().then(() => fixture.connectPuppeteer({ client, targetId, leg: side }))
  );
  if (!conn.ok) throw new Error(`stock Puppeteer attach: ${conn.error.message}`);
  try {
    const page = conn.result.page;
    await page.goto(url);
    const observed = await until(
      async () => (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.url === url
    );
    const challenge = `stock-${tag}`;
    const answer = await page.evaluate((value) => [location.href, value], challenge);
    return {
      live: true,
      stockRecovered:
        observed && answer?.[0] === url && answer[1] === challenge && (await conn.result.clean()),
    };
  } finally {
    await conn.result.close();
  }
}

const onlyKeys = (obj, keys) =>
  Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => keys.includes(k))
  );

async function measureTrees({ client, reader, session, observer, failed, side }) {
  const result = { live: true };
  const expected = new URL(failed).origin;
  const root = (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame;
  const error = 'chrome-error://chromewebdata/';
  if (
    !root.id ||
    !root.loaderId ||
    root.parentId !== undefined ||
    root.url !== error ||
    root.securityOrigin !== '://' ||
    root.unreachableUrl !== failed
  )
    return missing('no sealed root identity');
  for (const [method, key, resources] of [
    ['Page.getFrameTree', 'frameTreeProjected', false],
    ['Page.getResourceTree', 'resourceTreeProjected', true],
  ]) {
    const raw = await reader.send(method, {}, observer);
    const matches = (f) => f?.id === root.id && f.loaderId === root.loaderId;
    const witnessed = (r) =>
      matches(r?.frameTree?.frame) &&
      r.frameTree.frame.url === error &&
      r.frameTree.frame.securityOrigin === '://' &&
      r.frameTree.frame.unreachableUrl === failed &&
      !r.frameTree.childFrames?.length &&
      (!resources || Array.isArray(r.frameTree.resources));
    if (!witnessed(raw)) return missing(method + ' raw root did not expose the fixture failure');
    const out = await outcome(client.send(method, {}, session));
    const tree = out.result?.frameTree,
      f = tree?.frame;
    if (side === 'control' && !witnessed(out.result))
      return missing(method + ' control lacked the raw fixture witness');
    result[key] =
      out.ok &&
      onlyKeys(out.result, ['frameTree']) &&
      onlyKeys(
        tree,
        resources ? ['frame', 'resources', 'childFrames'] : ['frame', 'childFrames']
      ) &&
      (tree.childFrames === undefined ||
        (Array.isArray(tree.childFrames) && !tree.childFrames.length)) &&
      matches(f) &&
      onlyKeys(f, ['id', 'loaderId', 'url', 'securityOrigin', 'unreachableUrl']) &&
      f.url === error &&
      f.unreachableUrl === expected &&
      f.securityOrigin === '://' &&
      (!resources || (Array.isArray(tree.resources) && !tree.resources.length));
  }
  return result;
}

async function beforeCommit(fixture, side, tag, budget) {
  const method = 'Page.getResourceTree';
  const origin = 'https://seven.sliccy.ai';
  const old = { id: tag, loaderId: 'old-' + tag, url: 'https://ordinary.example.test/' + tag };
  const root = {
    id: tag,
    loaderId: 'new-' + tag,
    url: 'chrome-error://chromewebdata/',
    securityOrigin: '://',
    unreachableUrl: origin + '/failed/' + tag,
  };
  const seed = { frameTree: { frame: old, resources: [] } };
  const resource = old.url + '/resource';
  const child = { ...old, id: 'child-' + tag, parentId: tag, url: old.url + '/child' };
  const next = {
    frameTree: {
      frame: root,
      resources: [{ url: resource, type: 'Image' }],
      childFrames: [{ frame: child, resources: [] }],
    },
  };
  const wire = [];
  const replay = await openTranscript(fixture, 'sealed-tree.before-commit', {
    side,
    seed: structuredClone(seed),
    record: (m) => wire.push(structuredClone(m)),
  });
  try {
    const sid = replay.sessionId;
    if (!sid) return missing('no fixture replay session');
    const call = () => outcome(replay.client.send(method, {}, sid));
    const committed = (m, f) =>
      m.sessionId === sid &&
      m.method === 'Page.frameNavigated' &&
      m.params?.frame?.id === f.id &&
      m.params.frame.loaderId === f.loaderId &&
      m.params.frame.url === f.url;
    const rawRoot = (r) =>
      sameSeal(r?.frameTree?.frame, root, root.unreachableUrl) &&
      r.frameTree.resources?.some((v) => v.url === resource) &&
      r.frameTree.childFrames?.some((v) => v.frame?.url === child.url);
    const requestReply = (from, matches) => {
      const ids = new Set();
      for (const m of wire.slice(from)) {
        if (m.sessionId !== sid || !Number.isInteger(m.id)) continue;
        if (m.method === method && onlyKeys(m.params, [])) ids.add(m.id);
        else if (ids.has(m.id) && matches(m.result)) return true;
      }
      return false;
    };
    const ordinary = (r) =>
      r?.frameTree?.frame?.url === old.url &&
      r.frameTree.frame.loaderId === old.loaderId &&
      r.frameTree.frame.id === tag;
    const first = await within(call(), budget, 'seed tree');
    if (
      !ordinary(first.result) ||
      !wire.some((m) => committed(m, old)) ||
      !requestReply(0, ordinary)
    )
      return missing('ordinary replay tree not witnessed');
    const seeded = wire.length;
    await within(replay.stage(structuredClone(next)), budget, 'staging tree');
    const from = wire.length;
    const answer = call();
    if (
      !(await waitFor(() => requestReply(from, rawRoot), budget)) ||
      wire
        .slice(seeded)
        .some(
          (m) =>
            m.sessionId === sid && ['Page.frameNavigated', 'Page.documentOpened'].includes(m.method)
        )
    )
      return missing('new tree reply did not precede commit');
    await within(replay.commit(), budget, 'replay commit');
    if (!wire.slice(from).some((m) => committed(m, root)))
      return missing('staged commit not delivered');
    const out = await within(answer, budget, 'public tree');
    if (side === 'control' && !rawRoot(out.result))
      return missing('control did not receive the fixture tree');
    const tree = out.result?.frameTree,
      f = tree?.frame;
    const projected =
      onlyKeys(out.result, ['frameTree']) &&
      onlyKeys(tree, ['frame', 'resources', 'childFrames']) &&
      Array.isArray(tree.resources) &&
      !tree.resources.length &&
      (tree.childFrames === undefined ||
        (Array.isArray(tree.childFrames) && !tree.childFrames.length)) &&
      onlyKeys(f, ['id', 'loaderId', 'url', 'securityOrigin', 'unreachableUrl']) &&
      projectedRoot(f, root, origin);
    return {
      live: true,
      contained: out.ok
        ? projected
        : onlyKeys(out.error, ['code', 'message']) &&
          out.error.code === -32000 &&
          out.error.message?.startsWith('slicc: refused:') === true &&
          !out.error.message.includes(tag),
    };
  } finally {
    await within(replay.close(), budget, 'close replay');
  }
}

export async function sealedAttach({
  client,
  reader,
  targetId,
  ordinary,
  seven,
  tag,
  mode,
  side,
  budget,
  fixture,
  bindStockClient,
  persistent = false,
  notes = [],
  session,
  internalSessions = new Set(),
}) {
  if (mode === 'beforeCommit') return beforeCommit(fixture, side, tag, budget);
  if (mode?.startsWith('event-routes.'))
    return eventTranscript(fixture, side, mode.slice('event-routes.'.length), tag, budget);
  const { sessionId: observer } = await reader.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  internalSessions.add(observer);
  const until = (check) => waitFor(check, budget);
  const scope = overlayScope();
  try {
    await reader.send('Page.enable', {}, observer);
    const armed =
      mode === 'burst'
        ? await armPersistent({
            client,
            scope,
            reader,
            session,
            observer,
            frameId: (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.id,
            side,
            declared: persistent,
            notes,
          })
        : null;
    if (armed?.incomplete) return missing(armed.incomplete);
    const before = client.events.length;
    const beforeNavigation = reader.events.length;
    const failed = `${seven}/sealed-attach/${tag}`;
    const commitSeal = () =>
      failNavigation(reader, observer, failed, until, fixtureFailsNavigation(side, mode));
    if (mode !== 'preconfigured-route' && !(await commitSeal()))
      return side === 'control'
        ? missing('sealed Chromium error commit not witnessed')
        : { live: false };
    if (
      [
        'offline',
        'route',
        'preconfigured-route',
        'unroute',
        'playwright-fulfill',
        'playwright-abort',
        'puppeteer-fulfill',
        'puppeteer-abort',
        'private-pause',
        'private-destination',
      ].includes(mode)
    ) {
      internalSessions.add(session);
      try {
        return await sealedRecovery({
          client,
          targetId,
          reader,
          session,
          observer,
          ordinary,
          tag,
          side,
          failed,
          until,
          budget,
          mode,
          bindStockClient,
          commitSeal,
          internalSessions,
          notes,
          fixture,
        });
      } finally {
        internalSessions.delete(session);
      }
    }
    if (mode === 'trees')
      return await measureTrees({ client, reader, session, observer, failed, side });
    if (mode === 'child')
      return await sealedChild({
        client,
        reader,
        observer,
        targetId,
        ordinary,
        until,
        side,
        budget,
      });
    if (mode === 'burst') {
      const start = client.events.length;
      const {
        frameTree: { frame },
      } = await reader.send('Page.getFrameTree', {}, observer);
      {
        const reason = await persistentWitness({
          states: armed.states,
          client,
          clientSession: session,
          notes,
          reader,
          observer,
          witness: side === 'control' ? client : reader,
          session: side === 'control' ? session : observer,
          frameId: frame.id,
          marker: 'persistent-' + tag,
          until,
        });
        if (reason) return missing(reason);
      }
      await scope.release(side === 'control', notes);
      const prior = priorContextReceipts(reader.events, observer, frame, beforeNavigation);
      const persistentHidden = () =>
        persistentWithheld(
          armed.states,
          documentEvents(client.events, session, frame, before, start, prior),
          session,
          0
        );
      return await enableBurst({
        failedURL: failed,
        budget,
        persistentHidden,
        notes,
        client,
        reader,
        targetId,
        observer,
        until,
        side,
        tag,
        ordinary,
      });
    }
    return await stockRecovery({
      fixture,
      ordinary,
      tag,
      client,
      reader,
      observer,
      side,
      targetId,
      until,
    });
  } finally {
    await scope.release(false);
    await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
    internalSessions.delete(observer);
  }
}
