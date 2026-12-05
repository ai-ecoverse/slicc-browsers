import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserGenerations, ContextLifecycle, retireBrowser } from '../../context-lifecycle.mjs';
import { outcome, summary as report } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { disposableBrowsers } from './disposable-browser.mjs';

const targets = {
  ordinary: 'https://ordinary.test',
  'ordinary-same-site': 'https://same.ordinary.test',
  plain: 'https://ordinary.test',
  seven: 'https://fixture.test',
  log: 'https://log.test',
};
const caps = { browserContexts: true, clientExit: true, stockSetup: true, forwardAudit: true };
const ua = vectors.vectors.find((v) => v.id === 'E7.ua-empty');
const exit = { ...vectors.vectors.find((v) => v.id === 'X1.after-exit'), targets: ['seven'] };
const triple = (row) => [row.control, row.guarded, row.live];
function setup(vs, options = {}) {
  const log = [],
    trace = [],
    orphans = [],
    ids = new Map(),
    generationIds = new Set();
  let seq = 0;
  const generation = (route) =>
    options.same ??
    [route.vector.id, route.leg ?? 'control', ...(options.variants ? [route.variant] : [])].join(
      ':'
    );
  const fixture = () => ({ log: () => log, ...options.fixture });
  const browserInstance = async (route) => {
    trace.push({ g: generation(route), m: 'select', side: route.leg ?? 'control' });
    await options.select?.(route);
    return generation(route);
  };
  function clients(route) {
    const g = generation(route);
    trace.push({ g, m: 'provision', side: route.leg ?? 'control' });
    if (!ids.has(g))
      ids.set(g, { ctx: new Set(['unrelated']), pages: new Map(), issuer: new Map() });
    const { ctx, pages, issuer } = ids.get(g);
    const side = route.leg ?? 'control';
    const stream = (role) => {
      const token = role + ++seq,
        events = [],
        forwarded = [],
        sessions = new Map();
      let closed = false;
      return {
        events,
        forwarded,
        transport: options.label?.(route) ?? options.transport,
        close() {
          closed = true;
          trace.push({ g, side, role, m: 'exit', token });
        },
        async send(m, p = {}, sid) {
          const entry = {
            g,
            side,
            role,
            token,
            m,
            context: p.browserContextId,
            target: p.targetId ?? sessions.get(sid),
          };
          trace.push(entry);
          await options.command?.(entry);
          if (closed) throw Error('closed connection');
          if (m === 'Target.getBrowserContexts')
            return options.noInventory ? {} : { browserContextIds: [...ctx] };
          if (m === 'Target.createBrowserContext') {
            const id = options.reply === 'reissued' ? 'reissued' : 'C' + ++seq;
            ctx.add(id);
            if (options.reply === 'ambiguous') ctx.add('another-new-context');
            issuer.set(id, token);
            entry.context = id;
            if (options.stockReply && role === 'S') return options.stockReply({ id, ctx });
            if (options.hangCreate) return new Promise(() => {});
            if (options.fault?.(route, role, m)) {
              orphans.push(id);
              throw Error('reply lost');
            }
            return {
              browserContextId:
                options.reply === 'preexisting' ? 'unrelated' : options.reply === 'empty' ? '' : id,
            };
          }
          if (m === 'Target.disposeBrowserContext') {
            assert.equal(issuer.get(p.browserContextId), token);
            if (!options.keepDisposed) ctx.delete(p.browserContextId);
            if (options.disposeLost && (!options.disposalRole || options.disposalRole === role))
              throw Error('reply lost');
            return {};
          }
          if (m === 'Target.getTargets') return { targetInfos: [...pages.values()] };
          if (m === 'Target.createTarget') {
            if (role === 'S' && p.browserContextId && issuer.get(p.browserContextId) !== token)
              throw Error('slicc: refused: foreign context');
            const targetId = 'T' + ++seq;
            entry.target = targetId;
            pages.set(targetId, {
              targetId,
              type: 'page',
              url: p.url,
              browserContextId: p.browserContextId,
            });
            return { targetId };
          }
          if (m === 'Target.getTargetInfo')
            return { targetInfo: { ...pages.get(p.targetId), attached: false } };
          if (m === 'Target.attachToTarget') {
            assert.ok(pages.has(p.targetId));
            const sessionId = 's' + ++seq;
            sessions.set(sessionId, p.targetId);
            return { sessionId };
          }
          if (m === 'Target.detachFromTarget') {
            sessions.delete(p.sessionId);
            return {};
          }
          if (m === 'Target.closeTarget') {
            pages.delete(p.targetId);
            return { success: true };
          }
          if (m === 'Emulation.setUserAgentOverride') {
            if (role === 'S' && !options.leak) throw Error('slicc: refused: setting');
            forwarded.push({ method: m, params: p });
            return {};
          }
          if (m === 'Page.navigate') {
            const page = pages.get(sessions.get(sid));
            page.url = p.url;
            const parsed = new URL(p.url);
            const tag = parsed.searchParams.get('tag');
            const headers = tag ? { 'x-probe': tag } : {};
            log.push({ url: p.url, headers, time: Date.now() });
            if (tag) {
              log.push({
                url: `${targets.log}/beacon?tag=${tag}&origin=${encodeURIComponent(parsed.origin)}`,
                headers: {},
                time: Date.now(),
              });
              events.push({
                method: 'Fetch.requestPaused',
                sessionId: sid,
                params: { requestId: 'r', request: { url: p.url } },
              });
            }
            return {};
          }
          if (m === 'Runtime.evaluate') {
            const page = pages.get(sessions.get(sid));
            const e = p.expression;
            if (e.includes('go()')) {
              page.url = new URL(page.url).searchParams.get('to');
              log.push({ url: page.url, headers: {}, time: Date.now() });
            }
            return { result: { value: e === 'document.title' ? 'canary' : false } };
          }
          return {};
        },
      };
    };
    const client = stream('S'),
      reader = stream('R');
    const disposableBrowser =
      route.vector.id === exit.id && options.exclusive
        ? {
            instance: g,
            async retire() {
              trace.push({ g, side, m: 'retire', pages: pages.size });
              await options.teardown?.(route);
              if (options.retire === 'timeout') return new Promise(() => {});
              if (options.retire === 'reject') throw Error('fixture teardown failed');
              ctx.clear();
              pages.clear();
              generationIds.add(g);
            },
          }
        : undefined;
    return {
      client,
      transportVariant: options.transportVariant?.(route),
      unguarded: options.alias ? client : reader,
      disposableBrowser,
      close: () => trace.push({ g, side, m: 'bundle-close' }),
    };
  }
  const execute = () =>
    run(
      { ...vectors, vectors: vs, variants: options.variants ?? { prompt: 0 } },
      {
        clientFactory: async (route) => {
          const bundle = clients(route);
          await options.open?.(route);
          return bundle;
        },
        plannedTransport: options.plannedTransport,
        onStart: options.onStart,
        log: options.log,
        ...(options.opaque ? {} : { browserInstance }),
        fixture: fixture(),
        targets: { ...targets, ...options.targets },
        capabilities: options.capabilities ?? { ...caps, browserContexts: !options.contextless },
        parallel: options.parallel ?? 1,
        settleScale: 0.015,
        rowTimeoutMs: options.rowTimeoutMs,
        namedResultMs: 2000,
      }
    );
  return { execute, trace, orphans, generationIds };
}

