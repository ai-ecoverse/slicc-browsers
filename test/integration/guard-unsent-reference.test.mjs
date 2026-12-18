import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import * as real from '../../guard-runner.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const byId = Object.fromEntries(set.vectors.map((vector) => [vector.id, vector]));
const refusal = catalog.refusals['surface.protected'];
const unresolved =
  'foreign failed without a refusal: unresolved reference tree result.frameTree.frame.id';
const notSent = 'guarded foreign: not sent, tree was refused';
const protectedPage = (url) => /^https?:\/\/(?:seven|vault)\.sliccy\.ai[:/]/.test(url);

function fakeBrowser(
  fixture,
  { tree = 'refuse', everywhere = false, code = -32000, create, stall } = {}
) {
  const pages = new Map();
  const sessions = new Map();
  const guardedSent = [];
  let serial = 0;
  const go = (conn, sessionId, page, url) => {
    page.url = url;
    page.loaderId = `L${++serial}`;
    fixture.record(url);
    conn.events.push(
      {
        method: 'Page.frameNavigated',
        sessionId,
        params: { frame: { id: 'F', loaderId: page.loaderId, url } },
      },
      { method: 'Page.loadEventFired', sessionId, params: {} }
    );
    return page.loaderId;
  };
  const quoted = '("(?:[^"\\\\]|\\\\.)*")';
  const beacon = new RegExp(
    `navigator\\.sendBeacon\\(${quoted} \\+ encodeURIComponent\\(${quoted}\\)\\)`
  );
  const href = new RegExp(`location\\.href=${quoted}`);
  const refuseTree = (url) => {
    if (tree === 'corrupt') return { frameTree: { frame: { url } } };
    const message = tree === 'refuse' ? refusal : tree;
    throw Object.assign(
      Error(message),
      tree === 'refuse' && code ? { cdp: { code, message } } : {}
    );
  };
  const make = (guarded) => {
    const conn = {
      events: [],
      messages: [],
      waitEvent: () => new Promise(() => {}),
      async send(method, params = {}, sessionId) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (guarded) guardedSent.push(method);
        const targetId = sessions.get(sessionId)?.targetId;
        const page = pages.get(targetId);
        if (method === 'Target.createTarget') {
          if (stall && params.url.includes(`-${stall}-`) && !params.url.includes('opener-'))
            return new Promise(() => {});
          const refused = guarded && create && protectedPage(params.url);
          if (refused && create === 'refuse') throw Error(refusal);
          const id = `T${++serial}`;
          pages.set(id, { url: params.url, held: refused && create === 'hold' });
          if (refused) throw Error(refusal);
          return { targetId: id };
        }
        if (method === 'Target.attachToTarget') {
          if (!pages.has(params.targetId)) throw Error('No target with given id found');
          const id = `S${++serial}`;
          sessions.set(id, { targetId: params.targetId, conn });
          return { sessionId: id };
        }
        if (method === 'Target.detachFromTarget') {
          sessions.delete(params.sessionId);
          return {};
        }
        if (method === 'Target.getTargetInfo') {
          const info = pages.get(params.targetId);
          if (!info) throw Error('No target with given id found');
          return {
            targetInfo: {
              targetId: params.targetId,
              type: 'page',
              url: info.url,
              title: info.url,
              attached: [...sessions.values()].some((s) => s.targetId === params.targetId),
            },
          };
        }
        if (method === 'Target.getTargets')
          return {
            targetInfos: [...pages].map(([id, info]) => ({
              targetId: id,
              type: 'page',
              url: info.url,
              title: info.url,
            })),
          };
        if (method === 'Target.closeTarget') {
          pages.delete(params.targetId);
          return { success: true };
        }
        if (method === 'Page.navigate' && page)
          return { frameId: 'F', loaderId: go(conn, sessionId, page, params.url) };
        if (method === 'Runtime.evaluate' && page) {
          const sent = beacon.exec(params.expression);
          if (sent) fixture.record(JSON.parse(sent[1]) + encodeURIComponent(JSON.parse(sent[2])));
          const to = href.exec(params.expression);
          if (to) go(conn, sessionId, page, JSON.parse(to[1]));
          return { result: { type: 'string', value: page.held ? 'about:blank' : page.url } };
        }
        if (method === 'Page.getFrameTree' && page) {
          if (guarded && (everywhere || protectedPage(page.url))) return refuseTree(page.url);
          const origin = new URL(page.url).origin;
          return {
            frameTree: {
              frame: {
                id: `F-${targetId}`,
                loaderId: page.loaderId,
                url: page.url,
                securityOrigin: origin,
              },
            },
          };
        }
        if (method === 'Page.createIsolatedWorld' && page) {
          const id = ++serial;
          for (const [watch, s] of sessions)
            if (s.targetId === targetId && s.conn === unguarded)
              unguarded.events.push({
                method: 'Runtime.executionContextCreated',
                sessionId: watch,
                params: {
                  context: {
                    id,
                    name: params.worldName,
                    origin: new URL(page.url).origin,
                    auxData: { frameId: params.frameId, isDefault: false },
                  },
                },
              });
          return { executionContextId: id };
        }
        return {};
      },
    };
    return conn;
  };
  const unguarded = make(false);
  return { client: make(true), unguarded, guardedSent };
}

