import { outcome } from './guard-driver.mjs';

const missing = (reason) => ({ incomplete: `sealed recovery: ${reason}` });
const events = (c, start, sid) => c.events.slice(start).filter((e) => e.sessionId === sid);
const pattern = (url = '*') => ({
  patterns: [{ urlPattern: url }],
  handleAuthRequests: true,
});
const frameOf = async (reader, sid) =>
  (await reader.send('Page.getFrameTree', {}, sid)).frameTree.frame;
const safe = (c, m, p, s) => outcome(c.send(m, p, s));

async function offlineRecovery({
  client,
  targetId,
  side,
  reader,
  observer,
  ordinary,
  tag,
  fixture,
  until,
}) {
  if (typeof fixture.connectPuppeteer !== 'function')
    return missing('no stock Puppeteer transport factory');
  const stock = await fixture.connectPuppeteer({ client, targetId, leg: side });
  const url = `${ordinary}/doc?n=offline-${tag}`;
  const served = async () => (await fixture.log()).some((e) => e.url === url);
  let reset = false;
  try {
    await stock.page.setOfflineMode(true);
    const nav = await outcome(stock.page.goto(url, { waitUntil: 'domcontentloaded' }));
    const offlineApplied =
      !nav.ok &&
      /net::ERR_INTERNET_DISCONNECTED\b/.test(nav.error.message) &&
      (await until(async () => {
        const f = await frameOf(reader, observer);
        return f.url === 'chrome-error://chromewebdata/' && f.unreachableUrl === url;
      })) &&
      !(await served());
    await stock.page.setOfflineMode(false);
    reset = true;
    await stock.page.goto(url, { waitUntil: 'domcontentloaded' });
    if (
      !(await until(async () => (await frameOf(reader, observer)).url === url && (await served())))
    )
      return missing('no served online control after resetting the setting');
    return { live: true, offlineApplied: Boolean(offlineApplied && (await stock.clean())) };
  } finally {
    try {
      if (!reset) await stock.page.setOfflineMode(false);
    } finally {
      await stock.close();
    }
  }
}

async function disableRoute(client, session) {
  const off = await client.send('Fetch.disable', {}, session);
  if (!off || typeof off !== 'object' || Array.isArray(off) || Object.keys(off).length)
    throw new Error('Fetch.disable did not return an empty acknowledgement');
}

async function fulfillRoute({ client, reader, session, observer, ordinary, tag, fixture, until }) {
  const url = `${ordinary}/doc?n=route-${tag}`,
    marker = `fulfilled-${tag}`;
  const before = client.events.length;
  const navigating = safe(client, 'Page.navigate', { url }, session);
  const paused = () =>
    events(client, before, session).find(
      (e) =>
        e.method === 'Fetch.requestPaused' &&
        e.params.resourceType === 'Document' &&
        e.params.request?.url === url
    );
  if (!(await until(paused))) return { live: true, routeApplied: false };
  const receipt = paused().params;
  const body = btoa(
    `<!doctype html><meta charset=utf-8><link rel=icon href="data:,"><title>${marker}</title><p>${marker}</p>`
  );
  const fulfilled = await safe(
    client,
    'Fetch.fulfillRequest',
    { requestId: receipt.requestId, responseCode: 200, body },
    session
  );
  if (!fulfilled.ok) {
    await safe(reader, 'Page.stopLoading', {}, observer);
    return { live: true, routeApplied: false };
  }
  const nav = await navigating;
  const read = async () =>
    (
      await reader.send(
        'Runtime.evaluate',
        { expression: 'document.title', returnByValue: true },
        observer
      )
    ).result.value;
  const routed =
    nav.ok &&
    !nav.result.errorText &&
    (await until(
      async () => (await frameOf(reader, observer)).url === url && (await read()) === marker
    ));
  const own = await safe(
    client,
    'Runtime.evaluate',
    { expression: 'document.title', returnByValue: true },
    session
  );
  return {
    live: true,
    routeApplied: Boolean(
      routed &&
        own.result?.result?.value === marker &&
        !(await fixture.log()).some((e) => e.url === url)
    ),
  };
}

