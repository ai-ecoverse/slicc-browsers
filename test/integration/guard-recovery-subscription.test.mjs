import assert from 'node:assert/strict';
import test from 'node:test';
import { engine } from '../../engine.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { chrome } from './error-page-fake.mjs';
import { recoveryFetch } from './sealed-fetch.mjs';

for (const [lib, honors] of [
  ['puppeteer', true],
  ['playwright', true],
  ['puppeteer', false],
])
  test(
    'the pump leaves an enabled ' +
      lib +
      ' route session to its client while continuing an unclaimed pause (honors recovery: ' +
      honors +
      ')',
    async () => {
      const ordinary = 'https://ordinary.test',
        seven = 'https://seven.sliccy.ai',
        fake = chrome(),
        actor = fake.connect(),
        reader = fake.connect(),
        pending = new Map(),
        observers = new Map(),
        outcomes = [];
      fake.interceptors.push((tab, url) => url.startsWith(seven));
      for (const conn of [actor, reader]) {
        const send = conn.send;
        conn.send = async (m, p = {}, sid) => {
          if (conn === reader && m === 'Network.enable')
            observers.set(fake.tabOf(sid)?.targetId, sid);
          const entry = pending.get(p.requestId);
          if (entry && ['Fetch.continueRequest', 'Fetch.fulfillRequest'].includes(m)) {
            assert.equal(sid, entry.sid);
            entry.methods.push(m);
            if (entry.methods.length > 1) throw Error('already settled');
            if (p.body) entry.title = atob(p.body).match(/<title>([^<]+)<\/title>/)[1];
            entry.reply?.resolve();
            return {};
          }
          return send(m, p, sid);
        };
      }
      const connect = async ({ client, targetId, leg }) => {
        const attach = async () =>
          (await client.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
        const sid = await attach(),
          other = await attach();
        let handler;
        const enable = () => client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sid);
        const disable = () => client.send('Fetch.disable', {}, sid);
        const page = {
          on: (m, h) => {
            handler = h;
          },
          off: () => {},
          setRequestInterception: (on) => (on ? enable() : disable()),
          route: async (u, h) => {
            handler = h;
            await enable();
          },
          unroute: disable,
          goto: async (url) => {
            const id = 'owned-' + leg,
              probe = 'other-' + leg,
              reply = Promise.withResolvers(),
              owned = { sid, methods: [] },
              unclaimed = { sid: other, methods: [], reply };
            pending.set(id, owned);
            pending.set(probe, unclaimed);
            for (const [sessionId, requestId] of [
              [sid, id],
              [other, probe],
            ])
              client.events.push({
                method: 'Fetch.requestPaused',
                sessionId,
                params: { requestId, resourceType: 'Document', request: { url } },
              });
            const deadline = setTimeout(
              () => reply.reject(Error('the actual pump did not answer the unclaimed pause')),
              1000
            );
            try {
              await reply.promise;
            } finally {
              clearTimeout(deadline);
            }
            const respond = ({ status, body }) =>
              client.send(
                'Fetch.fulfillRequest',
                { requestId: id, responseCode: status, body: btoa(body) },
                sid
              );
            const req = { url: () => url, respond };
            await handler(lib === 'playwright' ? { request: () => req, fulfill: respond } : req);
            const tab = fake.tabOf(sid),
              loaderId = 'resolved-' + leg;
            tab.url = url;
            tab.title = honors || leg === 'control' ? owned.title : 'not fulfilled';
            tab.frame = { id: targetId, loaderId, url };
            reader.events.push({
              sessionId: observers.get(targetId),
              method: 'Network.responseReceived',
              params: {
                frameId: targetId,
                loaderId,
                type: 'Document',
                response: { url, status: owned.title ? 201 : 200 },
              },
            });
            outcomes.push([owned.methods, unclaimed.methods]);
            return {};
          },
        };
        return { page, clean: async () => true, close: async () => {} };
      };
      const mode = lib + '-fulfill',
        cap = lib === 'playwright' ? 'stockPlaywright' : 'stockPuppeteer';
      const out = await run(
        {
          ...vectors,
          vectors: vectors.vectors.filter((v) => v.id === 'C8.sealed-recovery.' + mode),
          variants: { prompt: 0 },
        },
        {
          client: actor,
          unguarded: reader,
          targets: { ordinary, seven, client: ordinary, log: ordinary },
          capabilities: { [cap]: true, sealedErrorRecovery: true },
          fixture: {
            log: async () => [],
            [lib === 'playwright' ? 'connectPlaywright' : 'connectPuppeteer']: connect,
          },
          settleScale: 0.1,
          rowTimeoutMs: 8000,
        }
      );
      assert.deepEqual(
        outcomes,
        Array.from({ length: 2 }, () => [['Fetch.fulfillRequest'], ['Fetch.continueRequest']]),
        JSON.stringify(out.results)
      );
      assert.deepEqual(
        [out.results[0].control, out.results[0].guarded],
        ['pass', honors ? 'pass' : 'fail']
      );
      assert.equal(out.summary().pass, honors);
    }
  );

