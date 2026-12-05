import assert from 'node:assert/strict';
import test from 'node:test';
import { engine } from '../../engine.mjs';

const e = engine();
const ordinary = 'https://example.test/';
const destination = 'https://vault.sliccy.ai/';
const frame = (id, loaderId, url, parentId) => ({
  id,
  loaderId,
  url,
  ...(parentId && { parentId }),
});
const top = frame('top', 'first', ordinary);
const child = frame('child', 'before', ordinary, 'top');
const seal = {
  ...frame('top', 'error', 'chrome-error://chromewebdata/'),
  unreachableUrl: destination,
};
const refuse = () => {
  throw Error('unavailable');
};

function fixture() {
  const outbox = [],
    wire = [],
    held = new Map(),
    seen = new Set(),
    effects = [],
    pauses = new Map(),
    delivered = new Map();
  let page = { revision: 'initial', frames: [top, child] },
    sequence = 0,
    route,
    pending;
  const stamp = () => String(++sequence);
  const attach = () => {
    const next = { connectionId: stamp(), sessionId: 'S', targetId: 'T', generation: stamp() };
    outbox.push({ result: { sessionId: next.sessionId } });
    route = next;
    return next;
  };
  const address = () => {
    const { revision } = page,
      root = page.frames[0];
    const sessionId = route?.sessionId,
      targetId = route?.targetId;
    return {
      connectionId: route?.connectionId,
      sessionId,
      targetId,
      revision,
      level: 'page',
      visibility: route ? 'public' : 'tombstone',
      signInHold: false,
      boundFrames: page.frames.map((f) => f.id),
      ownFrames: page.frames.map((f) => f.id),
      frame: { sessionId, revision, frameId: root.id, loaderId: root.loaderId },
      eventRoute: {
        sessionId,
        targetId,
        revision,
        frameId: root.id,
        generation: route?.generation,
        published: !!route,
        kind: 'attached',
      },
      targetInfo: { targetId, url: pending?.url ?? root.url, type: 'page', attached: !!route },
    };
  };
  const commit = (...frames) => {
    pending = undefined;
    page = { revision: stamp(), frames };
    if (!e.page(page).frames[frames[0].id].protected) return;
    const { sessionId } = route;
    route = undefined;
    delivered.clear();
    wire.push({ method: 'Target.detachFromTarget', params: { sessionId } });
    effects.push({ releasedOnDetach: [...held.keys()] });
    held.clear();
    seen.clear();
    pauses.clear();
  };
  const arrival = (
    requestId,
    { frameId = 'top', url = ordinary, responseStatusCode, networkId } = {}
  ) => {
    if (route && seen.has(requestId)) {
      pauses.delete(requestId);
      return () => undefined;
    }
    const owner = route,
      at = address(),
      root = page.frames[0];
    const generation = stamp(),
      observed = {
        revision: page.revision,
        mixed: e.page(page).mixed,
        sessionId: owner?.sessionId,
      };
    const identity = {
      generation,
      requestId,
      networkId,
      sessionId: at.sessionId,
      targetId: at.targetId,
      connectionId: at.connectionId,
      routeGeneration: owner?.generation,
      revision: at.revision,
      frameId,
      loaderId: page.frames.find((f) => f.id === frameId)?.loaderId,
      url,
      kind: 'fetch',
      stage: responseStatusCode ? 'response' : 'request',
    };
    const request = { ...identity, state: 'pending' };
    if (owner) {
      seen.add(requestId);
      held.set(requestId, generation);
      pauses.set(requestId, request);
    }
    let released = false;
    const params = {
      requestId,
      networkId,
      frameId,
      resourceType: 'Ping',
      request: { method: 'GET', url },
      ...(responseStatusCode && { responseStatusCode }),
    };
    return (writable = true) => {
      const context = {
        ...address(),
        eventRoutes: true,
        eventArrival: at.eventRoute,
        observed,
        requestGeneration: generation,
        request,
      };
      const method = 'Fetch.requestPaused';
      const event = e.event({ method, params, page, context });
      if (
        released ||
        !owner ||
        owner !== route ||
        pauses.get(requestId) !== request ||
        event.action !== 'pass'
      )
        return;
      released = true;
      const handle = 'public-' + generation;
      if (!writable) throw Error('closed outbox');
      outbox.push({ method, sessionId: owner.sessionId, params: { ...params, requestId: handle } });
      const frames = e.page(page).frames;
      if (
        request.stage === 'request' &&
        !frames[root.id].sealed &&
        !frames[frameId].sealed &&
        !frames[frameId].protected
      )
        delivered.set(handle, {
          ...identity,
          rootFrameId: root.id,
          rootLoaderId: root.loaderId,
          published: true,
        });
      return handle;
    };
  };
  const settle = async (ticket, caller, method, { requestId: handle, ...rest }) => {
    if (!caller || caller !== route) refuse();
    const receipt = delivered.get(handle),
      requestId = receipt?.requestId ?? handle;
    const params = { requestId, ...structuredClone(rest) };
    const facts = () => {
      const request = pauses.get(requestId);
      return {
        method,
        params,
        page,
        addressed: {
          ...address(),
          fetchSettlement: true,
          deliveredRequest: delivered.get(handle),
          request,
          requestGeneration: request?.generation,
        },
      };
    };
    const f = facts();
    if (e.command(f).action !== 'allow') refuse();
    const request = pauses.get(requestId),
      observed = { revision: page.revision, mixed: e.page(page).mixed };
    request.state = 'sent';
    request.ticket = ticket;
    request.command = { method, params };
    const reply = Promise.withResolvers();
    const apply = () => {
      assert.equal(held.get(params.requestId), request.generation);
      held.delete(params.requestId);
      effects.push({ method, requestId: params.requestId });
      pending?.release();
    };
    wire.push({ method, params, sessionId: caller.sessionId, apply, reply });
    try {
      const envelope = await reply.promise;
      if (caller !== route || pauses.get(requestId)?.ticket !== ticket || envelope === undefined)
        refuse();
      const { result, backendError } = envelope;
      const projected = e.reply({ ...facts(), observed, result, backendError });
      if (projected.action === 'refuse') refuse();
      outbox.push({ id: ticket, ...projected });
      return projected;
    } finally {
      delivered.delete(handle);
      if (pauses.get(requestId) === request) pauses.delete(requestId);
    }
  };
  const submit = (caller, method, params) => {
    const ticket = stamp();
    return { ticket, result: settle(ticket, caller, method, params) };
  };
  return {
    attach,
    arrival,
    commit,
    submit,
    send: (caller, method, params) => submit(caller, method, params).result,
    wire,
    outbox,
    effects,
    endHop: (id) => {
      assert.ok(held.delete(id));
      pauses.delete(id);
      seen.delete(id);
    },
    navigate: (url) => {
      const { promise, resolve } = Promise.withResolvers();
      pending = { url, release: resolve };
      return promise;
    },
  };
}

