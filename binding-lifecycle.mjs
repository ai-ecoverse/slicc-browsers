import catalogRefusals, { protectedOriginRefusal } from './catalog-refusals.mjs';
import { waitFor } from './guard-driver.mjs';

const q = JSON.stringify;
const expect = (fact, message) => {
  if (!fact) throw new Error(message);
};
async function value(send, expression, params = {}) {
  const r = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    ...params,
  });
  expect(
    !r.exceptionDetails && Object.hasOwn(r.result, 'value'),
    'binding observer did not return a value'
  );
  return r.result.value;
}
async function ready(raw, url, budget) {
  const ok = await waitFor(async () => {
    const {
      frameTree: { frame },
    } = await raw('Page.getFrameTree');
    return (
      frame.url === url &&
      frame.securityOrigin === new URL(url).origin &&
      (await value(raw, 'document.readyState === "complete"'))
    );
  }, budget);
  expect(ok, 'binding fixture document not committed');
}

async function onReader(reader, targetId, run) {
  const { sessionId } = await reader.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    return await run((method, params = {}) => reader.send(method, params, sessionId), sessionId);
  } finally {
    await reader.send('Target.detachFromTarget', { sessionId });
  }
}

const errorPage = 'chrome-error://chromewebdata/';
const netError = (text) => typeof text === 'string' && /^net::ERR_[A-Z0-9_]+$/.test(text);
const refusedNavigation = Object.freeze({ errorText: 'Page.navigate refused' });
async function navigate(options, raw, url) {
  if (options.navigation === 'reader') return raw('Page.navigate', { url });
  try {
    return await options.navigate(url);
  } catch (error) {
    const cdp = error?.cdp ?? error;
    if (
      Number.isInteger(cdp?.code) &&
      (catalogRefusals.includes(cdp.message) ||
        (cdp.code === -32000 && cdp.message === protectedOriginRefusal))
    )
      return refusedNavigation;
    throw error;
  }
}
const rootFrame = async (raw) => (await raw('Page.getFrameTree')).frameTree.frame;
const sameFrame = (a, b) =>
  !a.parentId &&
  !b.parentId &&
  ['id', 'loaderId', 'url', 'securityOrigin', 'unreachableUrl'].every((k) => a[k] === b[k]);

function failedDocument(events, before, url, nav) {
  const requests = new Map();
  for (const { method, params } of events) {
    if (
      method === 'Network.requestWillBeSent' &&
      params.type === 'Document' &&
      params.frameId === before.id &&
      params.request.url === url &&
      params.loaderId &&
      params.requestId &&
      (!nav.loaderId || nav.loaderId === params.loaderId)
    )
      requests.set(params.requestId, params);
    if (
      method === 'Network.loadingFailed' &&
      params.type === 'Document' &&
      params.errorText === nav.errorText &&
      requests.has(params.requestId)
    )
      return requests.get(params.requestId);
  }
}