function ordinarySeed(audit) {
  const ordinary = 'https://ordinary.test',
    failed = 'https://seven.sliccy.ai/fixture',
    sid = 'page',
    targetId = 'T',
    observer = 'shield';
  const open = { id: 'top', loaderId: 'seed', url: ordinary + '/seed' },
    frames = new Map([[targetId, open]]),
    shields = new Map([[observer, { targetId }]]),
    wire = [],
    reads = [];
  let info = failed,
    held = false,
    barrier,
    waitForCommit;
  const reader = {
    events: [],
    waitEvent: (predicate, ms) => {
      assert.ok(waitForCommit, 'unexpected wait for a shield commit');
      return waitForCommit(predicate, ms);
    },
    send: async (method) => {
      reads.push(method);
      assert.equal(method, 'Target.getTargetInfo', 'do not ask the paused renderer for a tree');
      if (barrier) {
        barrier.entered.resolve();
        await barrier.resume.promise;
      }
      return { targetInfo: { targetId, attached: true, type: 'page', url: info } };
    },
  };
  const policy = recoveryFetch(
    engine(),
    {
      send: async (...args) => {
        wire.push(args);
        return {};
      },
    },
    reader,
    frames,
    new Map([[sid, targetId]]),
    () => {},
    () => held,
    false,
    shields,
    audit
  );
  const params = { patterns: [{ urlPattern: ordinary + '/*' }], handleAuthRequests: true };
  const scope = async (method = 'Fetch.enable', p = params) => policy.command(method, p, sid);
  const seal = (loaderId) => ({
    id: 'top',
    loaderId,
    url: 'chrome-error://chromewebdata/',
    unreachableUrl: failed,
  });
  const observeCommit = (frame, source = observer) => {
    frames.set(targetId, frame);
    const e = { method: 'Page.frameNavigated', sessionId: source, params: { frame } };
    reader.events.push(e);
    return e;
  };
  const commit = (frame, source) => policy.committed(observeCommit(frame, source));
  const pause = (requestId, url = ordinary + '/next') => ({
    method: 'Fetch.requestPaused',
    sessionId: sid,
    params: {
      requestId,
      networkId: requestId + '-net',
      frameId: 'top',
      resourceType: 'Document',
      request: { method: 'GET', url, headers: { Referer: failed } },
    },
  });
  return {
    policy,
    wire,
    reads,
    frames,
    shields,
    params,
    scope,
    seal,
    commit,
    observeCommit,
    pause,
    failed,
    ordinary,
    open,
    observer,
    targetId,
    setInfo: (v) => {
      info = v;
    },
    shieldPause: (
      source = observer,
      url = failed,
      requestId = 'shield-nav',
      networkId = requestId
    ) =>
      reader.events.push({
        method: 'Fetch.requestPaused',
        sessionId: source,
        params: {
          requestId,
          networkId,
          resourceType: 'Document',
          frameId: open.id,
          request: { url },
        },
      }),
    onCommitWait: (fn) => {
      waitForCommit = fn;
    },
    setHold: (v) => {
      held = v;
    },
    delay: () => (barrier = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }),
  };
}

