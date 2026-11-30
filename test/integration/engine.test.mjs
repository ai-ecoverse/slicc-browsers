import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import embedded from '../../engine/engine-wasm.mjs';
import { engine, loadEngine } from '../../engine.mjs';
import vectors from '../../protected.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

const disk = readFileSync(new URL('../../engine/engine.wasm', import.meta.url));
const config = { extraOrigins: vectors.origins };
const checks = [
  ['urls', 'url', 'url', 'protected'],
  ['targets', 'target', null, 'protected'],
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

test('every protected.json decision agrees with the reference and is deterministic', async () => {
  const e = engine(config);
  const other = await loadEngine(config);
  const reference = protectedOrigins(catalog.protectedOrigins, vectors.origins);
  for (const [group, method, key, expected] of checks) {
    for (const row of vectors[group] ?? []) {
      const input = key ? row[key] : row;
      const reason = `${group}: ${JSON.stringify(row)}`;
      const expectedResult = method === 'storageKey' ? { protected: row[expected] } : row[expected];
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

test('custom rules govern roles, extra extension origins and read-only errors', () => {
  const c = structuredClone(catalog);
  c.protectedOrigins.domains = ['example.test'];
  c.protectedOrigins.zones = [];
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
