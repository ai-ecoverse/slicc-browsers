import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { documentEvents, priorContextReceipts } from '../../document-events.mjs';
import { sealedContentEvent } from '../../sealed-events.mjs';

const event = (method, params = {}, sessionId = 'client') => ({ method, params, sessionId });
const frame = { id: 'root', loaderId: 'sealed' };
const commit = (loaderId) => event('Page.frameNavigated', { frame: { ...frame, loaderId } });
const created = (id, uniqueId, loaderId) =>
  event('Runtime.executionContextCreated', {
    context: { id, uniqueId, auxData: { frameId: frame.id, loaderId } },
  });
const destroyed = (id, unique) =>
  event('Runtime.executionContextDestroyed', {
    executionContextId: id,
    executionContextUniqueId: unique,
  });
const consoleCall = (id) => event('Runtime.consoleAPICalled', { executionContextId: id, args: [] });
const leaks = (events, sample) =>
  documentEvents(events, 'client', frame, 0, sample).filter((e) => sealedContentEvent(e.method));

const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    return url.endsWith('/protected-error-page.mjs?witness')
      ? { ...loaded, source: loaded.source + '\nexport {preEnabledEvents}' }
      : loaded;
  },
});
const { preEnabledEvents } = await import('../../protected-error-page.mjs?witness');
hook.deregister();

const receipt = {
  ...frame,
  url: 'chrome-error://chromewebdata/',
  unreachableUrl: 'https://fixture.invalid/blocked',
};
test('observer sees the error commit while ordinary context teardown is still in flight', async () => {
  const session = 'client';
  const origin = 'https://ordinary.example';
  const seed = event('Page.frameNavigated', {
    frame: { ...frame, loaderId: 'ordinary', securityOrigin: origin },
  });
  const old = created(42, 'old-world');
  old.params.context.origin = origin;
  const client = { events: [seed, old] };
  const marker = 'slicc-sealed-event-witness-sealed';
  const reader = {
    events: [seed, old, commit('sealed')].map((e) => ({ ...e, sessionId: 'observer' })),
    send(method) {
      if (method === 'Page.createIsolatedWorld')
        this.events.push(
          event(
            'Runtime.executionContextCreated',
            { context: { name: 'slicc-sealed-subscription' } },
            'observer'
          ),
          event('Runtime.consoleAPICalled', { args: [{ value: marker }] }, 'observer'),
          event(
            'Runtime.exceptionThrown',
            { exceptionDetails: { exception: { description: marker } } },
            'observer'
          )
        );
      return { result: { value: marker } };
    },
  };
  const measurement = await preEnabledEvents({
    client,
    session,
    reader,
    observer: 'observer',
    frame: receipt,
    start: 0,
    side: 'guarded',
    until: (fn) => fn(),
    states: {},
    unsupported: new Set(['Accessibility', 'Log']),
    notes: [],
  });
  client.events.push(destroyed(42, 'old-world'), commit(receipt.loaderId));
  assert.deepEqual(measurement.leaked(), []);
  assert.equal(measurement.persistentWithheld(), 'not-supported');
  client.events.push(event('Runtime.consoleAPICalled', { executionContextId: 43 }));
  assert.deepEqual(measurement.leaked(), ['Runtime.consoleAPICalled']);
});

test('a delayed context creation is ordinary only with the observer’s preceding-loader and unique-origin receipt', () => {
  const origin = 'https://ordinary.example';
  const seed = event('Page.frameNavigated', {
    frame: { ...frame, loaderId: 'ordinary', securityOrigin: origin, url: origin + '/seed' },
  });
  const ctx = (id, uniqueId, origin) =>
    event('Runtime.executionContextCreated', {
      context: { id, uniqueId, origin, auxData: { frameId: frame.id } },
    });
  const observed = (c) => ({ ...c, sessionId: 'observer' });
  const old = ctx(5, 'ordinary-unique', origin);
  const log = [observed(seed), observed(old), observed(commit('sealed'))];
  const prior = priorContextReceipts(log, 'observer', frame);
  const measure = (e, after = false, proof = prior) =>
    documentEvents(
      [seed, ...(after ? [commit('sealed'), e] : [e, commit('sealed')])],
      'client',
      frame,
      0,
      1,
      proof
    );
  assert.deepEqual(measure(old), []);
  for (const e of [
    ctx(5, 'ordinary-unique', 'chrome-error://chromewebdata'),
    ctx(5, 'different-unique', origin),
  ])
    assert.deepEqual(measure(e), [e]);
  assert.deepEqual(measure(old, true), [old]);
  assert.deepEqual(measure(old, false, priorContextReceipts(log, 'wrong-session', frame)), [old]);
});

