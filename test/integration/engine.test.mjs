import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import embedded from '../../engine/engine-wasm.mjs';
import { engine, loadEngine } from '../../engine.mjs';
import vectors from '../../protected.json' with { type: 'json' };
import { credentialOrigins, protectedOrigins } from '../../protected.mjs';
import * as standalone from '../../protected-js.mjs';
import invalidRules from './fixtures/invalid-engine-rules.json' with { type: 'json' };
import sourceRow from './testdata/source-evidence.json' with { type: 'json' };

const disk = readFileSync(new URL('../../engine/engine.wasm', import.meta.url));
const config = { extraOrigins: vectors.origins };
const checks = [
  ['urls', 'url', 'url', 'protected'],
  ['targets', 'target', null, 'protected'],
  ['frames', 'frame', null, 'protected'],
  ['zoneHosts', 'zoneHost', 'host', 'protected'],
  ['credentialHosts', 'credentialHost', 'url', 'credential'],
  ['foreignWorlds', 'foreignWorld', 'origin', 'foreign'],
  ['foreignWorlds', 'extensionFrame', 'origin', 'extensionFrame'],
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
  assert.ok(disk.length <= 1_048_576, `engine.wasm exceeds 1 MiB: ${disk.length} bytes`);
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
      if (method === 'frame' || method === 'target') {
        const target = e.targetClass(input),
          frame = e.frameClass(input);
        assert.equal(target.protected, e.target(input), reason);
        assert.equal(frame.protected, e.frame(input), reason);
        assert.equal(target.protected, row.protected, reason);
        assert.deepEqual(target, frame, reason);
        assert.equal(target.sealed, row.sealed ?? false, reason);
        assert.equal(reference.sealed(input), target.sealed, reason);
        assert.deepEqual(reference.targetClass(input), target, reason);
        assert.deepEqual(reference.frameClass(input), frame, reason);
        if (row.role) assert.equal(target.role, row.role, reason);
        if (row.origin !== undefined) assert.equal(target.origin, row.origin, reason);
      }
      if (method === 'storageKey' && row.role) {
        const c = e.storageKeyClass(input);
        assert.equal(c.role, row.role, reason);
        assert.equal(c.protected, row.protected, reason);
        assert.deepEqual(reference.storageKeyClass(input), c, reason);
      }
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
  for (const scheme of ['ws', 'wss'])
    assert.equal(e.urlClass(`${scheme}://seven.sliccy.ai/`).role, 'slicc');
  assert.ok(config.extraOrigins.every((url) => e.urlClass(url).role === 'extra'));
  assert.ok(config.extraOrigins.every((url) => !engine().url(url)));
});

test('hostile values and unknown facts stay safe on the standalone interface', () => {
  const rules = { ...catalog.protectedOrigins };
  delete rules.refusal;
  const m = protectedOrigins(rules),
    cycle = {};
  cycle.self = cycle;
  for (const value of [null, undefined, 0, 1n, {}, cycle]) {
    assert.equal(m.url(value), true);
    assert.equal(m.url(value, { readOnly: 1 }), false);
    assert.equal(m.unparseable(value), true);
    assert.equal(m.extensionFrame(value), false);
    assert.equal(m.credentialHost(value), false);
    assert.equal(m.kept(value), false);
    assert.equal(m.cookieDomain(value), false);
    assert.equal(m.storageKey(value), true);
    assert.equal(m.target({ url: 'about:blank', previous: value, other: cycle }), false);
    assert.equal(
      m.frame({ url: 'about:blank', securityOrigin: 'https://seven.sliccy.ai', other: cycle }),
      true
    );
  }
  const failed = {
    url: 'https://seven.sliccy.ai/\ud800',
    unreachableURL: 'https://seven.sliccy.ai/\udc00',
    documentURL: catalog.protectedOrigins.errorPage.url,
  };
  assert.equal(m.target(failed), false);
  assert.equal(m.frame(failed), false);
  assert.ok(m.sealed(failed));
  assert.deepEqual(
    engine().batch([
      { ...failed, op: 'target' },
      { ...failed, op: 'frame' },
    ]),
    [false, false]
  );
  assert.ok(m.url('https://a\ud800.sliccy.ai/'));
});

