import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import embedded from '../../engine/engine-wasm.mjs';
import { engine, loadEngine } from '../../engine.mjs';
import vectors from '../../protected.json' with { type: 'json' };
import { credentialOrigins, protectedOrigins } from '../../protected.mjs';
import invalidRules from './fixtures/invalid-engine-rules.json' with { type: 'json' };
import {
  protectedOrigins as frozen,
  credentialOrigins as frozenCredentials,
} from './fixtures/protected-before-engine.mjs';

const disk = readFileSync(new URL('../../engine/engine.wasm', import.meta.url));
const config = { extraOrigins: vectors.origins };
const checks = [
  ['urls', 'url', 'url', 'protected'],
  ['targets', 'target', null, 'protected'],
  ['zoneHosts', 'zoneHost', 'host', 'protected'],
  ['inheritingUrls', 'inheriting', 'url', 'inheriting'],
  ['cookieDomains', 'cookieDomain', 'domain', 'protected'],
  ['storageKeys', 'storageKey', 'key', 'protected'],
  ['kept', 'kept', 'url', 'kept'],
  ['keptTargets', 'keptTarget', null, 'kept'],
];

function digest(text) {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text))
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return h.toString(16).padStart(16, '0');
}

test('the shipped wasm is import-free, within budget, and byte-identical in both bindings', async () => {
  assert.deepEqual(embedded, new Uint8Array(disk));
  assert.ok(disk.length <= 512 * 1024);
  const module = new WebAssembly.Module(disk);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.equal(new WebAssembly.Instance(module).exports.engine_abi(), 1);
  const e = await loadEngine(config);
  const raw = readFileSync(new URL('../../catalog.json', import.meta.url), 'utf8');
  assert.deepEqual(e.info(), { abi: 1, catalogSchema: catalog.schema, digest: digest(raw) });
  assert.deepEqual(engine({ catalog: raw }).info(), e.info());
});

test('the shipped vector decisions agree across JS bindings', async () => {
  const e = engine(config);
  const other = await loadEngine(config);
  const reference = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  for (const [group, method, key, expected] of checks) {
    for (const row of vectors[group] ?? []) {
      const input = key ? row[key] : row;
      const reason = `${group}: ${JSON.stringify(row)}`;
      const expectedResult = method === 'storageKey' ? { protected: row[expected] } : row[expected];
      if (method === 'url' && row.readOnly !== undefined)
        assert.equal(e.urlReadOnly(input), row.readOnly, reason);
      const actual = e[method](input);
      assert.deepEqual(actual, expectedResult, reason);
      assert.equal(
        method === 'storageKey' ? actual.protected : actual,
        reference[method](input),
        reason
      );
      assert.deepEqual(other[method](input), actual, reason);
    }
  }
});

test('embedded rules govern refusals, HAR, classes and extension frames', async () => {
  const e = engine(config);
  const other = await loadEngine(config);
  const reference = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  for (const [key, text] of Object.entries(catalog.refusals)) assert.equal(e.refusal(key), text);
  assert.throws(() => e.refusal('missing'), /unknown refusal key/);
  for (const { url, protected: guarded } of vectors.urls) {
    assert.equal(e.har(url), guarded ? 'exclude' : 'include', url);
    const class1 = e.urlClass(url);
    assert.equal(class1.protected, guarded, url);
    assert.deepEqual(class1, e.urlClass(url), url);
    assert.deepEqual(class1, other.urlClass(url), url);
    assert.equal(e.extensionFrame(url), reference.extensionFrame(url), url);
  }
  assert.ok(config.extraOrigins.every((url) => e.urlClass(url).role === 'extra'));
  assert.ok(config.extraOrigins.every((url) => !engine().url(url)));
});

test('the standalone matcher agrees with the frozen matcher except for the known A-labels', () => {
  const current = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  const old = frozen(catalog.protectedOrigins, vectors.origins);
  for (const [group, method, key] of checks) {
    if (method === 'inheriting' || method === 'zoneHost') continue;
    for (const row of vectors[group] ?? []) {
      const input = key ? row[key] : row;
      const actual = current[method](input);
      const legacy = old[method](input);
      if (method === 'url' && actual !== legacy) {
        assert.equal(actual, true, input);
        assert.ok(current.unparseable(input) && !old.unparseable(input), input);
      } else if (method === 'storageKey' && actual !== legacy) {
        if (input === 'https://ordinary.example/^0file://xn--a.example.com/x')
          assert.equal(actual, false);
        else {
          assert.equal(actual, true, input);
          assert.ok(
            input.split('^').some((part, i) => current.unparseable(i ? part.slice(1) : part)),
            input
          );
        }
      } else assert.equal(actual, legacy, JSON.stringify(row));
      if (method !== 'url') continue;
      assert.equal(current.extensionFrame(input), old.extensionFrame(input), input);
      if (row.readOnly !== undefined)
        assert.equal(current.url(input, { readOnly: true }), row.readOnly, input);
      else
        assert.equal(
          current.url(input, { readOnly: true }),
          old.url(input, { readOnly: true }),
          input
        );
      if (current.unparseable(input) !== old.unparseable(input))
        assert.ok(row.note && current.unparseable(input), input);
    }
  }
});

