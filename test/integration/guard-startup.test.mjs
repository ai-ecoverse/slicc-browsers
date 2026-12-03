import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { wrapStartupScript } from '@ai-ecoverse/slicc-browsers/startup';
import vectors from '../../engine-vectors.json' with { type: 'json' };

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

test('startup ABI matches the fixed UTF-8 digest and fits the standalone JS budget', () => {
  let hash = 0xcbf29ce484222325n;
  for (const b of Buffer.from(wrapped))
    hash = BigInt.asUintN(64, (hash ^ BigInt(b)) * 0x100000001b3n);
  assert.equal(hash.toString(16).padStart(16, '0'), fnv1a64);
  assert.ok(Buffer.byteLength(wrapped) <= 2 * 1024 * 1024);
  for (const changes of [
    { secret: '' },
    { hook: options.secret },
    { secret: 'x'.repeat(32) },
    { extraOrigins: [null] },
    { catalog: 1 },
  ])
    assert.throws(() => wrapStartupScript(source, { ...options, ...changes }));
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
  const ctx = realm('about:blank', 'null', false, false);
  vm.runInContext(wrapped, ctx);
  assert.equal(ctx[name](options.secret, false, true), undefined);
  assert.equal(ctx[name]('wrong', true, true), undefined);
  assert.equal(ctx[name](options.secret, true, true), source);
  assert.equal(ctx[name](options.secret, true, true), undefined);
  assert.equal(ctx.fixture, undefined);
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
