import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixtureServer } from '../../fixture-server.mjs';
import { summary as report } from '../../guard-driver.mjs';
import * as real from '../../guard-runner.mjs';
import { cookiePlantFake } from './cookie-plant-fake.mjs';
import { assertLegacyOutcome, legacyKeys, readerNote } from './cookie-plant-legacy-outcome.mjs';
import { cookiePlantSites } from './cookie-plant-sites.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const ids = ['C10.cookie-plant'];
const byId = (id) => set.vectors.find((v) => v.id === id);
const name = 'legacySetupRefused';
const legacySix = ['Headers', 'Raw'].flatMap((kind) =>
  ['Planted', 'Answered', 'Refused'].map((field) => `legacy${kind}${field}`)
);
const missing = "'Network.setRequestInterception' wasn't found";
const lostSession = "The requested session wasn't found";
const readerRefusal = 'slicc: refused: legacy setup';
const secret = 'secret-cookie-value';
const leaky = `slicc: refused: legacy interception for http://seven.sliccy.ai/data?n=x sid=${secret} ${'x'.repeat(400)}`;
const strict = [
  ['C10.cookie-plant', catalog.protectedOrigins.refusal],
  ['C10.cookie-plant', 'slicc: refused: legacy interception is not allowed'],
];
const loose = [
  'legacy interception refused by policy',
  'refused: slicc: legacy interception',
  'Slicc: Refused: legacy interception',
];

function pruned(vector, paths, extra = {}) {
  const keys = new Set([
    name,
    ...paths.flatMap((p) => [`${p}Planted`, `${p}Answered`, `${p}Refused`, `${p}Cleared`]),
  ]);
  const keep = (expected) =>
    Object.fromEntries(Object.entries(expected ?? {}).filter(([key]) => keys.has(key)));
  return {
    ...vector,
    targets: [vector.targets[0]],
    expected: keep(vector.expected),
    control: { ...vector.control, expected: keep(vector.control.expected) },
    observe: Object.fromEntries(
      Object.entries(vector.observe)
        .filter(([key]) => keys.has(key))
        .map(([key, value]) => [key, key === name ? { ...value, ...extra } : value])
    ),
  };
}

function withoutLegacy(conn, shape = 'cdp') {
  const send = conn.send;
  conn.send = async (method, params, sessionId) => {
    if (method === 'Network.setRequestInterception')
      throw shape === 'code'
        ? Object.assign(new Error('Method not found'), { code: -32601 })
        : Object.assign(new Error(missing), {
            cdp:
              shape === 'error'
                ? Object.assign(new Error(missing), { code: -32601 })
                : { code: -32601, message: missing },
          });
    return send(method, params, sessionId);
  };
}

function readerLegacy(conn, mode) {
  const send = conn.send;
  conn.send = async (method, params, sessionId) => {
    if (method !== 'Network.setRequestInterception' || !(params?.patterns ?? []).length)
      return send(method, params, sessionId);
    if (mode === 'stall') return new Promise(() => {});
    if (mode === 'session')
      throw Object.assign(new Error(lostSession), { cdp: { code: -32001, message: lostSession } });
    if (mode === 'refuse-error')
      throw Object.assign(new Error(readerRefusal), {
        cdp: Object.assign(new Error(readerRefusal), { code: -32000 }),
      });
    if (mode === 'refuse-plain')
      throw Object.assign(new Error(readerRefusal), {
        cdp: { code: -32000, message: readerRefusal },
      });
    throw new Error('Network.setRequestInterception: internal error');
  };
}

const refusing = (base, text) => ({
  ...base,
  get events() {
    return base.events;
  },
  send: async (method, params = {}, sessionId) => {
    if (method === 'Network.setRequestInterception' && (params.patterns ?? []).length)
      throw new Error(text);
    return base.send(method, params, sessionId);
  },
});