test('hostile JS values do not escape the legacy matcher interface', () => {
  const rules = { ...catalog.protectedOrigins };
  delete rules.refusal;
  const now = protectedOrigins(rules);
  const old = frozen(rules);
  const cyclic = {};
  cyclic.self = cyclic;
  const hostile = [
    undefined,
    null,
    false,
    0,
    1n,
    {},
    cyclic,
    '\ud800',
    'https://a\ud800.sliccy.ai/',
    'https://ordinary.example/\udc00',
  ];
  for (const value of hostile) {
    for (const op of ['url', 'kept', 'extensionFrame', 'unparseable'])
      assert.equal(now[op](value), old[op](value));
    assert.equal(
      now.url(value, { readOnly: 1n }),
      typeof value === 'string' && value.endsWith('.sliccy.ai/')
        ? true
        : old.url(value, { readOnly: 1n })
    );
    for (const op of ['cookieDomain', 'storageKey']) {
      if (typeof value !== 'string') assert.equal(now[op](value), false);
      else if (op === 'storageKey' && value.endsWith('.sliccy.ai/'))
        assert.ok(now.storageKey(value));
      else assert.equal(now[op](value), old[op](value));
    }
    for (const op of ['target', 'keptTarget']) {
      for (const facts of [
        { url: value },
        { url: 'about:blank', previous: value, contextOrigin: value, opener: value },
        { url: 'https://ordinary.test', type: value, documentURL: value, navigating: value },
      ]) {
        const input = { ...facts, unknown: cyclic, arbitrary: 4n };
        assert.equal(now[op](input), Boolean(old[op](input)));
      }
      assert.doesNotThrow(() => now[op](value));
    }
    const cred = credentialOrigins(catalog.credentialOrigins);
    const prev = frozenCredentials(catalog.credentialOrigins);
    for (const op of ['url', 'cookieDomain', 'storageKey', 'topLevelSite', 'hosts', 'refusal'])
      assert.deepEqual(cred[op](value), prev[op](value));
  }
});

test('the error page retains the original URL comparison, including in a batch', () => {
  const old = frozen(catalog.protectedOrigins);
  const matcher = protectedOrigins(catalog.protectedOrigins);
  const e = engine();
  const url = 'https://seven.sliccy.ai/\ud800';
  const documentURL = catalog.protectedOrigins.errorPage.url;
  const cases = [url, 'https://seven.sliccy.ai/\udc00', 'https://seven.sliccy.ai/\ufffd'].map(
    (unreachableURL) => ({ url, unreachableURL, documentURL })
  );
  const want = cases.map(old.target);
  assert.deepEqual(want, [false, true, true]);
  assert.deepEqual(cases.map(matcher.target), want);
  assert.deepEqual(cases.map(e.target), want);
  assert.deepEqual(e.batch(cases.map((f) => ({ ...f, op: 'target' }))), want);
});

test('the raw-authority read fallback unwraps custom innerSchemes', () => {
  const c = structuredClone(catalog);
  c.protectedOrigins.innerSchemes.push('wrapper');
  const e = engine({ catalog: c });
  const old = frozen(c.protectedOrigins);
  for (const [host, want] of [
    ['xn--a-lld.sliccy.ai', true],
    ['xn--a-lld.example', false],
  ]) {
    const url = 'WRAPPER:https://' + host + '/';
    assert.equal(e.urlReadOnly(url), want);
    assert.equal(e.storageKey(url).protected, want);
    if (URL.canParse('https://' + host)) assert.equal(old.url(url, { readOnly: true }), want);
  }
});