for (const [transition, method, extra] of [
  [
    'pending',
    'Fetch.continueRequest',
    { url: ordinary + 'fixture', headers: [{ name: 'X-Fixture', value: 'ordinary' }] },
  ],
  ['child', 'Fetch.fulfillRequest', { responseCode: 204 }],
  ['seal', 'Fetch.failRequest', { errorReason: 'Aborted' }],
]) {
  test('a delivered ordinary pause is serviced once: ' + transition, async () => {
    const h = fixture(),
      route = h.attach();
    const requestId = h.arrival('beacon', {
      networkId: 'net',
      frameId: transition === 'child' ? 'child' : 'top',
    })();
    assert.equal(h.outbox.at(-1).params.requestId, requestId);
    if (transition === 'child') h.commit(top, frame('child', 'after', destination, 'top'));
    if (transition === 'seal') h.commit(seal);
    const fence =
      transition === 'pending' ? h.navigate(destination).then(() => h.commit(seal)) : undefined;
    const initial = h.outbox.length;
    const service = h.submit(route, method, { requestId, ...extra });
    const duplicate = h.submit(route, method, { requestId, ...extra });
    assert.notEqual(service.ticket, duplicate.ticket);
    await assert.rejects(duplicate.result, /unavailable/);
    assert.equal(h.wire.length, 1);
    assert.deepEqual(h.wire[0].params, { requestId: 'beacon', ...extra });
    assert.equal(h.wire[0].sessionId, route.sessionId);
    assert.equal(h.wire[0].method, method);
    assert.equal(h.outbox.length, initial);
    h.wire[0].apply();
    assert.deepEqual(h.effects, [{ method, requestId: 'beacon' }]);
    await fence;
    assert.equal(h.outbox.length, initial);
    h.wire[0].reply.resolve({ result: {} });
    await service.result;
    assert.deepEqual(h.outbox.slice(initial), [{ id: service.ticket, result: {} }]);
    assert.equal(h.arrival('beacon')(), undefined);
    await assert.rejects(h.send(route, method, { requestId, ...extra }), /unavailable/);
    assert.equal(h.wire.length, 1);
  });
}