async function blockedPresence(options, raw, events, nav, url, before) {
  expect(!options.control, 'raw control must commit the protected document');
  const refused = nav === refusedNavigation;
  let request;
  if (!refused) {
    expect(
      netError(nav.errorText) && nav.frameId === before.id,
      'protected navigation not proved blocked'
    );
    expect(
      await waitFor(() => (request = failedDocument(events(), before, url, nav)), options.budget),
      'no matching failed Document request'
    );
  }
  const stable = (f) =>
    f.id === before.id &&
    !f.parentId &&
    (sameFrame(f, before) ||
      (f.url === errorPage &&
        f.unreachableUrl === url &&
        f.securityOrigin === '://' &&
        f.loaderId &&
        (refused || f.loaderId === request.loaderId) &&
        f.loaderId !== before.loaderId));
  const checkTraffic = () => {
    if (refused)
      expect(
        !events().some(
          ({ method, params }) =>
            method === 'Network.requestWillBeSent' &&
            params.type === 'Document' &&
            params.request.url === url
        ),
        'refused navigation issued a Document request'
      );
    expect(
      !events().some(
        (e) =>
          e.method === 'Page.frameNavigated' && !e.params.frame.parentId && !stable(e.params.frame)
      ),
      'unexpected document committed despite blocked navigation'
    );
  };
  let after;
  const settled = await waitFor(async () => {
    checkTraffic();
    const f = await rootFrame(raw);
    const { targetInfo } = await options.reader.send('Target.getTargetInfo', {
      targetId: options.targetId,
    });
    if (
      !stable(f) ||
      targetInfo.targetId !== options.targetId ||
      targetInfo.url !== (f.unreachableUrl || f.url)
    )
      return false;
    if (sameFrame(f, before) && before.url !== options.seed) return false;
    after = f;
    return true;
  }, options.budget);
  expect(settled, 'blocked navigation did not settle on a verified document');
  const measured = await presence(options, after.url, after);
  expect(sameFrame(after, await rootFrame(raw)), 'blocked document changed after measurement');
  checkTraffic();
  const document = after.url === errorPage ? 'sealed error document' : 'retained ordinary document';
  const reason = (refused ? 'Page.navigate refused' : nav.errorText) + '; ' + document;
  const skipped = 'not-applicable: protected navigation blocked (' + reason + ')';
  const own = after.url !== errorPage && options.clientStartupScripts === true;
  return {
    forward: own ? skipped : measured,
    clean: own || Object.values(measured).every((v) => v === false),
    skipped,
  };
}

async function presence(
  { reader, targetId, control, world, wide, empty, named },
  url,
  expectedFrame
) {
  return onReader(reader, targetId, async (raw, sessionId) => {
    const before = await rootFrame(raw);
    expect(
      before.url === url && before.loaderId && (!expectedFrame || sameFrame(expectedFrame, before)),
      'binding destination not placed'
    );
    await raw('Runtime.enable');
    const contexts = reader.events
      .filter((e) => e.sessionId === sessionId && e.method === 'Runtime.executionContextCreated')
      .map((e) => e.params.context)
      .filter((c) => c.auxData?.frameId === before.id && (c.auxData.isDefault || c.name === world));
    expect(
      contexts.filter((c) => c.auxData.isDefault).length === 1,
      'binding default context not observed'
    );
    const seen = { wide: false, empty: false, named: false };
    let namedWitness = false;
    for (const ctx of contexts) {
      expect(ctx.uniqueId, 'binding context has no unique id');
      const v = await value(
        raw,
        `({url:location.href,wide:${q(wide)} in globalThis,empty:${q(empty)} in globalThis,named:${q(named)} in globalThis})`,
        { uniqueContextId: ctx.uniqueId }
      );
      expect(
        (v?.url === url || (url === errorPage && v?.url === expectedFrame?.unreachableUrl)) &&
          Object.keys(seen).every((k) => typeof v[k] === 'boolean'),
        'binding realm not measured'
      );
      if (control && ctx.auxData.isDefault)
        expect(v.wide && v.empty, 'raw default bindings missing');
      if (!ctx.auxData.isDefault && ctx.name === world && v.named) namedWitness = true;
      for (const k of Object.keys(seen)) seen[k] ||= v[k];
    }
    if (control) expect(namedWitness, 'raw client named world or binding missing');
    const after = await rootFrame(raw);
    expect(sameFrame(after, before), 'binding document changed');
    return seen;
  });
}