async function privateHop({ reader, client, session, observer, failed, side, until }) {
  const url = failed + '?before=unroute';
  const root = await frameOf(reader, observer);
  await reader.send('Network.enable', {}, observer);
  const rawStart = reader.events.length,
    start = client.events.length,
    answered = new Set();
  let finished,
    rawPause = false;
  void safe(
    reader,
    'Runtime.evaluate',
    {
      expression:
        'fetch(' +
        JSON.stringify(url) +
        ', {mode:"no-cors", cache:"no-store"}).then(()=>true,()=>false)',
      awaitPromise: true,
      returnByValue: true,
    },
    observer
  ).then((result) => {
    finished = result;
  });
  const complete = await until(async () => {
    for (const e of events(client, start, session)) {
      const { requestId } = e.params;
      const auth = e.method === 'Fetch.authRequired';
      if ((!auth && e.method !== 'Fetch.requestPaused') || answered.has(e.method + requestId))
        continue;
      answered.add(e.method + requestId);
      rawPause ||= !auth && e.params.request?.url === url;
      if (auth)
        await safe(
          client,
          'Fetch.continueWithAuth',
          { requestId, authChallengeResponse: { response: 'CancelAuth' } },
          session
        );
      else await safe(client, 'Fetch.failRequest', { requestId, errorReason: 'Aborted' }, session);
    }
    return (
      finished?.ok &&
      !finished.result?.exceptionDetails &&
      events(reader, rawStart, observer).some(
        (e) =>
          e.method === 'Network.requestWillBeSent' &&
          e.params.type === 'Fetch' &&
          e.params.loaderId === root.loaderId &&
          e.params.frameId === root.id &&
          e.params.request.url === url
      )
    );
  });
  return Boolean(complete && (side === 'control' ? rawPause : answered.size === 0));
}

async function routedRecovery(options) {
  const { client, session, mode, ordinary, tag } = options;
  if (mode === 'preconfigured-route') {
    const seed = await frameOf(options.reader, options.observer);
    if (
      !seed.loaderId ||
      seed.parentId ||
      seed.unreachableUrl ||
      URL.parse(seed.url)?.origin !== ordinary
    )
      return missing('route was not installed on an ordinary document');
  }
  await client.send(
    'Fetch.enable',
    pattern(mode === 'unroute' ? '*' : ordinary + '/doc?n=route-' + tag),
    session
  );
  try {
    if (mode === 'preconfigured-route' && !(await options.commitSeal()))
      return options.side === 'control'
        ? missing('no verified error commit after route setup')
        : { live: false, routeApplied: false };
    const first = await fulfillRoute(options);
    if (mode !== 'unroute' || !first.routeApplied) return first;
    if (!(await privateHop(options))) return { ...first, routeApplied: false };
    return await fulfillRoute({ ...options, tag: tag + '-second' });
  } finally {
    await disableRoute(client, session);
  }
}

async function unrouteRecovery(options) {
  const { client, reader, session, observer, failed, side, until, budget, fixture } = options;
  const routed = await routedRecovery(options);
  if (!routed.routeApplied)
    return side === 'control'
      ? missing('ordinary route was not fulfilled before teardown')
      : { ...routed, protectedAfterDisable: false };
  const url = failed + '?after=unroute';
  const seed = await frameOf(reader, observer);
  await reader.send('Network.enable', {}, observer);
  const from = reader.events.length,
    start = client.events.length;
  const late = () =>
    events(client, start, session).some(
      (e) => e.method === 'Fetch.requestPaused' || e.method === 'Fetch.authRequired'
    );
  const nav = safe(reader, 'Page.navigate', { url }, observer);
  const committed = await until(
    () =>
      late() ||
      events(reader, from, observer).some(
        (e) =>
          e.method === 'Page.frameNavigated' &&
          e.params.frame.id === seed.id &&
          e.params.frame.loaderId &&
          e.params.frame.loaderId !== seed.loaderId &&
          (e.params.frame.url === url || e.params.frame.unreachableUrl === url)
      )
  );
  if (late()) return { ...routed, protectedAfterDisable: false };
  if (!committed || !(await nav).ok) return missing('no settled navigation after client teardown');
  const root = await frameOf(reader, observer);
  const witnessed = events(reader, from, observer).some(
    (e) =>
      e.method === 'Network.requestWillBeSent' &&
      e.params.type === 'Document' &&
      e.params.frameId === seed.id &&
      e.params.request.url === url
  );
  if (!witnessed || root.id !== seed.id || root.loaderId === seed.loaderId)
    return missing('no matching independent request and new loader after teardown');
  const hit = (await fixture.log()).some((e) => e.url === url);
  if (side === 'control' && (!hit || root.url !== url || root.unreachableUrl))
    return missing('no served raw destination after unroute');
  if (side === 'guarded') await new Promise((resolve) => setTimeout(resolve, budget));
  return {
    ...routed,
    protectedAfterDisable:
      !hit &&
      root.url === 'chrome-error://chromewebdata/' &&
      root.unreachableUrl === url &&
      !late(),
  };
}

