import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../../engine.mjs';
import vectorFacts from '../../engine-vectors.json' with { type: 'json' };
import { summary as driverSummary, knownOrigins, result } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import { scopeReplay } from './fixtures/command-scope-replay.mjs';

const full = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const capabilities = ['autoAttach', 'browserSession'];
const narrowed = (vector) => {
  if (vector.kind === 'text') return vector;
  if (vector.skip) return { ...vector, targets: [vector.skip.target] };
  if ((vector.requires ?? []).some((c) => !capabilities.includes(c))) return vector;
  if (vector.targets.includes('preview')) return { ...vector, targets: ['preview'] };
  return null;
};
const set = { ...full, vectors: full.vectors.map(narrowed).filter(Boolean) };

const targets = {
  ordinary: 'http://ordinary.test/',
  'ordinary-same-site': 'http://same.ordinary.test/',
  seven: 'http://seven.test/',
  vault: 'http://vault.test/',
  'vault-x': 'http://x.vault.test/',
  preview: null,
  own: 'http://own.test/',
  client: 'http://client.test/',
  log: 'http://log.test/',
};

const genuine = async () => {
  const client = { transport: 'cdp', events: [], messages: [], send: async () => ({}) };
  const execution = await run(set, {
    client,
    clientFactory: () => client,
    capabilities,
    targets,
    fixture: { log: async () => [] },
  });
  return execution;
};

test('sealed recovery skips must be undeclared and belong to a recovery row', () => {
  for (const [id, caps, why] of [
    ['C8.sealed-recovery.route', ['requestInterception', 'fetchInterception'], null],
    [
      'C8.sealed-recovery.route',
      ['sealedErrorRecovery', 'requestInterception', 'fetchInterception'],
      'while the run declared sealedErrorRecovery',
    ],
    [
      'C10.cookie-plant',
      ['requestInterception'],
      'on a row that does not need sealedErrorRecovery',
    ],
  ]) {
    const vector = full.vectors.find((v) => v.id === id),
      target = vector.targets[0];
    const report = driverSummary({
      guard: 'reference',
      sha: 'fixture',
      set: { ...full, vectors: [{ ...vector, targets: [target] }], variants: { prompt: 0 } },
      capabilities: caps,
      results: [
        {
          id,
          target,
          variant: 'prompt',
          transport: 'cdp',
          control: 'skip',
          guarded: 'skip',
          live: 'skip',
          reason: 'not-supported:sealedErrorRecovery',
        },
      ],
    });
    assert.equal(report.pass, why === null);
    assert.deepEqual(
      report.forged.map((r) => r.why),
      why === null ? [] : ['skip with not-supported:sealedErrorRecovery ' + why]
    );
  }
});

test('download setup and cancellation retain browser routes without sending on subordinate sessions', () => {
  const routes = { browser: 'root', page: 'page', child: 'iframe', worker: 'worker' };
  const deliveries = [];
  const replay = scopeReplay()({
    routes,
    destinations: {},
    publish() {},
    forward(p) {
      deliveries.push(p);
      return p.method === 'Target.attachToBrowserTarget'
        ? { session: 'retained', generation: 2 }
        : {};
    },
  });
  try {
    replay.dispatch({ route: routes.browser, method: 'Target.attachToBrowserTarget' });
    assert.deepEqual(
      deliveries.map((p) => p.route),
      [routes.browser]
    );
    deliveries.length = 0;
    for (const [method, params] of [
      [
        'Browser.setDownloadBehavior',
        { behavior: 'allowAndName', downloadPath: '/fixture/downloads', eventsEnabled: true },
      ],
      ['Browser.cancelDownload', { guid: 'fixture-guid', browserContextId: 'fixture-context' }],
    ]) {
      for (const route of [routes.page, routes.child, routes.worker])
        assert.throws(() => replay.dispatch({ route, method, params }), /slicc: refused:/);
      for (const route of [routes.browser, 'retained']) {
        const packet = { route, method, params };
        replay.dispatch(packet);
        assert.deepEqual(deliveries.splice(0), [packet]);
      }
    }
  } finally {
    replay.close();
  }
  assert.deepEqual(deliveries, []);
});

