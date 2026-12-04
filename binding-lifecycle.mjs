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