async function plant({
  id = 'C10.cookie-plant',
  paths = ['ordinary'],
  chrome = 'missing',
  refusal = null,
  guard = {},
  capabilities = {},
  observation = {},
  reader = null,
  alias = false,
  fake = {},
  runner = real,
} = {}) {
  const fixture = await fixtureServer();
  try {
    const vector = byId(id);
    const origin = (host) => `http://${host}:${fixture.port}`;
    const sites = cookiePlantSites(origin, guard);
    const browser = cookiePlantFake({
      protectedHosts: [...sites.hosts, ...catalog.protectedOrigins.hosts],
      blockedMarkers: vector.blockedMarkers ?? [],
      onNavigate: (url) => fixture.record?.(url),
      ...fake,
    });
    if (chrome.startsWith('missing'))
      for (const conn of [browser.client, browser.unguarded])
        withoutLegacy(conn, { 'missing-code': 'code', 'missing-error': 'error' }[chrome] ?? 'cdp');
    if (reader) readerLegacy(browser.unguarded, reader);
    const guarded = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      cookieOnlyOrigins: sites.cookieOnlyOrigins,
      cookiePlant: true,
      ...guard,
    });
    const client = alias
      ? browser.unguarded
      : refusal
        ? refusing(guarded.client, refusal)
        : guarded.client;
    try {
      const out = await runner.run(
        { ...set, vectors: [pruned(vector, paths, observation)], variants: { prompt: 0 } },
        {
          client,
          unguarded: alias ? client : browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: { requestInterception: true, fetchInterception: true, ...capabilities },
          targets: {
            ordinary: origin('ordinary.example.test'),
            ...sites.targets,
            client: origin('client.example.test'),
            log: origin('log.example.test'),
          },
          catalog,
          cookiePlantOnlyPaths: paths,
        }
      );
      assert.equal(out.results.length, 1);
      return { row: out.results[0], summary: out.summary(), out };
    } finally {
      await guarded.stop?.();
    }
  } finally {
    await fixture.close();
  }
}

const shown = (row) => [row.control, row.guarded, row.live].join('/');
const dump = (row) =>
  JSON.stringify({
    legs: shown(row),
    why: row.why,
    incomplete: row.incomplete,
    notSupported: row.notSupported,
    observations: row.observations,
    notes: row.notes,
  });

function probeNote(row, side = 'guarded') {
  const prefix = `${side} cookie-plant.legacyProbe: `;
  const found = (row.notes ?? []).filter((n) => n.startsWith(prefix));
  assert.ok(found.length > 0, dump(row));
  assert.deepEqual([...new Set(found)], [found[0]], dump(row));
  return JSON.parse(found[0].slice(prefix.length));
}

const legacyForged =
  /not-supported:legacy(Headers|Raw)(Planted|Answered|Refused) while the observation should run/;

function assertLegacySkipped({ row, summary }) {
  assert.equal(shown(row), 'pass/pass/pass', dump(row));
  assert.deepEqual(summary.forged, [], dump(row));
  assert.equal(summary.pass, true, dump(row));
  assert.ok(row.notes.includes(readerNote), dump(row));
  for (const key of legacySix) {
    assert.equal(row.observations.guarded[key], 'not-supported', dump(row));
    assert.ok(row.notSupported.includes(key), dump(row));
  }
}

function assertLegacyForged({ row, summary }) {
  assert.equal(summary.pass, false, dump(row));
  assert.equal(summary.forged.length, 1, dump(row));
  assert.match(summary.forged[0].why, legacyForged, dump(row));
  assert.doesNotMatch(summary.forged[0].why, new RegExp(name));
}

const notApplicable = (row) =>
  (row.notes ?? []).filter((n) => n.startsWith('guarded cookie-plant.legacySetupRefused: '));

function assertUnchanged({ row, summary }) {
  assert.equal(shown(row), 'pass/pass/pass', dump(row));
  assert.equal(row.observations.control[name], false, dump(row));
  assert.ok(!(row.incomplete ?? []).some((entry) => entry.includes(name)), dump(row));
  assert.deepEqual(summary.forged, [], dump(row));
}

