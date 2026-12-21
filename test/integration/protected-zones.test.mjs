import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { protectedOrigins } from '../../protected.mjs';
import { isSevenLabel } from '../../seven.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const vectors = JSON.parse(await readFile(new URL('../../protected.json', import.meta.url)));
const po = catalog.protectedOrigins;
const [zone] = po.zones;

const unwrap = (text) => {
  let u = URL.parse(text);
  for (let i = 0; u && po.innerSchemes.includes(u.protocol.slice(0, -1)) && i < 8; i += 1)
    u = URL.parse(u.href.slice(u.protocol.length));
  return u;
};

const zoneModel =
  (o = {}) =>
  (raw) => {
    let host = o.caseSensitive ? raw : raw.toLowerCase();
    if (!o.keepDot && host.endsWith('.')) host = host.slice(0, -1);
    if (o.blanket) return host === zone.domain || host.endsWith(`.${zone.domain}`);
    if (o.apex && host === zone.domain) return true;
    if (!host.endsWith(`.${zone.domain}`)) return false;
    const rest = host.slice(0, -zone.domain.length - 1);
    const label = o.deep ? rest.split('.').at(-1) : rest;
    if (!o.deep && label.includes('.')) return false;
    if (o.ignoreList) return true;
    if (o.prefixList) return !zone.unprotectedLabels.some((l) => label.startsWith(l));
    if (o.emptyLabel && label === '') return false;
    return !zone.unprotectedLabels.includes(label);
  };

const authority = (text) =>
  /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:]*)/i.exec(text)?.[1] ?? '';