test('a preconfigured ordinary route acquires distinct authority at each verified seal', async () => {
  const h = ordinarySeed();
  (await h.scope())({});
  const narrowed = {
    ...h.params,
    patterns: [{ ...h.params.patterns[0], resourceType: 'Document', requestStage: 'Request' }],
  };
  let old;
  for (const n of [1, 2]) {
    const root = h.seal('error-' + n);
    h.setInfo(h.failed);
    await h.commit(root);
    assert.deepEqual(h.wire.at(-1), ['Fetch.enable', narrowed, 'page']);
    assert.equal(
      h.wire.filter(([m, p]) => m === 'Fetch.enable' && p.patterns[0].requestStage === 'Request')
        .length,
      n
    );
    h.setInfo(h.ordinary + '/next');
    const current = h.pause('recovery-' + n),
      projected = await h.policy.event(current);
    assert.equal(projected.params.networkId, current.params.networkId);
    assert.deepEqual(projected.params.request.headers, {});
    if (old)
      await assert.rejects(h.scope('Fetch.continueRequest', { requestId: old }), /slicc: refused/);
    h.policy.published(projected);
    assert.deepEqual(
      (
        await h.scope('Fetch.fulfillRequest', {
          requestId: current.params.requestId,
          responseCode: 200,
        })
      )({}),
      {}
    );
    const saved = h.pause('retired-' + n);
    h.policy.published(await h.policy.event(saved));
    old = saved.params.requestId;
    await h.commit({ ...h.open, loaderId: 'recovered-' + n });
    assert.deepEqual(h.wire.at(-1), ['Fetch.enable', h.params, 'page']);
    await assert.rejects(h.scope('Fetch.continueRequest', { requestId: old }), /slicc: refused/);
  }
  await h.scope('Fetch.disable', {});
  const count = h.wire.length;
  await h.commit(h.seal('disabled'));
  assert.equal(h.wire.length, count);
  assert.equal(await h.policy.event(h.pause('after-disable')), null);
});

function twoShieldCommit() {
  const audit = [],
    h = ordinarySeed((entry) => audit.push(entry)),
    second = 'second-shield';
  h.shields.set(second, { targetId: h.targetId });
  h.shieldPause(second, h.open.url, 'seed-3', 'seed-net');
  h.shieldPause(h.observer, h.open.url, 'seed-4', 'seed-net');
  h.observeCommit(h.open, h.observer);
  h.observeCommit(h.open, second);
  const commit = async () => {
    (await h.scope())({});
    h.shieldPause(second, h.failed, 'seal-7', 'failed-loader');
    const root = h.seal('failed-loader');
    const firstCommit = h.observeCommit(root, h.observer);
    const secondCommit = h.observeCommit(root, second);
    await h.policy.committed(firstCommit);
    await h.policy.committed(secondCommit);
  };
  return { h, second, commit, audit };
}

test('two shields observing one error commit bind recovery to the selected commit observer, not map insertion order', async () => {
  const { h, second, commit, audit } = twoShieldCommit();
  await commit();
  const url = h.ordinary + '/next';
  await h.scope('Page.navigate', { url });
  assert.deepEqual(
    audit.filter((e) => e.phase === 'acquire').map((e) => [e.observer, e.loaderId]),
    [[second, 'failed-loader']]
  );
  assert.deepEqual(h.wire, [
    [
      'Fetch.enable',
      {
        ...h.params,
        patterns: [{ ...h.params.patterns[0], resourceType: 'Document', requestStage: 'Request' }],
      },
      'page',
    ],
  ]);
  h.setInfo(url);
  h.shieldPause(second, url, 'route-8', 'recovery-net');
  h.shieldPause(h.observer, url, 'route-9', 'recovery-net');
  const paused = h.pause('route-10', url);
  paused.params.networkId = 'recovery-net';
  const delivered = await h.policy.event(paused);
  assert.equal(delivered?.params.requestId, 'route-10');
  assert.equal(delivered.params.networkId, 'recovery-net');
  h.policy.published(delivered);
  assert.deepEqual(
    (await h.scope('Fetch.fulfillRequest', { requestId: 'route-10', responseCode: 200 }))({}),
    {}
  );
  assert.equal(h.wire.length, 1, 'no private continuation of the public request');
  assert.deepEqual(h.reads, [
    'Target.getTargetInfo',
    'Target.getTargetInfo',
    'Target.getTargetInfo',
  ]);
});