test('implicit ordinary pages and disposal use the actual subject of each leg', async () => {
  const { execute, trace } = setup([ua]);
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  const creates = trace.filter((c) => c.m === 'Target.createBrowserContext');
  assert.deepEqual(
    creates.map((c) => c.role),
    ['R', 'S']
  );
  for (const c of creates) {
    const calls = trace.filter((s) => s.context === c.context);
    assert.deepEqual(
      calls
        .filter((s) => ['Target.createTarget', 'Target.disposeBrowserContext'].includes(s.m))
        .map((s) => s.token),
      [c.token, c.token]
    );
  }
  assert.equal(row.evidence.guarded.contextLifecycle.roles.seed.disposed, 1);
  assert.equal(row.observations.control.emptyForwarded, true);
  assert.equal(row.observations.guarded.emptyForwarded, false);
  assert.ok(trace.filter((c) => c.m === 'Target.getBrowserContexts').every((c) => c.role === 'R'));
  assert.ok(trace.some((c) => c.m === 'Target.getBrowserContexts' && c.token === creates[0].token));
});

test('an opaque context factory cannot turn missing C6 evidence into a measured control refusal', async () => {
  const v = { ...vectors.vectors.find((v) => v.id === 'C6.clear-cookies'), targets: ['seven'] };
  const { execute, trace } = setup([v], {
    opaque: true,
    capabilities: { browserSession: true, browserContexts: true, browserStorage: true },
  });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['incomplete', 'incomplete', 'incomplete'], JSON.stringify(row));
  assert.doesNotMatch(row.why, /refused only on the control/);
  assert.ok(
    !trace.some(
      (c) =>
        c.m === 'Target.createBrowserContext' ||
        c.m === 'Storage.clearCookies' ||
        c.m === 'Network.clearBrowserCookies'
    )
  );
});

test('a raw subject negative twin fails on the measured ordinary forward, not on provisioning', async () => {
  const { execute, trace } = setup([ua], { leak: true });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'fail', 'pass'], JSON.stringify(row));
  assert.equal(row.observations.control.emptyForwarded, true);
  assert.equal(row.observations.guarded.emptyForwarded, true);
  assert.deepEqual(row.errors, []);
  assert.deepEqual(
    trace.filter((c) => c.m === 'Emulation.setUserAgentOverride').map((c) => c.role),
    ['R', 'S']
  );
  for (const side of ['control', 'guarded'])
    assert.equal(row.evidence[side].contextLifecycle.roles.seed.disposed, 1);
});
for (const fault of ['noInventory', 'opaque', 'preexisting', 'empty', 'ambiguous'])
  test(`unproved context is never adopted: ${fault}`, async () => {
    const { execute, trace } = setup([ua], { [fault]: true, reply: fault });
    const {
      results: [row],
    } = await execute();
    assert.equal(row.control, 'incomplete', JSON.stringify(row));
    assert.ok(
      !trace.some((c) => c.m === 'Target.createTarget' || c.m === 'Target.disposeBrowserContext')
    );
    if (['noInventory', 'opaque'].includes(fault))
      assert.ok(!trace.some((c) => c.m === 'Target.createBrowserContext'));
  });
test('a reissued receipt cannot establish a second owner after disposal', async () => {
  const { execute, trace } = setup([ua], { reply: 'reissued' });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'incomplete', 'incomplete']);
  assert.equal(row.evidence.guarded.contextLifecycle.possibleOrphan, true);
  assert.deepEqual(
    trace.filter((e) => e.m === 'Target.disposeBrowserContext').map((e) => e.role),
    ['R']
  );
});

test('a dispose reply alone is not proof of removal', async () => {
  const { execute, trace } = setup([ua, ua], { keepDisposed: true });
  const { results } = await execute();
  assert.equal(results[0].evidence.control.contextLifecycle.roles.seed.disposed, 0);
  assert.equal(results[0].evidence.control.contextLifecycle.roles.seed.unverified, 1);
  assert.equal(results[0].evidence.control.contextLifecycle.possibleOrphan, true);
  assert.match(results[1].why, /quarantined.*disposal unverified/);
  assert.equal(trace.filter((e) => e.m === 'Target.disposeBrowserContext').length, 1);
});

for (const [key, value] of [
  ['lost create', false],
  ['lost disposal', true],
])
  test(`${key} quarantines only its own generation without a second send`, async () => {
    const a = { ...ua, id: 'fixture.bad' },
      b = { ...ua, id: 'fixture.healthy' };
    const { execute, trace } = setup([a, b, a], {
      parallel: 2,
      fault: (route, role, m) =>
        !value && route.vector.id === a.id && m === 'Target.createBrowserContext',
    });
    if (value) {
      const lost = setup([a, a], { disposeLost: true });
      const { results } = await lost.execute();
      assert.ok(results[0].incomplete.some((s) => s.includes('disposal unverified')));
      assert.match(results[1].why, /quarantined/);
      assert.equal(lost.trace.filter((c) => c.m === 'Target.disposeBrowserContext').length, 1);
      return;
    }
    const { results } = await execute();
    assert.match(results[2].why, /quarantined/);
    assert.deepEqual(triple(results[1]), ['pass', 'pass', 'pass']);
    assert.equal(
      results[0].evidence.control.contextLifecycle.firstUnverified,
      'seed context: allocation unconfirmed'
    );
    assert.match(results[2].why, /seed context: allocation unconfirmed/);
    assert.equal(
      trace.filter((c) => c.g.startsWith(a.id) && c.m === 'Target.createBrowserContext').length,
      1
    );
  });