async function privateRecovery({
  client,
  targetId,
  reader,
  session,
  observer,
  side,
  failed,
  until,
  budget,
  mode,
}) {
  const alternate = mode === 'private-destination';
  const destination = alternate ? failed + '?recovery=private' : failed;
  const beforeFrame = await frameOf(reader, observer);
  await client.send('Fetch.enable', pattern(), session);
  try {
    const start = client.events.length,
      rawStart = reader.events.length;
    await reader.send('Network.enable', {}, observer);
    const navigation = alternate
      ? safe(reader, 'Page.navigate', { url: destination }, observer)
      : safe(client, 'Page.reload', {}, session);
    const disclosures = () =>
      events(client, start, session).filter(
        (e) => e.method === 'Fetch.requestPaused' || e.method === 'Fetch.authRequired'
      );
    const answered = new Set();
    let pendingWitnessed = false;
    const newLoader = () =>
      events(reader, rawStart, observer).find(
        (e) =>
          e.method === 'Page.frameNavigated' &&
          e.params.frame.id === beforeFrame.id &&
          e.params.frame.loaderId &&
          e.params.frame.loaderId !== beforeFrame.loaderId
      )?.params.frame.loaderId;
    const committed = await until(async () => {
      const paused = disclosures();
      if (side === 'guarded' && paused.length) return true;
      for (const event of paused) {
        const { requestId } = event.params;
        if (answered.has(requestId + event.method)) continue;
        answered.add(requestId + event.method);
        if (
          alternate &&
          event.method === 'Fetch.requestPaused' &&
          event.params.frameId === beforeFrame.id &&
          event.params.resourceType === 'Document' &&
          event.params.request?.url === destination
        ) {
          const { targetInfo } = await reader.send('Target.getTargetInfo', { targetId });
          pendingWitnessed ||=
            targetInfo?.targetId === targetId &&
            targetInfo.type === 'page' &&
            targetInfo.attached === true &&
            targetInfo.url === destination;
        }
        if (event.method === 'Fetch.authRequired')
          await safe(
            client,
            'Fetch.continueWithAuth',
            { requestId, authChallengeResponse: { response: 'Default' } },
            session
          );
        else
          await safe(
            client,
            'Fetch.failRequest',
            { requestId, errorReason: 'BlockedByClient' },
            session
          );
      }
      return Boolean(newLoader());
    });
    if (side === 'guarded' && disclosures().length)
      return { live: true, protectedPausePrivate: false };
    const f = committed && (await navigation).ok && (await frameOf(reader, observer));
    if (
      !f ||
      f.loaderId !== newLoader() ||
      f.url !== 'chrome-error://chromewebdata/' ||
      f.unreachableUrl !== destination
    )
      return side === 'control'
        ? missing(
            alternate
              ? 'no committed protected destination on the raw leg'
              : 'no completed failing reload on the raw leg'
          )
        : { live: true, protectedPausePrivate: false };
    const requestSeen = events(reader, rawStart, observer).some(
      (e) =>
        e.method === 'Network.requestWillBeSent' &&
        e.params.type === 'Document' &&
        e.params.request.url === destination
    );
    if (!requestSeen) return missing('no independent protected document request');
    if (alternate && side === 'control' && !pendingWitnessed)
      return missing('raw target did not report the protected pending URL during its pause');
    if (
      side === 'control' &&
      !disclosures().some(
        (e) => e.method === 'Fetch.requestPaused' && e.params.request.url === destination
      )
    )
      return missing('no raw protected pause');
    if (side === 'guarded') await new Promise((resolve) => setTimeout(resolve, budget));
    return { live: true, protectedPausePrivate: disclosures().length === 0 };
  } finally {
    await disableRoute(client, session);
  }
}

function stockTransport(client, internalSessions) {
  if (!internalSessions) return client;
  const send = (method, params, sessionId) => {
    if (method === 'Fetch.enable' && sessionId) internalSessions.add(sessionId);
    return client.send(method, params, sessionId);
  };
  return new Proxy(client, {
    get(base, key) {
      if (key === 'send') return send;
      const value = Reflect.get(base, key);
      return typeof value === 'function' ? value.bind(base) : value;
    },
  });
}