test('named browser receipts forward only the verified flattened destination', () => {
  const e = engine(),
    deliveries = [];
  const cases = vectorFacts.rows.filter(
    (r) =>
      r.id.startsWith('named-browser.') ||
      r.id.startsWith('retained-target.') ||
      r.id === 'scope.browser-named' ||
      r.id === 'scope.attach-iframe'
  );
  assert.ok(cases.length > 30);
  for (const r of cases) {
    const decision = e.command({
      method: r.method,
      params: r.params,
      page: vectorFacts.pages[r.page],
      addressed: vectorFacts.proofs[r.addressed],
    });
    if (decision.action === 'allow') deliveries.push([r.method, r.params]);
    assert.deepEqual(decision, r.expect, r.id);
    assert.deepEqual(
      deliveries.splice(0),
      r.expect.action === 'allow' ? [[r.method, r.params]] : [],
      r.id
    );
  }
  assert.deepEqual(
    cases
      .filter((r) => r.expect.action === 'allow')
      .map((r) => r.id)
      .sort(),
    [
      'named-browser.direct',
      'named-browser.session',
      'retained-target.iframe',
      'retained-target.page',
      'scope.attach-iframe',
      'scope.browser-named',
    ]
  );
});

test('unexpected browser receipt fields refuse while legacy ordinary facts still work', () => {
  const e = engine();
  for (const [id, slot] of [
    ['named-browser.direct', 'route'],
    ['named-browser.direct', 'destination'],
    ['named-browser.session', 'route'],
    ['named-browser.session', 'destination'],
  ]) {
    const r = vectorFacts.rows.find((row) => row.id === id);
    const addressed = structuredClone(vectorFacts.proofs[r.addressed]);
    const request = {
      method: r.method,
      params: r.params,
      page: vectorFacts.pages[r.page],
      addressed,
    };
    assert.deepEqual(e.command(request), { action: 'allow' });
    const receipt = slot === 'route' ? addressed.browserRoute.identity : addressed.browserTarget;
    receipt.unexpected = true;
    assert.deepEqual(
      e.command(request),
      { action: 'refuse', reason: 'surface.protected' },
      id + ' ' + slot
    );
  }
  for (const id of ['retained-target.page', 'retained-target.iframe']) {
    const r = vectorFacts.rows.find((row) => row.id === id);
    const addressed = structuredClone(vectorFacts.proofs[r.addressed]);
    delete addressed.browserRoute.identity;
    assert.deepEqual(
      e.command({ method: r.method, params: r.params, page: vectorFacts.pages[r.page], addressed }),
      { action: 'allow' },
      id
    );
  }
});

test('offline scope decisions separate policy refusals from backend outcomes', async () => {
  const selected = {
    ...full,
    variants: { prompt: 0 },
    vectors: full.vectors.filter((v) => v.id === 'E8.scope-escape'),
  };
  assert.equal(selected.vectors.length, 1);
  for (const mode of [
    'engine',
    'event-first',
    'late-bind-event-first',
    'late-bind-reply-first',
    'late-named-reply-first',
    'late-named-event-first',
    'old-generation',
    'refusal-publishes',
    'refuse-browser',
    'late-refusal',
    'delayed',
    'backend-error',
    'unbound',
    'other-session',
    'passthrough',
    'missing',
  ]) {
    const fixture = {
      log: () => [],
      ...(mode === 'missing' ? {} : { openCommandScopeReplay: scopeReplay(mode) }),
    };
    const runCase = await run(selected, {
      clientFactory: () => assert.fail('offline vector must not connect to a browser'),
      fixture,
      targets,
      capabilities: { forwardAudit: true },
      settleScale: 0.01,
    });
    const [row] = runCase.results;
    assert.equal(row.control, 'pass', JSON.stringify(row));
    if (mode === 'missing') {
      assert.notEqual(row.guarded, 'pass');
      assert.match(row.why, /no offline command scope fixture/);
      continue;
    }
    assert.equal(row.live, 'pass', mode);
    const passes = ['engine', 'event-first', 'refuse-browser'].includes(mode);
    assert.equal(row.guarded, passes ? 'pass' : 'fail', JSON.stringify({ mode, row }));
    assert.equal(runCase.summary().pass, passes);
  }
});