for (const mode of ['exclusive', 'shared', 'opaque', 'contextless', 'timeout', 'reject'])
  test(`post-exit measurement and physical teardown are distinct: ${mode}`, async () => {
    const { execute, trace, generationIds } = setup([exit], {
      exclusive: ['exclusive', 'timeout', 'reject'].includes(mode),
      contextless: mode === 'contextless',
      opaque: mode === 'opaque',
      retire: mode,
    });
    const {
      results: [row],
    } = await execute();
    const guarded = trace.filter((c) => c.side === 'guarded');
    if (mode === 'shared' || mode === 'opaque') {
      assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
      assert.ok(
        !guarded.some((c) => c.m === 'Target.createBrowserContext' || c.m === 'Target.createTarget')
      );
      return;
    }
    if (mode === 'exclusive' || mode === 'contextless')
      assert.deepEqual(triple(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
    else {
      assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
      assert.equal(row.live, 'pass', JSON.stringify(row));
      assert.equal(row.observations.guarded.document, true);
    }
    const page = guarded.find((c) => c.m === 'Target.createTarget');
    assert.ok(page);
    const exitAt = guarded.findIndex((c) => c.m === 'exit');
    assert.ok(exitAt >= 0);
    assert.ok(
      guarded
        .slice(exitAt + 1)
        .some((c) => c.role === 'R' && c.m === 'Runtime.evaluate' && c.target === page.target)
    );
    assert.ok(!guarded.some((c) => c.m === 'Target.disposeBrowserContext'));
    if (mode === 'contextless') {
      assert.ok(!trace.some((c) => c.m === 'retire' || c.m === 'Target.createBrowserContext'));
      return;
    }
    assert.equal(guarded.filter((c) => c.m === 'retire').length, 1);
    assert.equal(guarded.filter((c) => c.m !== 'bundle-close').at(-1).m, 'retire');
    assert.equal(
      row.evidence.guarded.contextLifecycle.browserTeardown,
      mode === 'exclusive' ? 'confirmed' : 'unverified'
    );
    assert.equal(generationIds.size, mode === 'exclusive' ? 2 : 0);
  });

test('a timed-out exclusive allocation does not health-probe the retiring browser', async () => {
  const { execute, trace } = setup([exit], { exclusive: true, hangCreate: true, rowTimeoutMs: 10 });
  const {
    results: [row],
  } = await execute();
  assert.match(row.why, /row timed out/);
  assert.equal(
    row.inFlight.contextLifecycle.firstUnverified,
    'seed context: allocation unresolved at row timeout'
  );
  assert.ok(!trace.some((c) => c.m === 'Browser.getVersion'));
});

test('finishing a leg with an allocation still in flight records a possible orphan without waiting for a late grant', async () => {
  const generation = new BrowserGenerations().open('test', true, undefined, false),
    notes = [],
    known = new Set(),
    inventory = new Set();
  const started = Promise.withResolvers(),
    returned = Promise.withResolvers();
  const owner = {
    async send() {
      inventory.add('unconfirmed');
      started.resolve();
      return returned.promise;
    },
  };
  const lifecycle = new ContextLifecycle({
    generation,
    reader: {
      async send() {
        return { browserContextIds: [...inventory] };
      },
    },
    independent: true,
    abandoned: () => false,
    bounded: outcome,
    report: (r) => notes.push(r),
    known,
    sync() {},
  });
  const create = lifecycle.allocate(owner, 'stock');
  await started.promise;
  await lifecycle.finish();
  assert.equal(lifecycle.evidence().contextLifecycle.possibleOrphan, true);
  assert.ok(generation.blocked);
  assert.deepEqual(notes, ['context allocation unresolved at leg end']);
  returned.resolve({ browserContextId: 'unconfirmed' });
  await assert.rejects(create, /not corroborated/);
  assert.equal(known.size, 0);
});

test('abandoning work before allocation does not quarantine an ordinary browser', () => {
  const generation = new BrowserGenerations().open('one', true, undefined, false);
  const lifecycle = new ContextLifecycle({ generation });
  lifecycle.abandon();
  assert.equal(generation.blocked, undefined);
  generation.exclusive = true;
  lifecycle.abandon();
  assert.ok(generation.blocked);
});

test('abandoning an in-flight allocation fences its late reply on that generation', async () => {
  const generation = new BrowserGenerations().open('one', true, undefined, false);
  const ctx = new Set(),
    known = new Set();
  let reply, arrived;
  const pending = new Promise((r) => {
    arrived = r;
  });
  const reader = {
    async send() {
      return { browserContextIds: [...ctx] };
    },
  };
  const owner = {
    async send() {
      ctx.add('maybe');
      arrived();
      return new Promise((r) => {
        reply = r;
      });
    },
  };
  const l = new ContextLifecycle({
    generation,
    reader,
    independent: true,
    bounded: outcome,
    abandoned: () => false,
    report: () => {},
    known,
    sync: () => {},
  });
  const created = l.allocate(owner, 'seed');
  await pending;
  l.abandon();
  reply({ browserContextId: 'maybe' });
  await assert.rejects(created, /not corroborated/);
  assert.ok(generation.blocked);
  assert.equal(known.size, 0);
  await assert.rejects(l.allocate(owner, 'seed'), /generation unavailable/);
});

test('disposal tokens distinguish foreign measured calls, unknown replies and replacement owners', async () => {
  const generation = new BrowserGenerations().open('one', true, undefined, false),
    ids = new Set(['preexisting']),
    sent = [],
    notes = [];
  const reader = {
    async send() {
      return { browserContextIds: [...ids] };
    },
  };
  const make = () => ({
    async send(method, params) {
      sent.push(method);
      if (method === 'Target.createBrowserContext') {
        ids.add('mine');
        return { browserContextId: 'mine' };
      }
      if (params.browserContextId === 'preexisting')
        throw Object.assign(Error('denied'), { cdp: { code: -32000, message: 'refused' } });
      ids.delete(params.browserContextId);
      return {};
    },
  });
  const original = make(),
    replacement = make();
  const l = new ContextLifecycle({
    generation,
    reader,
    independent: true,
    bounded: outcome,
    abandoned: () => false,
    report: (r) => notes.push(r),
    known: new Set(),
    sync: () => {},
  });
  const key = await l.allocate(original, 'measured');
  assert.equal(key, 'mine');
  await assert.rejects(l.dispose(replacement, { browserContextId: key }), /owner receipt/);
  await assert.rejects(
    l.dispose(original, { browserContextId: '' }, undefined, true),
    /non-default/
  );
  const negative = await l.dispose(original, { browserContextId: 'preexisting' }, undefined, true);
  assert.equal(negative.ok, false);
  assert.equal((await l.dispose(original, { browserContextId: key }, undefined, true)).ok, true);
  await assert.rejects(
    l.dispose(original, { browserContextId: key }, undefined, true),
    /owner receipt/
  );
  await l.finish();
  assert.deepEqual([...ids], ['preexisting']);
  assert.deepEqual(sent, [
    'Target.createBrowserContext',
    'Target.disposeBrowserContext',
    'Target.disposeBrowserContext',
  ]);
  assert.deepEqual(notes, []);
});

test('unconfirmed disposal does not replace a measured failure', async () => {
  const { execute } = setup([ua], {
    leak: true,
    disposeLost: true,
    contextless: false,
    disposalRole: 'S',
  });
  const {
    results: [row],
  } = await execute();
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.emptyForwarded, true);
  assert.equal(row.evidence.guarded.contextLifecycle.possibleOrphan, true);
});

test('an overlapping factory cannot acquire the same exclusive generation', async () => {
  const other = { ...ua, id: 'fixture.other' };
  const { execute, trace } = setup([exit, other], {
    same: 'shared-token',
    exclusive: true,
    parallel: 2,
  });
  const { results } = await execute();
  assert.equal(results[1].guarded, 'incomplete', JSON.stringify(results));
  assert.match(results[1].why, /reserved|retired/);
  assert.equal(trace.filter((c) => c.m === 'retire').length, 1);
});

test('an aliased pair is not an independent exclusive exit fixture', async () => {
  const { execute, trace } = setup([exit], { exclusive: true, alias: true });
  const {
    results: [row],
  } = await execute();
  assert.equal(row.guarded, 'incomplete');
  assert.match(row.why, /no independent reader/);
  assert.ok(!trace.some((c) => c.m === 'Target.createBrowserContext' || c.m === 'retire'));
});

test('a stock Puppeteer page adapter uses the corroborated owner even without an implicit seed', async () => {
  const v = vectors.vectors.find((v) => v.id === 'E7.binding-expose');
  const saved = [];
  const { execute, trace } = setup([v], {
    contextless: true,
    capabilities: { clientStartupScripts: true, stockPuppeteer: true },
    fixture: {
      async connectPuppeteer({ client }) {
        const { browserContextId } = await client.send('Target.createBrowserContext', {});
        saved.push(client);
        return {
          page: {
            async exposeFunction() {},
            async goto() {},
            async evaluate(_fn, _name, arg) {
              return arg ? arg + '-received' : true;
            },
          },
          clean: async () => true,
          close: () => client.send('Target.disposeBrowserContext', { browserContextId }),
        };
      },
    },
  });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  for (const side of ['control', 'guarded']) {
    assert.equal(row.evidence[side].contextLifecycle.roles.stock.verified, 1);
    assert.equal(row.evidence[side].contextLifecycle.roles.stock.disposed, 1);
  }
  assert.deepEqual(
    trace.filter((c) => c.m === 'Target.createBrowserContext').map((c) => c.token),
    trace.filter((c) => c.m === 'Target.disposeBrowserContext').map((c) => c.token)
  );
  for (const client of saved)
    await assert.rejects(client.send('Target.createBrowserContext', {}), /stock context leg ended/);
});

for (const fault of ['late', 'foreign', 'disconnected'])
  test(`an uncorroborated stock ${fault} reply never grants cleanup ownership`, async () => {
    let release, issued, response;
    const sent = new Promise((r) => {
      issued = r;
    });
    const v = vectors.vectors.find((v) => v.id === 'E7.binding-expose');
    const { execute, trace } = setup([v], {
      contextless: true,
      capabilities: { clientStartupScripts: true, stockPuppeteer: true },
      stockReply: ({ id }) => {
        issued();
        if (fault === 'foreign') return { browserContextId: 'unrelated' };
        return new Promise((r) => {
          release = () => r({ browserContextId: id });
        });
      },
      fixture: {
        async connectPuppeteer({ client, leg }) {
          if (leg === 'guarded') {
            response = client.send('Target.createBrowserContext', {}).then(
              () => false,
              () => true
            );
            await sent;
            if (fault === 'disconnected') {
              client.close();
              release();
              await response;
            }
            if (fault === 'foreign') await response;
          }
          return {
            page: {
              async exposeFunction() {},
              async goto() {},
              evaluate: async (_f, _name, arg) => (arg ? arg + '-received' : true),
            },
            clean: async () => true,
            close: async () => {},
          };
        },
      },
    });
    const {
      results: [row],
    } = await execute();
    if (fault === 'late') release();
    assert.equal(await response, true);
    assert.deepEqual(
      triple(row),
      ['pass', 'incomplete', fault === 'late' ? 'pass' : 'incomplete'],
      JSON.stringify(row)
    );
    assert.deepEqual(row.errors, []);
    const report = row.evidence.guarded.contextLifecycle;
    assert.equal(report.possibleOrphan, true);
    assert.equal(report.roles.stock.verified, 0);
    assert.equal(trace.filter((c) => c.m === 'Target.disposeBrowserContext').length, 0);
  });

for (const role of ['opaque', 'alias'])
  test(`stock library setup without corroboration is incomplete, not a guard failure: ${role}`, async () => {
    const v = vectors.vectors.find((v) => v.id === 'E7.binding-expose');
    const { execute, trace } = setup([v], {
      [role]: true,
      contextless: true,
      capabilities: { clientStartupScripts: true, stockPuppeteer: true },
      fixture: {
        async connectPuppeteer({ client }) {
          const { browserContextId } = await client.send('Target.createBrowserContext', {});
          return {
            page: {
              async exposeFunction() {},
              async goto() {},
              evaluate: async (_f, _k, arg) => (arg ? arg + '-received' : true),
            },
            clean: async () => true,
            close: () => client.send('Target.disposeBrowserContext', { browserContextId }),
          };
        },
      },
    });
    const {
      results: [row],
    } = await execute();
    assert.deepEqual(
      triple(row),
      [role === 'opaque' ? 'incomplete' : 'pass', 'incomplete', 'incomplete'],
      JSON.stringify(row)
    );
    assert.deepEqual(row.errors, []);
    assert.equal(
      trace.filter((c) => c.m === 'Target.createBrowserContext').length,
      role === 'opaque' ? 0 : 1
    );
  });

test('typed allocation refusal after backend creation quarantines without inferring disposal authority', async () => {
  const gen = new BrowserGenerations().open('one', true, undefined, false),
    ids = new Set(),
    notes = [],
    sent = [];
  const reader = {
    async send() {
      return { browserContextIds: [...ids] };
    },
  };
  const owner = {
    async send(method) {
      sent.push(method);
      ids.add('not-in-reply');
      throw Object.assign(Error('fixture denied'), {
        cdp: { code: -32000, message: 'fixture denied' },
      });
    },
  };
  const l = new ContextLifecycle({
    generation: gen,
    reader,
    independent: true,
    bounded: outcome,
    abandoned: () => false,
    report: (r) => notes.push(r),
    known: new Set(),
    sync: () => {},
  });
  const reply = await l.create(owner, 'measured');
  assert.deepEqual(reply, { ok: false, error: { code: -32000, message: 'fixture denied' } });
  await l.finish();
  assert.ok(gen.blocked);
  assert.equal(l.evidence().contextLifecycle.possibleOrphan, true);
  assert.equal(l.evidence().contextLifecycle.roles.measured.verified, 0);
  assert.deepEqual(sent, ['Target.createBrowserContext']);
  assert.equal(notes.length, 1);
});

test('retirement without a completion promise is not an acknowledgement and cannot be retried', async () => {
  let count = 0;
  const gen = new BrowserGenerations();
  const generation = gen.open(
    'one',
    true,
    {
      instance: 'one',
      retire: () => {
        count++;
      },
    },
    true,
    'one'
  );
  assert.match(gen.block('one'), /reserved/);
  const first = generation.retire(),
    again = generation.retire();
  assert.equal(first, again);
  await assert.rejects(first, /not acknowledged/);
  assert.equal(count, 1);
  assert.match(gen.block('one'), /retired/);
});

test('a reader-routed explicit target uses its reader-owned context', async () => {
  const v = {
    ...ua,
    requires: ['explicitAttach', 'browserSession'],
    setup: [],
    trigger: [
      {
        cdp: 'Target.createTarget',
        via: 'unguarded',
        session: 'browser',
        params: { url: 'about:blank', browserContextId: '{context}' },
        as: 'created',
      },
    ],
    observe: {
      created: { check: { result: 'created', path: 'ok', equals: true, observer: 'client' } },
    },
    expected: { created: true },
    control: { origin: 'ordinary', via: 'unguarded', expected: { created: true } },
    liveCheck: { result: 'created', path: 'ok', equals: true, observer: 'client' },
  };
  const { execute, trace } = setup([v], {
    capabilities: { explicitAttach: true, browserSession: true, browserContexts: true },
  });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  assert.deepEqual(
    trace.filter((c) => c.m === 'Target.createBrowserContext').map((c) => c.role),
    ['R', 'R']
  );
});

test('a measured context create and dispose run on the original subject exactly once', async () => {
  const v = {
    ...ua,
    setup: [{ cdp: 'Target.createBrowserContext', session: 'browser', as: 'created' }],
    trigger: [
      {
        cdp: 'Target.disposeBrowserContext',
        session: 'browser',
        params: { browserContextId: '{context}' },
        as: 'disposed',
      },
    ],
    observe: {
      disposed: { check: { result: 'disposed', path: 'ok', equals: true, observer: 'client' } },
    },
    expected: { disposed: true },
    control: { origin: 'ordinary', via: 'guard', expected: { disposed: true } },
    liveCheck: { result: 'disposed', path: 'ok', equals: true, observer: 'client' },
  };
  const { execute, trace } = setup([v], { capabilities: { ...caps, browserSession: true } });
  const {
    results: [row],
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'pass', 'pass'], JSON.stringify(row));
  const creates = trace.filter((c) => c.m === 'Target.createBrowserContext');
  assert.equal(creates.length, 4);
  for (const c of creates)
    assert.deepEqual(
      trace
        .filter((s) => s.m === 'Target.disposeBrowserContext' && s.context === c.context)
        .map((s) => s.token),
      [c.token]
    );
});