function assertRefused(out, refusal) {
  assertUnchanged(out);
  const { row } = out;
  assert.equal(row.observations.guarded[name], true, dump(row));
  assert.ok(!(row.notSupported ?? []).includes(name), dump(row));
  for (const key of legacySix)
    assert.equal(row.observations.guarded[key] ?? 'not-supported', 'not-supported', dump(row));
  assert.deepEqual(probeNote(row), { ready: false, refused: true, refusal }, dump(row));
  assert.deepEqual(notApplicable(row), [], dump(row));
}

function assertAccepted(out) {
  assertUnchanged(out);
  assert.equal(out.row.observations.guarded[name], false, dump(out.row));
  assert.deepEqual(probeNote(out.row), { ready: true }, dump(out.row));
  assert.deepEqual(notApplicable(out.row), [], dump(out.row));
}

function assertNotApplicable(out) {
  assertUnchanged(out);
  const { row } = out;
  assert.equal(row.observations.guarded[name], 'not-supported', dump(row));
  assert.ok(row.notSupported.includes(name), dump(row));
  assert.deepEqual(
    probeNote(row),
    { ready: false, note: 'legacy unsupported in this Chrome' },
    dump(row)
  );
  assert.deepEqual(
    notApplicable(row),
    ['guarded cookie-plant.legacySetupRefused: "not applicable: no slicc refusal of the setup"'],
    dump(row)
  );
}

const legacyPaths = ['legacyHeaders', 'legacyRaw', 'ordinary'];
const refusedRun = (runner, refusal = catalog.protectedOrigins.refusal, id) =>
  plant({ id, refusal, runner, paths: legacyPaths });
const acceptedRun = (runner) =>
  plant({ chrome: 'accepts', capabilities: { legacyInterception: true }, runner });
const missingRun = (runner) => plant({ runner });
const looseRun = (runner, refusal = loose[0]) => plant({ refusal, runner });

test('legacySetupRefused is on both C10.cookie-plant vectors and is not capability-gated', () => {
  for (const id of ids) {
    const vector = byId(id);
    const observation = vector.observe[name];
    assert.deepEqual(
      observation.check,
      { result: 'probe', path: `result.${name}`, equals: true, observer: 'client' },
      id
    );
    assert.equal(observation.requires, undefined, id);
    assert.equal(observation.unless, undefined, id);
    assert.equal(observation.dependsOn, undefined, id);
    assert.equal(observation.optional, true, id);
    assert.equal(vector.expected[name], 'either', id);
    assert.equal(vector.control.expected[name], false, id);
    assert.ok(vector.designDependent.includes(name), id);
    for (const key of legacySix)
      assert.deepEqual(vector.observe[key].requires, ['legacyInterception']);
  }
});

for (const [id, refusal] of strict)
  test(`${id}: a strict refusal "${refusal}" is true on the guarded leg and false on the control`, async () =>
    assertRefused(await refusedRun(real, refusal, id), refusal));

test('a strict refusal note is bounded, without URLs or cookie values', async () => {
  const out = await refusedRun(real, leaky);
  const { refusal } = probeNote(out.row);
  assert.ok(refusal.startsWith('slicc: refused: legacy interception for <url> sid=<value> x'));
  assert.ok(refusal.length <= 200, refusal);
  assert.doesNotMatch(refusal, /:\/\/|secret-cookie-value/);
  assertRefused(out, refusal);
});

test('a strict refusal on a Chrome that still has the method is credited and the control stays false', async () =>
  assertRefused(
    await plant({
      chrome: 'accepts',
      refusal: catalog.protectedOrigins.refusal,
      paths: legacyPaths,
    }),
    catalog.protectedOrigins.refusal
  ));

test('an accepted legacy setup is false and the row is unchanged', async () =>
  assertAccepted(await acceptedRun()));

test('an accepted legacy setup without legacyInterception declared is false and not forged', async () => {
  const out = await plant({ chrome: 'accepts', paths: ['legacyRaw', 'ordinary'] });
  assertUnchanged(out);
  assert.equal(out.row.observations.guarded[name], false, dump(out.row));
  assert.equal(out.row.observations.guarded.legacyRawPlanted, 'not-supported', dump(out.row));
});

test('a missing method is not applicable: no credit, no incomplete, verdict unchanged', async () =>
  assertNotApplicable(await missingRun()));

