import { waitFor } from './guard-driver.mjs';
import { containsSecret } from './redirect-secret.mjs';

export async function redirectedCoverage(options) {
  const { call, events, rawEvents, fixture, top, destination, tag } = options;
  if (options.mode !== 'css-redirect') {
    const final = `${destination}/script?n=final-${tag}`;
    return measured({
      ...options,
      final,
      initial: `${top}/hop?code=302&to=${encodeURIComponent(final)}`,
    });
  }
  const marker = `${tag}-sheet-marker`;
  const path = `/sheet-hop/${tag}`;
  const final = `${destination}/tool.css?n=final-${tag}&k=${marker}#k=${marker}`;
  const sheet = { final, initial: top + path, origin: new URL(final).origin };
  const replies = [];
  const tool = async (method, params) => {
    const reply = await call(method, params);
    replies.push(reply);
    return reply;
  };
  await fixture.redirectSecret({ path, to: sheet.final, code: 302, body: 'moved' });
  try {
    const result = await measured({ ...options, ...sheet, call: tool });
    const own = rawEvents()
      .filter((e) => e.method === 'CSS.styleSheetAdded')
      .filter((e) =>
        [final, final.split('#')[0], sheet.initial].includes(e.params.header.sourceURL)
      );
    if (!containsSecret(own, marker))
      throw Error('raw style sheet event lacks the redirect target');
    return { ...result, markerSeen: containsSecret([events(), replies], marker) };
  } finally {
    await fixture.redirectSecret({ path, remove: true });
  }
}

function sheetResult({ published, cut, unknown, ordinaryUsed, redirectedUsed }) {
  const seen = published.filter(cut);
  return {
    live: true,
    ordinaryUsed,
    seen: seen.length > 0 && seen.every((r) => !r.sourceMapURL),
    redirectedUsed,
    unannounced: unknown,
  };
}

async function measured({
  raw,
  call,
  events,
  rawEvents,
  top,
  tag,
  mode,
  budget,
  final,
  initial,
  origin,
}) {
  const css = mode === 'css-redirect';
  const parsed = css ? 'CSS.styleSheetAdded' : 'Debugger.scriptParsed';
  const kind = css ? 'Stylesheet' : 'Script';
  const file = css ? 'tool.css' : 'script';
  const safe = `${top}/${file}?n=safe-${tag}`;
  const requested = final.split('#')[0];
  await raw('Network.enable');
  for (const send of [raw, call]) {
    if (css) await send('DOM.enable');
    await send(css ? 'CSS.enable' : 'Debugger.enable');
  }
  if (!css) await call('Profiler.enable');
  await call(
    css ? 'CSS.startRuleUsageTracking' : 'Profiler.startPreciseCoverage',
    css ? {} : { detailed: true, callCount: true }
  );
  try {
    const {
      frameTree: { frame },
    } = await raw('Page.getFrameTree');
    const load = async (url) => {
      const expression = css
        ? `new Promise(resolve=>{const e=document.createElement('link');e.rel='stylesheet';e.href=${JSON.stringify(url)};e.onload=()=>{getComputedStyle(document.body).color;resolve(true)};e.onerror=()=>resolve(false);document.head.append(e)})`
        : `new Promise(resolve=>{const e=document.createElement('script');e.src=${JSON.stringify(url)};e.onload=()=>resolve(true);e.onerror=()=>resolve(false);document.head.append(e)})`;
      const r = await raw('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.result?.value !== true) throw Error('resource load not witnessed');
    };
    await load(safe);
    await load(initial);
    const bound = (e) =>
      e.params.frameId === frame.id &&
      e.params.loaderId === frame.loaderId &&
      e.params.type === kind;
    const requests = rawEvents().filter(
      (e) => e.method === 'Network.requestWillBeSent' && bound(e)
    );
    const redirect = requests.find(
      (e) => e.params.redirectResponse?.url === initial && e.params.request.url === requested
    );
    const responses = rawEvents().filter(
      (e) => e.method === 'Network.responseReceived' && bound(e)
    );
    if (
      !redirect ||
      !responses.some(
        (e) =>
          e.params.requestId === redirect.params.requestId && e.params.response.url === requested
      ) ||
      !responses.some((e) => e.params.response.url === safe)
    )
      throw Error('final response not attributed to fixture frame and loader');
    const records = (ev) =>
      ev.filter((e) => e.method === parsed).map((e) => (css ? e.params.header : e.params));
    const url = (r) => (css ? r.sourceURL : r.url);
    const id = (r) => (css ? r.styleSheetId : r.scriptId);
    const redirected = (r) => [final, requested, initial].includes(url(r));
    if (!(await waitFor(() => records(rawEvents()).some(redirected), budget)))
      throw Error('raw redirect resource missing');
    const cut = (r) => url(r) === origin;
    const announced = (r) => redirected(r) || cut(r);
    if (css) await waitFor(() => records(events()).some(announced), budget);
    const reply = css
      ? (await call('CSS.takeCoverageDelta')).coverage
      : (await call('Profiler.takePreciseCoverage')).result;
    if (!Array.isArray(reply)) throw Error('coverage unmeasured');
    const published = records(events());
    const admitted = published.find((r) => url(r) === safe);
    const used = (v) =>
      reply.some(
        (r) =>
          id(r) === id(v) &&
          (css ? r.used : r.functions.some((f) => f.ranges.some((range) => range.count > 0)))
      );
    const ordinaryUsed = Boolean(admitted && used(admitted));
    const unknown = reply.some((r) => !published.some((v) => id(r) === id(v)));
    const redirectedUsed = published.filter(announced).some(used);
    if (css) return sheetResult({ published, cut, unknown, ordinaryUsed, redirectedUsed });
    return {
      redirectedUsed,
      live: true,
      ordinaryUsed,
      exposed: unknown || published.some(redirected) || reply.some(redirected),
    };
  } finally {
    await call(css ? 'CSS.stopRuleUsageTracking' : 'Profiler.stopPreciseCoverage');
  }
}
