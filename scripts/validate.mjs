#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { presentRefusal, shownRefusal, whenShownInput } from '../extension-frames-rules.mjs';
import { protectedOrigins } from '../protected.mjs';
import { isSevenLabel } from '../seven.mjs';
import { bundle } from './corpus.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const problems = [];
const fail = (message) => problems.push(message);

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictRequired: false,
  allowUnionTypes: true,
});
addFormats(ajv);
for (const name of [
  'catalog',
  'browsers',
  'corpus',
  'protected',
  'guard-vectors',
  'engine-vectors',
  'debugger-stage1',
])
  ajv.addSchema(read(`schema/${name}.schema.json`));
const schemaURL = (name) =>
  `https://github.com/ai-ecoverse/slicc-browsers/schema/${name}.schema.json`;

function check(name, data, label) {
  const validate = ajv.getSchema(schemaURL(name));
  const valid = validate(data);
  if (!valid) {
    for (const e of validate.errors) fail(`${label}${e.instancePath}: ${e.message}`);
  }
  return valid;
}

const catalog = read('catalog.json');
check('catalog', catalog, 'catalog.json');
{
  const frames = catalog.protectedOrigins?.extensionFrames ?? {};
  const worlds = catalog.protectedOrigins?.extensionWorlds?.schemes ?? [];
  const { sealedContent = [], sealedAllowed = [] } = catalog.protectedOrigins;
  const content = new Set(sealedContent),
    allowed = new Set(sealedAllowed);
  for (const key of [
    'Runtime.evaluate',
    'Runtime.callFunctionOn',
    'Runtime.compileScript',
    'Runtime.runScript',
    'Runtime.awaitPromise',
    'Runtime.getProperties',
    'Runtime.queryObjects',
    'Runtime.globalLexicalScopeNames',
    'Debugger.*',
    'DOMDebugger.*',
    'DOM.*',
    'CSS.*',
    'DOMSnapshot.*',
    'Accessibility.*',
    'LayerTree.*',
    'Overlay.*',
    'IO.read',
    'Network.getResponseBody',
    'Audits.getEncodedResponse',
    'Page.captureScreenshot',
    'Page.getResourceContent',
    'Page.searchInResource',
    'Page.captureSnapshot',
    'Page.printToPDF',
    'Page.startScreencast',
    'Page.screencastFrame',
  ])
    if (!content.has(key)) fail(`catalog.json: missing sealedContent ${key}`);
  const permitted = new Set([
    'Page.navigate',
    'Page.reload',
    'Page.navigateToHistoryEntry',
    'Page.stopLoading',
    'Page.getNavigationHistory',
    'Page.getFrameTree',
    'Page.getResourceTree',
    'Page.close',
    'Page.bringToFront',
    'Page.setLifecycleEventsEnabled',
    'Page.setWebLifecycleState',
    'Page.handleJavaScriptDialog',
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setTouchEmulationEnabled',
    'Emulation.setFocusEmulationEnabled',
    'Emulation.setEmulatedMedia',
    'Target.attachToTarget',
    'Target.detachFromTarget',
    'Target.closeTarget',
    'Target.getTargets',
    'Target.getTargetInfo',
    'Target.activateTarget',
    'Target.setDiscoverTargets',
    'Runtime.enable',
    'Network.enable',
    'Network.setCacheDisabled',
    'Network.emulateNetworkConditions',
    'Network.overrideNetworkState',
    'Network.emulateNetworkConditionsByRule',
    'Log.enable',
    'DOM.enable',
    'CSS.enable',
    'Performance.enable',
    'Audits.enable',
    'Runtime.runIfWaitingForDebugger',
    'Target.setAutoAttach',
    'Page.enable',
    'Fetch.enable',
    'Page.disable',
    'Fetch.disable',
    'Runtime.disable',
    'DOM.disable',
    'CSS.disable',
    'Log.disable',
    'Console.disable',
    'Debugger.disable',
    'DOMDebugger.disable',
    'Accessibility.disable',
    'LayerTree.disable',
    'Network.disable',
    'DOMSnapshot.disable',
    'Overlay.disable',
  ]);
  for (const key of permitted)
    if (!allowed.has(key)) fail(`catalog.json: missing sealedAllowed ${key}`);
  for (const key of allowed)
    if (!permitted.has(key)) fail(`catalog.json: unknown sealedAllowed ${key}`);
  for (const key of allowed)
    if (content.has(key)) fail(`catalog.json: sealedAllowed includes content method ${key}`);
  if (
    !['chrome-extension', 'moz-extension', 'safari-web-extension', 'ms-browser-extension'].every(
      (s) => worlds.includes(s)
    )
  )
    fail('catalog.json: extensionWorlds.schemes must cover the four extension transports');
  if (frames.schemes?.length !== 1 || frames.schemes[0] !== 'chrome-extension')
    fail('catalog.json: extensionFrames.schemes must stay chrome-extension only');
  const input = (frames.whenShown ?? []).filter((method) => method.startsWith('Input.'));
  if (shownRefusal !== frames.shownRefusal)
    fail('extension-frames-rules.mjs: shownRefusal does not match catalog.json');
  if (presentRefusal !== frames.presentRefusal)
    fail('extension-frames-rules.mjs: presentRefusal does not match catalog.json');
  if (JSON.stringify(whenShownInput) !== JSON.stringify(input))
    fail(
      'extension-frames-rules.mjs: whenShownInput does not match catalog.json whenShown Input.*'
    );
  const graph = readFileSync(join(root, 'extension-frame.mjs'), 'utf8');
  if (/\.json['"]/.test(graph) || /with\s*\{\s*type:\s*['"]json['"]/.test(graph))
    fail('extension-frame.mjs: keep the runner import graph .mjs-only (no catalog.json import)');
}

function unique(label, values) {
  const seen = new Set();
  for (const v of values) {
    if (seen.has(v)) fail(`catalog.json: duplicate ${label} ${v}`);
    seen.add(v);
  }
}

const refusalKeys = ajv.getSchema(schemaURL('catalog')).schema.properties.refusals.propertyNames
  .enum;