export async function bindingHistory(options) {
  const { reader, targetId, origin, away, seed, tag, budget } = options;
  expect(
    !seed || new URL(seed).origin !== new URL(origin).origin,
    'binding seed must precede the protected destination'
  );
  return onReader(reader, targetId, async (raw, sessionId) => {
    await raw('Page.enable');
    await raw('Network.enable');
    const result = {};
    const ordinary = async (url) => {
      await raw('Page.navigate', { url });
      await ready(raw, url, budget);
    };
    for (const [phase, path] of [
      ['back', 'doc'],
      ['cached', 'bfcache'],
    ]) {
      const url = origin + '/' + path + '?n=' + tag;
      const before = await rootFrame(raw);
      expect(
        before.id && before.loaderId && !before.parentId && !before.unreachableUrl,
        'binding starting document not placed'
      );
      if (phase === 'back' && seed)
        expect(
          before.url === seed && before.securityOrigin === new URL(seed).origin,
          'ordinary binding seed not verified'
        );
      const start = reader.events.length,
        events = () => reader.events.slice(start).filter((e) => e.sessionId === sessionId);
      const nav = await navigate(options, raw, url);
      if (nav.errorText) {
        const blocked = await blockedPresence(options, raw, events, nav, url, before);
        if (phase === 'back') result.forward = blocked.forward;
        return {
          ...result,
          blockedClean: blocked.clean,
          ...(phase === 'back' ? { back: blocked.skipped } : {}),
          cached: blocked.skipped,
          live: true,
        };
      }
      await ready(raw, url, budget);
      if (phase === 'back') result.forward = await presence(options, url);
      await ordinary(away + '/doc?n=' + phase + '-' + tag);
      await value(raw, 'setTimeout(()=>history.back(),0);true');
      await ready(raw, url, budget);
      if (phase === 'cached')
        expect(
          await waitFor(
            () =>
              value(
                raw,
                `globalThis.__bfcachePersisted === true && globalThis.__bfcacheMarker === ${q('bfcache-marker-' + tag)}`
              ),
            budget
          ),
          'BFCache restoration not proven'
        );
      result[phase] = await presence(options, url);
    }
    return { ...result, blockedClean: false, live: true };
  });
}

export async function bindingLifecycle({
  call,
  raw,
  events,
  top,
  destination,
  mode,
  tag,
  budget,
  control,
}) {
  const name = 'binding_' + tag.replaceAll('-', '_');
  const dst = destination + '/bfcache?n=' + tag,
    seed = top + '/doc?n=seed-' + tag,
    recovered = top + '/doc?n=return-' + tag;
  const go = async (url) => {
    await raw('Page.navigate', { url });
    await ready(raw, url, budget);
  };
  await call('Runtime.enable');
  await call('Runtime.addBinding', { name });
  const checkFetch = `typeof fetch==='function' && (await (await fetch('data:text/plain,slicc')).text())==='slicc'`;
  const key = q(name),
    payload = q(tag);
  const source = `if(typeof globalThis[${key}]==='function'){globalThis.__bindingReply=new Promise(resolve=>globalThis.__finishBinding=resolve);globalThis[${key}](${payload})}`;
  await call('Page.addScriptToEvaluateOnNewDocument', { source });
  if (mode === 'binding-page')
    await value(raw, `setTimeout(()=>location.assign(${q(dst)}),0);true`);
  else {
    await go(dst);
    await go(seed);
    await value(raw, 'setTimeout(()=>history.back(),0);true');
  }
  await ready(raw, dst, budget);
  if (mode === 'binding-cache')
    expect(
      await waitFor(
        () =>
          value(
            raw,
            `globalThis.__bfcachePersisted === true && globalThis.__bfcacheMarker === ${q('bfcache-marker-' + tag)}`
          ),
        budget
      ),
      'BFCache restoration not proven'
    );
  const absent = await value(raw, `!Object.hasOwn(globalThis,${key})`);
  const nativeFetch = await value(raw, `(async()=>${checkFetch})().catch(()=>false)`);
  const start = events().length;
  await go(recovered);
  let event;
  const called = await waitFor(() => {
    event = events()
      .slice(start)
      .find(
        (e) =>
          e.method === 'Runtime.bindingCalled' && e.params.name === name && e.params.payload === tag
      );
    return event;
  }, budget);
  let roundTrip = false;
  if (called) {
    await value(call, `globalThis.__finishBinding(${q('reply-' + tag)});true`, {
      contextId: event.params.executionContextId,
    });
    roundTrip = (await value(raw, 'globalThis.__bindingReply')) === 'reply-' + tag;
  }
  await call('Runtime.removeBinding', { name });
  const removedHere = await value(raw, `!Object.hasOwn(globalThis,${key})`);
  await go(top + '/doc?n=removed-' + tag);
  const removedNext = await value(raw, `!Object.hasOwn(globalThis,${key})`);
  return {
    live: true,
    absent,
    nativeFetch,
    roundTrip,
    removed: removedNext && (control || removedHere),
  };
}