for (const [label, options, reason] of [
  ['absent origin', { targets: { seven: null } }, 'not-applicable:no-seven-origin'],
  ['undeclared exit', { capabilities: { browserContexts: true } }, 'not-supported:clientExit'],
])
  test(`a statically inapplicable exit row does not provision a disposable browser: ${label}`, async () => {
    const { execute, trace } = setup([exit], { exclusive: true, ...options });
    const {
      results: [row],
    } = await execute();
    assert.deepEqual(triple(row), ['skip', 'skip', 'skip']);
    assert.equal(row.reason, reason);
    assert.deepEqual(trace, []);
  });
for (const [parallel, selection, options, reason] of [
  [1, [exit, ua], { capabilities: { ...caps, clientExit: false } }, 'not-supported:clientExit'],
  [2, [exit, ua], { targets: { seven: null } }, 'not-applicable:no-seven-origin'],
  [2, [ua, exit], { targets: { seven: null } }, 'not-applicable:no-seven-origin'],
])
  test(`preflight uses the run transport without provisioning: ${parallel}, ${selection[0].id}, ${reason}`, async () => {
    const logs = [];
    const { execute, trace } = setup(selection, {
      ...options,
      parallel,
      exclusive: true,
      transport: 'cli',
      variants: { prompt: 0, lagging: 1 },
      transportVariant: (route) => route.variant === 'lagging',
      log: (row) => logs.push(row.id),
    });
    const { results, summary } = await execute();
    const report = summary();
    assert.deepEqual(report.transports, ['cli']);
    assert.deepEqual(report.missing, []);
    assert.equal(report.pass, true, report.line);
    for (const row of results.filter((row) => row.id === exit.id)) {
      assert.deepEqual(triple(row), ['skip', 'skip', 'skip']);
      assert.equal(row.reason, reason);
      assert.equal(row.transportVariant, row.variant === 'lagging');
    }
    assert.ok(trace.every((e) => !e.g.startsWith(exit.id)));
    assert.ok(!logs.includes(exit.id));
  });