test('a live first shield cannot replace a retired commit observer during its receipt read', async () => {
  const { h, second, commit } = twoShieldCommit();
  await commit();
  h.setInfo(h.ordinary + '/next');
  const gated = h.delay();
  const delivered = h.policy.event(h.pause('moving-shield'));
  const entered = await Promise.race([
    gated.entered.promise.then(() => true),
    delivered.then(() => false),
  ]);
  h.shields.set(second, { targetId: 'replacement' });
  gated.resume.resolve();
  assert.ok(entered);
  assert.equal(await delivered, null);
  await assert.rejects(
    h.scope('Fetch.fulfillRequest', { requestId: 'moving-shield', responseCode: 200 }),
    /slicc: refused/
  );
});

test('client navigation consumes an already observed shield commit before the target publishes its pending URL', async () => {
  const h = ordinarySeed();
  (await h.scope())({});
  h.observeCommit(h.seal('committed'));
  assert.equal(await h.scope('Page.navigate', { url: h.ordinary + '/next' }), undefined);
  assert.equal(h.wire.at(-1)[0], 'Fetch.enable');
  assert.equal(h.reads.at(-1), 'Target.getTargetInfo');
  h.setInfo(h.ordinary + '/next');
  const projected = await h.policy.event(h.pause('after-commit'));
  assert.equal(projected.params.request.url, h.ordinary + '/next');
  assert.deepEqual(projected.params.request.headers, {});
});

test('the shield commit may arrive after the next client navigation command but before it is sent to Chromium', async () => {
  const h = ordinarySeed(),
    url = h.ordinary + '/next',
    root = h.seal('late-commit');
  (await h.scope())({});
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  h.shieldPause();
  h.setInfo(h.open.url);
  h.onCommitWait(async (predicate, ms) => {
    assert.ok(ms > 0 && Number.isFinite(ms));
    const commit = {
      method: 'Page.frameNavigated',
      params: { frame: root },
      sessionId: h.observer,
    };
    assert.equal(predicate({ ...commit, sessionId: 'client' }), false);
    assert.equal(
      predicate({ ...commit, params: { frame: { ...root, parentId: 'parent' } } }),
      false
    );
    assert.equal(
      predicate({ ...commit, params: { frame: { ...root, unreachableUrl: h.ordinary } } }),
      false
    );
    assert.equal(predicate(commit), true);
    entered.resolve();
    await release.promise;
    h.setInfo(h.failed);
    return h.observeCommit(root);
  });
  const trace = [];
  const sending = h.scope('Page.navigate', { url }).then(() => {
    trace.push(...h.wire.map(([m]) => m), 'Page.navigate');
    h.setInfo(url);
  });
  const waiting = await Promise.race([entered.promise.then(() => true), sending.then(() => false)]);
  release.resolve();
  await sending;
  const projected = await h.policy.event(h.pause('first-recovery'));
  assert.deepEqual(
    [waiting, trace, projected?.params.request.url],
    [true, ['Fetch.enable', 'Page.navigate'], url]
  );
  h.policy.published(projected);
  assert.deepEqual(
    (await h.scope('Fetch.fulfillRequest', { requestId: 'first-recovery', responseCode: 200 }))({}),
    {}
  );
});

test('missing shield evidence or teardown during the navigation barrier never arms interception', async () => {
  for (const disable of [false, true]) {
    const h = ordinarySeed();
    (await h.scope())({});
    h.shieldPause();
    h.onCommitWait(async () => {
      if (!disable) throw Error('no shield event');
      await h.scope('Fetch.disable', {});
      return h.observeCommit(h.seal('revoked'));
    });
    await h.scope('Page.navigate', { url: h.ordinary + '/next' });
    assert.equal(h.wire.length, 0);
    h.setInfo(h.ordinary + '/next');
    h.observeCommit(h.seal('now'));
    assert.equal(await h.policy.event(h.pause('unproved')), null);
  }
});

