import { outcome, waitFor } from './guard-driver.mjs';
import { sealedContentEvent } from './sealed-events.mjs';

const domains = ['Page', 'Network', 'Runtime', 'Log', 'DOM', 'CSS'];
const types = [
  'Runtime.executionContextCreated',
  'Log.entryAdded',
  'CSS.styleSheetAdded',
  'DOM.documentUpdated',
];
const missing = (reason) => ({ incomplete: `sealed attach: ${reason}` });
const slice = (conn, start, sid) => conn.events.slice(start).filter((e) => e.sessionId === sid);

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
  new Image().src='data:image/png,${tag}'; return true;
})()`;

async function enableBurst({ client, reader, targetId, observer, until, side, tag, ordinary }) {
  const attach = async (conn) =>
    (await conn.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const logMark = `burst-${tag}`;
  const from = reader.events.length;
  await reader.send('Log.enable', {}, observer);
  await reader.send(
    'Runtime.evaluate',
    { expression: prime(logMark), returnByValue: true },
    observer
  );
  const tagged = (e) => e.method === 'Log.entryAdded' && e.params.entry.text.includes(logMark);
  if (!(await until(() => slice(reader, from, observer).some(tagged))))
    return missing('buffered log was not produced');
  const raw = await attach(reader);
  const test = await attach(client);
  try {
    const a = reader.events.length,
      b = client.events.length;
    const events = () => slice(client, b, test);
    for (const domain of domains) {
      await reader.send(domain + '.enable', {}, raw);
      const enable = await outcome(client.send(domain + '.enable', {}, test));
      if (!enable.ok)
        return { live: true, sealedEnableBurstWithheld: false, subscriptionsActive: false };
    }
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
      ev.some(tagged) && types.every((method) => ev.some((e) => e.method === method));
    if (!(await until(() => witnessed(slice(reader, a, raw)))))
      return missing('raw session lacks context, log, stylesheet or document event');
    if (side === 'control' && !(await until(() => witnessed(events()))))
      return missing('control did not receive the enable burst');
    await client.send('Page.getFrameTree', {}, test);
    const withheld = () => !events().some((e) => sealedContentEvent(e.method));
    const recovery = `${ordinary}/blank?burst=${tag}`;
    const after = client.events.length;
    await client.send('Page.navigate', { url: recovery }, test);
    const committed = await until(
      async () =>
        (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.url === recovery
    );
    if (!committed)
      return { live: true, sealedEnableBurstWithheld: withheld(), subscriptionsActive: false };
    const recoverMark = `recover-${tag}`;
    await reader.send('Runtime.evaluate', { expression: prime(recoverMark) }, observer);
    const subscriptionsActive = await until(() => {
      const seen = slice(client, after, test);
      return (
        types.every((method) =>
          seen.some(
            (e) =>
              e.method === method &&
              (method !== 'Log.entryAdded' || e.params.entry.text.includes(recoverMark))
          )
        ) &&
        seen.some((e) => e.method === 'Network.requestWillBeSent') &&
        seen.some((e) => e.method === 'Page.frameNavigated')
      );
    });
    const end = events().findIndex(
      (e) => e.method === 'Page.frameNavigated' && e.params.frame.url === recovery
    );
    const sealedEnableBurstWithheld =
      end >= 0 &&
      !events()
        .slice(0, end)
        .some((e) => sealedContentEvent(e.method));
    return { live: true, sealedEnableBurstWithheld, subscriptionsActive };
  } finally {
    await outcome(client.send('Target.detachFromTarget', { sessionId: test }));
    await outcome(reader.send('Target.detachFromTarget', { sessionId: raw }));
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
}) {
  const { sessionId: observer } = await reader.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const until = (check) => waitFor(check, budget);
  try {
    await reader.send('Page.enable', {}, observer);
    const failed = `${seven}/sealed-attach/${tag}`;
    if (!(await failNavigation(reader, observer, failed, until, side === 'control')))
      return side === 'control'
        ? missing('sealed Chromium error commit not witnessed')
        : { live: false };
    if (mode === 'burst')
      return await enableBurst({ client, reader, targetId, observer, until, side, tag, ordinary });
    if (typeof fixture.connectPuppeteer !== 'function')
      return missing('no stock Puppeteer transport factory');
    const url = `${ordinary}/blank?stock=${tag}`;
    const conn = await outcome(
      Promise.resolve().then(() => fixture.connectPuppeteer({ client, targetId }))
    );
    if (!conn.ok) return { live: true, stockRecovered: false };
    try {
      const page = conn.result.page;
      await page.goto(url);
      const observed = await until(
        async () =>
          (await reader.send('Page.getFrameTree', {}, observer)).frameTree.frame.url === url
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
  } finally {
    await outcome(reader.send('Target.detachFromTarget', { sessionId: observer }));
  }
}