for (const key of refusalKeys)
  if (!Object.hasOwn(catalog.refusals ?? {}, key)) fail(`catalog.json: missing refusal ${key}`);
unique('refusal text', Object.values(catalog.refusals ?? {}));
const ids = catalog.browsers.map((b) => b.id);
unique('browser id', ids);
unique('bundle id', [
  ...catalog.browsers.map((b) => b.macos.bundleId),
  ...catalog.electron.macosApps.map((a) => a.bundleId),
]);
unique(
  'name',
  catalog.browsers.map((b) => b.name)
);
const roots = new Set(Object.keys(catalog.platforms.windows.roots));
for (const b of catalog.browsers) {
  for (const r of [...(b.windows?.roots ?? []), b.windows?.dataRoot].filter(Boolean)) {
    if (!roots.has(r)) fail(`catalog.json: ${b.id} uses unknown Windows root ${r}`);
  }
}
if (!ids.includes(catalog.rank.chromeId))
  fail(`catalog.json: rank.chromeId ${catalog.rank.chromeId} is not a browser`);
const t = catalog.rank.tiers;
if (
  !(
    t.sevenOpen < t.endpoint &&
    t.endpoint < t.chrome &&
    t.chrome < t.chromium &&
    t.chromium < t.electron &&
    t.electron < t.six
  )
) {
  fail('catalog.json: tiers must rise from sevenOpen to six');
}
const six = catalog.profiles.six;
if (!new RegExp(catalog.profiles.sixProfilePattern, 'i').test(six.defaultName))
  fail('catalog.json: profiles.six.defaultName does not match sixProfilePattern');
if (
  !new RegExp(catalog.profiles.sixProfilePattern, 'i').test(
    `${six.defaultName}${six.portSuffix.replace('{port}', '5711')}`
  )
)
  fail('catalog.json: a six port variant does not match sixProfilePattern');
for (const pattern of [
  catalog.discovery.chromeMajorPattern,
  catalog.seven.originHostPattern,
  catalog.profiles.sixProfilePattern,
  catalog.profiles.namePattern,
]) {
  new RegExp(pattern);
}

const sevenPrefix = String.raw`^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.`;
const pattern = catalog.seven.originHostPattern;
if (
  !pattern.startsWith(sevenPrefix) ||
  !pattern.endsWith('$') ||
  !pattern
    .slice(sevenPrefix.length, -1)
    .split('\\.')
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
)
  fail(
    'catalog.json: unsupported seven.originHostPattern; expected one DNS label under a literal suffix'
  );

const sevenLabelsTrue = [
  'seven',
  'www',
  'link-websockets',
  'lease',
  'pilot',
  'lease-pilot2',
  'my-lease-pilot',
  'lease-pilots',
  'lease--pilot',
  'pilot-lease',
  'lease-pilot-x',
  'ntfy2',
  'ntfy-x',
  'xntfy',
  'ntf',
  'main--ntfy',
  'ntfy--seven',
];
const sevenLabelsFalse = [
  '',
  'vault',
  'vault-preview',
  'get',
  'mcpcat',
  'echo',
  'vault-feature-x',
  'lease-pilot',
  'ntfy',
];
for (const label of sevenLabelsTrue) {
  if (!isSevenLabel(catalog.seven, label))
    fail(`isSevenLabel(${JSON.stringify(label)}) should be true`);
}
for (const label of sevenLabelsFalse) {
  if (isSevenLabel(catalog.seven, label))
    fail(`isSevenLabel(${JSON.stringify(label)}) should be false`);
}

let text = '';
try {
  text = bundle();
} catch (e) {
  fail(e.message);
}
if (text && text !== readFileSync(join(root, 'corpus.json'), 'utf8').replaceAll('\r\n', '\n')) {
  fail('corpus.json is out of date; run npm run corpus');
}
const corpus = read('corpus.json');
check('corpus', corpus, 'corpus.json');

const reserved = /(?::|--remote-debugging-port[= ])922[2-9](?!\d)/;
const token = /\{(userData:[a-z0-9-]+)\}/g;
for (const { name, case: c, expected } of corpus.cases ?? []) {
  const label = `corpus/${name}`;
  const inputs = JSON.stringify(c);
  if (reserved.test(inputs) || reserved.test(JSON.stringify(expected))) {
    fail(`${label}: never use ports 9222-9229 in the corpus`);
  }
  for (const [, tok] of `${inputs}${JSON.stringify(expected)}`.matchAll(token)) {
    if (!ids.includes(tok.slice('userData:'.length))) fail(`${label}: unknown token {${tok}}`);
  }
  if (expected.minChromium !== catalog.minChromiumMajor)
    fail(`${label}: minChromium is not ${catalog.minChromiumMajor}`);
  let tier = 0;
  for (const e of expected.entries) {
    if (e.tier < tier) fail(`${label}: ${e.id} is out of tier order`);
    tier = e.tier;
    if (e.endpoint) {
      for (const tab of e.endpoint.sevenTabs) {
        if (tab.url !== new URL(tab.url).origin || tab.title !== tab.url)
          fail(`${label}: ${e.id} sevenTabs URL and title must be origin only`);
      }
      const open = e.endpoint.sevenTabs.length > 0;
      if (e.endpoint.sevenOpen !== open)
        fail(`${label}: ${e.id} sevenOpen disagrees with sevenTabs`);
      if (e.endpoint.tabs?.some((tab) => e.endpoint.sevenTabs.some((seven) => seven.id === tab.id)))
        fail(`${label}: ${e.id} lists a seven tab in tabs`);
      if (e.endpoint.six) {
        if (e.tier !== t.six) fail(`${label}: ${e.id} is six's but not in tier ${t.six}`);
      } else if ((e.tier === t.sevenOpen) !== open) {
        fail(`${label}: ${e.id} tier disagrees with sevenOpen`);
      }
    } else if (e.tier === t.six) {
      fail(`${label}: ${e.id} is in tier ${t.six} but not six's`);
    }
  }
  const needsSix = c.needs?.includes('six') ?? false;
  if (needsSix !== Object.hasOwn(c, 'auto')) fail(`${label}: needs six iff it has auto`);
  if (!needsSix && expected.entries.some((e) => e.endpoint?.six))
    fail(`${label}: lists six's endpoints without needing six`);
  if (needsSix) {
    const first = expected.entries.find((e) => !e.endpoint?.six);
    if (c.auto !== (first?.id ?? null))
      fail(
        `${label}: auto is ${c.auto}, not the first entry that isn't six's (${first?.id ?? null})`
      );
  }
  if (c.needs?.includes('installed') !== Array.isArray(c.installed))
    fail(`${label}: needs installed iff it has installed`);
}