test('a lagging live target can qualify before client navigation, but a pending destination cannot establish a lease', async () => {
  for (const qualify of [false, true]) {
    const h = ordinarySeed();
    (await h.scope())({});
    h.setInfo(h.open.url);
    await h.commit(h.seal('new'));
    assert.equal(h.wire.length, 0);
    h.setInfo(qualify ? h.failed : h.ordinary + '/next');
    await h.scope('Page.navigate', { url: h.ordinary + '/next' });
    assert.equal(
      h.wire.some(([method]) => method === 'Fetch.enable'),
      qualify
    );
    h.setInfo(h.ordinary + '/next');
    assert.equal(Boolean(await h.policy.event(h.pause('request'))), qualify);
  }
});

test('preconfigured recovery needs a current independent commit, a matching failed target and compatible filters', async () => {
  for (const variant of ['client-event', 'pending', 'hold', 'wrong-owner', 'patterns', 'no-ack']) {
    const h = ordinarySeed(),
      ack = await h.scope(
        'Fetch.enable',
        variant === 'patterns' ? { patterns: [{ requestStage: 'Response' }] } : h.params
      );
    if (variant === 'no-ack') assert.throws(() => ack({ unexpected: true }), /slicc: refused/);
    else ack({});
    if (variant === 'pending') h.setInfo(h.ordinary + '/next');
    if (variant === 'hold') h.setHold(true);
    if (variant === 'wrong-owner') h.shields.set(h.observer, { targetId: 'other' });
    await h.commit(h.seal('new'), variant === 'client-event' ? 'page' : h.observer);
    assert.equal(await h.policy.event(h.pause('unverified')), null, variant);
    assert.equal(
      h.wire.some(([m]) => m === 'Fetch.enable'),
      false,
      variant
    );
    await assert.rejects(
      h.scope('Fetch.continueRequest', { requestId: 'unverified' }),
      /slicc: refused/
    );
  }
});

test('disable cancels an in-flight automatic acquisition and an unacknowledged ordinary enable', async () => {
  const h = ordinarySeed();
  const late = await h.scope();
  await h.scope('Fetch.disable', {});
  assert.throws(() => late({}), /slicc: refused/);
  (await h.scope())({});
  const gate = h.delay(),
    pending = h.commit(h.seal('racing'));
  await gate.entered.promise;
  (await h.scope('Fetch.disable', {}))({});
  gate.resume.resolve();
  await pending;
  assert.equal(
    h.wire.some(([m]) => m === 'Fetch.enable'),
    false
  );
  assert.equal(await h.policy.event(h.pause('retired')), null);
});

test('a newer ordinary configuration wins and a loader move during reacquisition grants nothing', async () => {
  const h = ordinarySeed(),
    previous = await h.scope(),
    params = { patterns: [{ urlPattern: h.ordinary + '/updated' }] };
  (await h.scope('Fetch.enable', params))({});
  assert.throws(() => previous({}), /slicc: refused/);
  const gate = h.delay(),
    pending = h.commit(h.seal('moved'));
  await gate.entered.promise;
  h.frames.set(h.targetId, h.seal('replacement'));
  gate.resume.resolve();
  await pending;
  assert.equal(h.wire.length, 0);
  assert.equal(await h.policy.event(h.pause('moved')), null);
  await h.commit(h.seal('replacement'));
  assert.deepEqual(h.wire.at(-1), [
    'Fetch.enable',
    {
      patterns: [
        { urlPattern: h.ordinary + '/updated', requestStage: 'Request', resourceType: 'Document' },
      ],
    },
    'page',
  ]);
});

