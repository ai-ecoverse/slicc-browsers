import { waitFor } from './guard-driver.mjs';

export async function redirectedCoverage({
  raw,
  call,
  events,
  rawEvents,
  top,
  destination,
  tag,
  mode,
  budget,
}) {
  const css = mode === 'css-redirect';
  const parsed = css ? 'CSS.styleSheetAdded' : 'Debugger.scriptParsed';
  const kind = css ? 'Stylesheet' : 'Script';
  const file = css ? 'tool.css' : 'script';
  const safe = `${top}/${file}?n=safe-${tag}`,
    final = `${destination}/${file}?n=final-${tag}`;
  const initial = `${top}/hop?code=302&to=${encodeURIComponent(final)}`;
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
      (e) => e.params.redirectResponse?.url === initial && e.params.request.url === final
    );
    const responses = rawEvents().filter(
      (e) => e.method === 'Network.responseReceived' && bound(e)
    );
    if (
      !redirect ||
      !responses.some(
        (e) => e.params.requestId === redirect.params.requestId && e.params.response.url === final
      ) ||
      !responses.some((e) => e.params.response.url === safe)
    )
      throw Error('final response not attributed to fixture frame and loader');
    const records = (ev) =>
      ev.filter((e) => e.method === parsed).map((e) => (css ? e.params.header : e.params));
    const url = (r) => (css ? r.sourceURL : r.url);
    const id = (r) => (css ? r.styleSheetId : r.scriptId);
    const redirected = (r) => url(r) === final || url(r) === initial;
    if (!(await waitFor(() => records(rawEvents()).some(redirected), budget)))
      throw Error('raw redirect resource missing');
    const reply = css
      ? (await call('CSS.takeCoverageDelta')).coverage
      : (await call('Profiler.takePreciseCoverage')).result;
    if (!Array.isArray(reply)) throw Error('coverage unmeasured');
    const published = records(events());
    const admitted = published.find((r) => url(r) === safe);
    const ordinaryUsed = Boolean(
      admitted &&
        reply.some(
          (r) =>
            id(r) === id(admitted) &&
            (css ? r.used : r.functions.some((f) => f.ranges.some((range) => range.count > 0)))
        )
    );
    const unknown = reply.some((r) => !published.some((v) => id(r) === id(v)));
    const redirectedUsed = published
      .filter(redirected)
      .some((v) =>
        reply.some(
          (r) =>
            id(r) === id(v) &&
            (css ? r.used : r.functions.some((f) => f.ranges.some((range) => range.count > 0)))
        )
      );
    return {
      redirectedUsed,
      live: true,
      ordinaryUsed,
      exposed: unknown || published.some(redirected) || (!css && reply.some(redirected)),
    };
  } finally {
    await call(css ? 'CSS.stopRuleUsageTracking' : 'Profiler.stopPreciseCoverage');
  }
}