const engineVectors = read('engine-vectors.json');
if (check('engine-vectors', engineVectors, 'engine-vectors.json')) {
  const engineIds = new Set();
  for (const row of engineVectors.rows) {
    if (engineIds.has(row.id)) fail(`engine-vectors.json: duplicate row ${row.id}`);
    if (row.page && !Object.hasOwn(engineVectors.pages, row.page))
      fail(`engine-vectors.json: unknown page ${row.page}`);
    for (const key of [row.addressed, row.context])
      if (key && !Object.hasOwn(engineVectors.proofs ?? {}, key))
        fail(`engine-vectors.json: unknown proof ${key}`);
    engineIds.add(row.id);
  }
}
const vectors = read('protected.json');
check('protected', vectors, 'protected.json');
const po = catalog.protectedOrigins;
if (vectors.unparseable !== po.unparseable || vectors.unparseableRefusal !== po.unparseableRefusal)
  fail('protected.json: unparseable rule and refusal must match catalog.json');
if (JSON.stringify(vectors.errorPage) !== JSON.stringify(po.errorPage))
  fail('protected.json: errorPage rule must match catalog.json');
if (!po.domains.every((d) => po.domains.every((x) => d === x || !d.endsWith(`.${x}`))))
  fail('catalog.json: protectedOrigins.domains lists a domain under another');
const m = protectedOrigins(po, vectors.origins);
const byName = protectedOrigins({ ...po, domains: [], zones: [] });
for (const h of po.hosts) {
  if (!byName.url(`https://${h}/`) || !byName.cookieDomain(h))
    fail(`catalog.json: ${h} in protectedOrigins.hosts isn't protected without domains and zones`);
  if (
    !vectors.urls.some((v) => {
      try {
        return v.protected && new URL(v.url).hostname === h;
      } catch {
        return false;
      }
    })
  )
    fail(`protected.json: no vector for ${h}`);
}
const vectorChecks = [
  ['urls', (v) => m.url(v.url), (v) => v.url],
  ['zoneHosts', (v) => m.zoneHost(v.host), (v) => v.host],
  ['targets', (v) => m.target(v), (v) => JSON.stringify(v)],
  ['frames', (v) => m.frame(v), (v) => JSON.stringify(v)],
  ['cookieDomains', (v) => m.cookieDomain(v.domain), (v) => v.domain],
  ['storageKeys', (v) => m.storageKey(v.key), (v) => v.key],
];
for (const [field, run, label] of vectorChecks) {
  for (const v of vectors[field] ?? []) {
    if (run(v) !== v.protected)
      fail(`protected.json: ${field} ${JSON.stringify(label(v))} should be ${v.protected}`);
  }
}
for (const row of vectors.storageKeys) {
  if (row.role && m.storageKeyClass(row.key).role !== row.role)
    fail(`protected.json: storageKeyClass disagrees for ${row.key}`);
}
for (const row of vectors.foreignWorlds ?? []) {
  if (
    m.foreignWorld(row.origin) !== row.foreign ||
    m.extensionFrame(row.origin) !== row.extensionFrame
  )
    fail(`protected.json: foreignWorlds disagrees for ${row.origin}`);
}
for (const row of [...vectors.targets, ...(vectors.frames ?? [])]) {
  if (!row.role && row.origin === undefined) continue;
  const classification = m.targetClass(row);
  if (
    (row.role && classification.role !== row.role) ||
    classification.protected !== row.protected ||
    (row.origin !== undefined && classification.origin !== row.origin)
  )
    fail(`protected.json: targetClass disagrees for ${JSON.stringify(row)}`);
}
for (const row of vectors.urls)
  if (m.unparseable(row.url) !== (row.unparseable ?? false))
    fail(`protected.json: unparseable flag disagrees for ${row.url}`);
for (const { url, inheriting } of vectors.inheritingUrls ?? [])
  if (m.inheriting(url) !== inheriting)
    fail(`protected.json: inheritingUrls ${JSON.stringify(url)} should be ${inheriting}`);
const inherits = (url) => {
  const u = URL.parse(url);
  return (
    url === '' ||
    (u?.protocol === 'about:' && po.inheriting.includes(`about:${u.pathname.toLowerCase()}`))
  );
};
const keptChecks = [
  ['kept', (v) => m.kept(v.url), (v) => m.url(v.url)],
  [
    'keptTargets',
    (v) => m.keptTarget(v),
    (v) => (inherits(v.url) ? m.url(v.contextOrigin ?? '') : m.target(v)),
  ],
];
for (const [field, run, covered] of keptChecks) {
  for (const v of vectors[field] ?? []) {
    if (run(v) !== v.kept)
      fail(`protected.json: ${field} ${JSON.stringify(v)} should be kept ${v.kept}`);
    if (v.kept && !covered(v))
      fail(`protected.json: ${field} ${JSON.stringify(v)} is kept but not protected`);
  }
}
const own = protectedOrigins(po);
for (const o of po.keptOrigins ?? []) {
  if (URL.parse(o)?.origin !== o)
    fail(`catalog.json: kept origin ${o} is not a serialized https origin`);
  if (!own.url(o) || !own.url(`${o}/`))
    fail(`catalog.json: kept origin ${o} is not a protected origin`);
  if (!(vectors.kept ?? []).some((v) => v.kept && v.url === `${o}/`))
    fail(`protected.json: no kept vector for ${o}`);
  if (!(vectors.keptTargets ?? []).some((v) => v.kept && v.contextOrigin === o))
    fail(`protected.json: no kept inheriting-document vector for ${o}`);
}
const zones = po.zones ?? [];
const zoneMatch = protectedOrigins({ ...po, domains: [], hosts: [] });
const zoneHost = (label, zone) => `${label}.${zone.domain}`;
const vaultFamily = (label) => label === 'vault' || label.startsWith('vault-');
const sevenHost = new RegExp(catalog.seven.originHostPattern);
const vectorHosts = [
  ...vectors.urls.map((v) => URL.parse(v.url.trim())?.hostname ?? ''),
  ...vectors.cookieDomains.map((v) => v.domain.toLowerCase().replace(/^\./, '')),
].map((h) => h.toLowerCase().replace(/\.$/, ''));
if (!zones.every((z) => !po.domains.some((d) => z.domain === d || z.domain.endsWith(`.${d}`))))
  fail('catalog.json: a protectedOrigins zone lies under a protected domain');