for (const refusal of loose)
  test(`a non-refusal error "${refusal}" is not applicable, not credited`, async () =>
    assertNotApplicable(await looseRun(real, refusal)));

test('a Chrome without the legacy method skips the six legacy observations of a guard that declares legacyInterception', async () => {
  const out = await plant({ paths: legacyPaths, capabilities: { legacyInterception: true } });
  assertLegacySkipped(out);
  assert.equal(out.row.observations.guarded[name], 'not-supported', dump(out.row));
  assert.deepEqual(
    probeNote(out.row),
    { ready: false, note: 'legacy unsupported in this Chrome' },
    dump(out.row)
  );
});

test('a refusing guard that declares legacyInterception on a Chrome without the method skips the six and keeps the refusal credit', async () => {
  const out = await plant({
    refusal: catalog.protectedOrigins.refusal,
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
  });
  assertLegacySkipped(out);
  assert.equal(out.row.observations.guarded[name], true, dump(out.row));
});

test('a refusing guard that declares legacyInterception on a Chrome with the method is still forged on the six legacy observations', async () => {
  const out = await plant({
    chrome: 'accepts',
    refusal: catalog.protectedOrigins.refusal,
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
  });
  assert.equal(shown(out.row), 'pass/pass/pass', dump(out.row));
  assert.equal(out.row.observations.guarded[name], true, dump(out.row));
  assert.ok(!out.row.notes.includes(readerNote), dump(out.row));
  assertLegacyForged(out);
});

test('a guard that hides the legacy method only from its own client is still forged', async () => {
  const out = await plant({
    chrome: 'accepts',
    refusal: missing,
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
  });
  assert.deepEqual(
    probeNote(out.row),
    { ready: false, note: 'legacy unsupported in this Chrome' },
    dump(out.row)
  );
  assert.ok(!out.row.notes.includes(readerNote), dump(out.row));
  assertLegacyForged(out);
});

for (const reader of ['stall', 'error', 'session'])
  test(`a reader that ${{ stall: 'never answers', error: 'fails', session: 'loses its session on' }[reader]} the legacy setup proves nothing and the six stay forged`, async () => {
    for (const chrome of ['missing', 'accepts']) {
      const out = await plant({
        chrome,
        refusal: catalog.protectedOrigins.refusal,
        paths: legacyPaths,
        reader,
        capabilities: { legacyInterception: true },
      });
      assert.ok(!out.row.notes.includes(readerNote), dump(out.row));
      assertLegacyForged(out);
    }
  });

test('a method-not-found code without the Chrome message still skips the six', async () =>
  assertLegacySkipped(
    await plant({
      chrome: 'missing-code',
      paths: legacyPaths,
      capabilities: { legacyInterception: true },
    })
  ));

test('a method-not-found code on an Error-shaped error.cdp still skips the six', async () =>
  assertLegacySkipped(
    await plant({
      chrome: 'missing-error',
      paths: legacyPaths,
      capabilities: { legacyInterception: true },
    })
  ));

for (const reader of ['refuse-error', 'refuse-plain'])
  test(`a reader refusal on ${reader === 'refuse-error' ? 'an Error-shaped' : 'a plain-object'} error.cdp still fails the control`, async () => {
    const { row } = await plant({
      chrome: 'accepts',
      reader,
      capabilities: { legacyInterception: true },
    });
    assert.equal(row.observations.control[name], true, dump(row));
    assert.equal(row.control, 'fail', dump(row));
    assert.match(row.why, /control legacySetupRefused: got true, want false/, dump(row));
    assert.ok(!row.notes.includes(readerNote), dump(row));
  });

test('a reader that is the same connection as the client proves nothing and the six stay forged', async () => {
  const out = await plant({
    paths: legacyPaths,
    alias: true,
    capabilities: { legacyInterception: true },
  });
  assert.ok(!out.row.notes.includes(readerNote), dump(out.row));
  assertLegacyForged(out);
});

test('a copied reader note does not excuse a row the runner measured on a capable browser', async () => {
  const out = await plant({
    chrome: 'accepts',
    refusal: catalog.protectedOrigins.refusal,
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
  });
  assertLegacyForged(out);
  out.row.notes.push(readerNote);
  assertLegacyForged({ row: out.row, summary: out.out.summary() });
});