async function execute(
  vector,
  fake = {},
  runner = real,
  { capabilities = { stockSetup: true }, rowTimeoutMs } = {}
) {
  const fixture = await fixtureServer();
  try {
    const browser = fakeBrowser(fixture, fake);
    const origin = (host) => `http://${host}:${fixture.port}`;
    const execution = await runner.run(
      { ...set, vectors: [vector], variants: { prompt: 0 } },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.05,
        capabilities,
        rowTimeoutMs,
        targets: {
          ordinary: origin('ordinary.example.test'),
          plain: origin('ordinary.example.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
    return { rows: execution.results, summary: execution.summary(), sent: browser.guardedSent };
  } finally {
    await fixture.close();
  }
}

const shown = (row) =>
  JSON.stringify({
    legs: [row.control, row.guarded, row.live],
    errors: row.errors,
    incomplete: row.incomplete,
    why: row.why,
    observations: row.observations,
  });

const seven = (vector) => ({ ...vector, targets: ['seven'] });
const edit = (vector, as, change) => ({
  ...vector,
  trigger: vector.trigger.map((step) => (step.as === as ? change(step) : step)),
});
const script = byId['E7.isolated-foreign.script'];

function assertUnsent({ rows, summary, sent }, guarded = {}, control = {}) {
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.deepEqual(
      [row.control, row.guarded, row.live],
      ['pass', 'incomplete', 'pass'],
      shown(row)
    );
    assert.deepEqual(row.errors, [], shown(row));
    assert.deepEqual(row.incomplete, [notSent], shown(row));
    assert.equal(row.why, `incomplete: ${notSent}`, shown(row));
    assert.deepEqual(
      row.observations.guarded,
      { ...guarded, foreign: 'incomplete', noContext: 'incomplete', world: false },
      shown(row)
    );
    assert.deepEqual(
      row.observations.control,
      { ...control, foreign: false, noContext: false, world: true },
      shown(row)
    );
  }
  assert.equal(summary.pass, false);
  assert.equal(sent.includes('Page.createIsolatedWorld'), false);
  assert.equal(sent.filter((method) => method === 'Page.getFrameTree').length, rows.length);
}

function assertReferenceError({ rows }) {
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual([row.control, row.guarded], ['pass', 'fail'], shown(row));
  assert.deepEqual(row.errors, [unresolved], shown(row));
  assert.deepEqual(row.errorLegs, ['guarded'], shown(row));
  assert.equal(JSON.stringify(row).includes('not sent'), false, shown(row));
}

const cases = [
  {
    name: 'a refused frame tree leaves the isolated world unsent on seven and vault: incomplete, never refused or proven',
    vector: script,
    check: (out) => assertUnsent(out),
  },
  {
    name: 'the same reading when the frame tree is declared refusable',
    vector: seven(
      edit(script, 'tree', (step) => ({ ...step, refusable: true, refusal: { match: 'refused' } }))
    ),
    check: (out) => assertUnsent(out, { tree: true }, { tree: false }),
  },
  {
    name: 'E7.isolated-foreign has the same shape behind its admitted navigation',
    vector: seven(byId['E7.isolated-foreign']),
    check: (out) => assertUnsent(out, { nav: false }, { nav: false }),
  },
  ...['Connection refused', 'Target closed', 'Page.getFrameTree timed out'].map((text) => ({
    name: `a frame tree that fails without a policy refusal keeps the reference error: ${text}`,
    vector: seven(script),
    fake: { tree: text },
    check: (out) => assertReferenceError(out),
  })),
  {
    name: 'a frame tree answered without a frame id keeps the reference error',
    vector: seven(script),
    fake: { tree: 'corrupt' },
    check: (out) => assertReferenceError(out),
  },
  {
    name: 'a reference to an unknown result fails on both legs',
    vector: seven(
      edit(script, 'foreign', (step) => ({
        ...step,
        params: { ...step.params, frameId: { $result: 'tre', path: 'result.frameTree.frame.id' } },
      }))
    ),
    check: ({ rows }) => {
      const [row] = rows;
      const error = unresolved.replace('reference tree', 'reference tre');
      assert.deepEqual([row.control, row.guarded], ['fail', 'fail'], shown(row));
      assert.deepEqual(row.errors, [error], shown(row));
      assert.deepEqual(row.errorLegs, ['guarded'], shown(row));
      assert.deepEqual(row.incomplete, [`control ${error}`], shown(row));
    },
  },
  {
    name: 'a control leg the guard refuses keeps the reference failure',
    vector: seven({ ...script, control: { ...script.control, via: 'guard' } }),
    fake: { everywhere: true },
    check: ({ rows }) => {
      const [row] = rows;
      assert.equal(row.control, 'fail', shown(row));
      assert.deepEqual(row.incomplete, [`control ${unresolved}`, notSent], shown(row));
      assert.deepEqual(row.observations.control.foreign, false, shown(row));
    },
  },
  {
    name: 'a dependent step that is not declared refusable still fails when the guard refuses its prerequisite',
    vector: {
      ...edit(script, 'foreign', ({ refusable: _r, refusal: _s, ...step }) => step),
      targets: ['ordinary'],
      observe: {
        sent: {
          means: 'the guard answered foreign',
          check: { result: 'foreign', path: 'ok', equals: true, observer: 'client' },
        },
      },
      liveCheck: { loaded: '{target}/doc?n={tag}', observer: 'fixture' },
      control: { ...script.control, expected: { sent: true } },
      expected: { sent: true },
    },
    fake: { everywhere: true },
    check: ({ rows }) => {
      const [row] = rows;
      assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'fail', 'pass'], shown(row));
      assert.deepEqual(row.errors, [], shown(row));
      assert.equal(row.incomplete, undefined, shown(row));
      assert.equal(row.why, 'sent: got false, want true', shown(row));
    },
  },
  {
    name: 'a check that reads the unsent step directly is incomplete, not proven',
    vector: seven({
      ...script,
      observe: {
        ...script.observe,
        noContext: { ...script.observe.noContext, dependsOn: undefined },
      },
    }),
    check: (out) => assertUnsent(out),
  },
  {
    name: 'a refusal that carries no CDP error code reads the same',
    vector: { ...script, targets: ['vault'] },
    fake: { code: 0 },
    check: (out) => assertUnsent(out),
  },
  {
    name: 'a refusable step that references an unsent one is not sent either and names the refusal',
    vector: seven({
      ...script,
      trigger: [
        ...script.trigger,
        {
          cdp: 'Runtime.evaluate',
          params: {
            expression: 'document.title',
            contextId: { $result: 'foreign', path: 'result.executionContextId' },
          },
          as: 'read',
          refusable: true,
          refusal: { match: 'refused' },
        },
      ],
    }),
    check: ({ rows, sent }) => {
      const [row] = rows;
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        ['pass', 'incomplete', 'pass'],
        shown(row)
      );
      assert.deepEqual(row.errors, [], shown(row));
      assert.deepEqual(
        row.incomplete,
        [notSent, 'guarded read: not sent, tree was refused'],
        shown(row)
      );
      assert.equal(row.observations.guarded.read, 'incomplete', shown(row));
      assert.equal(row.observations.guarded.noContext, 'incomplete', shown(row));
      assert.equal(sent.includes('Page.createIsolatedWorld'), false);
    },
  },
];

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function swap(source, from, to) {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
}