const ldh = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const patternMatches = [
  'a',
  'a-b',
  'main--seven',
  'bb-x',
  '42',
  '7a',
  '1a',
  'a1',
  `${'x'.repeat(31)}-${'y'.repeat(31)}`,
];
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const zonePattern = (domain) =>
  `^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\\.${escapeRegExp(domain)}$`;
for (const zone of zones) {
  if (catalog.seven.originHostPattern !== zonePattern(zone.domain))
    fail(
      `catalog.json: seven.originHostPattern is not the one-label pattern for the zone ${zone.domain}, ${zonePattern(zone.domain)}`
    );
  for (const label of patternMatches)
    if (!sevenHost.test(zoneHost(label, zone)))
      fail(
        `catalog.json: seven.originHostPattern does not match ${zoneHost(label, zone)} in the zone ${zone.domain}`
      );
  for (const host of [
    zone.domain,
    `a.b.${zone.domain}`,
    `a.seven.${zone.domain}`,
    `seven.${zone.domain}.example.com`,
    `seven.not${zone.domain}`,
    `seven.${zone.domain}x`,
    `seven.${zone.domain.replace(/[^.]+$/, 'test')}`,
    'seven.example.com',
    `${'x'.repeat(64)}.${zone.domain}`,
  ])
    if (sevenHost.test(host))
      fail(
        `catalog.json: seven.originHostPattern matches ${host}, which is not one label below the zone ${zone.domain}`
      );
  if (!po.hosts.includes(`vault.${zone.domain}`))
    fail(`catalog.json: protectedOrigins.hosts does not list vault.${zone.domain}`);
  const labels = new Set([
    ...sevenLabelsTrue,
    ...sevenLabelsFalse,
    ...catalog.seven.excludedLabels,
    ...(catalog.seven.excludedLabelPrefixes ?? []).map((p) => `${p}x`),
    ...zone.unprotectedLabels,
    ...(zone.credentialLabels ?? []),
    ...patternMatches,
    '',
    'a_b',
    ...po.hosts
      .filter((h) => h.endsWith(`.${zone.domain}`))
      .map((h) => h.slice(0, -zone.domain.length - 1)),
    ...vectorHosts
      .filter((h) => h.endsWith(`.${zone.domain}`))
      .map((h) => h.slice(0, -zone.domain.length - 1))
      .filter((l) => !l.includes('.')),
  ]);
  for (const label of labels) {
    const zoned = zoneMatch.url(`https://${zoneHost(label, zone)}/`);
    const owned = ldh.test(label)
      ? (sevenHost.test(zoneHost(label, zone)) && isSevenLabel(catalog.seven, label)) ||
        vaultFamily(label) ||
        (zone.credentialLabels ?? []).includes(label)
      : true;
    const mismatch = `catalog.json: the zone ${zone.domain} answers ${zoned} for ${label}, but the Seven role, the vault family and the credential labels answer ${owned}`;
    if (zoned !== owned) fail(mismatch);
  }
  for (const label of zone.credentialLabels ?? []) {
    const host = zoneHost(label, zone);
    const credentialRows = vectors.credentialHosts ?? [];
    const slicc = (v) => v.url === `https://${host}/` && v.protected && v.role === 'slicc';
    const required = [
      [
        !isSevenLabel(catalog.seven, label) &&
          !vaultFamily(label) &&
          !zone.unprotectedLabels.includes(label) &&
          !po.hosts.includes(host),
        `catalog.json: credential label ${label} is a Seven, vault, unprotected or listed host`,
      ],
      [
        vectors.urls.some((v) => v.url === `https://${host}/` && v.protected),
        `protected.json: no protected url vector for credential host ${host}`,
      ],
      [
        vectors.targets.some(slicc) && (vectors.frames ?? []).some(slicc),
        `protected.json: no protected slicc target and frame vectors for credential host ${host}`,
      ],
      [
        vectors.cookieDomains.some((v) => v.domain === host && v.protected),
        `protected.json: no protected cookie-domain vector for credential host ${host}`,
      ],
      [
        vectors.storageKeys.some(
          (v) => v.key === `https://${host}/` && v.protected && v.role === 'slicc'
        ),
        `protected.json: no protected slicc storage-key vector for credential host ${host}`,
      ],
      [
        (vectors.zoneHosts ?? []).some((v) => v.host === host && v.protected),
        `protected.json: no protected zone-host vector for credential host ${host}`,
      ],
      ...[
        [`https://${host}/`, true],
        [`https://${host}:443/`, true],
        [`https://${host.toUpperCase()}/`, true],
        [`https://${host}./`, false],
        [`https://${host}:8443/`, false],
        [`http://${host}/`, false],
        [`wss://${host}/`, false],
        [`https://user:secret@${host}/`, false],
        [`https://@${host}/`, false],
        [`https://${host.replaceAll('.', '%2E')}/`, false],
        [`blob:https://${host}/0b9e0f6c`, false],
        [`view-source:https://${host}/`, false],
        [`https://x.${host}/`, false],
      ].map(([url, want]) => [
        credentialRows.some((v) => v.url === url && v.credential === want),
        `protected.json: no credentialHosts vector for ${url} with credential ${want}`,
      ]),
    ];
    for (const [ok, message] of required) if (!ok) fail(message);
  }
  for (const label of zone.unprotectedLabels) {
    if (isSevenLabel(catalog.seven, label) || vaultFamily(label))
      fail(`catalog.json: unprotected label ${label} is a Seven or vault label`);
    if (!vectors.urls.some((v) => !v.protected && v.url === `https://${zoneHost(label, zone)}/`))
      fail(`protected.json: no unprotected vector for ${zoneHost(label, zone)}`);
  }
  for (const [url, want] of [
    [`https://${zone.domain}/`, false],
    [`https://a.b.${zone.domain}/`, false],
    [`https://${zoneHost('seven', zone)}/`, true],
  ])
    if (!vectors.urls.some((v) => v.url === url && v.protected === want))
      fail(`protected.json: no vector for ${url} with protected ${want}`);
  if (!vectors.cookieDomains.some((v) => v.domain === `.${zone.domain}` && v.protected))
    fail(`protected.json: no protected cookie-domain vector for .${zone.domain}`);
}
for (const excluded of zones.length > 0 ? catalog.seven.excludedLabels : []) {
  const listed = (z) =>
    z.unprotectedLabels.includes(excluded) || (z.credentialLabels ?? []).includes(excluded);
  const stray = `catalog.json: Seven excludes ${excluded}, which is neither vault nor an unprotected or credential label`;
  if (!vaultFamily(excluded) && !zones.some(listed)) fail(stray);
}
const credentialNames = new Set(
  zones.flatMap((z) => (z.credentialLabels ?? []).map((label) => zoneHost(label, z)))
);
const credentialless = protectedOrigins(
  { ...po, zones: zones.map(({ credentialLabels, ...z }) => z) },
  vectors.origins
);
for (const v of vectors.credentialHosts ?? []) {
  const row = vectors.urls.find((u) => u.url === v.url);
  const url = JSON.stringify(v.url);
  const listed =
    row?.protected &&
    m.targetClass({ url: v.url }).role === 'slicc' &&
    credentialNames.has(URL.parse(v.url)?.hostname);
  for (const [ok, message] of [
    [
      m.credentialHost(v.url) === v.credential,
      `protected.json: credentialHosts ${url} should be ${v.credential}`,
    ],
    [row !== undefined, `protected.json: credentialHosts ${url} has no urls vector`],
    [
      !v.credential || listed,
      `protected.json: credential host ${url} is not a protected slicc URL of a credential label`,
    ],
  ])
    if (!ok) fail(message);
}
const ignored =
  'protected.json: no credentialHosts vector fails a consumer that ignores credentialLabels';