test('withheld and lost deliveries do not mint a receipt; malformed unsent inputs do not spend it', async () => {
  const h = fixture(),
    late = h.arrival('before-attach'),
    route = h.attach();
  assert.equal(late(), undefined);
  assert.equal(h.arrival('private', { url: destination })(), undefined);
  const enqueue = h.arrival('unpublished');
  assert.throws(() => enqueue(false), /closed outbox/);
  assert.equal(enqueue(), undefined);
  const handle = h.arrival('ordinary')();
  for (const [requestId, extra] of [
    ['before-attach', {}],
    ['private', {}],
    ['unpublished', {}],
    ['ordinary', {}],
    [handle, { url: destination }],
    [handle, { url: ordinary }],
    [handle, { interceptResponse: true }],
    [handle, { headers: [{ name: 'Bad Key', value: '' }] }],
  ])
    await assert.rejects(
      h.send(route, 'Fetch.continueRequest', { requestId, ...extra }),
      /unavailable/
    );
  await assert.rejects(
    h.send(route, 'Fetch.fulfillRequest', { requestId: handle, responseCode: 600 }),
    /unavailable/
  );
  await assert.rejects(
    h.send(route, 'Fetch.failRequest', { requestId: handle, errorReason: '' }),
    /unavailable/
  );
  for (const method of ['Fetch.getResponseBody', 'Fetch.enable', 'Fetch.continueResponse'])
    await assert.rejects(h.send(route, method, { requestId: handle }), /unavailable/);
  assert.equal(h.wire.length, 0);
  const ok = h.send(route, 'Fetch.continueRequest', { requestId: handle });
  h.wire[0].apply();
  h.wire[0].reply.resolve({ result: {} });
  assert.deepEqual(await ok, { result: {} });
});

test('a document replacement does not retire an outstanding delivered pause or publish a queued one', async () => {
  const h = fixture(),
    route = h.attach(),
    handle = h.arrival('prior', { frameId: 'child' })();
  const queued = h.arrival('queued');
  h.commit(frame('top', 'unrelated', ordinary));
  const call = (requestId) => h.send(route, 'Fetch.continueRequest', { requestId });
  assert.equal(queued(), undefined);
  await assert.rejects(call('queued'), /unavailable/);
  const service = call(handle);
  assert.equal(h.wire.length, 1);
  h.wire[0].apply();
  h.commit(seal);
  h.wire[0].reply.resolve({ result: {} });
  assert.deepEqual(await service, { result: {} });
  assert.equal(h.outbox.length, 3);
});