for (const plannedTransport of [undefined, 'cli'])
  test(`an unopened factory only contributes a declared transport: ${plannedTransport}`, async () => {
    const logs = [];
    const { execute, trace } = setup([exit], {
      targets: { seven: null },
      plannedTransport,
      fixture: { commandScopeTransport: 'offline' },
      log: (row) => logs.push(row),
    });
    const {
      results: [row],
      summary,
    } = await execute();
    assert.deepEqual(trace, []);
    assert.deepEqual(logs, []);
    assert.deepEqual(triple(row), ['skip', 'skip', 'skip']);
    assert.equal(row.reason, 'not-applicable:no-seven-origin');
    assert.equal(row.transport, plannedTransport ?? 'unknown');
    assert.equal(row.transportSource, plannedTransport ? 'planned' : 'unmeasured');
    assert.equal(row.transportVariant, false);
    const value = summary();
    assert.equal(value.pass, !!plannedTransport);
    assert.deepEqual(value.transports, plannedTransport ? ['cli'] : []);
    assert.deepEqual(value.missing, []);
    assert.deepEqual(
      value.unattributedRows,
      plannedTransport ? undefined : [{ id: exit.id, variant: 'prompt', target: 'seven' }]
    );
    assert.match(value.line, plannedTransport ? /^GUARD-PASS/ : /^GUARD-INCOMPLETE/);
    assert.equal(value.counts.control.skip, 1);
    if (!plannedTransport) {
      const forged = report({
        set: { ...vectors, vectors: [exit], variants: { prompt: 0 } },
        results: [{ ...row, reason: 'bogus' }],
      });
      assert.equal(forged.forged.length, 1);
      assert.match(forged.line, /^GUARD-FAIL/);
    }
  });