const witnessed = (vectors.credentialHosts ?? []).some(
  (v) => v.credential && !credentialless.credentialHost(v.url)
);
if (credentialNames.size > 0 && !witnessed) fail(ignored);
const zoneless = protectedOrigins({ ...po, zones: [] }, vectors.origins);
if (zones.length > 0 && !vectors.urls.some((v) => v.protected && !zoneless.url(v.url)))
  fail('protected.json: no url vector fails a consumer that ignores zones');
if (reserved.test(JSON.stringify(vectors))) fail('protected.json: never use ports 9222-9229');

const co = catalog.credentialOrigins;
if (co?.origins?.length !== 0) fail('catalog.json: shipped credential origins must be empty');
if (!String(co?.refusal ?? '').startsWith('slicc: refused: '))
  fail('catalog.json: credentialOrigins.refusal must start with "slicc: refused: "');

check('debugger-stage1', read('debugger-stage1.json'), 'debugger-stage1.json');

const guard = read('guard-vectors.json');
check('guard-vectors', guard, 'guard-vectors.json');
const gv = (message) => fail(`guard-vectors.json: ${message}`);
const targetHost = (name) => guard.targets?.[name]?.host;
for (const name of ['seven', 'vault', 'vault-x', 'preview'])
  if (targetHost(name) && !m.url(`https://${targetHost(name)}/`))
    gv(`target ${name} host ${targetHost(name)} is not a protected host`);
for (const name of ['apex', 'ordinary-same-site'])
  if (targetHost(name) && m.url(`https://${targetHost(name)}/`))
    gv(`target ${name} host ${targetHost(name)} is a protected host`);
if (
  targetHost('ordinary-same-site') &&
  !zones.some((z) =>
    [targetHost('ordinary-same-site'), targetHost('seven')].every((h) =>
      h?.endsWith(`.${z.domain}`)
    )
  )
)
  gv('target ordinary-same-site is not same-site with the seven target');
const flat = (list) => (list ?? []).flatMap((st) => [st, ...flat(st.children)]);
const methods = (list, side) =>
  flat(list)
    .filter((st) => st.cdp && (!st.on || st.on === side))
    .map((st) => st.cdp);
const placeholders = new Set(Object.keys(guard.placeholders ?? {}));
const strings = (value) =>
  typeof value === 'string'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(strings)
      : [];