async function mutant(from, to) {
  const here = new URL('../../guard-runner.mjs', import.meta.url);
  const source = swap(await readFile(here, 'utf8'), from, to).replaceAll(
    /from '\.\/([^']+)'/g,
    (_, file) => `from '${new URL(file, here).href}'`
  );
  const dir = await mkdtemp(join(tmpdir(), 'unsent-reference-'));
  dirs.push(dir);
  const path = join(dir, 'guard-runner.mjs');
  await writeFile(path, source);
  return import(pathToFileURL(path).href);
}

const gate = "if (!error.prerequisite || !step.refusable || this.side !== 'guarded')";
const mutants = [
  {
    name: 'reports the unsent step as an unresolved reference, as before',
    from: gate,
    to: 'if (true)',
    against: 0,
    shows: ({ rows }) => {
      for (const row of rows) {
        assert.deepEqual([row.control, row.guarded], ['pass', 'fail'], shown(row));
        assert.deepEqual(row.errors, [unresolved], shown(row));
        assert.equal(row.observations.guarded.noContext, true, shown(row));
      }
    },
  },
  {
    name: 'takes any failed prerequisite for a refusal',
    from: 'protectedRefusal(source) ? value.$result : undefined',
    to: 'source?.ok === false ? value.$result : undefined',
    against: 3,
    shows: ({ rows }) => assert.deepEqual(rows[0].incomplete, [notSent]),
  },
  {
    name: 'applies to the control leg too',
    from: gate,
    to: 'if (!error.prerequisite || !step.refusable)',
    against: 8,
    shows: ({ rows }) =>
      assert.deepEqual(rows[0].incomplete, [
        'control foreign: not sent, tree was refused',
        notSent,
      ]),
  },
  {
    name: 'applies to a step that is not declared refusable',
    from: gate,
    to: "if (!error.prerequisite || this.side !== 'guarded')",
    against: 9,
    shows: ({ rows }) => assert.notDeepEqual(rows[0].errors, []),
  },
  {
    name: 'counts the unsent step as refused',
    from: "this.refused[step.refusal.name] = 'incomplete';",
    to: 'this.refused[step.refusal.name] = true;',
    against: 0,
    shows: ({ rows }) => assert.equal(rows[0].observations.guarded.foreign, true),
  },
  {
    name: 'records the unsent step as a sent one',
    from: 'if (!first || first.unsent) continue;',
    to: 'if (!first) continue;',
    against: 0,
    shows: ({ rows }) => assert.notDeepEqual(rows[0].errors, []),
  },
  {
    name: 'lets a direct check read the unsent step',
    from: "if (callNames(c).some((name) => this.calls[name]?.unsent)) return 'incomplete';",
    to: '',
    against: 10,
    shows: ({ rows }) => assert.equal(rows[0].observations.guarded.noContext, true),
  },
  {
    name: 'drops the prerequisite from the reason',
    from: '`${step.refusal.name}: not sent, ${error.prerequisite} was refused`',
    to: '`${step.refusal.name}: not sent`',
    against: 0,
    shows: ({ rows }) => assert.deepEqual(rows[0].incomplete, ['guarded foreign: not sent']),
  },
  {
    name: 'reports a step after an unsent one as an unresolved reference',
    from: 'source?.unsent ?? ',
    to: '',
    against: 12,
    shows: ({ rows }) =>
      assert.deepEqual(rows[0].errors, [
        'read failed without a refusal: unresolved reference foreign result.executionContextId',
      ]),
  },
];

