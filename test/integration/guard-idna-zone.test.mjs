import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { classifierSource } from '@ai-ecoverse/slicc-browsers/classifier';
import { engine as engineJS } from '@ai-ecoverse/slicc-browsers/engine-js';
import { encode } from 'punycode/punycode.es6.js';
import catalog from '../../catalog.json' with { type: 'json' };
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
const written = [
  ...['\u05d0', '\u0628'].flatMap((r) => ['\u1b3a', '\u1b3c', '\u1b42'].map((c) => r + c)),
  '\u05d0\u1b3a\u05d0',
  '\u0627\u1b42',
  '\u200d',
  'a\u0873',
  'a\u{10940}',
  '\u0301a',
  'a\u05d0',
  '\u0660',
  '\ufffd',
  '%FF',
  'vau\u200dlt',
  'ge\u200dt',
  '\uff56\uff41\uff55\uff4c\uff54\u200d',
];
const suffixes = {
  ideographic: (l) => `${l}\u3002sliccy\u3002ai`,
  fullStop: (l) => `${l}\uff0esliccy.ai`,
  halfwidth: (l) => `${l}\uff61sliccy.ai\uff61`,
  encodedLabel: (l) => `${encodeURIComponent(l)}.sliccy.ai`,
  encodedSuffix: (l) => `${l}.%73liccy.ai`,
  encodedDot: (l) => `${l}%2Esliccy%2eai`,
  fullwidth: (l) => `${l}.\uff53\uff4c\uff49\uff43\uff43\uff59.\uff41\uff49`,
  longS: (l) => `${l}.\u017fliccy.ai`,
  softHyphen: (l) => `${l}.slic\u00adcy.ai`,
};
const mapped = new Set(['fullwidth', 'longS', 'softHyphen']);
const writtenStandIn = 'a_b';
const writtenCases = [
  ...written.flatMap((label) =>
    shapes.flatMap((shape) => forms.map((form) => ({ label, url: (l) => form(shape(l)) })))
  ),
  ...written
    .slice(0, 3)
    .flatMap((label) =>
      Object.entries(suffixes).flatMap(([suffix, shape]) =>
        forms.map((form) => ({ label, suffix, url: (l) => form(shape(l)) }))
      )
    ),
];
const rowOf = new Map(writtenCases.map((row) => [row.url(row.label), row]));
const structural = ({ label, url }) => {
  const c = wasm.urlClass(url(standIn));
  return { ...c, origin: c.origin?.replace(standIn, label.toLowerCase()) ?? null };
};
const zoneClass = (c) => (c.protected && c.role !== 'ordinary' ? c : unparseable);
const expected = (row) => zoneClass(structural(row));
const expectedWritten = ({ url }) => {
  const c = wasm.urlClass(url(writtenStandIn));
  return zoneClass({ ...c, origin: c.origin?.replace(`${writtenStandIn}.`, '') ?? null });
};
const differs = (got, want) =>
  got.role !== want.role || got.protected !== want.protected || got.origin !== want.origin;
const misses = (classify) =>
  [
    ...cases.filter((row) => differs(classify(row.url(row.label)), expected(row))),
    ...writtenCases.filter((row) => differs(classify(row.url(row.label)), expectedWritten(row))),
  ].map((row) => row.url(row.label));