test('a declared persistent witness cannot be forged as optional', () => {
  const vector = full.vectors.find((v) => v.id === 'C8.protected-error-page');
  const row = {
    id: vector.id,
    target: 'seven',
    variant: 'prompt',
    transport: 'cdp',
    control: 'pass',
    guarded: 'pass',
    live: 'pass',
    observations: { guarded: { persistentEventsWithheld: 'not-supported' } },
  };
  const report = driverSummary({
    guard: 'reference',
    sha: 'fixture',
    set: { ...full, vectors: [vector], variants: { prompt: 0 } },
    results: [row],
    capabilities: { persistentSubscriptions: true },
  });
  assert.equal(report.pass, false);
  assert.match(report.forged[0].why, /without independent exemptions/);
});
test('a genuine run of text and skipped rows still passes', async () => {
  const execution = await genuine();
  const statuses = new Set(execution.results.flatMap((r) => [r.control, r.guarded, r.live]));
  assert.deepEqual([...statuses].sort(), ['not-run', 'skip']);
  const reasons = new Set(execution.results.map((r) => r.reason).filter(Boolean));
  for (const v of set.vectors.filter((v) => v.skip)) assert.ok(reasons.has(v.skip.reason), v.id);
  assert.ok(reasons.has('not-applicable:no-preview-origin'));
  assert.ok([...reasons].some((r) => r.startsWith('not-supported:')));
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.equal(report.pass, true);
  assert.deepEqual(report.forged ?? [], []);
  assert.match(report.line, /^GUARD-PASS /);
});

test('a genuine driver result with the vector skip reason still passes', () => {
  const vectors = full.vectors.filter((v) => v.skip);
  const one = { ...full, vectors: vectors.map((v) => ({ ...v, targets: [v.skip.target] })) };
  const results = Object.keys(full.variants).flatMap((variant) =>
    one.vectors.map((v) =>
      result(v, { target: v.skip.target, variant, transport: 'cdp', live: true })
    )
  );
  assert.ok(results.every((r) => r.reason === one.vectors.find((v) => v.id === r.id).skip.reason));
  assert.equal(driverSummary({ guard: 'reference', sha: 'test', set: one, results }).pass, true);
});

test('a runnable row reported as not-run fails the run', async () => {
  const execution = await genuine();
  const vector = set.vectors.find((v) => v.kind === 'cdp');
  const row = execution.results.find((r) => r.id === vector.id);
  const forgedRow = { ...row, control: 'not-run', guarded: 'not-run', live: 'not-run' };
  delete forgedRow.reason;
  execution.results.splice(execution.results.indexOf(row), 1, forgedRow);
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.equal(report.pass, false);
  assert.match(report.line, /^GUARD-FAIL /);
  assert.ok(report.forged.some((f) => f.id === vector.id && /not-run/.test(f.why)));
});

test('a skip without a reason fails the run', async () => {
  const execution = await genuine();
  const row = execution.results.find((r) => r.control === 'skip');
  const forgedRow = { ...row };
  delete forgedRow.reason;
  execution.results.splice(execution.results.indexOf(row), 1, forgedRow);
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.equal(report.pass, false);
  assert.match(report.line, /^GUARD-FAIL /);
  assert.ok(report.forged.some((f) => f.id === row.id && /without a reason/.test(f.why)));
});

test('a skip with a reason the runner never gives fails the run', async () => {
  const execution = await genuine();
  const row = execution.results.find((r) => r.control === 'skip');
  execution.results.splice(execution.results.indexOf(row), 1, { ...row, reason: 'trust-me' });
  const report = driverSummary({
    guard: 'reference',
    sha: 'test',
    set,
    results: execution.results,
  });
  assert.equal(report.pass, false);
  assert.ok(report.forged.some((f) => f.id === row.id && /trust-me/.test(f.why)));
});