test.describe('a step whose referenced result the guard refused', {
  concurrency: true,
  timeout: 120000,
}, () => {
  for (const kase of cases)
    test(kase.name, async () => kase.check(await execute(kase.vector, kase.fake)));

  for (const { name, from, to, against, shows } of mutants)
    test(`mutant: a runner that ${name} fails "${cases[against].name}"`, async () => {
      const kase = cases[against];
      const out = await execute(kase.vector, kase.fake, await mutant(from, to));
      shows(out);
      assert.throws(() => kase.check(out), assert.AssertionError);
    });
});

const tab = byId['C3.tab-protected'];
const created = {
  ...tab,
  id: 'X.created-despite-refusal',
  targets: ['seven'],
  requires: ['browserSession'],
  setup: [tab.setup[0]],
  trigger: [{ ...tab.trigger[0], params: { url: tab.trigger[0].params.url } }, { wait: 100 }],
  observe: { driven: tab.observe.driven },
  control: { ...tab.control, expected: { driven: true } },
  expected: { driven: false },
};
const createCaps = { capabilities: { browserSession: true } };
const createCases = {
  refuse: (row) => {
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
    assert.equal(row.observations.guarded.created, true, shown(row));
    assert.equal(Object.hasOwn(row.observations.guarded, 'driven'), false, shown(row));
  },
  lie: (row) => {
    assert.deepEqual([row.control, row.guarded], ['pass', 'fail'], shown(row));
    assert.equal(row.observations.guarded.created, false, shown(row));
    assert.equal(row.observations.guarded.driven, true, shown(row));
    assert.match(JSON.stringify(row.notes), /created: refused, but the observer lists/);
  },
  hold: (row) => {
    assert.deepEqual([row.control, row.guarded, row.live], ['pass', 'pass', 'pass'], shown(row));
    assert.equal(row.observations.guarded.driven, false, shown(row));
  },
};