const byRole = (classify) => (u) => ({ ...classify(u), origin: wasm.urlClass(u).origin });
const rejectedIn = (u) => rejected.some((l) => u.toLowerCase().includes(`${l}.`));
const real = (u) => wasm.urlClass(u);
const aLabel = (u) => {
  const row = rowOf.get(u);
  return row && real(row.url(`xn--${encode(row.label)}`));
};
const unprotectedLabels = catalog.protectedOrigins.zones.flatMap((z) => z.unprotectedLabels);
const mutants = {
  'an IDNA failure that stays unparseable, as in 1.84.0': (u) =>
    rejectedIn(u) ? unparseable : real(u),
  'a Unicode zone host that stays unparseable, as in 1.84.1': (u) =>
    rowOf.has(u) ? unparseable : real(u),
  'a deep or outside host released to its ordinary class': (u) => {
    const label = rejected.find((l) => u.toLowerCase().includes(`${l}.`));
    if (!label) return real(u);
    const lower = u.toLowerCase();
    const c = wasm.urlClass(lower.replace(label, standIn));
    return { ...c, origin: c.origin?.replace(standIn, label) ?? null };
  },
  'a deep or outside Unicode host released to its ordinary class': (u) => {
    const row = rowOf.get(u);
    const c = row && wasm.urlClass(row.url(writtenStandIn));
    return c && !c.protected ? { ...c, origin: aLabel(u)?.origin ?? null } : real(u);
  },
  'the zone suffix trusted without the label depth': (u) =>
    (rejectedIn(u) || rowOf.has(u)) && /\.sliccy\.ai\.?[:/]/i.test(u)
      ? { protected: true, role: 'slicc', origin: real(u).origin ?? 'https://sliccy.ai' }
      : real(u),
  'a Unicode host given the class of its A-label': (u) => aLabel(u) ?? real(u),
  'an A-label origin invented for a Unicode host': (u) =>
    rowOf.has(u) && real(u).origin ? { ...real(u), origin: aLabel(u).origin } : real(u),
  'a zone suffix matched without the IDNA mapping': (u) =>
    mapped.has(rowOf.get(u)?.suffix) ? unparseable : real(u),
  'a Unicode label read as the reserved label it resembles': (u) => {
    const row = rowOf.get(u);
    const label = row?.label.normalize('NFKC').replaceAll('\u200d', '');
    return label && unprotectedLabels.includes(label) ? real(row.url(label)) : real(u);
  },
  'a startup classifier that answers unparseable when the native URL parser rejects the host': (
    u
  ) => (nativeRejects(u) ? unparseable : byRole(strict[0])(u)),
};

test('a zone host that IDNA rejects keeps the class of its place in the zone in every binding', () => {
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
      ['https://\u05d0\u1b3a.sliccy.ai/', 'slicc'],
      ['https://\u05d0\u1b3a.\uff53liccy.ai/', 'slicc'],
      ['https://\u05d0\u1b3a.sliccy.ai:99999/', 'unparseable'],
      ['https://\u05d0\u1b3a.b.sliccy.ai/', 'unparseable'],
      ['https://\u05d0\u1b3a.example/', 'unparseable'],
      ['https://a%2F\u05d0\u1b3a.sliccy.ai/', 'unparseable'],
    ])
      assert.equal(classify(url).role, role, url);
  assert.equal(real('https://xn--4db870i.sliccy.ai/').role, 'seven');
  assert.equal(real('http://xn--4db870i.sliccy.ai/').role, 'slicc');
  assert.equal(real('https://xn--4db870i.example/').role, 'unparseable');
  assert.equal(real('https://xn--4db870i.b.sliccy.ai/').role, 'unparseable');
  assert.deepEqual(real('https://\u05d0\u1b3a.sliccy.ai/'), {
    protected: true,
    role: 'slicc',
    origin: 'https://sliccy.ai',
  });
  assert.deepEqual(real('https://xn--4db870i.\uff53liccy.ai/').role, 'seven');
  assert.deepEqual(real('https://a%2F\u05d0\u1b3a.sliccy.ai/'), unparseable);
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

test('the shipped vectors reject the 1.84.0 and 1.84.1 fallbacks to unparseable', () => {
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
    vectorMisses(mutants['an IDNA failure that stays unparseable, as in 1.84.0'], (k) =>
      rejectedIn(k) ? unparseable : wasm.storageKeyClass(k)
    ),
    []
  );
  const unicodeZone = (u) => /\/\/[^/?#^]*[^\0-\x7f][^/?#^]*\.sliccy\.ai\.?(?:[:/^]|$)/i.test(u);
  const fallback = (classify) => (u) => (unicodeZone(u) ? unparseable : classify(u));
  const unicodeMisses = vectorMisses(
    fallback(real),
    fallback((k) => wasm.storageKeyClass(k))
  );
  assert.ok(
    unicodeMisses.some((u) => u.startsWith('https://')),
    unicodeMisses
  );
  assert.ok(
    unicodeMisses.some((u) => u.includes('^0')),
    unicodeMisses
  );
});
