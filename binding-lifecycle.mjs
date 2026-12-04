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

async function presence({ reader, targetId, control, world, wide, empty, named }, url) {
  return onReader(reader, targetId, async (raw, sessionId) => {
    const tree = async () => (await raw('Page.getFrameTree')).frameTree.frame;
    const before = await tree();
    expect(before.url === url && before.loaderId, 'binding destination not placed');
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
        v?.url === url && Object.keys(seen).every((k) => typeof v[k] === 'boolean'),
        'binding realm not measured'
      );
      if (control && ctx.auxData.isDefault)
        expect(v.wide && v.empty, 'raw default bindings missing');
      if (!ctx.auxData.isDefault && ctx.name === world && v.named) namedWitness = true;
      for (const k of Object.keys(seen)) seen[k] ||= v[k];
    }
    if (control) expect(namedWitness, 'raw client named world or binding missing');
    const after = await tree();
    expect(
      after.id === before.id && after.loaderId === before.loaderId && after.url === url,
      'binding document changed'
    );
    return seen;
  });
}

export async function bindingHistory(options) {
  const { reader, targetId, origin, away, tag, budget } = options;
  return onReader(reader, targetId, async (raw) => {
    const go = async (url) => {
      await raw('Page.navigate', { url });
      await ready(raw, url, budget);
    };
    const result = {};
    for (const [phase, path] of [
      ['back', 'doc'],
      ['cached', 'bfcache'],
    ]) {
      const url = origin + '/' + path + '?n=' + tag;
      await go(url);
      if (phase === 'back') result.forward = await presence(options, url);
      await go(away + '/doc?n=' + phase + '-' + tag);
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
    return result;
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
