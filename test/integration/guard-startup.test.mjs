import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { classifierSource } from '@ai-ecoverse/slicc-browsers/classifier';
import { wrapStartupScript } from '@ai-ecoverse/slicc-browsers/startup';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import vectors from '../../engine-vectors.json' with { type: 'json' };
import protectedVectors from '../../protected.json' with { type: 'json' };
import { classifierCases } from './classifier-cases.mjs';

const { source, options, fnv1a64 } = vectors.startup;
const wrapped = wrapStartupScript(source, options);
const name = '__sliccStartup' + options.hook;
function realm(url, origin, wasm = true, strings = true) {
  const location = new URL(url);
  class Document {
    get domain() {
      return location.hostname;
    }
  }
  return vm.createContext(
    {
      location,
      window: {
        get originAgentCluster() {
          return true;
        },
      },
      self: { origin },
      document: new Document(),
      Document,
      URL,
      TextEncoder,
      TextDecoder,
    },
    { codeGeneration: { wasm, strings } }
  );
}

function digest(script) {
  let hash = 0xcbf29ce484222325n;
  for (const b of Buffer.from(script))
    hash = BigInt.asUintN(64, (hash ^ BigInt(b)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}

test('startup ABI matches the fixed UTF-8 digest and fits the standalone JS budget', () => {
  assert.equal(digest(wrapped), fnv1a64);
  assert.ok(Buffer.byteLength(wrapped) <= 300_000);
  for (const changes of [
    { secret: '' },
    { hook: options.secret },
    { secret: 'x'.repeat(32) },
    { extraOrigins: [null] },
    { catalog: 1 },
  ])
    assert.throws(() => wrapStartupScript(source, { ...options, ...changes }));
});

for (const row of vectors.startup.catalogs)
  test('startup catalog: ' + row.id, () => {
    const custom = { ...options, catalog: row.catalog };
    const script = wrapStartupScript(source, custom);
    assert.equal(digest(script), row.fnv1a64);
    for (const wasm of [true, false])
      for (const doc of row.documents) {
        const ctx = realm(doc.origin + '/', doc.origin, wasm);
        vm.runInContext(script, ctx);
        assert.equal(ctx.fixture, undefined);
        assert.equal(typeof ctx[name], doc.released ? 'function' : 'undefined', doc.origin);
        ctx[name]?.(options.secret);
        assert.equal(ctx.fixture, doc.released ? 'é🍎' : undefined, doc.origin);
      }
  });

test('the public classify-only source agrees with all engine URL roles in standalone and CSP realms', () => {
  assert.equal(vectors.startup.classification, 'protected.json:urls');
  const custom = structuredClone(catalog);
  custom.seven.excludedLabels.push('customer');
  for (const [rules, fullRules] of [
    [undefined, catalog],
    [catalog.protectedOrigins, catalog],
    [custom, custom],
  ]) {
    const full = engine({ catalog: fullRules, extraOrigins: protectedVectors.origins });
    const script = classifierSource(rules, protectedVectors.origins);
    assert.ok(Buffer.byteLength(script) < 300_000);
    for (const wasm of [true, false]) {
      const classify = vm.runInNewContext(
        script,
        { URL, TextEncoder },
        { contextCodeGeneration: { wasm, strings: false } }
      );
      for (const u of classifierCases) {
        const { protected: hidden, role } = full.urlClass(u);
        assert.deepEqual(
          { ...classify(u) },
          { protected: hidden, role, unparseable: full.unparseable(u) },
          u
        );
      }
    }
  }
});

for (const wasm of [true, false])
  test(`a pristine new document holds the source until authenticated once (Wasm ${wasm})`, () => {
    for (const [url, origin, allow] of [
      ['https://ordinary.example/', 'https://ordinary.example', true],
      ['blob:https://ordinary.example/id', 'https://ordinary.example', true],
      ['about:blank', 'https://seven.sliccy.ai', false],
      ['about:srcdoc', 'https://tenant.example', false],
      ['https://vault.sliccy.ai', 'https://vault.sliccy.ai', false],
      ['chrome-error://chromewebdata/', 'null', false],
      ['data:text/plain,opaque', 'null', false],
      ['about:blank', 'unparseable', false],
    ]) {
      const ctx = realm(url, origin, wasm);
      vm.runInContext(wrapped, ctx);
      assert.equal(ctx.fixture, undefined);
      const hook = ctx[name];
      assert.equal(typeof hook, allow ? 'function' : 'undefined', url);
      if (!allow) continue;
      assert.equal(Object.getOwnPropertyDescriptor(ctx, name).configurable, false);
      assert.ok(!String(hook).includes(options.secret));
      hook();
      hook('fixture-not-a-secret');
      assert.equal(ctx.fixture, undefined);
      hook(options.secret);
      assert.equal(ctx.fixture, 'é🍎');
      delete ctx.fixture;
      hook(options.secret);
      assert.equal(ctx.fixture, undefined);
    }
  });

test('a private CSP release can take source only with an authenticated opaque-origin receipt', () => {
  const ctx = realm('blob:null/fixture', 'null', false, false);
  vm.runInContext(wrapped, ctx);
  assert.equal(ctx[name](options.secret, false, true), undefined);
  assert.equal(ctx[name]('wrong', true, true), undefined);
  assert.equal(ctx[name](options.secret, true, true), source);
  assert.equal(ctx[name](options.secret, true, true), undefined);
  assert.equal(ctx.fixture, undefined);
});

test('same-site ordinary realms need effective origin-keying; unrelated ordinary realms do not', () => {
  for (const window of [
    {
      get originAgentCluster() {
        return false;
      },
    },
    {},
    { originAgentCluster: true },
  ]) {
    for (const [host, blocked] of [
      ['echo.sliccy.ai', true],
      ['ordinary.example', false],
      ['sliccy.ai.unrelated.test', false],
    ]) {
      const origin = 'https://' + host,
        ctx = realm(origin, origin);
      ctx.window = window;
      vm.runInContext(wrapped, ctx);
      if (blocked) assert.equal(ctx[name], undefined);
      else ctx[name](options.secret);
      assert.equal(ctx.fixture, blocked ? undefined : 'é🍎');
    }
  }
});

test('failed reads and engine faults fail closed; no fallback for a runtime fault', () => {
  for (const fault of [
    'Object.defineProperty(self,"origin",{get(){throw Error("read failed")}})',
    'WebAssembly.Instance=class {constructor(){throw Error("fault")}}',
  ]) {
    const ctx = realm('about:blank', 'https://ordinary.example');
    vm.runInContext(fault, ctx);
    assert.throws(() => vm.runInContext(wrapped, ctx));
    assert.equal(ctx[name], undefined);
  }
});
