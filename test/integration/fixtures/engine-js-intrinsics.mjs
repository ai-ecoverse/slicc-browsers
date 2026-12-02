import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import catalog from '../../../catalog.json' with { type: 'json' };

const source = readFileSync(new URL('../../../protected-js.mjs', import.meta.url), 'utf8');
let encodes = 0;
let decodes = 0;
const native = {
  TextEncoder: class extends TextEncoder {
    encode(value) {
      encodes++;
      return super.encode(value);
    }
  },
  TextDecoder: class extends TextDecoder {
    decode(value) {
      decodes++;
      return super.decode(value);
    }
  },
};
for (const globals of [{}, native]) {
  const ctx = vm.createContext(globals, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext('delete globalThis.WebAssembly', ctx);
  const mod = new vm.SourceTextModule(source, { context: ctx });
  await mod.link(() => assert.fail('unexpected import'));
  await mod.evaluate();
  ctx.api = mod.namespace;
  ctx.rules = vm.runInContext(`(${JSON.stringify(catalog.protectedOrigins)})`, ctx);
  const setup = `
const extra = 'https://münchen.example';
const current = api.engine({ extraOrigins: [extra] });
const saved = api.protectedOrigins(rules, [extra]);
const text = '/雪'.repeat(65000);
const stringify = JSON.stringify;
const answer = () => stringify([
  current.urlClass(extra + text), current.url('https://ordinary.example'),
  current.batch([{ op: 'refusal', key: 'url.invalid' }, { op: 'info' }]),
  api.protectedOrigins(rules).url(extra), saved.url(extra),
  api.protectedOrigins(rules, [extra]).url(extra),
  api.credentialOrigins().hosts().length,
  api.engine().page({ frames: [{ id: 'top', url: 'https://seven.sliccy.ai/' }] }).mixed,
]);`;
  vm.runInContext(setup, ctx);
  const expected = vm.runInContext('answer()', ctx);
  vm.runInContext(
    `
const reject = () => { throw new Error('late intrinsic lookup'); };
const descriptors = Object.defineProperty;
const objectProto = Object.prototype;
if (globalThis.TextEncoder) {
  TextEncoder.prototype.encode = reject;
  TextDecoder.prototype.decode = reject;
}
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const groups = [
  [Array.prototype, ['includes','every','map','filter','join']],
  [String.prototype, ['charCodeAt','startsWith','toWellFormed','padStart','replace']],
  [RegExp.prototype, ['test','exec']], [Number.prototype, ['toString']],
  [WeakMap.prototype, ['get','set']], [Map.prototype, ['get','set','delete','forEach']],
  [WeakRef.prototype, ['deref']], [typed, ['set','copyWithin','fill']],
  [String, ['fromCharCode']], [Math, ['abs','ceil','clz32','floor','fround','imul','max','min','sqrt','trunc']],
  [JSON, ['parse','stringify']], [Object, ['create','keys','values','hasOwn']],
  [Array, ['isArray','from']], [BigInt, ['asUintN']], [Number, ['isInteger','parseInt']],
];
for (const [obj, props] of groups) for (const key of props) obj[key] = reject;
descriptors(typed, 'length', {get: reject});
descriptors(ArrayBuffer.prototype, 'byteLength', {get: reject});
for (const name of ['Uint8Array','Uint16Array','Uint32Array','Int8Array','Int16Array','Int32Array',
  'Float32Array','Float64Array','DataView','ArrayBuffer','Array','Map','WeakMap','WeakRef','Math','JSON',
  'Number','String','BigInt','Boolean','Object','RegExp','Reflect','TextEncoder','TextDecoder',
  'encodeURIComponent','decodeURIComponent']) descriptors(globalThis, name, {get: reject});
`,
    ctx
  );
  assert.equal(vm.runInContext('answer()', ctx), expected);
  assert.throws(() => vm.runInContext(`current.batch([{op:'unknown'}])`, ctx), /unknown engine op/);
  assert.equal(vm.runInContext('answer()', ctx), expected);
  vm.runInContext("descriptors(objectProto, 'toJSON', { value: reject })", ctx);
  assert.equal(vm.runInContext("current.batch([{op:'url',url:extra}])[0]", ctx), true);
}
assert.ok(encodes > 0 && decodes > 0);