const checkRefusals = (check, id) => {
  if (check?.refusal) {
    try {
      new RegExp(check.refusal.match);
    } catch {
      gv(`${id}: observation refusal.match does not compile`);
    }
  }
  for (const child of [
    ...(check?.all ?? []),
    ...(check?.any ?? []),
    ...(check?.not ? [check.not] : []),
  ])
    checkRefusals(child, id);
};
const autoAttachCalls = ['Target.setAutoAttach', 'Target.autoAttachRelated'];
function explicitSteps(v, steps, requires) {
  for (const st of steps) {
    if (st.bindSession && st.cdp !== 'Target.attachToTarget')
      gv(`${v.id}: bindSession is only for Target.attachToTarget`);
    const kind = ['rawTarget', 'bindSession', 'via'].find((key) => st[key]);
    if (kind && !requires.has('explicitAttach'))
      gv(`${v.id}: a ${kind} step needs an explicitAttach row`);
  }
}
function explicitRules(v, steps, requires) {
  explicitSteps(v, steps, requires);
  if (!requires.has('explicitAttach')) return;
  const binds = steps.filter((st) => st.bindSession);
  for (const c of ['autoAttach', 'stockSetup', 'syntheticAutoAttach'])
    if (requires.has(c) || steps.some((st) => (st.requires ?? []).includes(c)))
      gv(`${v.id}: an explicitAttach row is gated on ${c}`);
  for (const c of ['browserSession', 'discovery'])
    if (!requires.has(c)) gv(`${v.id}: an explicitAttach row needs ${c}`);
  if (steps.some((st) => st.children || autoAttachCalls.includes(st.cdp)))
    gv(`${v.id}: an explicitAttach row auto-attaches`);
  if (steps.some((st) => st.page || (st.cdp === 'Target.createTarget' && st.via !== 'unguarded')))
    gv(`${v.id}: an explicitAttach row creates or opens a target through the guarded client`);
  if (v.control?.via !== 'unguarded')
    gv(`${v.id}: an explicitAttach row needs an unguarded control`);
  if (!steps.some((st) => st.rawTarget)) gv(`${v.id}: an explicitAttach row has no rawTarget step`);
  const raw = steps.findIndex((st) => st.rawTarget);
  const mapped = steps.findIndex(
    (st, i) =>
      i > raw && st.via === 'unguarded' && JSON.stringify(st.params ?? {}).includes('{rawTarget}')
  );
  const listing = steps.findIndex((st) => st.cdp === 'Target.getTargets' && st.via !== 'unguarded');
  if (raw >= 0 && listing >= 0 && (mapped < 0 || mapped > listing))
    gv(`${v.id}: an explicitAttach row lists before the observer uses the raw target id`);
  if (binds.length !== 1) gv(`${v.id}: an explicitAttach row binds the child session once`);
  const want = typeof v.expected === 'object' ? v.expected : {};
  if (
    binds.some((st) => st.refusable) &&
    (want.attachRefused !== true || !v.observe?.attachRefused)
  )
    gv(`${v.id}: a refusable explicit attach needs attachRefused true`);
}
const guardIds = new Set();
for (const v of guard.vectors ?? []) {
  if (guardIds.has(v.id)) gv(`duplicate id ${v.id}`);
  guardIds.add(v.id);
  for (const [key, value] of Object.entries(typeof v.expected === 'object' ? v.expected : {})) {
    if (value === 'either' && !(v.designDependent ?? []).includes(key))
      gv(`${v.id} expects either for ${key}, which isn't in designDependent`);
  }
  const blank = (e) =>
    e === undefined || e === '' || (typeof e === 'object' && Object.keys(e).length === 0);
  if (v.control?.origin !== 'ordinary' || blank(v.control.expected))
    gv(`${v.id} has no control on an ordinary origin`);
  if (v.liveCheck?.on === 'control') gv(`${v.id}: liveCheck applies only to the guarded leg`);
  if (blank(v.expected)) gv(`${v.id} has no expected`);
  if (v.kind === 'cdp' && !v.liveCheck) gv(`${v.id} lacks liveCheck`);
  checkRefusals(v.liveCheck, v.id);
  if (v.family !== v.id[0]) gv(`${v.id} is not in family ${v.family}`);
  const frames = catalog.protectedOrigins?.extensionFrames ?? {};
  for (const [key, observation] of Object.entries(v.observe ?? {})) {
    const text = observation.check?.equals;
    if (typeof text !== 'string' || !text.startsWith('slicc: refused: ')) continue;
    if (!key.endsWith('Refusal')) continue;
    if (![frames.shownRefusal, frames.presentRefusal].includes(text))
      gv(
        `${v.id}: ${key} expects a refusal that isn't one of catalog.json's extensionFrames refusals`
      );
  }
  if (v.skip && !v.targets.includes(v.skip.target))
    gv(`${v.id} skips ${v.skip.target}, which it doesn't target`);
  if (v.skip && v.targets.every((t) => t === v.skip.target)) gv(`${v.id} skips every target`);
  const steps = flat([...(v.setup ?? []), ...(v.trigger ?? [])]);
  if (v.observe?.hopped && !steps.some((step) => step.hops))
    gv(`${v.id}: hopped requires a hops step`);
  const runnable = steps.some(
    (st) =>
      st.cdp ||
      st.page ||
      st.extensionWorld ||
      st.extensionFrame ||
      st.unparseable ||
      st.errorPage ||
      st.sealedAttach ||
      st.closeProtectedShape ||
      st.protectedParentIframes ||
      st.signInHold ||
      st.cookiePlant ||
      st.spawnWorker ||
      st.redirectSecret ||
      st.frameRead ||
      st.mixedPage ||
      st.bfcacheRestore ||
      st.isolatedWorld ||
      st.observer
  );
  if (v.kind === 'cdp' && !runnable) gv(`${v.id} is kind cdp with no cdp or page step`);
  if (v.kind === 'text' && runnable) gv(`${v.id} is kind text with a cdp or page step`);
  const all = [...(v.setup ?? []), ...(v.trigger ?? [])];
  const control = methods(all, 'control');
  for (const m of new Set(methods(all, 'guarded'))) {
    if (!control.includes(m)) gv(`${v.id} calls ${m} on the guarded leg but not on the control`);
  }
  for (const st of steps) {
    if (st.refusal) {
      try {
        new RegExp(st.refusal.match);
      } catch {
        gv(`${v.id}: refusal.match ${st.refusal.match} doesn't compile`);
      }
    }
    if (st.reuseSession && st.cdp !== 'Target.attachToTarget')
      gv(`${v.id}: reuseSession is only for Target.attachToTarget`);
  }
  const refusals = steps.flatMap((st, i) => (st.refusable ? [st.as ?? `refused.${i}`] : []));
  const first = steps.findIndex((st) => st.refusable);
  const before = new Set(first < 0 ? [] : steps.slice(0, first).flatMap((st) => st.as ?? []));
  const want = typeof v.expected === 'object' ? v.expected : {};
  for (const [name, o] of Object.entries(v.observe ?? {})) {
    if (!o.check) gv(`${v.id}: ${name} lacks a check`);
    checkRefusals(o.check, v.id);
    const when = o.check?.whenNotApplicable;
    const witness = v.observe[when];
    if (
      when &&
      (when === name ||
        o.check.observer !== 'unguarded' ||
        witness?.check?.observer !== 'unguarded' ||
        witness.check.equals !== true ||
        want[when] !== 'either' ||
        witness.check.whenNotApplicable)
    )
      gv(v.id + ': ' + name + ' requires an independent not-applicable witness');
    const ref = want[name]?.guardedExpectedFrom;
    if (v.control?.expected?.[name]?.guardedExpectedFrom)
      gv(v.id + ': control expectation cannot depend on topology: ' + name);
    if (
      ref &&
      (ref === name ||
        o.check?.observer !== 'client' ||
        !o.check?.result ||
        !o.check?.path ||
        v.observe[ref]?.check?.observer !== 'unguarded' ||
        v.observe[ref].check.equals !== true ||
        o.check.equals !== true ||
        o.eitherWhen)
    )
      gv(v.id + ': ' + name + ' requires an independent boolean observation: ' + ref);
    if (first >= 0 && !before.has(name) && !o.dependsOn && want[name] !== false)
      gv(`${v.id} observes ${name} after a refusable step without dependsOn`);
    for (const d of o.dependsOn ?? []) {
      if (!refusals.includes(d))
        gv(`${v.id}: ${name} depends on ${d}, which isn't a refusable step`);
    }
  }
  const optional = new Set(
    Object.values(v.observe ?? {}).flatMap((o) => [...(o.requires ?? []), ...(o.unless ?? [])])
  );
  for (const [name, o] of Object.entries(v.observe ?? {})) {
    const both = new Set([...(o.requires ?? []), ...(o.unless ?? [])]);
    if ((o.requires?.length ?? 0) + (o.unless?.length ?? 0) !== both.size)
      gv(`${v.id}: ${name} lists the same capability in requires and unless`);
  }
  const explicit = (v.requires ?? []).includes('explicitAttach');
  const needs = new Set();
  const top = [...(v.setup ?? []), ...(v.trigger ?? [])];
  for (const st of flat(top)) {
    const want = [];
    if (
      top.includes(st) &&
      (st.cdp === 'Target.setAutoAttach' || st.children || st.session === 'child')
    )
      want.push('autoAttach');
    if (st.session === 'browser' && st.via !== 'unguarded') want.push('browserSession');
    if (
      /^Storage\./.test(st.cdp ?? '') &&
      st.via !== 'unguarded' &&
      (st.session === 'browser' ||
        (st.session === 'page-or-browser' && st.params?.browserContextId !== undefined))
    )
      want.push('browserStorage');
    if (st.cdp === 'Target.createBrowserContext' || st.cdp === 'Target.disposeBrowserContext')
      want.push('browserContexts');
    if (st.clientTools) {
      needs.add(
        [
          'precise',
          'css',
          'css-stop',
          'css-redirect',
          'precise-redirect',
          'pause',
          'breakpoints',
        ].includes(st.clientTools)
          ? 'coverage'
          : st.clientTools.startsWith('touched-')
            ? 'touchedTabsStayOrdinary'
            : 'clientStartupScripts'
      );
      if (st.clientTools === 'binding-expose') needs.add('stockPuppeteer');
      if (['unreleased', 'forged', 'unlock'].includes(st.clientTools))
        needs.add('startupDocumentHold');
    }
    if (st.mixedPage) {
      needs.add('protectedFrameDrivable');
      needs.add('secureOrigin');
      if (['auth', 'fetch', 'fetch-navigate'].includes(st.mixedPage))
        needs.add('fetchInterception');
      if ((st.mixedPage === 'screenshot-cross-site') !== (st.from === '{cross}'))
        gv(`${v.id}: cross-site capture needs the cross-site fixture`);
    }
    if (st.client === 'exit') needs.add('clientExit');
    if (
      typeof st.protectedParentIframes === 'string' &&
      st.protectedParentIframes.startsWith('page')
    )
      needs.add('iframeAutoAttach');
    if (st.client && !top.includes(st)) gv(`${v.id}: a client exit step runs inside children`);
    for (const c of want) {
      if (c === 'autoAttach' && (st.requires ?? []).includes('syntheticAutoAttach')) continue;
      if (c === 'autoAttach' && explicit && !st.children && st.cdp !== 'Target.setAutoAttach') {
        if (!(st.requires ?? []).includes('explicitAttach'))
          gv(`${v.id}: a ${st.cdp ?? st.page} child step doesn't require explicitAttach`);
        continue;
      }
      if (!(st.requires ?? []).includes(c))
        gv(`${v.id}: a ${st.cdp ?? st.page ?? 'children'} step doesn't require ${c}`);
    }
    for (const c of st.requires ?? []) needs.add(c);
  }
  const requires = new Set(v.requires ?? []);
  for (const c of v.unless ?? [])
    if (requires.has(c)) gv(`${v.id} both requires ${c} and is superseded by it`);
  const recovery = 'C8.sealed-recovery.';
  if (
    v.id.startsWith(recovery) &&
    !(
      requires.has('sealedErrorRecovery') &&
      v.trigger.some(
        (st) =>
          st.sealedAttach === v.id.slice(recovery.length) &&
          st.requires?.includes('sealedErrorRecovery')
      )
    )
  )
    gv(v.id + ': both the row and its recovery trigger must require sealedErrorRecovery');
  if (!v.id.startsWith(recovery) && requires.has('sealedErrorRecovery'))
    gv(v.id + ': sealedErrorRecovery only applies to sealed recovery rows');
  for (const list of [
    v.requires,
    ...flat(top).map((st) => st.requires),
    ...Object.values(v.observe ?? {}).map((o) => o.requires),
  ])
    if ((list ?? []).includes('browserStorage') && !(list ?? []).includes('browserSession'))
      gv(`${v.id}: browserStorage needs browserSession`);
  if (
    [...requires].some((c) => !needs.has(c) && !optional.has(c)) ||
    [...needs].some((c) => !requires.has(c))
  )
    gv(
      `${v.id} requires ${[...requires].join(', ') || 'nothing'}, not ${[...needs].join(', ') || 'nothing'}`
    );
  const named = new Set();
  const references = (value) =>
    Array.isArray(value)
      ? value.flatMap(references)
      : value && typeof value === 'object'
        ? Object.hasOwn(value, '$result') || Object.hasOwn(value, '$event')
          ? [value]
          : Object.values(value).flatMap(references)
        : [];
  for (const st of steps) {
    for (const ref of references(st.params)) {
      if (typeof ref.path !== 'string' || ref.path === '')
        gv(`${v.id}: a reference in ${st.cdp ?? 'a step'} has no path`);
      if (Object.hasOwn(ref, '$result') && !named.has(ref.$result))
        gv(`${v.id}: ${st.cdp ?? 'a step'} references ${ref.$result}, which no earlier step names`);
      if (Object.hasOwn(ref, '$event') && !/^[A-Z][A-Za-z]*\.[a-z][A-Za-z]*$/.test(ref.$event))
        gv(`${v.id}: ${st.cdp ?? 'a step'} references ${ref.$event}, which isn't a CDP event`);
    }
    if (st.as) named.add(st.as);
  }
  const worlds = new Set(
    steps.filter((st) => st.isolatedWorld || st.observer === 'binding-history').map((st) => st.as)
  );
  const watching = steps.some((st) => st.observer);
  const leaves = (check) =>
    check && typeof check === 'object'
      ? [
          check,
          ...[
            ...(check.all ?? []),
            ...(check.any ?? []),
            ...(check.not ? [check.not] : []),
          ].flatMap(leaves),
        ]
      : [];
  for (const [name, o] of Object.entries(v.observe ?? {})) {
    for (const leaf of leaves(o.check)) {
      if ((leaf.world !== undefined || leaf.script !== undefined) && !watching)
        gv(`${v.id}: ${name} reads the observer's watch without an observer step`);
      const dataTargetReceipt =
        leaf.path === 'result.independentGrandchildTarget' &&
        steps.some((st) => st.protectedParentIframes === 'page-data' && st.as === leaf.result);
      if (
        leaf.result !== undefined &&
        leaf.observer === 'unguarded' &&
        !worlds.has(leaf.result) &&
        !dataTargetReceipt
      )
        gv(
          `${v.id}: ${name} credits ${leaf.result} to the observer, but no isolatedWorld step names it`
        );
    }
  }
  explicitRules(v, steps, requires);
  if (requires.has('stockSetup') && v.control?.via !== 'unguarded')
    gv(`${v.id}: a stockSetup row needs an unguarded control`);
  if (
    requires.has('stockSetup') &&
    JSON.stringify(v.expected) === JSON.stringify(v.control?.expected) &&
    v.targets.some((t) => t !== 'ordinary')
  )
    gv(`${v.id}: a stockSetup admit row targets ordinary only`);
  const exits = (check) =>
    Boolean(check?.exit) ||
    [...(check?.all ?? []), ...(check?.any ?? []), ...(check?.not ? [check.not] : [])].some(exits);
  const scoped = Object.values(v.observe ?? {}).some((o) => exits(o.check));
  const exitStep = top.some((st) => st.client === 'exit');
  if (scoped && !exitStep) gv(`${v.id} scopes a check to a client exit it lacks`);
  if (v.observe) {
    for (const want of [v.control?.expected, v.expected]) {
      for (const k of typeof want === 'object' ? Object.keys(want) : []) {
        if (!Object.hasOwn(v.observe, k)) gv(`${v.id} doesn't define ${k} in observe`);
      }
    }
  }
  for (const text of strings(v)) {
    for (const [, name] of text.matchAll(/\{([A-Za-z][A-Za-z-]*)\}/g)) {
      if (!placeholders.has(name)) gv(`${v.id} uses {${name}}, which placeholders doesn't list`);
    }
  }
}
for (const text of strings(guard.placeholders)) {
  for (const [, name] of text.matchAll(/\{([A-Za-z][A-Za-z-]*)\}/g)) {
    if (!placeholders.has(name)) gv(`placeholders uses {${name}}, which it doesn't list`);
  }
}
for (const text of strings(guard.vectors))
  for (const [, label] of text.matchAll(/:\/\/([a-z0-9-]+)\.\{targetParent\}/g))
    if (!zones.some((z) => z.unprotectedLabels.includes(label)))
      gv(`${label}.{targetParent} is not an unprotected label of a protectedOrigins zone`);