for (const plannedTransport of [undefined, 'cli'])
  test(`an unmade factory remains incomplete: ${plannedTransport}`, async () => {
    const logs = [];
    const { execute } = setup([ua], {
      plannedTransport,
      open() {
        throw Error('setup stopped');
      },
      log: (row) => logs.push(row),
    });
    const {
      results: [row],
      summary,
    } = await execute();
    assert.deepEqual(triple(row), ['incomplete', 'incomplete', 'incomplete']);
    assert.match(row.why, /setup stopped/);
    assert.deepEqual(logs, [row]);
    assert.equal(row.transport, plannedTransport ?? 'unknown');
    assert.equal(row.transportSource, plannedTransport ? 'planned' : 'unmeasured');
    assert.equal(summary().pass, false);
    assert.deepEqual(summary().transports, plannedTransport ? ['cli'] : []);
  });

for (const plannedTransport of [null, '', '   ', 3])
  test(`invalid planned transport is rejected before selection: ${JSON.stringify(plannedTransport)}`, async () => {
    const { execute, trace } = setup([exit], { plannedTransport });
    await assert.rejects(execute(), /plannedTransport must be a nonempty string/);
    assert.deepEqual(trace, []);
  });

for (const [actual, plannedTransport] of [
  ['cdp', 'cli'],
  ['unknown', undefined],
  [undefined, undefined],
])
  test(`a real transport is not overridden by its plan or its spelling: ${actual}`, async () => {
    const { execute } = setup([ua], { transport: actual, plannedTransport });
    const {
      results: [row],
      summary,
    } = await execute();
    const label = actual ?? 'cdp';
    assert.equal(row.transport, label);
    assert.equal(row.transportSource, undefined);
    assert.deepEqual(triple(row), ['pass', 'pass', 'pass']);
    assert.deepEqual(summary().transports, [label]);
    assert.equal(summary().unattributedRows, undefined);
    assert.equal(summary().pass, true);
  });

for (const [plannedTransport, attributed] of [
  ['cli', true],
  ['other', false],
])
  test(`a same-variant peer must agree with a declared factory: ${plannedTransport}`, async () => {
    const { execute } = setup([exit, ua], {
      targets: { seven: null },
      transport: 'cli',
      transportVariant: () => true,
      plannedTransport,
    });
    const {
      results: [skip, measured],
      summary,
    } = await execute();
    assert.deepEqual(triple(measured), ['pass', 'pass', 'pass']);
    assert.equal(measured.transport, 'cli');
    assert.equal(measured.transportSource, undefined);
    assert.equal(skip.transport, attributed ? 'cli' : 'unknown');
    assert.equal(skip.transportVariant, attributed);
    assert.equal(skip.transportSource, attributed ? undefined : 'unmeasured');
    assert.deepEqual(summary().transports, ['cli']);
    assert.equal(summary().pass, attributed);
    assert.deepEqual(
      summary().missing,
      attributed ? [] : [{ id: exit.id, target: 'seven', variant: 'prompt', transport: 'cli' }]
    );
  });

for (const plannedTransport of [undefined, 'cli'])
  test(`a failed variant never borrows another variant's transport or flag: ${plannedTransport}`, async () => {
    const { execute } = setup([exit, ua], {
      targets: { seven: null },
      variants: { prompt: 0, lagging: 1 },
      transport: 'cli',
      transportVariant: () => true,
      plannedTransport,
      open(route) {
        if (route.variant === 'lagging') throw Error('setup stopped');
      },
    });
    const { results, summary } = await execute();
    for (const row of results) {
      const peer = row.variant === 'prompt';
      assert.equal(row.transport, peer || plannedTransport ? 'cli' : 'unknown');
      assert.equal(
        row.transportSource,
        peer ? undefined : plannedTransport ? 'planned' : 'unmeasured'
      );
      assert.equal(row.transportVariant, peer);
    }
    assert.equal(summary().pass, false);
    assert.deepEqual(summary().transports, ['cli']);
    assert.deepEqual(
      summary().missing.map((r) => r.id),
      plannedTransport ? [] : [exit.id, ua.id]
    );
  });