test('the raw-authority read fallback unwraps custom innerSchemes', () => {
  const c = structuredClone(catalog);
  c.protectedOrigins.innerSchemes.push('wrapper');
  const e = engine({ catalog: c });
  for (const [host, want] of [
    ['xn--a-lld.sliccy.ai', true],
    ['xn--a-lld.example', false],
  ]) {
    const url = 'WRAPPER:https://' + host + '/';
    assert.equal(e.urlReadOnly(url), want);
    assert.equal(e.storageKeyClass(url).role, 'unparseable');
  }
});

test('extension worlds and capture schemes are independently configurable', () => {
  const c = structuredClone(catalog);
  delete c.protectedOrigins.extensionWorlds;
  const old = engine({ catalog: c });
  assert.equal(old.foreignWorld('moz-extension://other'), false);
  assert.equal(old.foreignWorld('http://['), true);
  assert.equal(old.extensionFrame('chrome-extension://other'), true);
  c.protectedOrigins.extensionWorlds = { schemes: ['isolated-world'] };
  const e = engine({ catalog: c, extraOrigins: ['isolated-world://own'] });
  assert.equal(e.foreignWorld('isolated-world://other'), true);
  assert.equal(e.foreignWorld('isolated-world://own/path'), false);
  assert.equal(e.foreignWorld('chrome-extension://other'), false);
  assert.equal(e.extensionFrame('isolated-world://other'), false);
});

test('sealed error classes report the failed role and bare origin without closing the target', () => {
  const e = engine();
  const error = catalog.protectedOrigins.errorPage.url;
  for (const [facts, role, origin] of [
    [
      { url: 'about:blank', contextOrigin: 'https://seven.sliccy.ai' },
      'seven',
      'https://seven.sliccy.ai',
    ],
    [{ url: 'https://vault.sliccy.ai/path' }, 'slicc', 'https://vault.sliccy.ai'],
    [
      {
        url: 'https://seven.sliccy.ai/path',
        documentURL: error,
        unreachableUrl: 'https://seven.sliccy.ai/path',
      },
      'seven',
      'https://seven.sliccy.ai',
    ],
    [{ url: error, unreachableUrl: 'http://[' }, 'unparseable', null],
  ]) {
    const sealed = facts.documentURL === error || facts.url === error;
    const want = { role, origin, protected: !sealed && role !== 'ordinary', sealed };
    assert.deepEqual(e.targetClass(facts), want);
    assert.deepEqual(e.frameClass(facts), want);
  }
});

test('extra HTTP(S) origins protect exactly their corresponding socket host and effective port', () => {
  for (const [extra, secure, port] of [
    ['https://extra.test', true, 443],
    ['https://extra.test:443', true, 443],
    ['http://extra.test', false, 80],
    ['http://extra.test:80', false, 80],
    ['https://extra.test:8443', true, 8443],
    ['http://extra.test:5710', false, 5710],
  ]) {
    const e = engine({ extraOrigins: [extra] });
    for (const scheme of ['ws', 'wss'])
      for (const specified of [null, 80, 443, 5710, 8443]) {
        const url =
          scheme + '://extra.test' + (specified === null ? '' : ':' + specified) + '/socket';
        const want =
          (scheme === 'wss') === secure && (specified ?? (scheme === 'wss' ? 443 : 80)) === port;
        assert.equal(e.url(url), want, url);
        assert.equal(e.urlReadOnly(url), want, url);
        const facts = { url: 'about:blank', securityOrigin: url };
        assert.equal(e.targetClass(facts).role, want ? 'extra' : 'ordinary', url);
        assert.deepEqual(e.frameClass(facts), e.targetClass(facts));
        assert.equal(e.frame(facts), want);
        assert.equal(e.target(facts), want);
        assert.equal(e.storageKey(new URL(url).origin + '/').protected, want, url);
        assert.equal(e.storageKeyClass(url).role, 'unparseable', url);
        assert.equal(
          e.storageKeyClass('https://ordinary.example/^0' + url).role,
          'unparseable',
          url
        );
      }
    assert.equal(e.cookieDomain('extra.test'), true);
    assert.equal(e.cookieDomain('other.test'), false);
  }
});