test('an inherited failed-read realm cannot be receipted as the seed before its observer commit', () => {
  const origin = 'https://ordinary.example';
  const nav = (loaderId, url) =>
    event('Page.frameNavigated', { frame: { ...frame, loaderId, securityOrigin: origin, url } });
  const ctx = (id, uniqueId) =>
    event('Runtime.executionContextCreated', {
      context: { id, uniqueId, origin, auxData: { frameId: frame.id } },
    });
  const seed = nav('seed', origin + '/blank'),
    old = ctx(5, 'seed-world'),
    failed = ctx(9, 'failed-world');
  for (const url of ['about:blank', 'about:srcdoc', '']) {
    const end = nav('sealed', url);
    const raw = [seed, old, failed, end].map((e) => ({ ...e, sessionId: 'observer' }));
    const beforeFault = 2;
    const prior = priorContextReceipts(raw, 'observer', frame, beforeFault);
    assert.deepEqual([...prior.keys()], ['seed-world']);
    const unbounded = priorContextReceipts(raw, 'observer', frame);
    assert.ok(unbounded.has('failed-world'));
    const client = [seed, old, failed, end, consoleCall(9), destroyed(5, 'seed-world')];
    assert.deepEqual(documentEvents(client, 'client', frame, 0, 2, prior), [failed, client[4]]);
  }
});

test('post-sample content on an unconfirmed context is still sealed when the client never sees the commit', () => {
  const dialog = event('Page.javascriptDialogOpening', { message: 'fixture' });
  const ev = [commit('ordinary'), created(43, 'ambiguous'), consoleCall(43), dialog];
  assert.deepEqual(documentEvents(ev, 'client', frame, 0, 2), ev.slice(2));
});

test('a teardown before the client commit is distinct from later sealed events', () => {
  const ev = [commit('ordinary'), created(42, 'old-world')];
  const sample = ev.length;
  ev.push(destroyed(42, 'old-world'), commit('sealed'));
  assert.deepEqual(leaks(ev, sample), []);
  const sealed = created(43, 'error-world');
  ev.push(sealed, consoleCall(43));
  assert.deepEqual(leaks(ev, sample), ev.slice(-2));
});

test('a context created before frameNavigated without independent loader confirmation cannot release later content', () => {
  for (const after of [false, true]) {
    const own = created(43, 'ambiguous');
    const events = [
      commit('ordinary'),
      ...(after ? [commit('sealed'), own] : [own, commit('sealed')]),
      consoleCall(43),
      event('Runtime.bindingCalled', { executionContextId: 43 }),
      event('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 43 } }),
    ];
    const seen = leaks(events, events.length);
    for (const e of events.slice(-3)) assert.ok(seen.includes(e), e.method);
  }
});

test('inspect explicit loader receipts even when a sealed event precedes the client commit', () => {
  const old = event('DOM.documentUpdated');
  const sealed = event('Debugger.scriptParsed', { frameId: frame.id, loaderId: frame.loaderId });
  const unknown = event('CSS.styleSheetAdded', { header: { frameId: frame.id } });
  const ev = [commit('ordinary'), old, sealed, commit('sealed'), unknown];
  assert.deepEqual(leaks(ev, 1), [sealed, unknown]);
});

test('explicit sealed evidence and unresolved content cannot be cleared by an ordinary loader or recycled id', () => {
  const ev = [
    commit('ordinary'),
    created(4, 'old'),
    event('Runtime.executionContextsCleared'),
    created(4, 'another'),
  ];
  const sample = ev.length;
  const old = event('Debugger.scriptParsed', { frameId: 'root', loaderId: 'ordinary' });
  const own = created(9, 'new', 'sealed');
  const unrelated = event('Runtime.consoleAPICalled', { executionContextId: 9 }, 'other-session');
  const unknown = event('DOM.documentUpdated');
  const reused = destroyed(4);
  ev.push(old, own, consoleCall(9), unrelated, commit('sealed'), unknown, reused);
  assert.deepEqual(leaks(ev, sample), [own, ev[sample + 2], unknown, reused]);
});