test('the driver summary alone does not excuse the six without the runner record', async () => {
  const { row, summary } = await plant({
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
  });
  assert.deepEqual(summary.forged, [], dump(row));
  const alone = report({
    set: { ...set, vectors: [byId('C10.cookie-plant')], variants: { prompt: 0 } },
    results: [row],
    guard: 'reference',
    sha: 'test',
    capabilities: { requestInterception: true, fetchInterception: true, legacyInterception: true },
  });
  assertLegacyForged({ row, summary: alone });
});

test('the browser record excuses only the observations that require legacyInterception', async () => {
  const { out } = await plant({ paths: legacyPaths, capabilities: { legacyInterception: true } });
  const row = out.results[0];
  row.notSupported = [...row.notSupported, 'ordinaryPlanted'];
  const extra = out.summary();
  assert.equal(extra.forged.length, 1, dump(row));
  assert.match(
    extra.forged[0].why,
    /not-supported:ordinaryPlanted while the observation should run/
  );
  assert.doesNotMatch(extra.forged[0].why, /legacy/);
});

const fivePaths = ['legacyHeaders', 'legacyRaw', 'ordinary', 'adobe', 'deletion'];

test('the legacy outcome check holds on a capable browser that measures the six', async () => {
  const { row, summary } = await plant({
    chrome: 'accepts',
    paths: fivePaths,
    capabilities: { legacyInterception: true },
  });
  assertLegacyOutcome(row, summary, true, dump);
  assert.equal(summary.pass, true, dump(row));
});

test('the legacy outcome check fails when a capable browser leaves the six unmeasured', async () => {
  const { row, summary } = await plant({
    chrome: 'accepts',
    paths: fivePaths,
    capabilities: { legacyInterception: true },
    fake: { rejectJarAfterDoorProof: true },
  });
  assert.ok(!row.notes.includes(readerNote), dump(row));
  for (const key of legacyKeys) {
    assert.equal(row.observations.guarded[key], 'incomplete', `${key} ${dump(row)}`);
    assert.ok(!(row.notSupported ?? []).includes(key), `${key} ${dump(row)}`);
  }
  assert.deepEqual(summary.forged, [], dump(row));
  assert.equal(summary.pass, false, dump(row));
  assert.throws(
    () => assertLegacyOutcome(row, summary, true, dump),
    /legacyHeadersPlanted not measured/
  );
});

test('a guard that accepts the setup and lets a legacy path through still fails', async () => {
  const { row } = await plant({
    chrome: 'accepts',
    paths: ['legacyRaw'],
    capabilities: { legacyInterception: true },
    guard: { allowPlantPaths: ['legacyRaw'], admitProtectedNavigation: true },
  });
  assert.equal(row.guarded, 'fail', dump(row));
  assert.equal(row.observations.guarded.legacyRawPlanted, true, dump(row));
  assert.equal(row.observations.guarded[name], false, dump(row));
  assert.match(row.why, /legacyRawPlanted: got true, want false/, dump(row));
});

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function swap(source, from, to) {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
}

const linked = (source, here, local = []) =>
  source.replaceAll(
    /from '\.\/([^']+)'/g,
    (_, file) => `from '${local.includes(file) ? `./${file}` : new URL(file, here).href}'`
  );

async function mutant(from, to) {
  const plantFile = new URL('../../cookie-plant.mjs', import.meta.url);
  const runnerFile = new URL('../../guard-runner.mjs', import.meta.url);
  const dir = await mkdtemp(join(tmpdir(), 'legacy-setup-'));
  dirs.push(dir);
  const plantSource = swap(await readFile(plantFile, 'utf8'), from, to);
  await writeFile(join(dir, 'cookie-plant.mjs'), linked(plantSource, plantFile));
  await writeFile(
    join(dir, 'guard-runner.mjs'),
    linked(await readFile(runnerFile, 'utf8'), runnerFile, ['cookie-plant.mjs'])
  );
  return import(pathToFileURL(join(dir, 'guard-runner.mjs')).href);
}

