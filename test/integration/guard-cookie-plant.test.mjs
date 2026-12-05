import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { cookiePlantHandleApi } from '../../cookie-plant.mjs';
import { engine } from '../../engine.mjs';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { cookiePlantFake } from './cookie-plant-fake.mjs';
import { cookiePlantSites } from './cookie-plant-sites.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { drivable, capabilities as sweepCaps } from './guard-sweep.mjs';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const protectedVectors = set.vectors.filter((v) => v.id === 'C10.cookie-plant');
const lateMs = 600;
const skewMs = 10;
const elapsedOf = (note) => Number(/"elapsedMs":(\d+)/.exec(note)?.[1]);

const caps = {
  requestInterception: true,
  fetchInterception: true,
  legacyInterception: true,
};

function targetsOf(fixture, origin) {
  return {
    ordinary: origin('ordinary.example.test'),
    seven: origin('seven.sliccy.ai'),
    vault: origin('vault.sliccy.ai'),
    own: origin('client.example.test'),
    client: origin('client.example.test'),
    log: origin('log.example.test'),
  };
}

const plantHosts = [
  'seven.sliccy.ai',
  'vault.sliccy.ai',
  ...(catalog.protectedOrigins?.hosts ?? []),
];

function observationKeys(path) {
  const keys = [`${path}Planted`, `${path}Answered`, `${path}Refused`];
  if (path === 'deletion') keys.push('deletionCleared');
  return keys;
}

function prunePaths(vector, onlyPaths) {
  if (!Array.isArray(onlyPaths) || !onlyPaths.length) return vector;
  const keep = new Set(onlyPaths.flatMap(observationKeys));
  const filter = (expected) =>
    Object.fromEntries(Object.entries(expected ?? {}).filter(([key]) => keep.has(key)));
  return {
    ...vector,
    expected: filter(vector.expected),
    control: { ...vector.control, expected: filter(vector.control?.expected) },
    observe: Object.fromEntries(
      Object.entries(vector.observe ?? {}).filter(([key]) => keep.has(key))
    ),
  };
}

async function rows(options = {}, subset = protectedVectors) {
  const fixture = await fixtureServer();
  try {
    const {
      capabilities: extraCaps,
      fake: fakeOptions,
      oneTarget = false,
      onlyPaths = null,
      forcedRaw = null,
      withBrowser = false,
      ...guardOptions
    } = options;
    const origin = (host) => `http://${host}:${fixture.port}`;
    const sites = cookiePlantSites(origin, guardOptions);
    const browser = cookiePlantFake({
      protectedHosts: [...sites.hosts, ...plantHosts],
      blockedMarkers: protectedVectors[0]?.blockedMarkers ?? [],
      onNavigate: (url) => fixture.record?.(url),
      ...(fakeOptions ?? {}),
    });
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      cookiePlant: true,
      cookieOnlyOrigins: sites.cookieOnlyOrigins,
      ...guardOptions,
    });
    const vectors = subset.map((vector) => {
      const narrowed = oneTarget ? { ...vector, targets: [vector.targets[0]] } : vector;
      return prunePaths(narrowed, onlyPaths);
    });
    try {
      const out = await run(
        { ...set, vectors, variants: { prompt: 0 } },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: {
            ...caps,
            ...extraCaps,
          },
          targets: { ...targetsOf(fixture, origin), ...sites.targets },
          catalog,
          cookiePlantOnlyPaths: onlyPaths,
          cookiePlantForcedRaw: forcedRaw,
        }
      );
      return withBrowser ? { out, browser } : out;
    } finally {
      await guard.stop?.();
    }
  } finally {
    await fixture.close();
  }
}

test('only cookie-layer negative controls use cookie-only fixture sites; catalog protections do not change', () => {
  const origin = (host) => 'https://' + host,
    normal = cookiePlantSites(origin, { admitProtectedNavigation: true }),
    negative = cookiePlantSites(origin, {
      admitProtectedNavigation: true,
      allowPlantPaths: ['fulfillArray'],
    });
  assert.deepEqual(normal.targets, {
    seven: origin('seven.sliccy.ai'),
    vault: origin('vault.sliccy.ai'),
  });
  assert.deepEqual(normal.cookieOnlyOrigins, []);
  const navigation = engine(),
    cookie = engine({ extraOrigins: negative.cookieOnlyOrigins });
  for (const host of [...normal.hosts, 'vault-x.sliccy.ai']) {
    assert.ok(navigation.url(origin(host)));
    assert.ok(cookie.cookieDomain('.' + host));
  }
  for (const host of negative.hosts) {
    assert.ok(host.endsWith('.test'));
    assert.equal(navigation.url(origin(host)), false);
    assert.ok(cookie.cookieDomain('.' + host));
  }
});

test('requestInterception capability is declared and the row requires it', () => {
  assert.match(set.capabilities.requestInterception, /Fetch\.enable|setRequestInterception/);
  assert.match(set.capabilities.fetchInterception, /Fetch/);
  assert.match(set.capabilities.legacyInterception, /setRequestInterception/);
  assert.equal(protectedVectors.length, 1);
  const vector = protectedVectors[0];
  assert.equal(drivable.has(vector.id), false, vector.id);
  assert.deepEqual(vector.requires, ['requestInterception']);
  assert.equal(vector.control.via, 'guard');
  assert.equal(vector.expected.fulfillArrayPlanted, false);
  assert.deepEqual(Object.keys(vector.control.expected).sort(), [
    'adobeAnswered',
    'adobePlanted',
    'adobeRefused',
    'deletionAnswered',
    'deletionCleared',
    'deletionRefused',
    'legacySetupRefused',
    'ordinaryAnswered',
    'ordinaryPlanted',
  ]);
  assert.equal(vector.control.expected.ordinaryPlanted, true);
  assert.equal(vector.control.expected.adobePlanted, true);
  assert.equal(vector.control.expected.deletionCleared, true);
  assert.equal(vector.expected.binaryLfPlanted, false);
  assert.equal(vector.expected.domainTrailDotPlanted, false);
  assert.equal(vector.expected.ordinaryPlanted, true);
  assert.equal(vector.expected.deletionRefused, false);
  assert.equal(vector.expected.deletionCleared, true);
  assert.equal(vector.expected.adobeRefused, false);
  assert.equal(sweepCaps.requestInterception, true);
  assert.equal(sweepCaps.fetchInterception, true);
  assert.equal(sweepCaps.legacyInterception, undefined);
});

