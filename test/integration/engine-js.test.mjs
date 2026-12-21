import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as wasm from '@ai-ecoverse/slicc-browsers/engine';
import * as js from '@ai-ecoverse/slicc-browsers/engine-js';
import * as protectedWasm from '@ai-ecoverse/slicc-browsers/protected.mjs';
import * as standalone from '@ai-ecoverse/slicc-browsers/protected-js.mjs';
import catalog from '../../catalog.json' with { type: 'json' };
import pages from '../../engine-vectors.json' with { type: 'json' };
import vectors from '../../protected.json' with { type: 'json' };
import { buildEngineJS } from '../../scripts/engine-js.mjs';
import { fixture, pilot } from './fixtures/kept-origins.mjs';
import sourceRow from './testdata/source-evidence.json' with { type: 'json' };

test('the JS artifacts require no dynamic code; the standalone file fits in 2 MiB', () => {
  for (const path of ['engine/engine-js.mjs', 'protected-js.mjs']) {
    const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
    const names = catalog.protectedOrigins.clientStartupScripts.reservedBindingNames;
    assert.doesNotMatch(
      bytes.toString().replaceAll(JSON.stringify(names), '[]'),
      /WebAssembly|(?:eval|Function|import)\s*\(/
    );
    assert.ok(bytes.length <= 2 * 1024 * 1024, `${path}: ${bytes.length} bytes`);
  }
  assert.deepEqual(Object.keys(js), Object.keys(wasm));
  assert.deepEqual(Object.keys(standalone), Object.keys(protectedWasm));
  for (const [key, fn] of Object.entries(standalone)) assert.equal(fn.name, key);
});

test('the init-script bundle keeps its intrinsics when the page replaces globals and methods', () => {
  execFileSync(process.execPath, [
    '--experimental-vm-modules',
    '--no-warnings',
    fileURLToPath(new URL('./fixtures/engine-js-intrinsics.mjs', import.meta.url)),
  ]);
});

test('invalid extra-origin configurations reject across the JS bindings and standalone matchers', async () => {
  for (const { extraOrigins, error } of vectors.configErrors) {
    for (const api of [wasm, js]) {
      assert.throws(() => api.engine({ extraOrigins }), { message: error });
      await assert.rejects(api.loadEngine({ extraOrigins }), { message: error });
    }
    for (const api of [protectedWasm, standalone]) {
      assert.throws(() => api.protectedOrigins(catalog.protectedOrigins, extraOrigins), {
        message: error,
      });
    }
  }
  for (const api of [protectedWasm, standalone]) {
    for (const invalid of [{}, [null], [42]]) {
      assert.throws(() => api.protectedOrigins(catalog.protectedOrigins, invalid), /extraOrigins/);
    }
  }
});

test('standalone extra-origin checks use the array predicate captured at import', (t) => {
  const rules = structuredClone(catalog.protectedOrigins);
  const extra = 'https://extra.example';
  for (const api of [protectedWasm, standalone]) api.protectedOrigins(rules, [extra]);
  t.mock.method(Array, 'isArray', () => false);
  for (const api of [protectedWasm, standalone]) {
    assert.equal(api.protectedOrigins(rules, [extra]).cookieDomain('extra.example'), true);
    assert.throws(() => api.protectedOrigins(rules, {}), /extraOrigins must be an array/);
  }
});

function compare(calls) {
  const config = { extraOrigins: vectors.origins };
  const a = js.engine(config);
  const b = wasm.engine(config);
  for (let i = 0; i < calls.length; i += 64) {
    const batch = calls.slice(i, i + 64);
    assert.equal(JSON.stringify(a.batch(batch)), JSON.stringify(b.batch(batch)), `batch at ${i}`);
  }
}

test('every public operation agrees byte for byte with wasm under all catalog forms', () => {
  const args = (group, key) => group.map((row) => [key ? row[key] : row]);
  const url = args(vectors.urls, 'url');
  const mixed = (op) =>
    pages.rows
      .filter((row) => row.op === op)
      .map((row) => {
        if (op === 'capture') return [row.frame];
        if (op === 'page') return [pages.pages[row.page]];
        return [
          {
            ...row,
            page: pages.pages[row.page],
            addressed: pages.proofs[row.addressed],
            context: pages.proofs[row.context],
          },
        ];
      });
  const operations = {
    url,
    urlReadOnly: url,
    urlClass: [...url, ...vectors.origins.map((v) => [v])],
    unparseable: url,
    har: url,
    target: args(vectors.targets),
    targetClass: args(vectors.targets),
    frame: args(vectors.frames),
    frameClass: args(vectors.frames),
    sealed: args([...vectors.targets, ...vectors.frames]),
    verifyErrorRoot: pages.errorRoots.flatMap(({ expected, rows }) =>
      rows.map((r) => [r.targetId, r.frame, expected])
    ),
    kept: args([...vectors.urls, ...(vectors.kept ?? []), ...fixture.kept], 'url'),
    keptTarget: args([...vectors.targets, ...(vectors.keptTargets ?? []), ...fixture.keptTargets]),
    zoneHost: args(vectors.zoneHosts, 'host'),
    credentialHost: args([...vectors.credentialHosts, ...vectors.urls], 'url'),
    foreignWorld: args(vectors.foreignWorlds, 'origin'),
    extensionFrame: args(vectors.foreignWorlds, 'origin'),
    inheriting: args(vectors.inheritingUrls, 'url'),
    cookieDomain: args(vectors.cookieDomains, 'domain'),
    storageKey: args(vectors.storageKeys, 'key'),
    storageKeyClass: args(vectors.storageKeys, 'key'),
    refusal: Object.keys(catalog.refusals).map((k) => [k]),
    info: [[]],
    page: mixed('page'),
    capture: mixed('capture'),
    reply: mixed('reply'),
    command: mixed('command'),
    event: mixed('event'),
    sourceEvidence: [[sourceRow.facts]],
    projectSealedPayload: [
      ...pages.rows
        .filter((row) => row.op === 'event')
        .map(({ method, params }) => [method, params]),
      ...[null, [], 'x', 0, false].map((params) => ['Network.requestWillBeSent', params]),
    ],
    batch: [[vectors.urls.map(({ url }) => ({ op: 'urlClass', url }))]],
  };
  const custom = structuredClone(catalog);
  custom.protectedOrigins.keptOrigins = [pilot];
  for (const zone of custom.protectedOrigins.zones)
    zone.unprotectedLabels = zone.unprotectedLabels.filter((name) => name !== 'lease-pilot');
  for (const config of [
    {},
    { extraOrigins: vectors.origins },
    { catalog: custom },
    { catalog: JSON.stringify(custom) },
  ]) {
    const a = js.engine(config),
      b = wasm.engine(config);
    assert.deepEqual(Object.keys(operations).sort(), Object.keys(b).sort());
    assert.deepEqual(Object.keys(operations).sort(), Object.keys(a).sort());
    for (const [op, rows] of Object.entries(operations)) {
      assert.ok(rows.length > 0, 'no data for ' + op);
      for (const [index, input] of rows.entries())
        assert.equal(
          JSON.stringify(a[op](...input)),
          JSON.stringify(b[op](...input)),
          op + ' row ' + index
        );
    }
    assert.equal(a.kept(pilot), !!config.catalog);
  }
});

test('a translated allocation trap discards the instance and restores the original config', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-js-trap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wasmPath = fileURLToPath(new URL('../../engine/engine.wasm', import.meta.url));
  await buildEngineJS(wasmPath, {
    runtime: 'test/integration/fixtures/crashing-engine-js.mjs',
    write: true,
    outdir: dir,
  });
  const { engine } = await import(pathToFileURL(join(dir, 'engine-js.mjs')));
  const extra = 'https://extra.example';
  const e = engine({ extraOrigins: [extra] });
  assert.throws(() => e.url(extra), /abort/);
  assert.equal(e.url(extra), true);
  assert.equal(e.url('https://example.com'), false);
});