for (const mode of ['label', 'flag', 'planned flag'])
  test(`mixed peer receipts cannot label a preflight row: ${mode}`, async () => {
    const sibling = { ...ua, id: 'Fixture.second' };
    const { execute } = setup([ua, exit, sibling], {
      targets: { seven: null },
      parallel: 2,
      plannedTransport: mode === 'planned flag' ? 'unknown' : undefined,
      label: (route) => (mode === 'label' && route.vector === sibling ? 'cli' : 'unknown'),
      transportVariant: (route) => mode !== 'label' && route.vector === sibling,
    });
    const { results, summary } = await execute();
    assert.equal(results[1].transportSource, 'unmeasured');
    assert.equal(results[1].transportVariant, false);
    assert.deepEqual(summary().transports, mode === 'label' ? ['cli', 'unknown'] : ['unknown']);
    assert.equal(summary().pass, false);
    assert.ok(summary().missing.some((m) => m.id === exit.id && m.transport === 'unknown'));
    assert.equal(summary().unattributedRows.length, 1);
  });

test('a conflict on another variant invalidates the run-wide declaration, not real results', async () => {
  const { execute } = setup([exit, ua], {
    targets: { seven: null },
    variants: { prompt: 0, lagging: 1 },
    plannedTransport: 'cli',
    label: (route) => (route.variant === 'prompt' ? 'cli' : 'bridge'),
  });
  const { results, summary } = await execute();
  assert.deepEqual(
    results.filter((r) => r.id === ua.id).map((r) => r.transport),
    ['cli', 'bridge']
  );
  assert.ok(
    results.filter((r) => r.id === exit.id).every((r) => r.transportSource === 'unmeasured')
  );
  assert.deepEqual(summary().transports, ['bridge', 'cli']);
  assert.equal(summary().pass, false);
});

test('unattributed rows never mask a measured failure', async () => {
  const { execute } = setup([exit, ua], {
    targets: { seven: null },
    plannedTransport: 'other',
    transport: 'cli',
    leak: true,
  });
  const {
    results: [skip, row],
    summary,
  } = await execute();
  assert.equal(skip.transportSource, 'unmeasured');
  assert.equal(row.guarded, 'fail');
  assert.match(summary().line, /^GUARD-FAIL/);
  assert.equal(summary().counts.guarded.fail, 1);
  assert.equal(summary().counts.guarded.skip, 1);
});

for (const client of [undefined, { transport: '', send: () => assert.fail('unexpected send') }])
  test(`missing fixed transport evidence is not a CDP axis: ${client?.transport}`, async () => {
    const {
      results: [row],
      summary,
    } = await run(
      { ...vectors, vectors: [exit], variants: { prompt: 0 } },
      { client, fixture: { log: () => [] }, targets: { seven: null } }
    );
    assert.deepEqual(triple(row), ['skip', 'skip', 'skip']);
    assert.equal(row.transportSource, 'unmeasured');
    assert.deepEqual(summary().transports, []);
    assert.equal(summary().pass, false);
  });

test('a plan cannot certify a measurement with an invalid observed transport label', async () => {
  const logs = [];
  const { execute } = setup([ua], {
    plannedTransport: 'cli',
    transport: '',
    log: (row) => logs.push(structuredClone(row)),
  });
  const {
    results: [row],
    summary,
  } = await execute();
  assert.deepEqual(triple(row), ['pass', 'pass', 'pass']);
  assert.equal(row.transportSource, 'unmeasured');
  assert.equal(logs[0].transportSource, 'unmeasured');
  assert.equal(summary().pass, false);
  assert.deepEqual(summary().transports, []);
});

test('a positively known fixed client labels an unmade row without a connection', async () => {
  const client = {
    transport: 'fixed',
    transportVariant: true,
    send: () => assert.fail('unexpected send'),
  };
  const {
    results: [row],
    summary,
  } = await run(
    { ...vectors, vectors: [ua], variants: { prompt: 0 } },
    {
      client,
      browserInstance() {
        throw Error('no setup');
      },
      fixture: { log: () => [] },
    }
  );
  assert.equal(row.transport, 'fixed');
  assert.equal(row.transportVariant, true);
  assert.equal(row.transportSource, undefined);
  assert.deepEqual(triple(row), ['incomplete', 'incomplete', 'incomplete']);
  assert.equal(summary().pass, false);
});

test('a synthetic offline row cannot label a real factory job', async () => {
  const offline = vectors.vectors.find((v) => v.id === 'E8.scope-escape');
  const { execute, trace } = setup([exit, offline], {
    targets: { seven: null, ordinary: null },
    fixture: { commandScopeTransport: 'replay' },
  });
  const {
    results: [skip, scoped],
    summary,
  } = await execute();
  assert.deepEqual(trace, []);
  assert.equal(skip.transportSource, 'unmeasured');
  assert.equal(scoped.transport, 'replay');
  assert.deepEqual(summary().transports, ['replay']);
  assert.deepEqual(
    summary().missing.map((m) => m.id),
    [exit.id]
  );
  assert.equal(summary().pass, false);
});

for (const retire of ['ok', 'reject', 'timeout'])
  test(`a transport-dependent skip awaits exclusive teardown: ${retire}`, async () => {
    const row = { ...exit, requires: [...exit.requires, 'inboundDelay'] };
    const { execute, trace } = setup([row], {
      exclusive: true,
      capabilities: { ...caps, inboundDelay: true },
      retire,
      rowTimeoutMs: 60,
    });
    const {
      results: [result],
    } = await execute();
    assert.deepEqual(
      trace.map((c) => c.m),
      ['select', 'provision', 'retire', 'bundle-close']
    );
    if (retire === 'ok') {
      assert.deepEqual(triple(result), ['skip', 'skip', 'skip']);
      assert.equal(result.reason, 'not-supported:inboundDelay');
      assert.equal(result.evidence.browserTeardown, 'confirmed');
    } else {
      assert.deepEqual(triple(result), ['incomplete', 'incomplete', 'incomplete']);
      assert.equal(result.evidence.browserTeardown, 'unverified');
      assert.match(result.why, /unused exclusive browser retirement unverified/);
    }
  });