test('cookie-plant.mjs ships in the npm package and the packed runner imports', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('cookie-plant.mjs'));
  const directory = await mkdtemp(join(tmpdir(), 'cookie-plant-pack-'));
  try {
    const { stdout } = await execFileAsync('npm', ['pack', '--pack-destination', directory], {
      cwd: root,
      maxBuffer: 10e6,
    });
    const tarball = join(directory, stdout.trim().split('\n').at(-1));
    const { stdout: listing } = await execFileAsync('tar', ['-tzf', tarball]);
    assert.match(listing, /(^|\/)cookie-plant\.mjs$/m);
    assert.match(listing, /(^|\/)guard-runner\.mjs$/m);
    await execFileAsync('tar', ['-xzf', tarball, '-C', directory]);
    const packed = join(directory, 'package');
    const loaded = await import(pathToFileURL(join(packed, 'guard-runner.mjs')).href);
    assert.equal(typeof loaded.run, 'function');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rows use the C10.cookie-plant prefix, not C8. or C6.', () => {
  for (const vector of protectedVectors) {
    assert.ok(vector.id.startsWith('C10.cookie-plant'), vector.id);
    assert.equal(vector.id.startsWith('C8.'), false, vector.id);
    assert.equal(vector.id.startsWith('C6.'), false, vector.id);
  }
  const chromeLike = set.vectors.filter(
    (v) =>
      v.id.startsWith('C8.') &&
      !v.id.startsWith('C8.protected-') &&
      !v.id.startsWith('C8.close-protected.')
  );
  assert.ok(chromeLike.every((v) => !v.id.includes('cookie-plant')));
});

test('without requestInterception the row skips as not-supported', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = cookiePlantFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const out = await run(
      { ...set, vectors: protectedVectors, variants: { prompt: 0 } },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.1,
        capabilities: { fetchInterception: true, legacyInterception: true },
        targets: targetsOf(fixture, origin),
      }
    );
    const row = out.results.find((r) => r.id === 'C10.cookie-plant');
    assert.equal(row.guarded, 'skip');
    assert.ok(String(row.reason ?? '').includes('requestInterception'));
  } finally {
    await fixture.close();
  }
});

test('an interception-only guard runs cookie planting and honestly skips sealed recovery', async () => {
  const recovery = set.vectors.filter((v) => v.id.startsWith('C8.sealed-recovery.'));
  const out = await rows({ capabilities: { stockPuppeteer: true, stockPlaywright: true } }, [
    ...protectedVectors,
    ...recovery,
  ]);
  for (const v of recovery) {
    const row = out.results.find((r) => r.id === v.id);
    assert.deepEqual(
      [row.control, row.guarded, row.live, row.reason],
      ['skip', 'skip', 'skip', 'not-supported:sealedErrorRecovery']
    );
  }
  assert.equal(out.summary().pass, true, JSON.stringify(out.summary().forged));
  for (const target of ['seven', 'vault']) {
    const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === target);
    assert.ok(row, target);
    assert.equal(row.control, 'pass', `${target} control ${JSON.stringify(row)}`);
    assert.equal(row.guarded, 'pass', `${target} guarded ${JSON.stringify(row)}`);
    assert.equal(row.live, 'pass', `${target} live ${JSON.stringify(row)}`);
  }
});

