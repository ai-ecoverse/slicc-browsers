import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { classifierSource } from '@ai-ecoverse/slicc-browsers/classifier';
import { engine as engineJS } from '@ai-ecoverse/slicc-browsers/engine-js';
import { encode } from 'punycode/punycode.es6.js';
import { engine } from '../../engine.mjs';
import vectors from '../../protected.json' with { type: 'json' };

const wasm = engine({ extraOrigins: vectors.origins });
const js = engineJS({ extraOrigins: vectors.origins });
const realm = (URLClass) =>
  [true, false].map((codegen) =>
    vm.runInNewContext(
      classifierSource(undefined, vectors.origins),
      { URL: URLClass, TextEncoder },
      { contextCodeGeneration: { wasm: codegen, strings: false } }
    )
  );
const startup = realm(URL);
class StrictURL extends URL {
  constructor(...args) {
    super(...args);
    if (/(?:^|\.)xn--/i.test(this.hostname)) throw new TypeError('Invalid URL');
  }
}
const strict = realm(StrictURL);
const nativeRejects = (text) => {
  try {
    let u = new StrictURL(text);
    for (let depth = 0; ['blob:', 'filesystem:', 'view-source:'].includes(u.protocol); depth++)
      u = new StrictURL(u.href.slice(u.protocol.length));
    return false;
  } catch {
    return true;
  }
};
const rejected = [
  ...['\u05d0', '\u0628'].flatMap((r) =>
    ['\u1b3a', '\u1b3c', '\u1b42'].map((c) => `xn--${encode(r + c)}`)
  ),
  'xn--a',
  'xn--1ug',
  'xn--a-lld',
  'xn--a-7w4i',
  'xn--a-4on',
  'xn--zzzzzzzzzzzzzzz',
];
const standIn = 'a1';
const shapes = [
  (l) => `${l}.sliccy.ai`,
  (l) => `${l.toUpperCase()}.SLICCY.AI.`,
  (l) => `${l}.b.sliccy.ai`,
  (l) => `${l}.vault.sliccy.ai`,
  (l) => `${l}.get.sliccy.ai`,
  (l) => `${l}.example`,
  (l) => `${l}.sliccy.ai.example`,
];
const forms = [
  (h) => `https://${h}/`,
  (h) => `https://${h}:8443/p?q#f`,
  (h) => `https://u:p@${h}:443/`,
  (h) => `http://${h}/`,
  (h) => `ws://${h}/`,
  (h) => `wss://${h}/`,
  (h) => `blob:https://${h}/uuid`,
  (h) => `view-source:https://${h}/`,
  (h) => `filesystem:https://${h}/temporary/x`,
  (h) => `view-source:blob:http://${h}/uuid`,
  (h) => `https:${h}/`,
  (h) => ` https://${h}\t/ `,
];
const unparseable = { protected: true, role: 'unparseable', origin: null };
const cases = rejected.flatMap((label) =>
  shapes.flatMap((shape) => forms.map((form) => ({ label, url: (l) => form(shape(l)) })))
);
const unicode = ['\u05d0\u1b3a', '\u0628\u1b42'].flatMap((l) =>
  forms.map((form) => form(`${l}.sliccy.ai`))
);
const structural = ({ label, url }) => {
  const c = wasm.urlClass(url(standIn));
  return { ...c, origin: c.origin?.replace(standIn, label.toLowerCase()) ?? null };
};
const expected = (row) => {
  const c = structural(row);
  return c.protected && c.role !== 'ordinary' ? c : unparseable;
};
const misses = (classify) => [
  ...cases
    .filter((row) => {
      const got = classify(row.url(row.label));
      const want = expected(row);
      return (
        got.role !== want.role || got.protected !== want.protected || got.origin !== want.origin
      );
    })
    .map((row) => row.url(row.label)),
  ...unicode.filter((u) => classify(u).role !== 'unparseable'),
];
const byRole = (classify) => (u) => ({ ...classify(u), origin: wasm.urlClass(u).origin });
const rejectedIn = (u) => rejected.some((l) => u.toLowerCase().includes(`${l}.`));
const real = (u) => wasm.urlClass(u);
const mutants = {
  'an IDNA failure that stays unparseable, as in 1.84.0': (u) =>
    rejectedIn(u) ? unparseable : real(u),
  'a deep or outside host released to its ordinary class': (u) => {
    const label = rejected.find((l) => u.toLowerCase().includes(`${l}.`));
    if (!label) return real(u);
    const lower = u.toLowerCase();
    const c = wasm.urlClass(lower.replace(label, standIn));
    return { ...c, origin: c.origin?.replace(standIn, label) ?? null };
  },
  'the zone suffix trusted without the label depth': (u) =>
    rejectedIn(u) && /\.sliccy\.ai\.?[:/]/i.test(u)
      ? { protected: true, role: 'slicc', origin: real(u).origin }
      : real(u),
  'a Unicode host given the class of its A-label': (u) => {
    const unicodeHost = /https?:\/\/([^./:]+)\.sliccy\.ai/.exec(u)?.[1];
    return unicodeHost && /[^\0-\x7f]/.test(unicodeHost)
      ? real(u.replace(unicodeHost, `xn--${encode(unicodeHost)}`))
      : real(u);
  },
  'a startup classifier that answers unparseable when the native URL parser rejects the host': (
    u
  ) => (nativeRejects(u) ? unparseable : byRole(strict[0])(u)),
};