test('a seeded URL corpus never loses a protected navigation or target', () => {
  const now = protectedOrigins(catalog.protectedOrigins);
  const old = frozen(catalog.protectedOrigins);
  let state = 0x4923ac17;
  function next(n) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  }
  for (let i = 0; i < 2048; i++) {
    const label = ['xn--a', 'xn--a-lld', 'seven', 'a' + String.fromCodePoint(next(0x110000))][
      i % 4
    ];
    const url =
      ['', 'blob:', 'filesystem:', 'view-source:'][next(4)] +
      ['https://', 'http://', 'wss://'][next(3)] +
      ['', 'user@'][next(2)] +
      label +
      ['.sliccy.ai', '.example'][next(2)] +
      ['/', ':8443/p'][next(2)];
    const facts = {
      url,
      previous: Boolean(next(2)),
      opener: ['protected', 'unknown', 'unprotected'][next(3)],
    };
    for (const [after, before] of [
      [now.url(url), old.url(url)],
      [now.target(facts), old.target(facts)],
    ]) {
      if (after !== before)
        assert.ok(after && !before && now.unparseable(url) && !old.unparseable(url), url);
    }
  }
});

test('the matcher reuses the engine without sharing extra origins across callers', (t) => {
  const create = WebAssembly.Instance;
  let count = 0;
  t.mock.method(WebAssembly, 'Instance', function (module) {
    count++;
    return new create(module);
  });
  const rules = structuredClone(catalog.protectedOrigins);
  const extra = 'https://extra.test';
  const p = protectedOrigins(rules, [extra]);
  assert.ok(protectedOrigins(rules, [extra]).url(extra));
  assert.equal(count, 1);
  assert.equal(protectedOrigins(rules).url(extra), false);
  assert.ok(p.url(extra));
  assert.equal(protectedOrigins({ ...rules }).url(extra), false);
  assert.equal(count, 3);
  const cred = credentialOrigins({ origins: [extra], refusal: 'custom refusal' });
  for (const fn of ['url', 'cookieDomain', 'storageKey', 'topLevelSite'])
    assert.equal(cred[fn](extra), false);
  assert.deepEqual(cred.hosts(), []);
  assert.equal(cred.refusal(), 'custom refusal');
  assert.equal(credentialOrigins().refusal(), catalog.credentialOrigins.refusal);
});

test('custom rules govern roles, extra extension origins and read-only errors', () => {
  const c = structuredClone(catalog);
  delete c.protectedOrigins.zones;
  c.protectedOrigins.domains = ['example.test'];
  c.seven.originHostPattern = c.seven.originHostPattern.replace('sliccy\\.ai', 'example\\.test');
  c.seven.excludedLabels = ['skip'];
  c.seven.excludedLabelPrefixes = ['reserved-'];
  c.credentialOrigins = { origins: ['https://login.example.org'] };
  const e = engine({ catalog: c, extraOrigins: ['chrome-extension://own'] });
  const urls = [
    ['https://overlap.example.test', 'seven'],
    ['https://overlap.example.test.', 'slicc'],
    ['https://skip.example.test', 'slicc'],
    ['https://reserved-a.example.test', 'slicc'],
    ['http://tenant.example.test', 'slicc'],
    ['view-source:https://tenant.example.test', 'slicc'],
    ['https://a.b.example.test', 'slicc'],
    ['https://-invalid.example.test', 'slicc'],
    ['https://invalid-.example.test', 'slicc'],
    [`https://${'a'.repeat(63)}.example.test`, 'seven'],
    [`https://${'a'.repeat(64)}.example.test`, 'slicc'],
    ['https://seven.sliccy.ai', 'ordinary'],
    ['https://login.example.org', 'ordinary'],
  ];
  for (const [url, role] of urls) assert.equal(e.urlClass(url).role, role, url);
  assert.equal(e.info().digest, digest(JSON.stringify(c)));
  assert.equal(e.unparseable('broken'), true);
  assert.equal(e.url('broken', { readOnly: true }), false);
  assert.equal(e.urlReadOnly('broken'), false);
  assert.equal(e.extensionFrame('chrome-extension://own/page'), false);
  assert.equal(e.extensionFrame('chrome-extension://other/page'), true);
  assert.deepEqual(e.storageKey('https://login.example.org'), { protected: false });
  for (const op of [
    'credentialUrl',
    'credentialCookieDomain',
    'credentialTopLevelSite',
    'credentialStorageKey',
    'credentialHosts',
    'credentialRefusal',
  ]) {
    assert.equal(Object.hasOwn(e, op), false);
    assert.throws(
      () => e.batch([{ op, url: 'https://login.example.org', key: '', domain: '' }]),
      /unknown engine op/
    );
  }
  assert.deepEqual(
    e.batch(urls.map(([url]) => ({ op: 'urlClass', url }))),
    urls.map(([url]) => e.urlClass(url))
  );
  assert.throws(() => e.batch([{ op: 'unsupported' }]));
  assert.throws(() => engine({ catalog: {} }));
  c.seven.originHostPattern = '^.*$';
  assert.throws(() => engine({ catalog: c }), /unsupported seven originHostPattern/);
});

