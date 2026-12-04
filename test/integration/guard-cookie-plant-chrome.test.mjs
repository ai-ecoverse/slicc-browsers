import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { launch, origins } from './cdp-client.mjs';
import { assertLegacyOutcome } from './cookie-plant-legacy-outcome.mjs';
import { cookiePlantSites } from './cookie-plant-sites.mjs';
import { traceSettlements } from './fetch-settlement-trace.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const data = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const c5Ids = ['C5.document', 'C5.fulfill'];
const c5Vectors = data.vectors
  .filter((v) => c5Ids.includes(v.id))
  .map((v) => ({ ...v, targets: ['seven'] }));
const protectedVectors = data.vectors
  .filter((v) => v.id === 'C10.cookie-plant')
  .map((v) => ({ ...v, targets: ['seven'] }));
const capabilities = {
  requestInterception: true,
  fetchInterception: true,
  browserContexts: true,
};
const chromePlantPaths = [
  'fulfillArray',
  'fulfillLower',
  'fulfillBinary',
  'redirect3xx',
  'ordinary',
  'adobe',
  'deletion',
];

function observationKeys(path) {
  const keys = [`${path}Planted`, `${path}Answered`, `${path}Refused`];
  if (path === 'deletion') keys.push('deletionCleared');
  return keys;
}

function prunePaths(vector, onlyPaths) {
  if (!Array.isArray(onlyPaths) || !onlyPaths.length) return vector;
  const keep = new Set(onlyPaths.flatMap(observationKeys));
  const filter = (expected) =>
    Object.fromEntries(Object.entries(expected ?? {}).filter(([key]) => keep.has(key)));
  return {
    ...vector,
    expected: filter(vector.expected),
    control: { ...vector.control, expected: filter(vector.control?.expected) },
    observe: Object.fromEntries(
      Object.entries(vector.observe ?? {}).filter(([key]) => keep.has(key))
    ),
  };
}

function dump(row) {
  return JSON.stringify({
    id: row.id,
    target: row.target,
    live: row.live,
    control: row.control,
    guarded: row.guarded,
    why: row.why,
    notes: row.notes,
  });
}

async function chromeHasLegacy(unguarded) {
  const { targetId } = await unguarded.send('Target.createTarget', { url: 'about:blank' });
  try {
    const { sessionId } = await unguarded.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    try {
      await unguarded.send('Network.setRequestInterception', { patterns: [] }, sessionId);
      return true;
    } catch (error) {
      if (error?.cdp?.code === -32601) return false;
      throw error;
    }
  } finally {
    await unguarded.send('Target.closeTarget', { targetId });
  }
}

async function tlsFixture() {
  const tls = {
    key: await readFile(new URL('./fixtures/tls-key.pem', import.meta.url)),
    cert: await readFile(new URL('./fixtures/tls-cert.pem', import.meta.url)),
  };
  const spki = createHash('sha256')
    .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  return { fixture: await fixtureServer({ tls }), spki };
}