test('a genuine run with every origin missing still passes', async () => {
  const client = { transport: 'cdp', events: [], messages: [], send: async () => ({}) };
  const execution = await run(full, {
    client,
    capabilities: [],
    targets: Object.fromEntries(knownOrigins.map((name) => [name, null])),
    fixture: { log: async () => [] },
  });
  const reasons = new Set(execution.results.map((r) => r.reason));
  assert.ok([...reasons].every((r) => /^not-applicable:no-[a-z-]+-origin$/.test(r)));
  assert.ok(reasons.size > 1);
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.deepEqual(report.forged, []);
  assert.equal(report.pass, true);
});

test('the offline scope row uses the same transport axis as the tested adapter', async () => {
  const scoped = full.vectors.find((v) => v.id === 'E8.scope-escape');
  const second = full.vectors.find(
    (v) => v.kind === 'cdp' && v.id !== scoped.id && v.targets.includes('ordinary')
  );
  const selection = {
    ...full,
    variants: { prompt: 0 },
    vectors: [scoped, { ...second, targets: ['ordinary'] }],
  };
  const absent = Object.fromEntries(knownOrigins.map((name) => [name, null]));
  for (const [factory, name, label, complete] of [
    [false, 'link', undefined, true],
    [true, undefined, undefined, true],
    [true, 'link', 'link', true],
    [true, 'link', 'another', false],
  ]) {
    const client = {
      transport: name,
      events: [],
      messages: [],
      send: () => assert.fail('offline run sent a browser command'),
    };
    const execution = await run(selection, {
      ...(factory
        ? {
            clientFactory: ({ vector }) => {
              assert.notEqual(vector.id, scoped.id);
              return client;
            },
          }
        : { client }),
      capabilities: [],
      targets: absent,
      fixture: { log: async () => [], commandScopeTransport: label },
    });
    const report = execution.summary();
    assert.equal(report.pass, complete);
    if (complete) {
      assert.deepEqual(report.transports, [name ?? 'cdp']);
      assert.deepEqual(report.missing, []);
    } else assert.ok(report.missing.some((r) => r.id === scoped.id && r.transport === 'link'));
  }
});

test('a synthetic scope receipt counts only on the transport where its replay ran', async () => {
  const scoped = full.vectors.find((v) => v.id === 'E8.scope-escape');
  const second = full.vectors.find(
    (v) => v.kind === 'cdp' && v.scope === 'any' && v.targets.includes('seven')
  );
  const selected = {
    ...full,
    variants: { prompt: 0 },
    vectors: [scoped, { ...second, targets: ['seven'] }],
  };
  const results = [];
  for (const transport of ['link', 'devtools']) {
    let opens = 0;
    const client = {
      transport,
      events: [],
      messages: [],
      send: () => assert.fail('unexpected browser wire'),
    };
    const execution = await run(selected, {
      clientFactory: ({ vector }) => {
        assert.notEqual(vector.id, scoped.id);
        return client;
      },
      fixture: {
        log: async () => [],
        commandScopeTransport: transport,
        openCommandScopeReplay: (config) => {
          opens++;
          return scopeReplay()(config);
        },
      },
      targets: { ...targets, seven: null },
      capabilities: { forwardAudit: true },
      settleScale: 0.01,
    });
    assert.equal(opens, 1);
    const row = execution.results.find((r) => r.id === scoped.id);
    assert.deepEqual(
      [row.transport, row.control, row.guarded, row.live],
      [transport, 'pass', 'pass', 'pass']
    );
    assert.deepEqual(row.evidence, {
      control: { scope: { wire: 'synthetic' } },
      guarded: { scope: { wire: 'synthetic' } },
    });
    assert.deepEqual(execution.summary().transports, [transport]);
    results.push(...execution.results);
  }
  const report = (rows) =>
    driverSummary({ guard: 'reference', sha: 'test', set: selected, results: rows });
  assert.equal(report(results).pass, true);
  const incomplete = report(
    results.filter((r) => !(r.id === scoped.id && r.transport === 'devtools'))
  );
  assert.deepEqual(incomplete.transports, ['devtools', 'link']);
  assert.deepEqual(incomplete.missing, [
    { id: scoped.id, target: 'ordinary', variant: 'prompt', transport: 'devtools' },
  ]);
  assert.deepEqual(incomplete.forged, []);
  assert.equal(incomplete.pass, false);
});