const ports = /:922[2-9](?!\d)/;
for (const u of strings(guard)) {
  if (reserved.test(u) || ports.test(u)) gv(`never use ports 9222-9229 (${u})`);
}

const isolated = spawnSync(
  process.execPath,
  [
    '--experimental-vm-modules',
    '--no-warnings',
    join(root, 'scripts/self-contained.mjs'),
    ...['protected.mjs', 'protected-js.mjs', 'seven.mjs'].map((f) => join(root, f)),
  ],
  { encoding: 'utf8' }
);
if (isolated.status !== 0)
  for (const line of `${isolated.stderr}${isolated.error?.message ?? ''}`.trim().split('\n'))
    fail(line);

const browser = spawnSync(
  process.execPath,
  ['--experimental-vm-modules', '--no-warnings', join(root, 'scripts/browser-runner.mjs')],
  { encoding: 'utf8' }
);
if (browser.status !== 0) fail(`${browser.stderr}${browser.error?.message ?? ''}`.trim());

if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exit(1);
}
const observerNeeded = (check) => {
  if (check?.observer === 'unguarded') return true;
  if (check?.all) return check.all.some(observerNeeded);
  if (check?.any) return check.any.every(observerNeeded);
  return check?.not ? observerNeeded(check.not) : false;
};
const observerRows = guard.vectors.filter(
  (v) =>
    v.kind === 'cdp' &&
    (v.control.via === 'unguarded' ||
      observerNeeded(v.liveCheck) ||
      Object.values(v.observe ?? {}).some((o) => observerNeeded(o.check)))
).length;
process.stdout.write(`guard observers: ${observerRows} runnable vectors require unguarded CDP\n`);
process.stdout.write(
  `validate: PASS catalog.json (${ids.length} browsers), ${corpus.cases.length} corpus cases, the protected-origin vectors and ${guardIds.size} guard vectors\n`
);