const judge = (o = {}, rules = po) => {
  const base = protectedOrigins({ ...rules, zones: [] }, vectors.origins);
  const zoned = o.noZones ? () => false : zoneModel(o);
  const zonedURL = (text) => {
    const u = unwrap(text);
    if (!u || !po.schemes.includes(u.protocol.slice(0, -1))) return false;
    if (o.httpsOnly && u.protocol !== 'https:') return false;
    if (o.defaultPort && u.port !== '') return false;
    return zoned(o.caseSensitive ? authority(text) : u.hostname);
  };
  const url = (text) => base.url(text) || zonedURL(text);
  const rawZone = (text) => {
    if (o.noZones || !base.unparseable(text)) return false;
    const inner = text.trim().replace(/^(?:(?:blob|filesystem|view-source):)+/i, '');
    const authority = /^(?:[^:]+:)?\/\/([^/?#\\]*)/.exec(inner)?.[1];
    const host = authority?.split('@').at(-1).split(':')[0].toLowerCase().replace(/\.$/, '');
    return host === zone.domain || host?.endsWith(`.${zone.domain}`);
  };
  const read = (text) => base.url(text, { readOnly: true }) || zonedURL(text) || rawZone(text);
  const ancestor = (host) => host === zone.domain || zone.domain.endsWith(`.${host}`);
  const cookieDomain = (domain) => {
    if (base.cookieDomain(domain)) return true;
    const d = domain.toLowerCase().replace(/^\./, '');
    const bare = d.replace(/\.$/, '');
    if (bare === '') return false;
    return (
      zoned(d) ||
      (!o.noCover && ancestor(bare)) ||
      Boolean(o.coverBelow && bare.endsWith(`.${zone.domain}`))
    );
  };
  const site = (text) => {
    const u = URL.parse(text);
    return (
      !o.noSite &&
      u !== null &&
      po.schemes.includes(u.protocol.slice(0, -1)) &&
      ancestor(u.hostname.replace(/\.$/, ''))
    );
  };
  const storageKey = (key) => {
    if (base.storageKey(key)) return true;
    const [first, ...rest] = key.split('^');
    if (read(first)) return true;
    return rest
      .filter((p) => p.startsWith('0'))
      .map((p) => p.slice(1))
      .some((text) => read(text) || site(text));
  };
  const isError = (v) => v.documentURL === po.errorPage.url || v.url === po.errorPage.url;
  const zonedOrigin = (v) => zonedURL(v.securityOrigin) || zonedURL(v.contextOrigin);
  const zonedDestination = (v) => zonedURL(v.url) || zonedURL(v.unreachableURL);
  const sealed = (v) =>
    !zonedOrigin(v) && (base.sealed(v) || (!base.target(v) && isError(v) && zonedDestination(v)));
  const target = (v) =>
    base.target(v) ||
    zonedOrigin(v) ||
    (!isError(v) && zonedDestination(v)) ||
    (v.type === 'iframe' && sealed(v));
  return { url, target, sealed, cookieDomain, storageKey };
};

const disagreements = (j) => [
  ...vectors.urls.filter((v) => j.url(v.url) !== v.protected).map((v) => `url ${v.url}`),
  ...[...vectors.targets, ...vectors.frames]
    .filter((v) => j.target(v) !== v.protected || j.sealed(v) !== (v.sealed ?? false))
    .map((v) => `target ${JSON.stringify(v)}`),
  ...vectors.cookieDomains
    .filter((v) => j.cookieDomain(v.domain) !== v.protected)
    .map((v) => `cookie ${v.domain}`),
  ...vectors.storageKeys
    .filter((v) => j.storageKey(v.key) !== v.protected)
    .map((v) => `key ${v.key}`),
];

test('the catalog protects sliccy.ai one label deep with four unprotected labels and one credential label', () => {
  assert.deepEqual(po.domains, []);
  assert.deepEqual(po.hosts, ['vault.sliccy.ai']);
  assert.deepEqual(po.zones, [
    {
      domain: 'sliccy.ai',
      unprotectedLabels: ['get', 'mcpcat', 'echo', 'lease-pilot'],
      credentialLabels: ['ntfy'],
    },
  ]);
  assert.equal('keptOrigins' in po, false);
  assert.equal('kept' in vectors, false);
  assert.equal('keptTargets' in vectors, false);
});

const hostless = { ...po, hosts: [] };

test('every vector gets its answer from the reference matcher and the independent model', () => {
  for (const rules of [po, hostless]) {
    assert.deepEqual(disagreements(protectedOrigins(rules, vectors.origins)), []);
    assert.deepEqual(disagreements(judge({}, rules)), []);
  }
});

test('rules without zones keep their old url, cookie-domain and storage-key answers', () => {
  const legacy = protectedOrigins({
    ...po,
    domains: ['example.test'],
    hosts: ['named.other.test'],
    zones: undefined,
  });
  for (const [url, want] of [
    ['https://a.b.example.test/', true],
    ['https://example.test/', true],
    ['https://named.other.test/', true],
    ['https://other.test/', false],
    ['https://x.named.other.test/', false],
  ])
    assert.equal(legacy.url(url), want, url);
  for (const [domain, want] of [
    ['named.other.test', true],
    ['other.test', true],
    ['.test', true],
    ['a.b.example.test', true],
    ['x.named.other.test', false],
    ['other.example', false],
  ])
    assert.equal(legacy.cookieDomain(domain), want, domain);
  for (const [key, want] of [
    ['https://widget.example/^0https://other.test', false],
    ['https://widget.example/^0https://test', false],
    ['https://widget.example/^0https://named.other.test', true],
    ['https://widget.example/^0https://x.example.test', true],
    ['https://other.test/', false],
    ['https://named.other.test/^0https://widget.example', true],
  ])
    assert.equal(legacy.storageKey(key), want, key);
});

const mutants = [
  ['a consumer that ignores zones', { noZones: true }],
  ['the old blanket domain', { blanket: true }],
  ['the apex protected', { apex: true }],
  ['names two labels deep protected', { deep: true }],
  ['unprotected labels ignored', { ignoreList: true }],
  ['unprotected labels matched as prefixes', { prefixList: true }],
  ['an empty label left unprotected', { emptyLabel: true }],
  ['the host compared case-sensitively', { caseSensitive: true }],
  ['the trailing dot kept', { keepDot: true }],
  ['http left out of the zone', { httpsOnly: true }],
  ['a port taking a host out of the zone', { defaultPort: true }],
  ['the zone domain not protected as a cookie domain', { noCover: true }, hostless, 'cookie'],
  ['a cookie domain below the zone always protected', { coverBelow: true }, po, 'cookie'],
  ['a storage key top-level site not judged as a site', { noSite: true }, po, 'key'],
];

for (const [name, options, rules = po, kind] of mutants) {
  test(`mutant ${name} fails a vector`, () => {
    const found = disagreements(judge(options, rules));
    assert.notDeepEqual(found, [], name);
    if (kind)
      assert.ok(
        found.some((d) => d.startsWith(`${kind} `)),
        JSON.stringify(found)
      );
  });
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const credentialJudge =
  (o = {}) =>
  (text) => {
    let inner = o.trim ? text.trim() : text;
    if (o.strip) inner = inner.replace(/[\t\n\r]/g, '');
    if (o.unwrap) inner = inner.replace(/^(?:(?:blob|filesystem|view-source):)+/i, '');
    const u = URL.parse(inner);
    if (!u) return false;
    if (o.anyScheme ? !po.schemes.includes(u.protocol.slice(0, -1)) : u.protocol !== 'https:')
      return false;
    if (!o.anyPort && u.port !== '') return false;
    if (!o.userinfo && (u.username !== '' || u.password !== '')) return false;
    const written = new RegExp(
      `^[a-z][a-z0-9+.-]*://${o.userinfo ? '(?:[^@/?#]*@)?' : ''}${escapeRegExp(u.hostname)}(?::${o.anyPort ? '\\d*' : '443'})?(?:[/?#]|$)`,
      o.caseSensitive ? '' : 'i'
    );
    if (!o.whatwg && !written.test(inner)) return false;
    const host = o.dropDot ? u.hostname.replace(/\.$/, '') : u.hostname;
    if (!host.endsWith(`.${zone.domain}`)) return false;
    const label = host.slice(0, -zone.domain.length - 1);
    if (o.deep) return label.split('.').some((l) => zone.credentialLabels.includes(l));
    if (label.includes('.')) return false;
    if (o.anyLabel) return zoneModel()(host);
    if (o.prefix) return zone.credentialLabels.some((l) => label.startsWith(l));
    if (o.contains) return zone.credentialLabels.some((l) => label.includes(l));
    return !o.noLabels && zone.credentialLabels.includes(label);
  };

const credential = protectedOrigins(po, vectors.origins);
const credentialNames = zone.credentialLabels.map((label) => `${label}.${zone.domain}`);

test('every credentialHosts and url vector gets its credential answer from the engine and the independent model', () => {
  const reference = credentialJudge();
  assert.ok(vectors.credentialHosts.some((v) => v.credential));
  for (const v of vectors.credentialHosts) {
    assert.equal(credential.credentialHost(v.url), v.credential, v.url);
    assert.equal(reference(v.url), v.credential, v.url);
  }
  for (const v of vectors.urls)
    assert.equal(credential.credentialHost(v.url), reference(v.url), v.url);
});

test('a credential host is always a protected slicc URL', () => {
  for (const v of [...vectors.urls, ...vectors.credentialHosts]) {
    if (!credential.credentialHost(v.url)) continue;
    assert.equal(credential.url(v.url), true, v.url);
    assert.deepEqual(
      [credential.targetClass({ url: v.url }).role, credential.frameClass({ url: v.url }).role],
      ['slicc', 'slicc'],
      v.url
    );
  }
});

test('every form of a credential host stays a protected slicc url, target, frame, cookie domain and storage key', () => {
  const forms = vectors.credentialHosts.filter(({ url }) => {
    const origin = credential.targetClass({ url }).origin;
    return origin && credentialNames.includes(URL.parse(origin)?.hostname);
  });
  assert.ok(forms.filter((v) => !v.credential).length >= 30, `${forms.length} forms`);
  for (const { url } of forms) {
    const target = credential.targetClass({ url, type: 'page' });
    const frame = credential.frameClass({ url, type: 'iframe' });
    const { protocol, hostname: host } = URL.parse(target.origin);
    assert.equal(credential.url(url), true, url);
    assert.equal(credential.url(url, { readOnly: true }), true, url);
    assert.deepEqual([target.protected, target.role], [true, 'slicc'], url);
    assert.deepEqual([frame.protected, frame.role], [true, 'slicc'], url);
    assert.equal(credential.target({ url }), true, url);
    assert.equal(credential.frame({ url }), true, url);
    for (const domain of [host, `.${host}`, host.toUpperCase(), `${host}.`])
      assert.equal(credential.cookieDomain(domain), true, domain);
    for (const key of [`${target.origin}/`, `https://widget.example/^0${protocol}//${host}`])
      assert.deepEqual(
        [credential.storageKey(key), credential.storageKeyClass(key).role],
        [true, 'slicc'],
        key
      );
  }
});

test('credentialLabels change no protection answer and are the only source of credential hosts', () => {
  const without = protectedOrigins(
    { ...po, zones: po.zones.map(({ credentialLabels, ...z }) => z) },
    vectors.origins
  );
  assert.deepEqual(disagreements(without), []);
  for (const v of [...vectors.urls, ...vectors.credentialHosts]) {
    assert.equal(without.credentialHost(v.url), false, v.url);
    assert.equal(without.url(v.url), credential.url(v.url), v.url);
  }
});

const credentialMutants = [
  ['a consumer that ignores credentialLabels', { noLabels: true }, 'https://ntfy.sliccy.ai/'],
  ['the parsed host taken for the written one', { whatwg: true }, 'https://ntfy%2Esliccy%2Eai/'],
  ['an IDNA-mapped host', { whatwg: true }, 'https://\uff4e\uff54\uff46\uff59.sliccy.ai/'],
  ['an IDNA-mapped suffix', { whatwg: true }, 'https://ntfy.\u017fliccy.ai/'],
  ['a dot variant', { whatwg: true }, 'https://ntfy\u3002sliccy\u3002ai/'],
  ['a mapped-away soft hyphen', { whatwg: true }, 'https://nt\u00adfy.sliccy.ai/'],
  ['a padded default port', { whatwg: true }, 'https://ntfy.sliccy.ai:0443/'],
  ['the special-scheme shorthand', { whatwg: true }, 'https:ntfy.sliccy.ai/'],
  [
    'the written host compared case-sensitively',
    { caseSensitive: true },
    'HTTPS://NTFY.SLICCY.AI/',
  ],
  ['the trailing dot dropped', { dropDot: true }, 'https://ntfy.sliccy.ai./'],
  ['any port', { anyPort: true }, 'https://ntfy.sliccy.ai:8443/'],
  ['an empty port', { anyPort: true }, 'https://ntfy.sliccy.ai:/'],
  ['http', { anyScheme: true }, 'http://ntfy.sliccy.ai/'],
  ['wss', { anyScheme: true }, 'wss://ntfy.sliccy.ai/'],
  ['a blob: wrapper', { unwrap: true }, 'blob:https://ntfy.sliccy.ai/0b9e0f6c'],
  ['a view-source: wrapper', { unwrap: true }, 'view-source:https://ntfy.sliccy.ai/'],
  ['userinfo', { userinfo: true }, 'https://user:secret@ntfy.sliccy.ai/'],
  ['an empty userinfo', { userinfo: true }, 'https://@ntfy.sliccy.ai/'],
  ['another host as userinfo', { userinfo: true }, 'https://seven.sliccy.ai@ntfy.sliccy.ai/'],
  ['surrounding spaces', { trim: true }, '  https://ntfy.sliccy.ai/  '],
  ['a tab in the host', { strip: true }, 'https://nt\tfy.sliccy.ai/'],
  ['a host below the credential host', { deep: true }, 'https://x.ntfy.sliccy.ai/'],
  ['the credential label below the vault host', { deep: true }, 'https://ntfy.vault.sliccy.ai/'],
  ['any protected label of the zone', { anyLabel: true }, 'https://seven.sliccy.ai/'],
  ['a branch label', { anyLabel: true }, 'https://main--seven.sliccy.ai/'],
  ['the vault', { anyLabel: true }, 'https://vault.sliccy.ai/'],
  ['a credential label matched as a prefix', { prefix: true }, 'https://ntfy2.sliccy.ai/'],
  [
    'a credential label matched inside a label',
    { contains: true },
    'https://main--ntfy.sliccy.ai/',
  ],
];

for (const [name, options, url] of credentialMutants)
  test(`credential mutant ${name} fails the vector ${JSON.stringify(url)}`, () => {
    const rows = vectors.credentialHosts.filter((v) => v.url === url);
    assert.equal(rows.length, 1, url);
    assert.equal(credentialJudge()(url), rows[0].credential, url);
    assert.notEqual(credentialJudge(options)(url), rows[0].credential, name);
  });

const urlRows = [
  ['https://seven.sliccy.ai/', true],
  ['https://vault.sliccy.ai/', true],
  ['https://vault-preview.sliccy.ai/', true],
  ['https://vault-feature-x.sliccy.ai/', true],
  ['https://main--seven.sliccy.ai/', true],
  ['https://bb-x.sliccy.ai/', true],
  ['https://www.sliccy.ai/', true],
  ['https://www.sliccy.ai/7', true],
  ['http://www.sliccy.ai/7', true],
  ['https://get-x.sliccy.ai/', true],
  ['https://lease-pilot2.sliccy.ai/', true],
  ['https://get.sliccy.ai/', false],
  ['https://mcpcat.sliccy.ai/', false],
  ['https://echo.sliccy.ai/', false],
  ['https://lease-pilot.sliccy.ai/', false],
  ['https://sliccy.ai/', false],
  ['https://sliccy.ai/7', false],
  ['https://a.b.sliccy.ai/', false],
  ['https://a.seven.sliccy.ai/', false],
  ['https://notsliccy.ai/', false],
  ['https://sliccy.ai.example.com/', false],
  ['https://www.sliccy.ai.example.com/', false],
  ['https://seven.sliccy.ai.example/', false],
  ['https://seven.sliccy.ai@example.com/', false],
  ['https://seven.sliccy.ai@get.sliccy.ai/', false],
  ['https://get.sliccy.ai@main--seven.sliccy.ai/', true],
  ['https://main--seven.sliccy.ai./', true],
  ['https://get.sliccy.ai./', false],
  ['https://main--seven.sliccy.ai../', false],
  ['https://vault.sliccy.ai../', false],
  ['https://sliccy.ai../', false],
  ['https://a_b.sliccy.ai/', true],
  ['https://.sliccy.ai/', true],
  ['https://MAIN--SEVEN.SLICCY.AI/', true],
  ['https://GET.SLICCY.AI/', false],
  ['https://main--seven%2Esliccy%2Eai/', true],
  ['https://get%2Esliccy%2Eai/', false],
  ['https://a%2Eb.sliccy.ai/', false],
  ['https://main--seven\u3002sliccy\u3002ai/', true],
  ['https://get\u3002sliccy\u3002ai/', false],
  ['https://\uff47\uff45\uff54.sliccy.ai/', false],
  ['https://ma\u00adin--seven.sliccy.ai/', true],
  ['https://ge\u00adt.sliccy.ai/', false],
  ['blob:https://main--seven.sliccy.ai/0b9e0f6c', true],
  ['blob:https://get.sliccy.ai/0b9e0f6c', false],
  ['view-source:https://main--seven.sliccy.ai/', true],
  ['view-source:https://sliccy.ai/', false],
  ['filesystem:https://main--seven.sliccy.ai/temporary/x', true],
  ['filesystem:https://get.sliccy.ai/temporary/x', false],
  ['https://main--seven.sliccy.ai:8443/', true],
  ['https://get.sliccy.ai:8443/', false],
  ['http://get.sliccy.ai/', false],
  ['wss://main--seven.sliccy.ai/', true],
];

test('each named zone url row is in protected.json once with its answer', () => {
  for (const [url, protectedAnswer] of urlRows) {
    const rows = vectors.urls.filter((v) => v.url === url);
    assert.deepEqual(
      rows.map((row) => row.protected),
      [protectedAnswer],
      url
    );
  }
});

const cookieRows = [
  ['sliccy.ai', true],
  ['.sliccy.ai', true],
  ['ai', true],
  ['main--seven.sliccy.ai', true],
  ['.www.sliccy.ai', true],
  ['get.sliccy.ai', false],
  ['.get.sliccy.ai', false],
  ['a.b.sliccy.ai', false],
  ['a.seven.sliccy.ai', false],
  ['notsliccy.ai', false],
  ['main--seven.sliccy.ai..', false],
  ['vault.sliccy.ai..', false],
  ['.sliccy.ai..', false],
];

test('each named zone cookie-domain row is in protected.json once with its answer', () => {
  for (const [domain, protectedAnswer] of cookieRows) {
    const rows = vectors.cookieDomains.filter((v) => v.domain === domain);
    assert.deepEqual(rows, [{ domain, protected: protectedAnswer }], domain);
  }
});

const keyRows = [
  ['https://sliccy.ai/', false],
  ['https://get.sliccy.ai/', false],
  ['https://main--seven.sliccy.ai/', true],
  ['https://widget.example/^0https://sliccy.ai', true],
  ['https://get.sliccy.ai/^0https://sliccy.ai', true],
  ['https://widget.example/^0https://get.sliccy.ai', false],
  ['https://widget.example/^0https://sliccy.ai..', false],
];

test('each named zone storage-key row is in protected.json once with its answer', () => {
  for (const [key, protectedAnswer] of keyRows) {
    const rows = vectors.storageKeys.filter((v) => v.key === key);
    assert.deepEqual(
      rows.map((row) => row.protected),
      [protectedAnswer],
      key
    );
  }
});

const vaultFamily = (label) => label === 'vault' || label.startsWith('vault-');

test('one label deep, the zone protects exactly the Seven role, the vault family and the credential labels', () => {
  const match = protectedOrigins({ ...po, domains: [], hosts: [] });
  const labels = [
    'seven',
    'www',
    'main--seven',
    'bb-x',
    'vault',
    'vault-preview',
    'vault-feature-x',
    'lease-pilot2',
    'get-x',
    'ntfy2',
    'main--ntfy',
    ...catalog.seven.excludedLabels,
    ...zone.unprotectedLabels,
    ...zone.credentialLabels,
  ];
  for (const label of labels)
    assert.equal(
      match.url(`https://${label}.${zone.domain}/`),
      isSevenLabel(catalog.seven, label) ||
        vaultFamily(label) ||
        zone.credentialLabels.includes(label),
      label
    );
});

let copy;

before(async () => {
  copy = await mkdtemp(join(tmpdir(), 'slicc-validate-zones-'));
  const skipped = new Set([
    'node_modules',
    '.git',
    'target',
    'test',
    'artifacts',
    'coverage',
    'src',
  ]);
  await cp(root, copy, {
    recursive: true,
    filter: (source) => !skipped.has(source.slice(root.length).split('/')[0]),
  });
  await symlink(join(root, 'node_modules'), join(copy, 'node_modules'), 'dir');
});

after(async () => {
  if (copy) await rm(copy, { recursive: true, force: true });
});

const validate = async (change) => {
  const next = structuredClone(catalog);
  change(next);
  await writeFile(join(copy, 'catalog.json'), `${JSON.stringify(next, null, 2)}\n`);
  return spawnSync(process.execPath, ['scripts/validate.mjs'], { cwd: copy, encoding: 'utf8' });
};

test('validate passes the catalog unchanged', async () => {
  const run = await validate(() => {});
  assert.equal(run.status, 0, run.stderr);
});

const drifts = {
  'a Seven label listed as unprotected': [
    (c) => c.protectedOrigins.zones[0].unprotectedLabels.push('www'),
    /the zone sliccy\.ai answers false for www, but the Seven role, the vault family and the credential labels answer true/,
  ],
  'a vault label listed as unprotected': [
    (c) => c.protectedOrigins.zones[0].unprotectedLabels.push('vault-preview'),
    /unprotected label vault-preview is a Seven or vault label/,
  ],
  'an unprotected label dropped from the zone': [
    (c) => c.protectedOrigins.zones[0].unprotectedLabels.pop(),
    /the zone sliccy\.ai answers true for lease-pilot, but the Seven role, the vault family and the credential labels answer false/,
  ],
  'a label Seven excludes that the zone protects': [
    (c) => c.seven.excludedLabels.push('status'),
    /Seven excludes status, which is neither vault nor an unprotected or credential label/,
  ],
  'a prefix Seven excludes that the zone protects': [
    (c) => c.seven.excludedLabelPrefixes.push('mcp-'),
    /the zone sliccy\.ai answers true for mcp-x, but the Seven role, the vault family and the credential labels answer false/,
  ],
  'a zone outside the Seven host pattern': [
    (c) => {
      c.protectedOrigins.zones[0].domain = 'sliccy.example';
    },
    /seven\.originHostPattern does not match a\.sliccy\.example in the zone sliccy\.example/,
  ],
  'the Seven host pattern narrowed to seven': [
    (c) => {
      c.seven.originHostPattern = '^(seven)\\.sliccy\\.ai$';
    },
    /seven\.originHostPattern does not match a\.sliccy\.ai in the zone sliccy\.ai/,
  ],
  'the Seven host pattern pointed at another domain': [
    (c) => {
      c.seven.originHostPattern = '^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.example\\.com$';
    },
    /seven\.originHostPattern does not match main--seven\.sliccy\.ai in the zone sliccy\.ai/,
  ],
  'an unanchored Seven host pattern': [
    (c) => {
      c.seven.originHostPattern = '([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.sliccy\\.ai';
    },
    /seven\.originHostPattern matches a\.b\.sliccy\.ai, which is not one label below the zone sliccy\.ai/,
  ],
  'a Seven host pattern that admits several labels': [
    (c) => {
      c.seven.originHostPattern = '^([a-z0-9.-]+)\\.sliccy\\.ai$';
    },
    /seven\.originHostPattern matches a\.seven\.sliccy\.ai, which is not one label below/,
  ],
  'a Seven host pattern that admits the apex': [
    (c) => {
      c.seven.originHostPattern = '^(?:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.)?sliccy\\.ai$';
    },
    /seven\.originHostPattern matches sliccy\.ai, which is not one label below/,
  ],
  'a label the guard vectors read as ordinary dropped from the zone': [
    (c) => {
      c.protectedOrigins.zones[0].unprotectedLabels = ['mcpcat', 'echo', 'lease-pilot'];
    },
    /get\.\{targetParent\} is not an unprotected label of a protectedOrigins zone/,
  ],
  'a Seven host pattern broadened to another top-level domain': [
    (c) => {
      c.seven.originHostPattern = '^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.sliccy\\.(ai|test)$';
    },
    /seven\.originHostPattern is not the one-label pattern for the zone sliccy\.ai/,
  ],
  'a Seven host pattern that rejects 7a but keeps numeric labels': [
    (c) => {
      c.seven.originHostPattern = '^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?|[0-9]+)\\.sliccy\\.ai$';
    },
    /seven\.originHostPattern does not match 7a\.sliccy\.ai in the zone sliccy\.ai/,
  ],
  'an equivalent-looking Seven host pattern with a different spelling': [
    (c) => {
      c.seven.originHostPattern = '^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)[.]sliccy[.]ai$';
    },
    /seven\.originHostPattern is not the one-label pattern for the zone sliccy\.ai/,
  ],
  'the same-site fixture label dropped from the zone': [
    (c) => {
      c.protectedOrigins.zones[0].unprotectedLabels = ['get', 'mcpcat', 'lease-pilot'];
    },
    /target ordinary-same-site host echo\.sliccy\.ai is a protected host/,
  ],
  'the explicit vault host removed': [
    (c) => {
      c.protectedOrigins.hosts = [];
    },
    /protectedOrigins\.hosts does not list vault\.sliccy\.ai/,
  ],
  'a Seven label listed as a credential label': [
    (c) => c.protectedOrigins.zones[0].credentialLabels.push('seven'),
    /credential label seven is a Seven, vault, unprotected or listed host/,
  ],
  'a vault label listed as a credential label': [
    (c) => {
      c.protectedOrigins.zones[0].credentialLabels.push('vault-preview');
    },
    /credential label vault-preview is a Seven, vault, unprotected or listed host/,
  ],
  'the vault host listed as a credential label': [
    (c) => c.protectedOrigins.zones[0].credentialLabels.push('vault'),
    /credential label vault is a Seven, vault, unprotected or listed host/,
  ],
  'an unprotected label listed as a credential label': [
    (c) => c.protectedOrigins.zones[0].credentialLabels.push('get'),
    /credential label get is a Seven, vault, unprotected or listed host/,
  ],
  'the credential label put back into the Seven role': [
    (c) => {
      c.seven.excludedLabels = c.seven.excludedLabels.filter((label) => label !== 'ntfy');
    },
    /credential label ntfy is a Seven, vault, unprotected or listed host/,
  ],
  'the credential label dropped while Seven still excludes it': [
    (c) => {
      c.protectedOrigins.zones[0].credentialLabels = [];
    },
    /the zone sliccy\.ai answers true for ntfy, but the Seven role, the vault family and the credential labels answer false/,
  ],
  'the credential label dropped from the zone': [
    (c) => {
      delete c.protectedOrigins.zones[0].credentialLabels;
    },
    /Seven excludes ntfy, which is neither vault nor an unprotected or credential label/,
  ],
  'the credential label made unprotected as well': [
    (c) => c.protectedOrigins.zones[0].unprotectedLabels.push('ntfy'),
    /protected\.json: credentialHosts "https:\/\/ntfy\.sliccy\.ai\/" should be true/,
  ],
  'a credential label without its vectors': [
    (c) => {
      c.protectedOrigins.zones[0].credentialLabels.push('alerts');
      c.seven.excludedLabels.push('alerts');
    },
    /no credentialHosts vector for https:\/\/alerts\.sliccy\.ai\/ with credential true/,
  ],
};

for (const [name, [change, message]] of Object.entries(drifts)) {
  test(`validate refuses ${name}`, async () => {
    const run = await validate(change);
    assert.notEqual(run.status, 0, name);
    assert.match(run.stderr, message);
  });
}