test('generated documents, contexts, and storage keys give byte-identical answers', () => {
  const calls = [];
  for (const scheme of ['https', 'ws', 'file', 'chrome-extension']) {
    for (const host of ['example.test', 'seven.sliccy.ai', 'ü.example', '[::1]', '[']) {
      for (const path of ['', ':8443/a', '/🦊', '/\ud800', '/%20?q=%00']) {
        const url = `${scheme}://${host}${path}`;
        calls.push(
          { op: 'urlClass', url },
          { op: 'targetClass', url: 'about:blank', contextOrigin: url },
          { op: 'storageKey', key: `https://example.test/^0${url}` },
          { op: 'frameClass', url: `view-source:${url}` }
        );
      }
    }
  }
  compare(calls);
});

test('each JS binding owns its memory and restores its original config after an error', async () => {
  const extra = 'https://münchen.example';
  const a = await js.loadEngine({ extraOrigins: [extra] });
  const b = js.engine();
  assert.deepEqual(Object.keys(a), Object.keys(wasm.engine()));
  assert.equal(a.url(extra), true);
  assert.equal(b.url(extra), false);
  const frame = { url: `${extra}/${'x'.repeat(128 * 1024)}` };
  assert.deepEqual(b.frameClass(frame), wasm.engine().frameClass(frame));
  assert.throws(() => a.batch([{ op: 'unknown' }]), /unknown engine op/);
  assert.equal(a.url(extra), true);
  assert.equal(b.url(extra), false);
  const matcher = standalone.protectedOrigins(catalog.protectedOrigins, [extra]);
  assert.equal(matcher.url(extra), true);
  assert.notEqual(standalone.protectedOrigins(catalog.protectedOrigins).page, matcher.page);
  assert.equal(standalone.protectedOrigins(catalog.protectedOrigins, [extra]).page, matcher.page);
  assert.equal(
    standalone.credentialOrigins().refusal(),
    protectedWasm.credentialOrigins().refusal()
  );
});