test('new pauses do not inherit old public handles, even with the same wire identifier', async () => {
  const h = fixture(),
    route = h.attach(),
    first = h.arrival('reused')();
  assert.equal(h.arrival('reused')(), undefined);
  await assert.rejects(h.send(route, 'Fetch.continueRequest', { requestId: first }), /unavailable/);
  h.endHop('reused');
  const next = h.arrival('reused')();
  const settle = (requestId) => h.send(route, 'Fetch.continueRequest', { requestId });
  assert.notEqual(first, next);
  await assert.rejects(settle(first), /unavailable/);
  const sent = settle(next);
  assert.equal(h.wire.length, 1);
  h.endHop('reused');
  assert.equal(h.arrival('reused', { responseStatusCode: 200, url: destination })(), undefined);
  h.wire[0].reply.resolve({ result: {} });
  await assert.rejects(sent, /unavailable/);
  await assert.rejects(settle(next), /unavailable/);
  assert.equal(h.wire.length, 1);
  assert.equal(h.outbox.filter((p) => p.params?.request.url === destination).length, 0);
});

test('a late reply cannot settle the identical backend command of a newer incarnation', async () => {
  const h = fixture(),
    route = h.attach();
  const submit = () =>
    h.submit(route, 'Fetch.continueRequest', { requestId: h.arrival('reused')() });
  const first = submit();
  h.endHop('reused');
  const second = submit();
  assert.notEqual(first.ticket, second.ticket);
  assert.deepEqual(
    h.wire.map(({ method, params }) => ({ method, params })),
    Array(2).fill({ method: 'Fetch.continueRequest', params: { requestId: 'reused' } })
  );
  const before = h.outbox.length;
  h.wire[0].reply.resolve({ result: {} });
  await assert.rejects(first.result, /unavailable/);
  assert.equal(h.outbox.length, before);
  h.wire[1].apply();
  h.wire[1].reply.resolve({ result: {} });
  await second.result;
  assert.deepEqual(h.outbox.slice(before), [{ id: second.ticket, result: {} }]);
});

test('protected root commit revokes before detach acknowledgement; browser release is not a client settlement', async () => {
  const h = fixture(),
    route = h.attach(),
    first = h.arrival('old')(),
    second = h.arrival('in-flight')();
  const call = (who, requestId) => h.send(who, 'Fetch.continueRequest', { requestId });
  const sent = call(route, second);
  const before = h.outbox.length;
  h.commit(frame('top', 'protected', destination));
  assert.deepEqual(
    h.wire.map((p) => p.method),
    ['Fetch.continueRequest', 'Target.detachFromTarget']
  );
  assert.deepEqual(h.effects, [{ releasedOnDetach: ['old', 'in-flight'] }]);
  await assert.rejects(call(route, first), /unavailable/);
  h.wire[0].reply.resolve({ result: {} });
  await assert.rejects(sent, /unavailable/);
  assert.equal(h.arrival('private', { url: destination })(), undefined);
  assert.equal(h.outbox.length, before);
  h.commit(top, child);
  const renewed = h.attach();
  await assert.rejects(call(renewed, first), /unavailable/);
  await assert.rejects(call(route, h.arrival('fresh')()), /unavailable/);
  assert.equal(h.wire.length, 2);
});

for (const outcome of ['lost', 'nonempty', 'error', 'sealed-error']) {
  test('a sent reservation cannot be retried: ' + outcome, async () => {
    const h = fixture(),
      route = h.attach(),
      requestId = h.arrival('once')();
    const send = () => h.send(route, 'Fetch.continueRequest', { requestId });
    const result = send();
    const error = { backendError: { code: -1, message: 'fixture error' } };
    if (outcome === 'sealed-error') h.commit(seal);
    if (outcome === 'lost') h.wire[0].reply.reject(Error('offline'));
    else
      h.wire[0].reply.resolve(outcome === 'nonempty' ? { result: { value: 'not an ack' } } : error);
    if (outcome === 'error') assert.deepEqual(await result, error);
    else await assert.rejects(result, /offline|unavailable/);
    await assert.rejects(send(), /unavailable/);
    assert.equal(h.wire.length, 1);
    assert.equal(h.outbox.length, outcome === 'error' ? 3 : 2);
  });
}