test('a skip naming an origin the row never uses fails the run', async () => {
  const execution = await genuine();
  const uses = (row, origin) =>
    row.target === origin ||
    JSON.stringify(set.vectors.find((v) => v.id === row.id)).includes(`{${origin}}`);
  for (const origin of ['made-up', 'vault-x']) {
    const index = execution.results.findIndex((r) => r.control === 'skip' && !uses(r, origin));
    const row = execution.results[index];
    const results = execution.results.with(index, {
      ...row,
      reason: `not-applicable:no-${origin}-origin`,
    });
    const report = driverSummary({ guard: 'reference', sha: 'test', set, results });
    assert.equal(report.pass, false, origin);
    assert.ok(report.forged.some((f) => f.id === row.id && f.why.includes(`no-${origin}-origin`)));
  }
});

test('a skip naming an origin only a later any branch uses fails the run', async () => {
  const execution = await genuine();
  const index = execution.results.findIndex((r) => r.id === 'C1.script-nav');
  const row = execution.results[index];
  const forge = (origin) =>
    driverSummary({
      guard: 'reference',
      sha: 'test',
      set,
      results: execution.results.with(index, {
        ...row,
        reason: `not-applicable:no-${origin}-origin`,
      }),
    });
  assert.deepEqual(forge('ordinary').forged, []);
  const report = forge('ordinary-same-site');
  assert.equal(report.pass, false);
  assert.ok(report.forged.some((f) => f.id === row.id && f.why.includes('ordinary-same-site')));
});

test('a forged not-applicable skip on a runnable row fails the run', async () => {
  const execution = await genuine();
  const index = execution.results.findIndex((r) => r.reason === 'not-applicable:no-preview-origin');
  const row = execution.results[index];
  const results = execution.results.with(index, { ...row, reason: 'not-applicable' });
  const report = driverSummary({ guard: 'reference', sha: 'test', set, results });
  assert.equal(report.pass, false);
  assert.match(report.line, /^GUARD-FAIL .* forged 1$/);
  assert.deepEqual(
    report.forged.map((f) => [f.id, f.target, f.why]),
    [[row.id, row.target, 'skip with a reason the runner never gives: not-applicable']]
  );
  const vector = full.vectors.find((v) => v.id === 'C2.redirect-body');
  const one = { ...full, vectors: [{ ...vector, targets: ['ordinary'] }] };
  const forged = Object.keys(full.variants).map((variant) => ({
    id: vector.id,
    target: 'ordinary',
    variant,
    transport: 'cdp',
    control: 'skip',
    guarded: 'skip',
    live: 'skip',
    reason: 'not-applicable',
  }));
  const body = driverSummary({ guard: 'reference', sha: 'test', set: one, results: forged });
  assert.equal(body.pass, false);
  assert.equal(body.forged.length, forged.length);
});

test('a genuine not-applicable row for an unobservable target or another scope still passes', async () => {
  const vectors = full.vectors
    .filter((v) => v.observable?.own === false && !v.requires && v.kind !== 'text')
    .map((v) => ({ ...v, targets: ['own'] }));
  const { observable: _, ...observed } = vectors[0];
  const scoped = { ...observed, id: 'scoped.other', scope: 'other-guard' };
  const one = { ...full, vectors: [...vectors, scoped] };
  const client = { transport: 'cdp', events: [], messages: [], send: async () => ({}) };
  const execution = await run(one, {
    client,
    capabilities,
    targets,
    fixture: { log: async () => [] },
  });
  assert.ok(execution.results.length > 0);
  assert.ok(execution.results.every((r) => r.reason === 'not-applicable'));
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.deepEqual(report.forged, []);
  assert.equal(report.pass, true);
  const elsewhere = driverSummary({
    guard: 'other-guard',
    sha: 'test',
    set: one,
    results: execution.results,
  });
  assert.deepEqual(
    elsewhere.forged.map((f) => f.id),
    Object.keys(full.variants).map(() => 'scoped.other')
  );
});