test('an ASCII zone host that IDNA rejects keeps the class of its zone label in every binding', () => {
  assert.deepEqual(misses(real), []);
  assert.deepEqual(
    misses((u) => js.urlClass(u)),
    []
  );
  for (const classify of startup) assert.deepEqual(misses(byRole(classify)), []);
  for (const classify of strict) assert.deepEqual(misses(byRole(classify)), []);
  for (const classify of strict)
    for (const [url, role] of [
      ['https://xn--a.sliccy.ai/', 'seven'],
      ['http://xn--1ug.sliccy.ai/', 'slicc'],
      ['https://xn--a.sliccy.ai:99999/', 'unparseable'],
      ['https://xn--a.sliccy.ai/a b?c d#e f', 'seven'],
      ['https://xn--a.example/', 'unparseable'],
      ['https://xn--a-5e0o.example/', 'unparseable'],
    ])
      assert.equal(classify(url).role, role, url);
  assert.equal(real('https://xn--4db870i.sliccy.ai/').role, 'seven');
  assert.equal(real('http://xn--4db870i.sliccy.ai/').role, 'slicc');
  assert.equal(real('https://xn--4db870i.example/').role, 'unparseable');
  assert.equal(real('https://xn--4db870i.b.sliccy.ai/').role, 'unparseable');
});

test('lookalike hosts take the class of the host they map to', () => {
  for (const [url, role, origin] of [
    ['https://vault.slicc\u209e.ai/', 'slicc', 'https://vault.sliccy.ai'],
    ['https://x.slicc\u209e.ai/', 'seven', 'https://x.sliccy.ai'],
    ['https://slicc\u209e.ai/', 'ordinary', 'https://sliccy.ai'],
    ['https://xn--vault-zo21c.sliccy.ai/', 'seven', 'https://xn--vault-zo21c.sliccy.ai'],
    ['https://xn--vault-uo21c.sliccy.ai/', 'seven', 'https://xn--vault-uo21c.sliccy.ai'],
    ['https://vault.sliccy.ai/', 'slicc', 'https://vault.sliccy.ai'],
    ['https://x.vault.sliccy.ai/', 'ordinary', 'https://x.vault.sliccy.ai'],
  ]) {
    assert.deepEqual({ role: real(url).role, origin: real(url).origin }, { role, origin }, url);
    assert.deepEqual(js.urlClass(url), real(url), url);
  }
});

for (const [name, mutant] of Object.entries(mutants))
  test(`mutant ${name} fails`, () => {
    assert.notDeepEqual(misses(mutant), []);
  });

test('the shipped vectors reject the 1.84.0 fallback to unparseable', () => {
  const mutant = mutants['an IDNA failure that stays unparseable, as in 1.84.0'];
  const vectorMisses = (classify, key) => [
    ...vectors.urls
      .filter((r) => (classify(r.url).role === 'unparseable') !== (r.unparseable ?? false))
      .map((r) => r.url),
    ...vectors.storageKeys.filter((r) => r.role && key(r.key).role !== r.role).map((r) => r.key),
  ];
  assert.deepEqual(
    vectorMisses(real, (k) => wasm.storageKeyClass(k)),
    []
  );
  assert.notDeepEqual(
    vectorMisses(mutant, (k) => (rejectedIn(k) ? unparseable : wasm.storageKeyClass(k))),
    []
  );
});