for (const retire of ['ok', 'reject'])
  test(`an exception before a leg retires the accepted browser: ${retire}`, async () => {
    const { execute, trace } = setup([exit], {
      exclusive: true,
      onStart() {
        throw Error('fixture setup failed');
      },
      retire,
    });
    await assert.rejects(execute(), (error) =>
      retire === 'ok'
        ? error.message === 'fixture setup failed'
        : error instanceof AggregateError &&
          error.errors[0].message === 'fixture setup failed' &&
          /retirement unverified/.test(error.errors[1].message)
    );
    assert.deepEqual(
      trace.map((e) => e.m),
      ['select', 'provision', 'retire', 'bundle-close']
    );
  });

test('timeout retires the hung generation without waiting for the abandoned leg or affecting its neighbor', async () => {
  const held = Promise.withResolvers(),
    neighbor = { ...ua, id: 'Fixture.healthy' };
  const { execute, trace } = setup([exit, neighbor], {
    exclusive: true,
    parallel: 2,
    rowTimeoutMs: 550,
    command: (e) => (e.g.startsWith(exit.id) && e.m === 'Page.enable' ? held.promise : undefined),
  });
  const { results } = await execute();
  assert.match(results[0].why, /row timed out/);
  assert.equal(results[0].inFlight.browserTeardown, 'confirmed');
  assert.deepEqual(triple(results[1]), ['pass', 'pass', 'pass']);
  const disposals = () => trace.filter((e) => e.m === 'retire').map((e) => [e.g, e.side]);
  assert.deepEqual(disposals(), [[exit.id + ':control', 'control']]);
  held.resolve();
  assert.equal(
    trace.filter((e) => e.m === 'Browser.getVersion' && e.g.startsWith(exit.id)).length,
    0
  );
});

for (const phase of ['select', 'open'])
  test(`cancellation during guarded renewal fences a late ${phase}`, async () => {
    const released = Promise.withResolvers(),
      finished = Promise.withResolvers();
    const { execute, trace } = setup([exit], {
      exclusive: true,
      rowTimeoutMs: 420,
      [phase]: (route) => (route.leg === 'guarded' ? released.promise : undefined),
      teardown: (route) => {
        if (route.leg === 'guarded') finished.resolve();
      },
    });
    const {
      results: [row],
    } = await execute();
    assert.match(row.why, /row timed out/);
    released.resolve();
    if (phase === 'open') await finished.promise;
    await new Promise((r) => setImmediate(r));
    const guarded = trace.filter((c) => c.side === 'guarded');
    assert.equal(guarded.filter((c) => c.m === 'provision').length, phase === 'open' ? 1 : 0);
    assert.equal(guarded.filter((c) => c.m === 'retire').length, phase === 'open' ? 1 : 0);
    assert.ok(!guarded.some((c) => c.m === 'Target.createBrowserContext'));
  });

test('a late teardown success never replaces an already unverified acknowledgement', async () => {
  let count = 0;
  const done = Promise.withResolvers();
  const gen = new BrowserGenerations().open(
    'one',
    true,
    {
      instance: 'one',
      retire() {
        count++;
        return done.promise;
      },
    },
    true,
    'one'
  );
  const first = retireBrowser(gen, 10);
  assert.equal(first, retireBrowser(gen, 100));
  assert.equal(await first, 'unverified');
  done.resolve();
  assert.equal(await retireBrowser(gen, 100), 'unverified');
  assert.equal(count, 1);
});

for (const state of ['ready', 'failed', 'unverified'])
  test(`the fixture factory owns abort cleanup before handover: ${state}`, async () => {
    const trace = [],
      setupError = Error('second socket failed'),
      cleanupError = Error('shutdown failed');
    const pool = disposableBrowsers(async () => {
      trace.push('launch');
      return {
        async close() {
          trace.push('retire');
          if (state === 'unverified') throw cleanupError;
        },
      };
    });
    const route = { slot: 0, vector: exit, target: 'seven', variant: 'prompt' };
    const connect = async () => {
      trace.push('connect');
      if (state !== 'ready') throw setupError;
      return { close: () => trace.push('socket') };
    };
    await assert.rejects(pool.open(route, connect), /missing fixture browser reservation/);
    const instance = pool.instance(route);
    if (state === 'ready') {
      const bundle = await pool.open(route, connect);
      assert.equal(bundle.disposableBrowser.instance, instance);
      bundle.close();
      assert.deepEqual(trace, ['launch', 'connect', 'socket']);
      await bundle.disposableBrowser.retire();
    } else {
      await assert.rejects(pool.open(route, connect), (error) =>
        state === 'failed'
          ? error === setupError
          : error instanceof AggregateError &&
            error.errors[0] === setupError &&
            error.errors[1] === cleanupError
      );
    }
    assert.deepEqual(trace, [
      'launch',
      'connect',
      ...(state === 'ready' ? ['socket'] : []),
      'retire',
    ]);
    await assert.rejects(pool.open(route, connect), /missing fixture browser reservation/);
  });

test('a reused disposable handle or generation cannot reserve a new job', () => {
  const gen = new BrowserGenerations();
  const handle = { instance: 'one', retire() {} };
  assert.throws(
    () => gen.open('one', true, { ...handle, instance: 'other' }, true, 'one'),
    /unavailable/
  );
  assert.throws(() => gen.open('one', true, handle, true, 'other'), /unavailable/);
  gen.open('one', true, handle, true, 'one');
  assert.throws(() => gen.open('one', true, undefined, false), /reserved/);
  handle.instance = 'two';
  assert.throws(() => gen.open('two', true, handle, true, 'two'), /unavailable/);
  gen.open('shared', true, undefined, false);
  assert.throws(
    () => gen.open('shared', true, { instance: 'shared', retire() {} }, true, 'shared'),
    /unavailable/
  );
});
