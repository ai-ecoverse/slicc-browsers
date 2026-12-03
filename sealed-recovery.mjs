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

async function routedRecovery({
  client,
  reader,
  session,
  observer,
  ordinary,
  tag,
  fixture,
  until,
}) {
  const url = `${ordinary}/doc?n=route-${tag}`,
    marker = `fulfilled-${tag}`;
  await client.send('Fetch.enable', pattern(url), session);
  try {
    const before = client.events.length;
    const navigating = safe(client, 'Page.navigate', { url }, session);
    const paused = () =>
      events(client, before, session).find(
        (e) =>
          e.method === 'Fetch.requestPaused' &&
          e.params.resourceType === 'Document' &&
          [url, new URL(url).origin].includes(e.params.request?.url)
      );
    if (!(await until(paused))) return { live: true, routeApplied: false };
    const receipt = paused().params;
    const body = btoa(
      `<!doctype html><meta charset=utf-8><title>${marker}</title><p>${marker}</p>`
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
  } finally {
    await safe(client, 'Fetch.disable', {}, session);
  }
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
    await safe(client, 'Fetch.disable', {}, session);
  }
}

export function sealedRecovery(options) {
  if (options.mode === 'offline') return offlineRecovery(options);
  if (options.mode === 'route') return routedRecovery(options);
  return privateRecovery(options);
}