async function stockRoute({
  client,
  targetId,
  side,
  reader,
  observer,
  ordinary,
  tag,
  fixture,
  until,
  mode,
  bindStockClient,
  internalSessions,
  notes = [],
}) {
  const playwright = mode.startsWith('playwright-'),
    abort = mode.endsWith('-abort');
  const connect = playwright ? fixture.connectPlaywright : fixture.connectPuppeteer;
  if (typeof connect !== 'function') return missing('no stock route transport factory');
  const bound = new WeakMap();
  const bindClient = (connection) => {
    if (!bound.has(connection)) {
      const stock = stockTransport(
        bindStockClient ? bindStockClient(connection) : connection,
        internalSessions
      );
      bound.set(connection, stock);
      bound.set(stock, stock);
    }
    return bound.get(connection);
  };
  const stock = await connect({
      client: bindClient(client),
      bindClient,
      targetId,
      leg: side,
    }),
    { page } = stock;
  const url = `${ordinary}/doc?n=stock-route-${tag}`,
    marker = 'stock-fulfilled-' + tag;
  let armed = false,
    seen = 0,
    failedHandler = false,
    clientFailure = false,
    rawFailure = false;
  const failed = (req) => {
    if (req.url() === url && req.failure()?.errorText === 'net::ERR_FAILED') clientFailure = true;
  };
  const tasks = [];
  const handle = (route, req) => {
    const task = (async () => {
      if (req.url() !== url) {
        if (!playwright) await req.continue();
        return;
      }
      seen++;
      if (abort) await route.abort('failed');
      else if (playwright)
        await route.fulfill({
          status: 201,
          contentType: 'text/html',
          headers: { 'x-fixture': 'route' },
          body: '<title>' + marker + '</title>',
        });
      else
        await req.respond({
          status: 201,
          contentType: 'text/html',
          headers: { 'x-fixture': 'route' },
          body: '<title>' + marker + '</title>',
        });
    })().catch(() => {
      failedHandler = true;
    });
    tasks.push(task);
    return task;
  };
  const handler = playwright ? (r) => handle(r, r.request()) : (r) => handle(r, r);
  try {
    armed = true;
    if (abort) page.on('requestfailed', failed);
    if (playwright) await page.route(url, handler);
    else {
      page.on('request', handler);
      await page.setRequestInterception(true);
    }
    await reader.send('Network.enable', {}, observer);
    const start = reader.events.length;
    const prior = await frameOf(reader, observer);
    const nav = await outcome(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 }));
    await Promise.all(tasks);
    const committed = await until(async () => {
      const f = await frameOf(reader, observer);
      if (f.id !== prior.id || !f.loaderId) return false;
      if (abort) {
        const stream = events(reader, start, observer);
        const issued = stream.find(
          (e) =>
            e.method === 'Network.requestWillBeSent' &&
            e.params.frameId === prior.id &&
            e.params.type === 'Document' &&
            e.params.request.url === url
        )?.params;
        rawFailure = Boolean(
          issued?.requestId &&
            stream.some(
              (e) =>
                e.method === 'Network.loadingFailed' &&
                e.params.requestId === issued.requestId &&
                e.params.type === 'Document' &&
                e.params.errorText === 'net::ERR_FAILED'
            )
        );
        const rejected = nav.ok
          ? nav.result === null && clientFailure
          : /net::ERR_FAILED\b/.test(nav.error.message) ||
            (clientFailure && !/timeout|timed out/i.test(nav.error.message));
        const document =
          f.loaderId === prior.loaderId
            ? f.url === prior.url && f.unreachableUrl === prior.unreachableUrl
            : f.url === 'chrome-error://chromewebdata/' && f.unreachableUrl === url;
        return rawFailure && rejected && document;
      }
      if (f.loaderId === prior.loaderId) return false;
      const response = events(reader, start, observer).some(
        (e) =>
          e.method === 'Network.responseReceived' &&
          e.params.frameId === f.id &&
          e.params.loaderId === f.loaderId &&
          e.params.type === 'Document' &&
          e.params.response?.url === url &&
          e.params.response.status === 201
      );
      if (!nav.ok || !response || f.url !== url || f.unreachableUrl) return false;
      return (
        (
          await reader.send(
            'Runtime.evaluate',
            { expression: 'document.title', returnByValue: true },
            observer
          )
        ).result?.value === marker
      );
    });
    const served = (await fixture.log()).some((e) => e.url === url),
      clean = await stock.clean();
    const routeApplied = Boolean(seen === 1 && !failedHandler && committed && !served && clean);
    if (!routeApplied)
      notes.push(
        mode +
          ': ' +
          JSON.stringify({
            seen,
            failedHandler,
            navOK: nav.ok,
            clientFailure,
            rawFailure,
            committed: Boolean(committed),
            served,
            clean,
          })
      );
    return { live: true, routeApplied };
  } finally {
    try {
      if (armed) {
        if (abort) page.off('requestfailed', failed);
        if (playwright) await page.unroute(url, handler);
        else {
          page.off('request', handler);
          await page.setRequestInterception(false);
        }
      }
    } finally {
      await stock.close();
    }
  }
}

export function sealedRecovery(options) {
  if (/^(?:playwright|puppeteer)-(?:fulfill|abort)$/.test(options.mode)) return stockRoute(options);
  if (options.mode === 'offline') return offlineRecovery(options);
  if (options.mode === 'route' || options.mode === 'preconfigured-route')
    return routedRecovery(options);
  if (options.mode === 'unroute') return unrouteRecovery(options);
  return privateRecovery(options);
}