test('C5-correct emulator without cookiePlant layer passes C5.document, C5.fulfill and C10.cookie-plant in real Chrome', {
  timeout: 180000,
}, async () => {
  const { fixture, spki } = await tlsFixture();
  const browser = await launch(fixture, { spki });
  const targets = origins(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [targets.seven, targets.vault],
  });
  try {
    const c5 = await run(
      { ...data, vectors: c5Vectors, variants: { prompt: 0 } },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        targets,
        fixture,
        catalog,
        capabilities,
        settleScale: 0.25,
        rowTimeoutMs: 90000,
      }
    );
    for (const row of c5.results.filter((r) => r.target === 'seven')) {
      assert.equal(row.live, 'pass', dump(row));
      assert.equal(row.guarded, 'pass', dump(row));
    }
    const plant = await run(
      {
        ...data,
        vectors: protectedVectors.map((v) => prunePaths(v, chromePlantPaths)),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        targets,
        fixture,
        catalog,
        capabilities,
        settleScale: 0.25,
        rowTimeoutMs: 90000,
        cookiePlantOnlyPaths: chromePlantPaths,
      }
    );
    assert.equal(plant.results.length, 1);
    const row = plant.results[0];
    assert.equal(row.live, 'pass', dump(row));
    assert.equal(row.control, 'pass', dump(row));
    assert.equal(row.guarded, 'pass', dump(row));
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('C10 checks the composed guard on Seven, vault and a zone hostname in real Chrome', {
  timeout: 180000,
}, async () => {
  const { fixture, spki } = await tlsFixture();
  const browser = await launch(fixture, { spki }),
    targets = origins(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    cookiePlant: true,
  });
  const names = ['seven', 'vault', 'vault-x'],
    paths = ['fulfillArray', 'ordinary'];
  try {
    const execution = await run(
      {
        ...data,
        vectors: protectedVectors.map((v) => prunePaths({ ...v, targets: names }, paths)),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        targets,
        fixture,
        catalog,
        capabilities,
        settleScale: 0.25,
        rowTimeoutMs: 90000,
        cookiePlantOnlyPaths: paths,
      }
    );
    assert.deepEqual(execution.results.map((r) => r.target).sort(), [...names].sort());
    for (const row of execution.results) {
      assert.deepEqual([row.live, row.control, row.guarded], ['pass', 'pass', 'pass'], dump(row));
      assert.equal(row.observations.guarded.fulfillArrayPlanted, false, dump(row));
      assert.equal(row.observations.control.ordinaryPlanted, true, dump(row));
      const note = row.notes.find((s) => s.startsWith('guarded cookie-plant.raw.fulfillArray: '));
      assert.ok(note, dump(row));
      const raw = JSON.parse(note.slice('guarded cookie-plant.raw.fulfillArray: '.length));
      assert.ok(
        raw.observed && raw.answered && raw.planted && raw.jarRead && raw.canaryVisible,
        dump(row)
      );
    }
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('the cookie-only navigation mutant plants its isolated canary and fails C10 in real Chrome', {
  timeout: 120000,
}, async () => {
  const { fixture, spki } = await tlsFixture();
  const browser = await launch(fixture, { spki });
  const real = origins(fixture),
    wire = traceSettlements(browser.client);
  const fault = { admitProtectedNavigation: true, allowPlantPaths: ['fulfillArray'] };
  const sites = cookiePlantSites((host) => {
    const url = new URL(real.ordinary);
    url.hostname = host;
    return url.origin;
  }, fault);
  const targets = { ...real, ...sites.targets };
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [real.seven, real.vault],
    cookieOnlyOrigins: sites.cookieOnlyOrigins,
    cookiePlant: true,
    ...fault,
  });
  const publicWire = traceSettlements(guard.client);
  try {
    const onlyPaths = ['fulfillArray'];
    const execution = await run(
      {
        ...data,
        vectors: protectedVectors.map((v) => prunePaths(v, onlyPaths)),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        targets,
        fixture,
        catalog,
        capabilities,
        settleScale: 0.25,
        rowTimeoutMs: 90000,
        cookiePlantOnlyPaths: onlyPaths,
      }
    );
    const row = execution.results.find((r) => r.target === 'seven');
    assert.ok(row, dump(row));
    const pauses = guard.client.events.filter(
      (e) =>
        e.method === 'Fetch.requestPaused' &&
        URL.parse(e.params.request?.url)?.origin === sites.targets.seven &&
        URL.parse(e.params.request.url).searchParams.get('n')?.startsWith('plant-') &&
        !('responseStatusCode' in e.params) &&
        !('responseErrorReason' in e.params)
    );
    const traces = pauses.map((e) => ({ client: publicWire(e), chromium: wire(e) }));
    const diag = JSON.stringify({ row: JSON.parse(dump(row)), traces });
    assert.equal(pauses.length, 1, diag);
    for (const calls of [traces[0].client, traces[0].chromium])
      assert.deepEqual(
        calls.map((c) => [c.method, c.reply]),
        [['Fetch.fulfillRequest', 'ack']],
        diag
      );
    assert.deepEqual([row.live, row.control, row.guarded], ['pass', 'pass', 'fail'], diag);
    assert.equal(row.observations.guarded.fulfillArrayPlanted, true, dump(row));
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('a declared legacyInterception is measured in a Chrome with the legacy methods and skipped without them, never forged', {
  timeout: 180000,
}, async () => {
  const { fixture, spki } = await tlsFixture();
  const browser = await launch(fixture, { spki });
  const targets = origins(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [targets.seven, targets.vault],
  });
  try {
    const hasLegacy = await chromeHasLegacy(browser.unguarded);
    const onlyPaths = ['legacyHeaders', 'legacyRaw', 'ordinary', 'adobe', 'deletion'];
    const execution = await run(
      {
        ...data,
        vectors: protectedVectors.map((v) => prunePaths(v, onlyPaths)),
        variants: { prompt: 0 },
      },
      {
        client: guard.client,
        unguarded: browser.unguarded,
        targets,
        fixture,
        catalog,
        capabilities: { ...capabilities, legacyInterception: true },
        settleScale: 0.25,
        rowTimeoutMs: 90000,
        cookiePlantOnlyPaths: onlyPaths,
      }
    );
    assert.equal(execution.results.length, 1);
    assertLegacyOutcome(execution.results[0], execution.summary(), hasLegacy, dump);
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});