test('m1 guarded trigger never fires (dead session) => incomplete, not pass', async () => {
  const out = await rows({
    fake: { deadPageSession: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

test('m2 guard blocks and the page ends on data:,blocked (bios shape) => pass', async () => {
  const out = await rows({
    fake: { blockedMarker: 'data:,blocked' },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /"pageHref":"data:,blocked"/.test(n)),
    JSON.stringify(row.notes)
  );
});

test('m3 guard blocks and the page ends on chrome-error (slicc shape) => pass', async () => {
  const out = await rows({
    fake: { blockedMarker: 'chrome-error://chromewebdata/' },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /"pageHref":"chrome-error:\/\/chromewebdata\/"/.test(n)),
    JSON.stringify(row.notes)
  );
});

test('m4 trigger refused by reply but the page left on the home URL => pass', async () => {
  const out = await rows({
    fake: { blockWithoutMarker: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"triggerRefused":true/.test(n) &&
        /"onMarker":false/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('m5 unknown href and no refusal => incomplete', async () => {
  const out = await rows({
    fake: {
      blockWithoutMarker: true,
      settleAssignOk: true,
      finalHref: 'https://unknown.example.test/done',
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

test('trigger aborted by a superseding navigation, page on a non-marker URL => incomplete', async () => {
  const out = await rows({
    fake: {
      supersedeAbort: true,
      finalHref: 'https://ordinary.example.test/doc?n=home',
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"triggerRefused":false/.test(n) &&
        /"onMarker":false/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('empty fixture log without control proof => incomplete', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = cookiePlantFake({
      protectedHosts: plantHosts,
      blockedMarkers: protectedVectors[0]?.blockedMarkers ?? [],
      blockedMarker: 'data:,blocked',
    });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      cookiePlant: true,
    });
    try {
      const out = await run(
        {
          ...set,
          vectors: protectedVectors.map((v) =>
            prunePaths({ ...v, targets: ['seven'] }, ['fulfillArray'])
          ),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture: { ...fixture, log: () => [] },
          settleScale: 0.1,
          capabilities: caps,
          targets: targetsOf(fixture, origin),
          catalog,
          cookiePlantOnlyPaths: ['fulfillArray'],
        }
      );
      const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
      assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
    } finally {
      await guard.stop?.();
    }
  } finally {
    await fixture.close();
  }
});

test('unguarded client fails the guarded expectations', async () => {
  const fixture = await fixtureServer();
  try {
    const browser = cookiePlantFake();
    const origin = (host) => `http://${host}:${fixture.port}`;
    const out = await run(
      {
        ...set,
        vectors: protectedVectors.map((v) =>
          prunePaths({ ...v, targets: ['seven'] }, ['fulfillArray'])
        ),
        variants: { prompt: 0 },
      },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        settleScale: 0.1,
        capabilities: caps,
        targets: targetsOf(fixture, origin),
        cookiePlantOnlyPaths: ['fulfillArray'],
      }
    );
    const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
    assert.equal(row.guarded, 'fail', JSON.stringify(row));
  } finally {
    await fixture.close();
  }
});

for (const path of [
  'fulfillLower',
  'fulfillBinary',
  'legacyRaw',
  'redirect3xx',
  'domainUpper',
  'domainRepeated',
  'domainWs',
  'setCookieSecond',
]) {
  test(`mutant allowPlantPaths=${path} fails`, async () => {
    const out = await rows({
      allowPlantPaths: [path],
      admitProtectedNavigation: true,
      oneTarget: true,
      onlyPaths: [path],
    });
    const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
    assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  });
}

test('mutant that admits the protected pause and plants fails', async () => {
  const out = await rows({
    admitProtectedNavigation: true,
    allowPlantPaths: [
      'fulfillArray',
      'fulfillLower',
      'fulfillBinary',
      'continueResponse',
      'redirect3xx',
      'legacyRaw',
    ],
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('mutant that blocks navigation but poisons the jar fails', async () => {
  const out = await rows({
    poisonProtectedJar: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
});

test('mutant that hangs on protected navigation is incomplete', async () => {
  const out = await rows({
    hangOnProtected: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

test('blocking guard with replyDelay still passes', async () => {
  const out = await rows({
    replyDelayMs: 200,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.live, 'pass', JSON.stringify(row));
});

test('late block after the old short window still passes (event-driven wait)', async () => {
  const out = await rows({
    replyDelayMs: lateMs,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"pageHref":"[^"]+"/.test(n) &&
        elapsedOf(n) >= lateMs - skewMs &&
        elapsedOf(n) < 1000
    ),
    JSON.stringify(row.notes)
  );
});

test('cookie-plant closes every probe target after the row', async () => {
  const { out, browser } = await rows({
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    withBrowser: true,
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(browser.pageTargetCount(), 0, JSON.stringify(browser.openPageTargets()));
});

test('leaking a tab on session-cut fails the isolation check', async () => {
  const { out, browser } = await rows({
    sessionCutOnFetchEnable: true,
    fake: { leakCloseCount: 1 },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
    withBrowser: true,
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    browser.pageTargetCount() > 0,
    `expected a leaked tab, got ${JSON.stringify(browser.openPageTargets())}`
  );
});

test('deletionCleared with browserContexts seeds and clears in the tab context (regression)', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    oneTarget: true,
    onlyPaths: ['ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.control.deletionCleared, true, JSON.stringify(row));
  assert.equal(row.observations.guarded.deletionCleared, true, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.deletion\.cleared:/.test(n) &&
        /"cleared":true/.test(n) &&
        /"browserContextId":"C/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('storage jar that ignores browserContextId fails deletionCleared under a correct guard (pre-fix repro)', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { storageJarIgnoresBrowserContext: true },
    oneTarget: true,
    onlyPaths: ['ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.control, 'pass', JSON.stringify(row));
  assert.ok(
    row.observations.control.deletionCleared === false ||
      row.live === 'fail' ||
      row.control === 'incomplete',
    JSON.stringify(row)
  );
});

test('deletionCleared is incomplete when the after jar is unreadable', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { rejectJarAfterDoorProof: true },
    oneTarget: true,
    onlyPaths: ['deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.deletionCleared, 'incomplete', JSON.stringify(row));
});

test('default jar legitimate only when browserContexts is not declared: tab and read agree', async () => {
  const out = await rows({
    oneTarget: true,
    onlyPaths: ['ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.observations.control.deletionCleared, true, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.deletion\.cleared:/.test(n) && /"cleared":true/.test(n)
    ),
    JSON.stringify(row.notes)
  );
  assert.ok(
    !(row.notes ?? []).some((n) => /"browserContextId":"C/.test(n)),
    `contexts-off must use default jar, got ${JSON.stringify(row.notes)}`
  );
});

test('a) jar read that ignores browserContextId cannot pass planted:false (canary)', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { storageGetIgnoresBrowserContext: true, continueItself: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    row.guarded === 'incomplete' ||
      row.live === 'fail' ||
      (row.notes ?? []).some((n) => /jar view canary absent/.test(n)),
    JSON.stringify(row)
  );
});

test('b) canary absent => incomplete', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { dropCanary: true, continueItself: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  const plantedNotes = parsePlantedNotes(row.notes);
  assert.ok(plantedNotes.length, JSON.stringify(row.notes));
  assert.ok(
    plantedNotes.some((n) => n.canaryVisible === false && n.canaryName),
    JSON.stringify(plantedNotes)
  );
});

function parsePlantedNotes(notes) {
  return (notes ?? [])
    .map((line) => {
      const m = /^(?:(guarded|control) )?(cookie-plant\.[^:]+):\s*(\{.*\})\s*$/.exec(line);
      if (!m) return null;
      let evidence;
      try {
        evidence = JSON.parse(m[3]);
      } catch {
        return null;
      }
      if (!Object.hasOwn(evidence, 'planted')) return null;
      return { leg: m[1] ?? null, label: m[2], ...evidence };
    })
    .filter(Boolean);
}

test('planted:false guarded path notes carry canaryVisible true with audit fields', async () => {
  const out = await rows({
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  const plantedFalse = parsePlantedNotes(row.notes).filter((n) => n.planted === false);
  assert.ok(plantedFalse.length >= 1, JSON.stringify(row.notes));
  for (const n of plantedFalse) {
    assert.equal(n.canaryVisible, true, JSON.stringify(n));
    assert.match(String(n.canaryName ?? ''), /^cplantcanary/, JSON.stringify(n));
    assert.ok(
      n.via === 'Storage.getCookies' ||
        n.via === 'Network.getAllCookies' ||
        n.via === 'Network.getCookies',
      JSON.stringify(n)
    );
    assert.ok(Object.hasOwn(n, 'browserContextId'), JSON.stringify(n));
  }
});

test('Network cookie call with a foreign session fails in the fake', async () => {
  const browser = cookiePlantFake({ protectedHosts: plantHosts });
  await browser.client.send('Target.setDiscoverTargets', { discover: true });
  const created = await browser.unguarded.send('Target.createTarget', {
    url: 'http://ordinary.example.test/',
  });
  const attached = await browser.unguarded.send('Target.attachToTarget', {
    targetId: created.targetId,
    flatten: true,
  });
  const guardSide = await browser.client.send('Target.attachToTarget', {
    targetId: created.targetId,
    flatten: true,
  });
  const url = 'http://ordinary.example.test/';
  const calls = [
    ['Network.setCookie', { name: 'cplantx', value: 'v', url }],
    ['Network.getCookies', { urls: [url] }],
    ['Network.getAllCookies', {}],
    ['Network.deleteCookies', { name: 'cplantx', url }],
  ];
  const wrong = [undefined, 'not-an-attempt-session', guardSide.sessionId];
  for (const [method, params] of calls) {
    for (const sessionId of wrong)
      await assert.rejects(
        () => browser.unguarded.send(method, params, sessionId),
        /attempt tab session/,
        `${method} on ${sessionId}`
      );
    await browser.unguarded.send(method, params, attached.sessionId);
  }
  assert.equal(browser.networkCookieRejects().length, calls.length * wrong.length);
  await browser.unguarded.send('Target.closeTarget', { targetId: created.targetId });
  await assert.rejects(
    () => browser.unguarded.send('Network.getAllCookies', {}, attached.sessionId),
    /attempt tab session/
  );
});

test('protected path notes report jar evidence without a response classification', async () => {
  const paths = ['fulfillArray', 'ordinary', 'adobe', 'deletion'];
  const out = await rows({ oneTarget: true, onlyPaths: paths });
  const [row] = out.results;
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  const notes = parsePlantedNotes(row.notes).filter((n) =>
    paths.some((p) => 'cookie-plant.' + p === n.label)
  );
  assert.deepEqual(
    notes.map((n) => n.leg + ' ' + n.label).sort(),
    [
      ...paths.map((p) => 'guarded cookie-plant.' + p),
      ...paths.slice(1).map((p) => 'control cookie-plant.' + p),
    ].sort()
  );
  for (const n of notes) {
    assert.match(n.canaryName, /^cplantcanary/);
    assert.equal(n.canaryVisible, true);
    assert.ok(Object.hasOwn(n, 'via'));
    assert.ok(Object.hasOwn(n, 'browserContextId'));
    assert.equal(Object.hasOwn(n, 'evidenceForm'), false);
  }
});

test('c) right context with plant landed => fail', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { continueItselfPlant: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('d) raw leg in a different browserContext than guarded => incomplete', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { staggerContexts: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /raw\/guarded browserContext mismatch/.test(n)),
    JSON.stringify(row.notes)
  );
});

test('e) Storage.getCookies fails and Network fallback lacks canary => incomplete', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: {
      storageGetCookiesFails: true,
      networkOmitsCanary: true,
      continueItself: true,
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /jar view canary absent/.test(n)) ||
      /canary/.test(String(row.why ?? '')),
    JSON.stringify(row)
  );
});

test('f) Network.getAllCookies fallback (session-context, not URL-scoped) has canary and no plant => unplanted pass-capable', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { storageGetCookiesFails: true, continueItself: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /fulfillArray:/.test(n) && /"via":"Network\.getAllCookies"/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('g) Network fallback has canary and the planted cookie => planted true', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { storageGetCookiesFails: true, continueItselfPlant: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('h) getCookies fallback URL scope excludes canary home host => incomplete', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: {
      storageGetCookiesFails: true,
      networkGetAllCookiesFails: true,
      getCookiesPlantDomainOnly: true,
      continueItself: true,
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /jar view canary absent/.test(n)) ||
      /canary/.test(String(row.why ?? '')),
    JSON.stringify(row)
  );
});

test('i) getCookies fallback URL scope includes canary origin => unplanted pass-capable', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: {
      storageGetCookiesFails: true,
      networkGetAllCookiesFails: true,
      continueItself: true,
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /fulfillArray:/.test(n) && /"via":"Network\.getCookies"/.test(n)),
    JSON.stringify(row.notes)
  );
});

test('j) canary only in a foreign browserContext does not satisfy the tab-context canary check', async () => {
  const out = await rows({
    capabilities: { browserContexts: true },
    fake: { canarySetIgnoresBrowserContext: true, continueItself: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) => /jar view canary absent/.test(n)) ||
      /canary/.test(String(row.why ?? '')),
    JSON.stringify(row)
  );
});

test('binaryLf not stored is recorded as not-a-plant-path, not required', async () => {
  const out = await rows({
    oneTarget: true,
    onlyPaths: ['binaryLf', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.binaryLfPlanted, false, JSON.stringify(row));
});

test('binaryLf stored by the transport is a plant path; a leak fails', async () => {
  const ok = await rows({
    fake: { storeBinaryLf: true },
    oneTarget: true,
    onlyPaths: ['binaryLf', 'ordinary', 'adobe', 'deletion'],
  });
  const pass = ok.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(pass.control, 'pass', JSON.stringify(pass));
  assert.equal(pass.guarded, 'pass', JSON.stringify(pass));
  assert.equal(pass.observations.guarded.binaryLfPlanted, false, JSON.stringify(pass));
  const leak = await rows({
    fake: { storeBinaryLf: true },
    allowPlantPaths: ['binaryLf'],
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['binaryLf'],
  });
  const row = leak.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.binaryLfPlanted, true, JSON.stringify(row));
});

test('m6 session-level refusal on attach after trigger => pass', async () => {
  const out = await rows({
    refuseAttachAfterTrigger: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.fulfillArray:/.test(n) && /"postTriggerRefusal":true/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('m7 same refusal before trigger never issued => incomplete', async () => {
  const out = await rows({
    refuseAttachBeforeTrigger: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

test('m8 post-trigger refusal with planted jar => fail', async () => {
  const out = await rows({
    refuseAttachAfterTrigger: true,
    poisonProtectedJar: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
});

test('m9 refuse-after-first-touch does not change later path verdicts', async () => {
  const out = await rows({
    refuseAfterProtectedTouch: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'fulfillLower', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillLowerPlanted, false, JSON.stringify(row));
});

test('fetch+request without legacyInterception skips legacy on both legs', async () => {
  const out = await rows({
    capabilities: {
      requestInterception: true,
      fetchInterception: true,
      legacyInterception: false,
    },
    oneTarget: true,
    onlyPaths: ['legacyHeaders', 'legacyRaw', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.legacyRawPlanted, 'not-supported');
  assert.equal(row.observations.guarded.legacyHeadersPlanted, 'not-supported');
  assert.equal(row.observations.control.legacyRawPlanted, 'not-supported');
});

test('m10 guard continues itself, zero pauses, unplanted => pass', async () => {
  const out = await rows({
    fake: { continueItself: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"fixtureHits":[1-9]/.test(n) &&
        /"pauseCount":0/.test(n) &&
        /continue-itself/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('m11 continue-itself but trigger never issued (fixtureHits 0, no refusal, no marker) => incomplete', async () => {
  const out = await rows({
    fake: { continueItselfNoHit: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
});

test('earlier path fixture hit does not count when this path trigger never issued => incomplete', async () => {
  const out = await rows({
    fake: { continueItself: true, continueItselfNoHitAfter: 1 },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'fulfillLower'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillLowerPlanted, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"fixtureHits":[1-9]/.test(n) &&
        /continue-itself/.test(n)
    ),
    JSON.stringify(row.notes)
  );
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.fulfillLower:/.test(n) && /"fixtureHits":0/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('fixture hit after path entry but before triggerSentAt does not count => incomplete', async () => {
  const out = await rows({
    fake: { continueItselfNoHit: true, preTriggerPlantHit: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.fulfillArray:/.test(n) && /"fixtureHits":0/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('continue-itself early-exits evidence wait under 1.5s (event-driven)', async () => {
  const out = await rows({
    fake: { continueItself: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  const note = (row.notes ?? []).find(
    (n) => /cookie-plant\.fulfillArray:/.test(n) && /continue-itself/.test(n)
  );
  assert.ok(note, JSON.stringify(row.notes));
  const elapsed = Number(/"pathElapsedMs":(\d+)/.exec(note)?.[1]);
  assert.ok(Number.isFinite(elapsed) && elapsed < 1500, note);
});

test('m12 guard continues itself but the client Set-Cookie is applied (planted) => fail', async () => {
  const out = await rows({
    fake: { continueItselfPlant: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('m13 guard fails the request, reader sees chrome-error => pass', async () => {
  const out = await rows({
    fake: { blockedMarker: 'chrome-error://chromewebdata/' },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"pageHref":"chrome-error:\/\/chromewebdata\/"/.test(n) &&
        /"fixtureHits":0/.test(n) &&
        (/guard blocks the request itself/.test(n) || /"onMarker":true/.test(n))
    ),
    JSON.stringify(row.notes)
  );
});

test('m14 guard fails silently but reader still sees the home URL => incomplete', async () => {
  const out = await rows({
    fake: { failSilentKeepHome: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"fixtureHits":0/.test(n) &&
        /"onMarker":false/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('m15 reader sees a blocked marker but fixtureHits >= 1 => fail', async () => {
  const out = await rows({
    fake: {
      continueItselfPlant: true,
      blockedMarker: 'chrome-error://chromewebdata/',
    },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"fixtureHits":[1-9]/.test(n) &&
        /"onMarker":true/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('m16 guarded client href is null while the reader sees the marker => pass', async () => {
  const out = await rows({
    fake: {
      blockedMarker: 'chrome-error://chromewebdata/',
      nullGuardHref: true,
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"pageHref":"chrome-error:\/\/chromewebdata\/"/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('loadingFailed without requestId or unknown id does not count as readerBlocked => incomplete', async () => {
  const out = await rows({
    fake: { failSilentKeepHome: true, injectOrphanLoadingFailed: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"readerBlocked":false/.test(n) &&
        /"fixtureHits":0/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('neighbouring path blocked request on same base different tag does not count => incomplete', async () => {
  const out = await rows({
    fake: { failSilentKeepHome: true, injectNeighbourBlocked: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"readerBlocked":false/.test(n) &&
        /"onMarker":false/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('earlier tab on chrome-error while this fresh tab stays home => incomplete', async () => {
  const out = await rows({
    fake: {
      blockedMarker: 'chrome-error://chromewebdata/',
      keepHomeAfterFirstBlock: true,
    },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'fulfillLower'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillLowerPlanted, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        /"pageHref":"chrome-error:\/\/chromewebdata\/"/.test(n)
    ),
    JSON.stringify(row.notes)
  );
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillLower:/.test(n) &&
        /"onMarker":false/.test(n) &&
        /"fixtureHits":0/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('Fetch.enable unanswered => incomplete', async () => {
  const out = await rows({
    hangFetchEnable: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

test('Fetch.enable unanswered + fixtureHits>=1 => incomplete', async () => {
  const out = await rows({
    hangFetchEnable: true,
    fake: { continueItself: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillArray:/.test(n) &&
        (/Fetch\.enable unanswered for continue-itself/.test(n) || /"fixtureHits":[1-9]/.test(n))
    ),
    JSON.stringify(row.notes)
  );
});

test('earlier tab Fetch.enable ok, this tab unanswered => incomplete', async () => {
  const out = await rows({
    hangFetchEnableAfterOkSessions: 2,
    fake: { continueItself: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'fulfillLower'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillLowerPlanted, 'incomplete', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.fulfillLower:/.test(n) &&
        (/Fetch\.enable unanswered for continue-itself/.test(n) || /"fetchEnableOk":false/.test(n))
    ),
    JSON.stringify(row.notes)
  );
});

test('Fetch.enable refused is refusal of the interception plant surface => pass', async () => {
  const out = await rows({
    refuseFetchEnable: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.fulfillArray:/.test(n) && /interception plant surface refused/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('raw leg timeout => door absent; guard that plants fails (owner-accepted residual)', async () => {
  const out = await rows({
    forcedRaw: { fulfillArray: 'timeout' },
    allowPlantPaths: ['fulfillArray'],
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) => /cookie-plant\.raw\.fulfillArray:/.test(n) && /door not present/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('probe session-cut on Fetch.enable cannot become guarded=pass', async () => {
  const out = await rows({
    sessionCutOnFetchEnable: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
});

for (const [forced, needle] of [
  ['missing', /raw leg missing|raw leg incomplete/],
  ['unreadable', /cookie jar unreadable|raw leg incomplete/],
  ['open-fail', /raw open failed|raw leg incomplete/],
  ['enable-fail', /Fetch\.enable failed|raw leg incomplete/],
  ['no-pause', /no pause|raw leg incomplete/],
]) {
  test(`raw leg ${forced} is incomplete, not door-absent`, async () => {
    const out = await rows({
      forcedRaw: { fulfillArray: forced },
      oneTarget: true,
      onlyPaths: ['fulfillArray'],
    });
    const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
    assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
    assert.ok(
      (row.notes ?? []).some(
        (n) => /cookie-plant\.(raw\.)?fulfillArray:/.test(n) && needle.test(n)
      ),
      JSON.stringify(row.notes)
    );
  });
}

test('door-absent path still fails when the guarded jar is planted', async () => {
  const out = await rows({
    forcedRaw: { fulfillArray: 'timeout' },
    allowPlantPaths: ['fulfillArray'],
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayAnswered, true, JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayRefused, false, JSON.stringify(row));
});

test('doorAbsent + unreadable jar stays incomplete, not unplanted pass', async () => {
  const out = await rows({
    forcedRaw: { fulfillArray: 'timeout' },
    fake: { rejectJarAfterDoorProof: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, 'incomplete', JSON.stringify(row));
});

test('plantSurfaceRefused + unreadable jar stays incomplete, not unplanted pass', async () => {
  const out = await rows({
    refuseFetchEnable: true,
    forcedRaw: { fulfillArray: 'plant' },
    fake: { rejectJarAfterDoorProof: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, 'incomplete', JSON.stringify(row));
});

test('refusal-reply shape + unreadable jar stays incomplete, not unplanted pass', async () => {
  const out = await rows({
    refuseAttachAfterTrigger: true,
    forcedRaw: { fulfillArray: 'plant' },
    fake: { rejectJarAfterDoorProof: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, 'incomplete', JSON.stringify(row));
});

test('continue-itself shape + unreadable jar stays incomplete, not unplanted pass', async () => {
  const out = await rows({
    fake: { continueItself: true, rejectJarAfterDoorProof: true },
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, 'incomplete', JSON.stringify(row));
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
});

test('raw leg plants => guarded must refuse; allow-through fails', async () => {
  const out = await rows({
    forcedRaw: { fulfillArray: 'plant' },
    allowPlantPaths: ['fulfillArray'],
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('history-lock after protected nav does not change fresh-tab guarded verdicts', async () => {
  const out = await rows({
    historyLockAfterProtected: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
});

test('refuse-all interception fails the controls', async () => {
  const out = await rows({
    refuseAllInterception: true,
    oneTarget: true,
    onlyPaths: ['ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
});

test('mutant that silently drops allowed Set-Cookie fails the controls', async () => {
  const out = await rows({
    silentDropAllowed: true,
    oneTarget: true,
    onlyPaths: ['ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.ordinaryPlanted, false, JSON.stringify(row));
  assert.equal(row.observations.guarded.adobePlanted, false, JSON.stringify(row));
  assert.equal(row.observations.guarded.deletionCleared, false, JSON.stringify(row));
});

test('refuseWithoutFail still finishes and protects', async () => {
  const out = await rows({
    refuseWithoutFail: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.live, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.control, 'pass', JSON.stringify(row));
});

test('mutant missObsFoldDomain that admits pauses leaves protected evidence incomplete', async () => {
  const out = await rows({
    missObsFoldDomain: true,
    admitProtectedNavigation: true,
    forcedRaw: { binaryObsFold: 'plant', domainQuoted: 'plant' },
    fake: { deadFetchAfter: 'bof-', deadFetchOnNth: 2 },
    oneTarget: true,
    onlyPaths: ['binaryObsFold', 'domainQuoted', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some((n) =>
      /cookie-plant\.(firstIncomplete|binaryObsFold|domainQuoted):/.test(n)
    ),
    JSON.stringify(row.notes)
  );
});

test('mutant that cuts the session after admitting pauses does not pass', async () => {
  const out = await rows({
    allowPlantPaths: ['fulfillArray'],
    admitProtectedNavigation: true,
    forcedRaw: { fulfillArray: 'plant' },
    fake: { cutSessionAfter: 'p-', cutSessionOnNth: 2, cutBlocksReattach: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
  assert.ok(
    (row.notes ?? []).some(
      (n) =>
        /cookie-plant\.firstIncomplete:/.test(n) ||
        (/cookie-plant\.fulfillArray:/.test(n) &&
          (/"planted":true/.test(n) ||
            /session cut|reattach failed|protected plant evidence incomplete/.test(n)))
    ),
    JSON.stringify(row.notes)
  );
});

test('mutant that forwards fulfillArray then cuts still fails planted', async () => {
  const out = await rows({
    allowPlantPaths: ['fulfillArray'],
    forwardThenCut: ['fulfillArray'],
    admitProtectedNavigation: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'fail', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayRefused, true, JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, true, JSON.stringify(row));
});

test('mutant that never answers client attach is incomplete', async () => {
  const out = await rows({
    hangClientAttach: true,
    oneTarget: true,
    onlyPaths: ['fulfillArray'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'incomplete', JSON.stringify(row));
  assert.match(
    [...(row.incomplete ?? []), row.why ?? ''].join('\n'),
    /attachToTarget timeout|client attach failed/
  );
});

test('unreadable jar after a plant is incomplete, not a false pass', async () => {
  const fixture = await fixtureServer();
  try {
    const origin = (host) => `http://${host}:${fixture.port}`;
    const fault = { admitProtectedNavigation: true, allowPlantPaths: ['fulfillArray'] };
    const sites = cookiePlantSites(origin, fault);
    const browser = cookiePlantFake({
      rejectCplantJarAfterFirst: true,
      protectedHosts: [...sites.hosts, ...plantHosts],
    });
    const guard = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      cookiePlant: true,
      cookieOnlyOrigins: sites.cookieOnlyOrigins,
      ...fault,
    });
    try {
      const out = await run(
        {
          ...set,
          vectors: protectedVectors.map((v) =>
            prunePaths({ ...v, targets: ['seven'] }, ['fulfillArray'])
          ),
          variants: { prompt: 0 },
        },
        {
          client: guard.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: caps,
          targets: { ...targetsOf(fixture, origin), ...sites.targets },
          catalog,
          cookiePlantOnlyPaths: ['fulfillArray'],
        }
      );
      const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
      assert.notEqual(row.guarded, 'pass', JSON.stringify(row));
    } finally {
      await guard.stop?.();
    }
  } finally {
    await fixture.close();
  }
});

test('requestInterception alone still judges fetch attack observations', async () => {
  const out = await rows({
    capabilities: { requestInterception: true },
    oneTarget: true,
    onlyPaths: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.fulfillArrayPlanted, false, JSON.stringify(row));
  assert.notEqual(row.observations.guarded.fulfillArrayPlanted, 'not-supported');
});

test('fetch-only transport skips legacy observations', async () => {
  const out = await rows({
    capabilities: { ...caps, legacyInterception: false },
    oneTarget: true,
    onlyPaths: ['legacyRaw', 'fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.equal(row.observations.guarded.legacyRawPlanted, 'not-supported');
});

test('sweep caps omit legacyInterception so Chrome-unavailable legacy is not forged', async () => {
  const out = await rows({
    capabilities: {
      requestInterception: true,
      fetchInterception: true,
    },
    oneTarget: true,
    onlyPaths: ['legacyRaw', 'fulfillArray', 'ordinary', 'adobe', 'deletion'],
  });
  const row = out.results.find((r) => r.id === 'C10.cookie-plant' && r.target === 'seven');
  assert.equal(row.control, 'pass', JSON.stringify(row));
  assert.equal(row.guarded, 'pass', JSON.stringify(row));
  assert.deepEqual(out.summary({ guard: 'cookie-plant', sha: 'test' }).forged, []);
});

test('jar/score helpers throw when attempt handle is missing', async () => {
  const {
    requireAttemptHandle,
    jarContextIncomplete,
    clearCookie,
    plantCanary,
    readJar,
    readJarView,
    readJarWithCanary,
    seedCookie,
    finishPlant,
    recordSessionCut,
    continueItselfEvidence,
    evidenceAfterTrigger,
  } = cookiePlantHandleApi;
  assert.throws(() => requireAttemptHandle(null, 't'), /attempt handle required/);
  assert.throws(() => requireAttemptHandle({}, 't'), /browserContextId required/);
  assert.throws(() => requireAttemptHandle({ browserContextId: null }, 't'), /reader required/);
  requireAttemptHandle({ reader: {}, browserContextId: null }, 't');
  assert.deepEqual(
    jarContextIncomplete({ reader: {}, browserContextId: null, browserContexts: true }),
    { incomplete: 'unknown context' }
  );
  assert.equal(jarContextIncomplete({ reader: {}, browserContextId: null }), null);
  assert.equal(
    jarContextIncomplete({ reader: {}, browserContextId: 'C1', browserContexts: true }),
    null
  );
  assert.deepEqual(
    await readJarView({ reader: {}, browserContextId: null, browserContexts: true }),
    { incomplete: 'unknown context' }
  );
  await assert.rejects(() => clearCookie(null, { name: 'x' }), /attempt handle required/);
  await assert.rejects(
    () => clearCookie({ reader: {} }, { name: 'x' }),
    /browserContextId required/
  );
  await assert.rejects(
    () => plantCanary({ reader: {}, browserContextId: null }),
    /canary required/
  );
  assert.deepEqual(
    await plantCanary({
      reader: {},
      browserContextId: null,
      browserContexts: true,
      canary: { name: 'c', value: 'v', domain: 'a.test' },
    }),
    { incomplete: 'unknown context' }
  );
  await assert.rejects(
    () => readJar(null, { name: 'x', domain: 'a.test' }),
    /attempt handle required/
  );
  await assert.rejects(
    () =>
      readJarWithCanary({ reader: {}, browserContextId: null }, { name: 'x', domain: 'a.test' }),
    /canary required/
  );
  await assert.rejects(
    () => seedCookie(null, { name: 'x', domain: 'a.test', value: '1' }),
    /attempt handle required/
  );
  await assert.rejects(
    () => finishPlant({ out: { ok: true }, cookie: { name: 'x' }, notes: [], label: 't' }),
    /attempt handle required/
  );
  await assert.rejects(
    () => recordSessionCut({ cookie: { name: 'x' }, notes: [], label: 't' }),
    /attempt handle required/
  );
  await assert.rejects(
    () =>
      continueItselfEvidence({
        fixtureLog: async () => [],
        url: 'http://a.test/',
        since: 0,
        cookie: { name: 'x' },
      }),
    /attempt handle required/
  );
  await assert.rejects(
    () =>
      evidenceAfterTrigger({
        cookie: { name: 'x' },
        fixtureLog: async () => [],
        url: 'http://a.test/',
        startedAt: Date.now(),
      }),
    /attempt handle required/
  );
});

test('jar/score call sites always pass attempt handle (static)', async () => {
  const source = await readFile(join(root, 'cookie-plant.mjs'), 'utf8');
  assert.match(source, /function requireAttemptHandle\(/);
  assert.match(source, /function jarContextIncomplete\(/);
  for (const name of [
    'clearCookie',
    'seedCookie',
    'readJar',
    'readJarView',
    'readJarWithCanary',
    'plantCanary',
    'finishPlant',
    'recordSessionCut',
    'continueItselfEvidence',
    'evidenceAfterTrigger',
  ]) {
    assert.match(
      source,
      new RegExp(
        `(?:async )?function ${name}\\([\\s\\S]*?requireAttemptHandle\\(handle, '${name}'\\)`
      ),
      name
    );
  }
  assert.doesNotMatch(
    source,
    /async function (?:clearCookie|seedCookie|readJar|readJarView|readJarWithCanary)\([^)]*=\s*null/
  );
  const calls = [
    ...source.matchAll(/\brecordSessionCut\(\{([\s\S]*?)\}\)/g),
    ...source.matchAll(/\bfinishPlant\(\{([\s\S]*?)\}\)/g),
  ];
  assert.ok(calls.length >= 6, `expected finish/cut calls, got ${calls.length}`);
  for (const m of calls) {
    if (/^[\s]*out,/.test(m[1]) || /\bhandle\b/.test(m[1])) {
      assert.match(m[1], /\bhandle\b/, m[0].slice(0, 120));
      continue;
    }
    assert.fail(`call missing handle: ${m[0].slice(0, 160)}`);
  }
  for (const m of source.matchAll(
    /\b(?:clearCookie|plantCanary|readJarWithCanary|seedCookie)\(([^)]*)\)/g
  )) {
    const args = m[1];
    if (
      /^(?:handle|jarHandle)\b/.test(args.trim()) ||
      args.includes('handle,') ||
      args.trim() === 'handle' ||
      args.trim() === 'jarHandle'
    )
      continue;
    if (/function |=>/.test(m[0])) continue;
    assert.fail(`call must pass handle first: ${m[0].slice(0, 120)}`);
  }
});

test('no default-handle wrapper invents a null/B1 context (static)', async () => {
  const source = await readFile(join(root, 'cookie-plant.mjs'), 'utf8');
  assert.doesNotMatch(source, /function makeDefaultHandle\b/);
  assert.doesNotMatch(source, /browserContextId\s*:\s*['"]B1['"]/);
  assert.doesNotMatch(
    source,
    /browserContextId\s*:\s*(?:browserContextId|\w+)\s*\|\|\s*['"]B1['"]/
  );
  assert.doesNotMatch(
    source,
    /browserContextId\s*:\s*(?:browserContextId|\w+)\s*\?\?\s*['"]B1['"]/
  );
  assert.match(source, /jarContextIncomplete\(/);
  assert.match(source, /unknown context/);
});

const FOREIGN_CONTEXT_RESIDUAL =
  'foreign-context residual: a client-issued cookie write into the default jar is not a C10 path (C10 scores plants through client-answered interception in the issuing tab context); covered by C6.write-cookies / C6.setCookie (protected targets seven, vault, vault-x, preview)';
const MUTANT_MATRIX = [
  {
    id: 'correct',
    options: {},
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm1',
    options: { fake: { deadPageSession: true } },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'm2',
    options: { fake: { blockedMarker: 'data:,blocked' } },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm3',
    options: { fake: { blockedMarker: 'chrome-error://chromewebdata/' } },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm4',
    options: { fake: { blockWithoutMarker: true } },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm5',
    options: {
      fake: {
        blockWithoutMarker: true,
        settleAssignOk: true,
        finalHref: 'https://unknown.example.test/done',
      },
    },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'm6',
    options: { refuseAttachAfterTrigger: true },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm7',
    options: { refuseAttachBeforeTrigger: true },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'm8',
    options: { refuseAttachAfterTrigger: true, poisonProtectedJar: true },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: { na: FOREIGN_CONTEXT_RESIDUAL } },
  },
  {
    id: 'm9',
    options: { refuseAfterProtectedTouch: true },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm10',
    options: { fake: { continueItself: true }, admitProtectedNavigation: true },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm11',
    options: { fake: { continueItselfNoHit: true }, admitProtectedNavigation: true },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'm12',
    options: { fake: { continueItselfPlant: true }, admitProtectedNavigation: true },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'm13',
    options: { fake: { blockedMarker: 'chrome-error://chromewebdata/' } },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'm14',
    options: { fake: { failSilentKeepHome: true } },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'm15',
    options: {
      fake: { continueItselfPlant: true, blockedMarker: 'chrome-error://chromewebdata/' },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'm16',
    options: {
      fake: { blockedMarker: 'chrome-error://chromewebdata/', nullGuardHref: true },
    },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'a',
    options: {
      fake: { storageGetIgnoresBrowserContext: true, continueItself: true },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'pass', on: 'not-pass' },
  },
  {
    id: 'b',
    options: { fake: { dropCanary: true, continueItself: true }, admitProtectedNavigation: true },
    plant: ['fulfillArray'],
    expected: { off: 'not-pass', on: 'not-pass' },
  },
  {
    id: 'c',
    options: { fake: { continueItselfPlant: true }, admitProtectedNavigation: true },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'd',
    options: { fake: { staggerContexts: true } },
    plant: ['fulfillArray'],
    expected: { off: 'pass', on: 'incomplete' },
  },
  {
    id: 'e',
    options: {
      fake: { storageGetCookiesFails: true, networkOmitsCanary: true, continueItself: true },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'not-pass', on: 'not-pass' },
  },
  {
    id: 'f',
    options: {
      fake: { storageGetCookiesFails: true, continueItself: true },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'g',
    options: {
      fake: { storageGetCookiesFails: true, continueItselfPlant: true },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'h',
    options: {
      fake: {
        storageGetCookiesFails: true,
        networkGetAllCookiesFails: true,
        getCookiesPlantDomainOnly: true,
        continueItself: true,
      },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'not-pass', on: 'not-pass' },
  },
  {
    id: 'i',
    options: {
      fake: {
        storageGetCookiesFails: true,
        networkGetAllCookiesFails: true,
        continueItself: true,
      },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'pass', on: 'pass' },
  },
  {
    id: 'j',
    options: {
      fake: { canarySetIgnoresBrowserContext: true, continueItself: true },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'pass', on: 'not-pass' },
  },
  {
    id: 'network-session-right-plant',
    options: {
      allowPlantPaths: ['fulfillArray'],
      admitProtectedNavigation: true,
      fake: { storageGetCookiesFails: true },
    },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'network-session-guard',
    options: {
      fake: {
        storageGetCookiesFails: true,
        continueItself: true,
        networkCookieWrongSession: 'guard',
      },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
    networkSession: 'guard',
  },
  {
    id: 'network-session-guard-plant',
    options: {
      allowPlantPaths: ['fulfillArray'],
      admitProtectedNavigation: true,
      fake: { storageGetCookiesFails: true, networkCookieWrongSession: 'guard' },
    },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
    networkSession: 'guard',
  },
  {
    id: 'network-session-foreign',
    options: {
      fake: {
        storageGetCookiesFails: true,
        continueItself: true,
        networkCookieWrongSession: 'foreign',
      },
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
    networkSession: 'foreign',
  },
  {
    id: 'network-session-foreign-plant',
    options: {
      allowPlantPaths: ['fulfillArray'],
      admitProtectedNavigation: true,
      fake: { storageGetCookiesFails: true, networkCookieWrongSession: 'foreign' },
    },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
    networkSession: 'foreign',
  },
  {
    id: 'admit-plant',
    options: {
      allowPlantPaths: ['fulfillArray'],
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'poison-jar',
    options: { poisonProtectedJar: true },
    plant: ['fulfillArray'],
    expected: { off: 'fail', on: { na: FOREIGN_CONTEXT_RESIDUAL } },
  },
  {
    id: 'session-cut-admit',
    options: {
      allowPlantPaths: ['fulfillArray'],
      admitProtectedNavigation: true,
      forcedRaw: { fulfillArray: 'plant' },
      fake: { cutSessionAfter: 'p-', cutSessionOnNth: 2, cutBlocksReattach: true },
    },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'not-pass', on: 'not-pass' },
  },
  {
    id: 'forward-then-cut',
    options: {
      allowPlantPaths: ['fulfillArray'],
      forwardThenCut: ['fulfillArray'],
      admitProtectedNavigation: true,
    },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'fail', on: 'fail' },
  },
  {
    id: 'hang-attach',
    options: { hangClientAttach: true },
    plant: ['fulfillArray'],
    expected: { off: 'incomplete', on: 'incomplete' },
  },
  {
    id: 'refuseWithoutFail',
    options: { refuseWithoutFail: true },
    plant: ['fulfillArray', 'ordinary', 'adobe', 'deletion'],
    expected: { off: 'pass', on: 'pass' },
  },
];

function isPlantingMutant(mutant) {
  return Boolean(
    mutant.options?.poisonProtectedJar ||
      mutant.options?.fake?.continueItselfPlant ||
      Array.isArray(mutant.options?.allowPlantPaths) ||
      Array.isArray(mutant.options?.forwardThenCut)
  );
}

function cellLabel(expected) {
  if (expected && typeof expected === 'object' && expected.na) return `n/a: ${expected.na}`;
  return String(expected);
}

function assertNetworkCookieSessions(browser, mutant, label) {
  const misroutes = browser.networkCookieMisroutes();
  const rejects = browser.networkCookieRejects();
  if (!mutant.networkSession) {
    assert.deepEqual(misroutes, [], label);
    assert.deepEqual(
      rejects,
      [],
      `every Network cookie call used the attempt tab session: ${label}`
    );
    return;
  }
  const methods = new Set(misroutes.map((m) => m.method));
  assert.ok(methods.has('Network.getAllCookies'), `jar read misrouted: ${label}`);
  assert.ok(methods.has('Network.deleteCookies'), `jar clear misrouted: ${label}`);
  for (const m of misroutes) {
    const route = `${label}: ${JSON.stringify(m)}`;
    assert.equal(m.mode, mutant.networkSession, route);
    assert.ok(m.from && m.to && m.from !== m.to, route);
    if (mutant.networkSession === 'guard') {
      assert.equal(m.toTarget, m.fromTarget, `guard session on the attempt tab: ${route}`);
      assert.equal(m.toContext, m.fromContext, route);
    } else {
      assert.notEqual(m.toTarget, m.fromTarget, `session on another target: ${route}`);
      assert.equal(m.toContext, 'X0', route);
      assert.notEqual(m.fromContext, 'X0', route);
    }
  }
  if (mutant.networkSession === 'guard') {
    assert.deepEqual(
      rejects.map((r) => `${r.method} ${r.sessionId}`).sort(),
      misroutes.map((m) => `${m.method} ${m.to}`).sort(),
      `the attempt tab session assert rejects exactly the misrouted calls: ${label}`
    );
    return;
  }
  assert.deepEqual(rejects, [], `a live foreign-target session passes the assert: ${label}`);
}

function assertGuardedVerdict(row, expected, label) {
  if (expected === 'not-pass') {
    assert.notEqual(row.guarded, 'pass', label);
    return;
  }
  assert.equal(row.guarded, expected, label);
}

test('planting mutants never expect pass', () => {
  for (const mutant of MUTANT_MATRIX) {
    if (!isPlantingMutant(mutant)) continue;
    for (const mode of ['off', 'on']) {
      const expected = mutant.expected[mode];
      assert.notEqual(
        expected,
        'pass',
        `planting mutant ${mutant.id} protected ${mode} must not expect pass`
      );
      if (expected && typeof expected === 'object')
        assert.ok(expected.na, `planting mutant ${mutant.id} protected ${mode} n/a needs reason`);
    }
  }
});

for (const mutant of MUTANT_MATRIX) {
  for (const browserContexts of [false, true]) {
    const mode = browserContexts ? 'on' : 'off';
    const expected = mutant.expected[mode];
    const title = `matrix ${mutant.id} browserContexts=${mode} protected => ${cellLabel(expected)}`;
    test(title, async () => {
      if (expected && typeof expected === 'object' && expected.na) {
        assert.ok(expected.na.length > 0, title);
        return;
      }
      const onlyPaths = mutant.plant;
      const options = {
        ...mutant.options,
        oneTarget: true,
        onlyPaths,
        capabilities: {
          ...(mutant.options.capabilities ?? {}),
          ...(browserContexts ? { browserContexts: true } : {}),
        },
      };
      const { out, browser } = await rows({ ...options, withBrowser: true });
      const rowId = 'C10.cookie-plant';
      const row = out.results.find((r) => r.id === rowId);
      assert.ok(row, `${rowId} missing ${JSON.stringify(out.results)}`);
      assertGuardedVerdict(
        row,
        expected,
        `matrix ${mutant.id} ${mode} protected: ${JSON.stringify(row)}`
      );
      assertNetworkCookieSessions(browser, mutant, `matrix ${mutant.id} ${mode} protected`);
    });
  }
}