test('invalid custom protected-origin rules fail at initialization with a field name', () => {
  for (const { field, value, error } of invalidRules) {
    const c = structuredClone(catalog);
    const path = field.split('.');
    const key = path.pop();
    path.reduce((rules, part) => rules[part], c.protectedOrigins)[key] = value;
    assert.throws(
      () => engine({ catalog: c }),
      (e) => e.message.includes(error),
      field
    );
  }
});

test('zones and a catalog that lists kept origins agree with the reference', () => {
  const pilot = 'https://lease-pilot.sliccy.ai';
  const c = structuredClone(catalog);
  c.protectedOrigins.keptOrigins = [pilot];
  c.protectedOrigins.zones = c.protectedOrigins.zones.map((z) => ({
    ...z,
    unprotectedLabels: z.unprotectedLabels.filter((label) => label !== 'lease-pilot'),
  }));
  const e = engine({ catalog: c });
  const reference = protectedOrigins(c.protectedOrigins);
  for (const url of [
    `${pilot}/`,
    `${pilot}:8443/`,
    `http://lease-pilot.sliccy.ai/`,
    'https://a.lease-pilot.sliccy.ai/',
    'https://seven.sliccy.ai/',
    `view-source:${pilot}/`,
  ]) {
    assert.equal(e.kept(url), reference.kept(url), url);
    assert.equal(e.url(url), reference.url(url), url);
  }
  assert.equal(e.kept(`${pilot}/`), true);
  for (const facts of [
    { url: 'about:blank', contextOrigin: pilot },
    { url: 'about:blank', contextOrigin: `${pilot}/` },
    { url: 'about:blank', opener: 'protected' },
  ])
    assert.equal(e.keptTarget(facts), reference.keptTarget(facts), JSON.stringify(facts));
  assert.equal(engine().kept(`${pilot}/`), false);
  for (const [url, role] of [
    ['https://main--seven.sliccy.ai/', 'seven'],
    ['https://vault-feature-x.sliccy.ai/', 'slicc'],
    ['https://get.sliccy.ai/', 'ordinary'],
    ['https://sliccy.ai/', 'ordinary'],
    ['https://a.b.sliccy.ai/', 'ordinary'],
  ])
    assert.equal(engine().urlClass(url).role, role, url);
});

test('an uninitialized instance and failed reinitialization never produce a decision', () => {
  const x = new WebAssembly.Instance(new WebAssembly.Module(disk)).exports;
  const exchange = (name, text) => {
    const bytes = new TextEncoder().encode(text);
    const ptr = x.engine_alloc(bytes.length);
    new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
    const packed = x[name](ptr, bytes.length);
    const start = Number(BigInt.asUintN(64, packed) >> 32n);
    const length = Number(packed & 0xffffffffn);
    const result = JSON.parse(
      new TextDecoder().decode(new Uint8Array(x.memory.buffer, start, length))
    );
    x.engine_free(start, length);
    x.engine_free(ptr, bytes.length);
    return result;
  };
  const request = JSON.stringify({ op: 'url', url: 'file:///' });
  assert.equal(typeof exchange('engine_call', request).error, 'string');
  assert.deepEqual(exchange('engine_init', '{}'), { ok: true });
  assert.deepEqual(exchange('engine_call', request), { ok: true });
  assert.equal(typeof exchange('engine_init', '{').error, 'string');
  assert.equal(typeof exchange('engine_call', request).error, 'string');
});

test('a wasm trap throws and the next decision uses a fresh instance with the original config', (t) => {
  const instantiate = WebAssembly.Instance;
  let count = 0;
  t.mock.method(WebAssembly, 'Instance', function (module) {
    const { exports } = new instantiate(module);
    if (++count > 1) return { exports };
    return { exports: { ...exports, engine_call: () => exports.engine_alloc(-1) } };
  });
  const e = engine(config);
  assert.throws(() => e.url(vectors.origins[0]), WebAssembly.RuntimeError);
  assert.equal(e.url(vectors.origins[0]), true);
  assert.equal(count, 2);
});