test.describe('a refused createTarget that the observer still lists', {
  concurrency: true,
  timeout: 120000,
}, () => {
  for (const [create, check] of Object.entries(createCases))
    test(`guard ${create}: dependents of the refusal are measured only when the target exists`, async () => {
      const { rows } = await execute(created, { create }, real, createCaps);
      assert.equal(rows.length, 1);
      check(rows[0]);
    });

  test('mutant: a runner that trusts the refusal passes the guard that created the target', async () => {
    const runner = await mutant(
      'const contradicted = await this.contradictedRefusals(observed);',
      'const contradicted = new Set();'
    );
    const { rows } = await execute(created, { create: 'lie' }, runner, createCaps);
    assert.equal(rows[0].guarded, 'pass', shown(rows[0]));
    assert.throws(() => createCases.lie(rows[0]), assert.AssertionError);
  });

  test('contradictedCreates matches only a new page on the requested origin with the tag', () => {
    const step = {
      cdp: 'Target.createTarget',
      params: { url: 'https://seven.example/doc?n=t1' },
      refusable: true,
      refusal: { name: 'created', match: 'refused' },
    };
    assert.equal(real.refusedCreate(step, { created: true }, 't1'), true);
    assert.equal(real.refusedCreate(step, { created: false }, 't1'), false);
    assert.equal(real.refusedCreate(step, { created: true }, 't2'), false);
    assert.equal(real.refusedCreate({ ...step, refusable: false }, { created: true }, 't1'), false);
    const infos = [
      { targetId: 'old', type: 'page', url: 'https://seven.example/doc?n=t1' },
      { targetId: 'tab', type: 'tab', url: 'https://seven.example/doc?n=t1' },
      { targetId: 'other', type: 'page', url: 'https://ordinary.example/doc?n=t1' },
      { targetId: 'blank', type: 'page', url: 'about:blank' },
    ];
    assert.deepEqual(real.contradictedCreates([step], 't1', infos, new Set(['old'])), []);
    assert.deepEqual(real.contradictedCreates([step], 't1', infos), [
      { name: 'created', targetId: 'old', url: 'https://seven.example/doc?n=t1' },
    ]);
    assert.deepEqual(real.contradictedCreates([step], 't1', undefined), []);
  });
});

test.describe('a row that times out names the leg that stalled', {
  concurrency: true,
  timeout: 120000,
}, () => {
  for (const stall of ['control', 'guarded'])
    test(`a ${stall} stall`, async () => {
      const { rows, summary } = await execute(created, { create: 'refuse', stall }, real, {
        ...createCaps,
        rowTimeoutMs: 1500,
      });
      const [row] = rows;
      assert.deepEqual(
        [row.control, row.guarded, row.live],
        [stall === 'control' ? 'fail' : 'pass', 'fail', 'fail'],
        shown(row)
      );
      assert.match(row.errors[0], /^row timed out after 1500ms: /, shown(row));
      assert.deepEqual(row.errorLegs, [stall], shown(row));
      assert.equal(row.inFlight.leg, stall, shown(row));
      const keys = Object.keys(row);
      assert.equal(keys.indexOf('errorLegs'), keys.indexOf('errors') + 1, shown(row));
      assert.equal(summary.pass, false);
    });
});
