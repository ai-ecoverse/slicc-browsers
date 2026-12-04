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
async function enableBurst({
  client,
  reader,
  targetId,
  observer,
  until,
  side,
  tag,
  ordinary,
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
  const raw = await attach(reader);
  const test = await attach(client);
  try {
    const a = reader.events.length,
      b = client.events.length;
    const events = () => slice(client, b, test);
    const { absent, failed } = await burstEnables({ reader, client, raw, test, notes });
    if (failed) return { live: true, sealedEnableBurstWithheld: false, subscriptionsActive: false };
    const required = types.filter((method) => !absent.has(method.split('.')[0]));
    if (!required.length) return missing('no supported enable burst');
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
    if (side === 'control' && !(await until(() => witnessed(events()))))
      return missing('control did not receive the enable burst');
    await client.send('Page.getFrameTree', {}, test);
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
  const added = await reader.send(
    'Runtime.evaluate',
    {
      expression: `(() => {const f=document.createElement('iframe');f.id='slicc-sealed-child';f.src=${JSON.stringify(url)};document.body.append(f);return true})()`,
      returnByValue: true,
    },
    observer
  );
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
  if (added.result?.value !== true || !(await until(child)))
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
  if (!root.id || !root.loaderId || root.unreachableUrl !== failed)
    return missing('no sealed root identity');
  for (const [method, key, resources] of [
    ['Page.getFrameTree', 'frameTreeProjected', false],
    ['Page.getResourceTree', 'resourceTreeProjected', true],
  ]) {
    const raw = await reader.send(method, {}, observer);
    const matches = (f) => f?.id === root.id && f.loaderId === root.loaderId;
    const witnessed = (r) =>
      matches(r?.frameTree?.frame) &&
      [r.frameTree.frame.url, r.frameTree.frame.unreachableUrl].includes(failed) &&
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
      f.url === expected &&
      f.unreachableUrl === expected &&
      f.securityOrigin === '' &&
      (!resources || (Array.isArray(tree.resources) && !tree.resources.length));
  }
  return result;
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
  persistent = false,
  notes = [],
  session,
  internalSessions = new Set(),
}) {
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
          frameId: (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.id,
          marker: 'persistent-' + tag,
          until,
        });
        if (reason) return missing(reason);
      }
      await scope.release(side === 'control', notes);
      const persistentHidden = () =>
        persistentWithheld(armed.states, client.events, session, start);
      return await enableBurst({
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