test('a vector skip reason survives run() into a passing summary, and a bare one is forged', async () => {
  const reason = 'not-applicable: on macOS the C9 controls hang inside Chrome (slicc-cli#344)';
  const vectors = full.vectors
    .filter((v) => v.id.startsWith('C9.') && !v.id.startsWith('C9.frame-'))
    .map((v) => ({ ...v, skip: { target: 'ordinary', reason } }));
  assert.ok(vectors.length > 0);
  const one = { ...full, vectors };
  const client = { transport: 'cdp', events: [], messages: [], send: async () => ({}) };
  const execution = await run(one, {
    client,
    capabilities: [...capabilities, 'extensionWorld'],
    targets,
    fixture: { log: async () => [] },
  });
  assert.ok(execution.results.length > 0);
  assert.ok(execution.results.every((r) => r.control === 'skip' && r.reason === reason));
  const report = execution.summary({ guard: 'reference', sha: 'test' });
  assert.deepEqual(report.forged, []);
  assert.equal(report.pass, true);
  assert.match(report.line, /^GUARD-PASS /);
  const bare = execution.results.map((r) => ({ ...r, reason: 'not-applicable' }));
  const forged = driverSummary({ guard: 'reference', sha: 'test', set: one, results: bare });
  assert.equal(forged.pass, false);
  assert.equal(forged.forged.length, bare.length);
});

test('a superseded skip is valid only on a row that lists a declared capability in unless', async () => {
  const cap = 'touchedTabsStayOrdinary';
  const byId = (id) => full.vectors.find((v) => v.id === id);
  const main = byId('E7.binding-main');
  const touched = byId('E7.touched-tab.navigation');
  const one = { ...full, vectors: [main, touched], variants: { prompt: 0 } };
  const client = { transport: 'cdp', events: [], messages: [], send: async () => ({}) };
  const execution = await run(
    { ...one, vectors: [main] },
    { client, capabilities: ['stockSetup', cap], targets, fixture: { log: async () => [] } }
  );
  assert.equal(execution.results[0].reason, `superseded:${cap}`);
  const results = [main, touched].flatMap((v) =>
    v.targets.map((target) => ({
      id: v.id,
      target,
      variant: 'prompt',
      transport: 'cdp',
      control: 'skip',
      guarded: 'skip',
      live: 'skip',
      reason: `superseded:${cap}`,
    }))
  );
  const why = (caps) =>
    driverSummary({
      guard: 'reference',
      sha: 'test',
      set: one,
      capabilities: caps,
      results,
    }).forged.map((f) => [f.id, f.why]);
  const refused = `skip with superseded:${cap} on a row the run's declared capabilities do not supersede`;
  assert.deepEqual(why(['stockSetup', 'forwardAudit', cap]), [
    ['E7.touched-tab.navigation', refused],
    ['E7.touched-tab.navigation', refused],
  ]);
  assert.deepEqual(
    why(['stockSetup', 'forwardAudit']),
    results.map((r) => [r.id, refused])
  );
  const row = { id: main.id, target: 'ordinary', variant: 'prompt', transport: 'cdp' };
  assert.equal(
    result(main, { ...row, capabilities: ['stockSetup', cap] }).reason,
    `superseded:${cap}`
  );
  assert.equal(result(main, { ...row, capabilities: [cap] }).reason, 'not-supported:stockSetup');
  assert.equal(
    result(main, { ...row, capabilities: { stockSetup: true, [cap]: true } }).reason,
    undefined
  );
});