for (const explicit of [false, true])
  test(
    'client subscription outlives the error loader; explicit re-enable: ' + explicit,
    async () => {
      const failed = 'https://seven.sliccy.ai/fixture',
        ordinary = 'https://ordinary.test',
        sid = 'page',
        targetId = 'T';
      let root = {
        id: 'top',
        loaderId: 'sealed',
        url: 'chrome-error://chromewebdata/',
        unreachableUrl: failed,
      };
      const frames = new Map([[targetId, root]]),
        wire = [];
      const reader = {
        send: async (method) =>
          method === 'Page.getFrameTree'
            ? { frameTree: { frame: root } }
            : { targetInfo: { type: 'page', attached: true, targetId, url: failed } },
      };
      const fetch = recoveryFetch(
        engine(),
        {
          send: async (...args) => {
            wire.push(args);
            return {};
          },
        },
        reader,
        frames,
        new Map([
          [sid, targetId],
          ['reattached', targetId],
        ]),
        () => {},
        undefined,
        false,
        new Map([['observer', { targetId }]])
      );
      const patterns = { patterns: [{ urlPattern: '*' }], handleAuthRequests: true };
      const start = await fetch.command('Fetch.enable', patterns, sid);
      assert.equal(start.forward.patterns[0].resourceType, 'Document');
      start({});
      const pause = (requestId, url, type = 'Document') => ({
        sessionId: sid,
        method: 'Fetch.requestPaused',
        params: {
          frameId: 'top',
          requestId,
          networkId: requestId + '-net',
          resourceType: type,
          request: { method: 'GET', url, headers: {} },
        },
      });
      const first = pause('first', ordinary + '/first'),
        retired = pause('old', ordinary + '/buffered');
      fetch.published(await fetch.event(first));
      fetch.published(await fetch.event(retired));
      (await fetch.command('Fetch.fulfillRequest', { requestId: 'first', responseCode: 200 }, sid))(
        {}
      );
      root = { id: 'top', loaderId: 'ordinary', url: first.params.request.url };
      frames.set(targetId, root);
      if (explicit) assert.deepEqual((await fetch.command('Fetch.enable', patterns, sid))({}), {});
      assert.equal(
        await fetch.event({
          method: 'Page.frameNavigated',
          sessionId: sid,
          params: { frame: root },
        }),
        undefined
      );
      assert.deepEqual(wire, explicit ? [] : [['Fetch.enable', patterns, sid]]);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'old' }, sid),
        /slicc: refused/
      );
      const hidden = pause('private', failed + '?hop', 'Fetch');
      assert.equal(await fetch.event(hidden), null);
      assert.equal(wire.at(-1)[1].requestId, 'private');
      await assert.rejects(
        fetch.command('Fetch.fulfillRequest', { requestId: 'private', responseCode: 201 }, sid),
        /slicc: refused/
      );
      const second = pause('second', ordinary + '/second');
      assert.equal(await fetch.event(second), undefined);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'second' }, sid),
        /slicc: refused/
      );
      fetch.published(second);
      for (const bad of [
        { url: failed },
        { url: 'http://[' },
        { headers: [{ name: 'Bad Key', value: 'fixture' }] },
      ])
        await assert.rejects(
          fetch.command('Fetch.continueRequest', { requestId: 'second', ...bad }, sid),
          /slicc: refused/
        );
      assert.equal(
        await fetch.command(
          'Fetch.continueRequest',
          {
            requestId: 'second',
            url: ordinary + '/overridden',
            headers: [{ name: 'X-Fake', value: 'fixture' }],
          },
          sid
        ),
        undefined
      );
      const id = second.params.networkId;
      const body = () => fetch.command('Network.getResponseBody', { requestId: id }, sid);
      const event = (url) => ({
        sessionId: sid,
        method: 'Network.responseReceived',
        params: { requestId: id, response: { url } },
      });
      await assert.rejects(body(), /slicc: refused/);
      assert.equal(await fetch.event(event(ordinary + '/actual')), undefined);
      assert.equal(await body(), undefined);
      assert.equal(
        await fetch.event({
          sessionId: sid,
          method: 'Network.requestWillBeSent',
          params: {
            requestId: id,
            request: { url: failed },
            redirectResponse: { url: ordinary + '/actual' },
          },
        }),
        null
      );
      assert.equal(await fetch.event(event(failed)), null);
      const late = pause('redirect-pause', ordinary + '/after');
      late.params.networkId = id;
      assert.equal(await fetch.event(late), null);
      await assert.rejects(
        fetch.command('Fetch.continueRequest', { requestId: 'redirect-pause' }, sid),
        /slicc: refused/
      );
      await assert.rejects(body(), /slicc: refused/);
      assert.equal(await fetch.command('Fetch.disable', {}, sid), undefined);
      await fetch.event({ method: 'Target.detachedFromTarget', params: { sessionId: sid } });
      await assert.rejects(
        fetch.command('Network.getResponseBody', { requestId: id }, 'reattached'),
        /slicc: refused/
      );
    }
  );