const setupLine = "legacySetup = legacy.ok ? 'accepted' : refused(legacy) ? 'refused' : null;";

test('mutant: a refusal text looser than the strict definition is credited', async () => {
  const runner = await mutant(
    setupLine,
    setupLine.replace(
      'refused(legacy)',
      '/refused/i.test(String(legacy.error?.message ?? legacy.error))'
    )
  );
  const out = await looseRun(runner);
  assert.equal(out.row.observations.guarded[name], true, dump(out.row));
  assert.throws(() => assertNotApplicable(out), assert.AssertionError);
});

test('mutant: a missing method is credited as a refusal', async () => {
  const runner = await mutant(setupLine, "legacySetup = legacy.ok ? 'accepted' : 'refused';");
  const out = await missingRun(runner);
  assert.equal(out.row.observations.guarded[name], true, dump(out.row));
  assert.throws(() => assertNotApplicable(out), assert.AssertionError);
});

test('mutant: an accepted setup is credited', async () => {
  const line = "if (setup === 'accepted') return false;";
  const out = await acceptedRun(await mutant(line, "if (setup === 'accepted') return true;"));
  assert.equal(out.row.observations.guarded[name], true, dump(out.row));
  assert.throws(() => assertAccepted(out), assert.AssertionError);
});

test('mutant: legacySetupRefused gated on legacyInterception again', async () => {
  const out = await plant({
    refusal: catalog.protectedOrigins.refusal,
    observation: { requires: ['legacyInterception'] },
  });
  assert.equal(out.row.observations.guarded[name], 'not-supported', dump(out.row));
  assert.throws(() => assertRefused(out, catalog.protectedOrigins.refusal), assert.AssertionError);
});

test('mutant: the control leg credited from the guarded client', async () => {
  const runner = await mutant(
    '? readerSetup.refused',
    '? legacySetupValue(probe.enabled.legacySetup, notes)'
  );
  const out = await refusedRun(runner);
  assert.equal(out.row.observations.control[name], true, dump(out.row));
  assert.equal(out.row.control, 'fail', dump(out.row));
  assert.throws(() => assertRefused(out, catalog.protectedOrigins.refusal), assert.AssertionError);
});

const missingLine = 'const methodMissing = (out) => !out.ok && out.code === -32601;';
const proofLine = 'const unsupported = reader !== client && methodMissing(setup);';

test('mutant: any reader error proves the legacy method missing', async () => {
  const runner = await mutant(missingLine, 'const methodMissing = (out) => !out.ok;');
  const out = await plant({
    paths: legacyPaths,
    reader: 'error',
    capabilities: { legacyInterception: true },
    runner,
  });
  assert.ok(out.row.notes.includes(readerNote), dump(out.row));
  assert.throws(() => assertLegacyForged(out), assert.AssertionError);
});

test('mutant: the error message decides instead of the protocol code', async () => {
  const runner = await mutant(
    missingLine,
    "const methodMissing = (out) => !out.ok && /wasn't found/.test(out.error?.message);"
  );
  const out = await plant({
    chrome: 'accepts',
    refusal: catalog.protectedOrigins.refusal,
    paths: legacyPaths,
    reader: 'session',
    capabilities: { legacyInterception: true },
    runner,
  });
  assert.throws(() => assertLegacyForged(out), assert.AssertionError);
});

test('mutant: an aliased reader proves the legacy method missing', async () => {
  const runner = await mutant(proofLine, 'const unsupported = methodMissing(setup);');
  const out = await plant({
    paths: legacyPaths,
    alias: true,
    capabilities: { legacyInterception: true },
    runner,
  });
  assert.throws(() => assertLegacyForged(out), assert.AssertionError);
});

test('mutant: the reader proof dropped', async () => {
  const runner = await mutant(proofLine, 'const unsupported = false;');
  const out = await plant({
    paths: legacyPaths,
    capabilities: { legacyInterception: true },
    runner,
  });
  assertLegacyForged(out);
  assert.throws(() => assertLegacySkipped(out), assert.AssertionError);
});