test('rejected reads recognize both configured scheme lists after unwrapping', () => {
  const c = structuredClone(catalog);
  c.protectedOrigins.anySchemes = ['any-only'];
  c.protectedOrigins.protectedSchemes = ['protected-only'];
  c.protectedOrigins.innerSchemes = ['wrapper'];
  const e = engine({ catalog: c });
  for (const [scheme, want] of [
    ['ANY-ONLY', true],
    ['PrOtEcTeD-OnLy', true],
    ['protected-only-other', false],
    ['file', false],
  ]) {
    const url = 'Wrapper:' + scheme + '://[bad/x';
    assert.equal(e.unparseable(url), true, url);
    assert.equal(e.urlReadOnly(url), want, url);
    assert.equal(e.storageKeyClass('https://ordinary.example/^0' + url).role, 'unparseable', url);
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
  assert.equal(protectedOrigins(rules, [extra]).url(extra), true);
  assert.equal(count, 2);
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
  assert.deepEqual(e.storageKey('https://login.example.org/'), { protected: false });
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

test('a credential host needs a listed, protected, non-Seven label no host, domain or extra origin claims', () => {
  const ntfy = 'https://ntfy.sliccy.ai/';
  const custom = (change) => {
    const c = structuredClone(catalog);
    change(c, c.protectedOrigins.zones[0]);
    return c;
  };
  const answers = (config, url) => {
    const results = [engine(config), standalone.engine(config)].map((e) => [
      e.credentialHost(url),
      e.url(url),
      e.urlClass(url).role,
    ]);
    assert.deepEqual(results[0], results[1], url);
    const { protectedOrigins: rules, seven } = config.catalog ?? catalog;
    if (JSON.stringify(seven) === JSON.stringify(catalog.seven))
      for (const m of [protectedOrigins, standalone.protectedOrigins])
        assert.equal(m(rules, config.extraOrigins ?? []).credentialHost(url), results[0][0], url);
    return results[0];
  };
  for (const [name, config, url, want] of [
    ['the shipped catalog', {}, ntfy, [true, true, 'slicc']],
    [
      'an unrelated extra origin',
      { extraOrigins: ['https://other.example'] },
      ntfy,
      [true, true, 'slicc'],
    ],
    [
      'the host as an extra origin',
      { extraOrigins: ['https://ntfy.sliccy.ai'] },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'another origin on the host as an extra origin',
      { extraOrigins: ['http://ntfy.sliccy.ai:8080'] },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'the label back in the Seven role',
      {
        catalog: custom((c) => {
          c.seven.excludedLabels = c.seven.excludedLabels.filter((l) => l !== 'ntfy');
        }),
      },
      ntfy,
      [false, true, 'seven'],
    ],
    [
      'the label also unprotected',
      { catalog: custom((_, z) => z.unprotectedLabels.push('ntfy')) },
      ntfy,
      [false, false, 'ordinary'],
    ],
    [
      'the host listed in hosts',
      { catalog: custom((c) => c.protectedOrigins.hosts.push('ntfy.sliccy.ai')) },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'the host listed in domains',
      { catalog: custom((c) => c.protectedOrigins.domains.push('ntfy.sliccy.ai')) },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'the labels removed',
      {
        catalog: custom((_, z) => {
          delete z.credentialLabels;
        }),
      },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'a Seven label listed',
      { catalog: custom((_, z) => z.credentialLabels.push('seven')) },
      'https://seven.sliccy.ai/',
      [false, true, 'seven'],
    ],
    [
      'the vault host listed',
      { catalog: custom((_, z) => z.credentialLabels.push('vault')) },
      'https://vault.sliccy.ai/',
      [false, true, 'slicc'],
    ],
    [
      'another listed label',
      {
        catalog: custom((c, z) => {
          z.credentialLabels = ['alerts'];
          c.seven.excludedLabels.push('alerts');
        }),
      },
      'https://alerts.sliccy.ai/',
      [true, true, 'slicc'],
    ],
    [
      'a label no longer listed',
      {
        catalog: custom((c, z) => {
          z.credentialLabels = ['alerts'];
          c.seven.excludedLabels.push('alerts');
        }),
      },
      ntfy,
      [false, true, 'slicc'],
    ],
    [
      'a zone without the field',
      {
        catalog: custom((c) => {
          c.protectedOrigins.zones.push({ domain: 'zone.test', unprotectedLabels: [] });
        }),
      },
      'https://ntfy.zone.test/',
      [false, true, 'slicc'],
    ],
  ])
    assert.deepEqual(answers(config, url), want, name);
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
  for (const { extraOrigins, error } of vectors.configErrors) {
    assert.deepEqual(exchange('engine_init', '{}'), { ok: true });
    assert.deepEqual(exchange('engine_init', JSON.stringify({ extraOrigins })), { error });
    assert.equal(typeof exchange('engine_call', request).error, 'string');
  }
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

test('source assessments report state and leave the command decision unchanged', () => {
  const { page, addressed } = sourceRow.facts;
  const command = {
    method: 'Debugger.getScriptSource',
    params: { scriptId: 'js1' },
    page,
    addressed,
  };
  for (const e of [
    engine(),
    protectedOrigins(catalog.protectedOrigins, []),
    standalone.protectedOrigins(catalog.protectedOrigins, []),
  ]) {
    const prior = e.command(command);
    assert.equal(prior.action, 'refuse');
    assert.deepEqual(e.sourceEvidence(sourceRow.facts), sourceRow.expected);
    assert.deepEqual(e.command(command), prior);
    const bad = structuredClone(sourceRow.facts);
    bad.sources[2].through = 1;
    assert.throws(() => e.sourceEvidence(bad), /invalid source evidence/);
  }
});

test('source assessments must match the request in count and shape', (t) => {
  const instantiate = WebAssembly.Instance;
  let answer;
  t.mock.method(WebAssembly, 'Instance', function (module) {
    const { exports } = new instantiate(module);
    const engine_call = (ptr, size) => {
      if (answer === undefined) return exports.engine_call(ptr, size);
      const bytes = new TextEncoder().encode(JSON.stringify({ ok: answer }));
      const at = exports.engine_alloc(bytes.length) >>> 0;
      new Uint8Array(exports.memory.buffer, at, bytes.length).set(bytes);
      return (BigInt(at) << 32n) | BigInt(bytes.length);
    };
    return { exports: { ...exports, engine_call } };
  });
  const e = engine();
  const facts = { ...sourceRow.facts, sources: sourceRow.facts.sources.slice(0, 1) };
  const ok = { record: 'published', observation: { kind: 'unattributed' } };
  const contrary = { record: 'published', observation: { kind: 'contrary', reason: 'resource' } };
  answer = [contrary];
  assert.deepEqual(e.sourceEvidence(facts), [contrary]);
  for (const bad of [
    null,
    {},
    [],
    [ok, ok],
    [null],
    [[]],
    [{ record: 'published' }],
    [{ observation: ok.observation, extra: true }],
    [{ ...ok, allow: true }],
    [{ record: 'allowed', observation: ok.observation }],
    [{ record: 'published', observation: null }],
    [{ record: 'published', observation: {} }],
    [{ record: 'unmatched', observation: ok.observation }],
    [{ record: 'published', observation: { kind: 'unmatched' } }],
    [{ record: 'published', observation: { kind: 'contrary' } }],
    [{ record: 'published', observation: { kind: 'contrary', reason: 'other' } }],
    [{ record: 'published', observation: { kind: 'contrary', reason: 'resource', extra: 1 } }],
    [{ record: 'published', observation: { kind: 'unattributed', reason: 'resource' } }],
    [{ record: 'published', observation: { kind: 'allowed' } }],
  ]) {
    answer = bad;
    assert.throws(
      () => e.sourceEvidence(facts),
      /invalid engine result for sourceEvidence/,
      JSON.stringify(bad)
    );
  }
  answer = undefined;
  assert.throws(() => e.sourceEvidence({ ...facts, sources: null }), /invalid engine facts/);
  assert.deepEqual(e.sourceEvidence(sourceRow.facts), sourceRow.expected);
});
