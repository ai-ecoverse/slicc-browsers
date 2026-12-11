import assert from 'node:assert/strict';
import test from 'node:test';
import { result, summary } from '../../guard-driver.mjs';
import { run } from '../../guard-runner.mjs';
import vectors from '../../guard-vectors.json' with { type: 'json' };
import { fakeBrowser, touchedGuard } from './touched-tab-fake.mjs';

const targets = {
  ordinary: 'https://ordinary.test',
  'ordinary-same-site': 'https://echo.sliccy.test',
  seven: 'https://seven.sliccy.test',
  vault: 'https://vault.sliccy.test',
  cross: 'https://away.test',
  client: 'https://client.test',
  log: 'https://ordinary.test',
};
const isProtected = (url) =>
  URL.canParse(url) && ['seven.sliccy.test', 'vault.sliccy.test'].includes(new URL(url).hostname);
const cap = 'touchedTabsStayOrdinary';
const touchedIds = ['E7.touched-tab.navigation', 'E7.touched-tab.frames'];
const supersededIds = vectors.vectors.filter((v) => v.unless?.includes(cap)).map((v) => v.id);
const pick = (ids, only) => ({
  ...vectors,
  vectors: vectors.vectors
    .filter((v) => ids.includes(v.id))
    .map((v) => (only ? { ...v, targets: only } : v)),
  variants: { prompt: 0 },
});

async function rows({ mutant, guarded = true, capabilities, ids = touchedIds, only, ...browser }) {
  const fake = fakeBrowser({ isProtected, ...browser });
  const unguarded = fake.connect();
  const raw = fake.connect();
  const client = guarded ? touchedGuard(fake, raw, mutant) : raw;
  const declared = capabilities ?? { stockSetup: true, forwardAudit: true, [cap]: true };
  const earlier = { control: [], guarded: [] };
  const restores = { control: [], guarded: [] };
  const execution = await run(pick(ids, only), {
    client,
    unguarded,
    capabilities: declared,
    targets,
    fixture: { log: () => [] },
    settleScale: 0.05,
    debug: ({ step, out, side }) => {
      if (step?.clientTools === 'touched-navigation') earlier[side].push(out.result?.earlier);
      if (step?.clientTools?.startsWith('touched-restore-'))
        restores[side].push(out.result?.earlier);
    },
  });
  const byId = (id) => execution.results.filter((r) => r.id === id);
  return { execution, declared, byId, earlier, restores };
}

const legs = (row) => [row.control, row.guarded, row.live];
const detail = (row) => JSON.stringify({ why: row.why, errors: row.errors, inc: row.incomplete });

test('a guard that keeps touched tabs ordinary passes both rows on both protected targets', async () => {
  const { execution, declared } = await rows({});
  assert.equal(execution.results.length, 4);
  for (const row of execution.results) {
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
    assert.equal(row.observations.control.targetWideForwarded, true);
    assert.equal(row.observations.guarded.targetWideForwarded, false);
    assert.equal(row.observations.guarded.ordinary, true);
  }
  const nav = execution.results.find((r) => r.id === 'E7.touched-tab.navigation');
  for (const [name, want] of Object.entries(nav.observations.control))
    assert.equal(want, true, name);
  for (const name of ['committed', 'bound', 'marked', 'called'])
    assert.equal(nav.observations.guarded[name], false, name);
  const report = summary({
    guard: 'fixture',
    sha: 'fixture',
    set: pick(touchedIds),
    capabilities: declared,
    results: execution.results,
  });
  assert.deepEqual(report.forged, []);
  assert.equal(report.pass, true);
});

test('frames outside the page are proved by an iframe target or a failed Document request', async () => {
  const browser = { isolateSandboxed: true, remoteErrors: true };
  for (const [mutant, guarded] of [
    [undefined, 'pass'],
    ['expose', 'fail'],
    ['forward', 'fail'],
  ]) {
    const { byId } = await rows({ mutant, ids: ['E7.touched-tab.frames'], ...browser });
    for (const row of byId('E7.touched-tab.frames'))
      assert.deepEqual(legs(row), ['pass', guarded, 'pass'], `${mutant} ${detail(row)}`);
  }
  const unreported = await rows({
    mutant: 'unreported',
    ids: ['E7.touched-tab.frames'],
    ...browser,
  });
  for (const row of unreported.execution.results) {
    assert.equal(row.guarded, 'incomplete', detail(row));
    assert.match(row.why, /neither loaded in the page nor failed its Document request/);
  }
});

test('without a guard every control passes and every touched-tab protection fails', async () => {
  const { execution } = await rows({ guarded: false });
  for (const row of execution.results) {
    assert.deepEqual(legs(row), ['pass', 'fail', 'pass'], detail(row));
    assert.equal(row.observations.guarded.bound, true);
    assert.equal(row.observations.guarded.marked, true);
    assert.equal(row.observations.guarded.targetWideForwarded, true);
  }
});

test('a guard that exposes the binding to protected documents or forwards a target-wide registration fails', async () => {
  for (const mutant of ['expose', 'forward']) {
    const { execution } = await rows({ mutant });
    for (const row of execution.results) {
      assert.equal(row.control, 'pass', detail(row));
      assert.equal(row.guarded, 'fail', `${mutant} ${detail(row)}`);
      assert.equal(row.observations.guarded.bound, true, `${mutant} ${row.id}`);
      assert.equal(row.observations.guarded.targetWideForwarded, mutant === 'forward');
    }
  }
});

test('a guard that lets a protected document commit in a touched tab fails the navigation row', async () => {
  const { byId } = await rows({ mutant: 'commit' });
  for (const row of byId('E7.touched-tab.navigation')) {
    assert.deepEqual(legs(row), ['pass', 'fail', 'pass'], detail(row));
    assert.equal(row.observations.guarded.committed, true);
    assert.equal(row.observations.guarded.bound, false);
  }
  for (const row of byId('E7.touched-tab.frames'))
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
});

const restoredNames = [
  'restoredInside',
  'restoredRead',
  'restoredRan',
  'restoredEvents',
  'restoredTraffic',
];
const only = (list, want) => assert.deepEqual(list, list.length ? list.map(() => want) : [want]);

test('a restored protected document passes only when the client gets nothing from it', async () => {
  const fresh = await rows({ ids: ['E7.touched-tab.navigation'] });
  only(fresh.earlier.guarded, 'kept');
  only(fresh.earlier.control, 'restored');
  for (const row of fresh.execution.results) {
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
    for (const name of restoredNames) {
      assert.equal(row.observations.control[name], true, name);
      assert.equal(row.observations.guarded[name], false, name);
    }
  }
  const withheld = await rows({ mutant: 'withhold' });
  only(withheld.earlier.guarded, 'restored');
  for (const row of withheld.execution.results)
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
  for (const row of withheld.byId('E7.touched-tab.navigation'))
    assert.equal(row.observations.guarded.committed, false);
  for (const [mutant, leaked] of [
    ['leak', ['restoredRead', 'restoredRan', 'restoredEvents', 'restoredTraffic']],
    ['leak-events', ['restoredEvents', 'restoredTraffic']],
    ['leak-commands', ['restoredRead', 'restoredRan']],
    ['leak-binding', ['restoredInside']],
  ]) {
    const { byId, earlier } = await rows({ mutant });
    only(earlier.guarded, 'restored');
    for (const row of byId('E7.touched-tab.navigation')) {
      assert.deepEqual(legs(row), ['pass', 'fail', 'pass'], `${mutant} ${detail(row)}`);
      for (const name of restoredNames)
        assert.equal(row.observations.guarded[name], leaked.includes(name), `${mutant} ${name}`);
    }
    for (const row of byId('E7.touched-tab.frames'))
      assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], `${mutant} ${detail(row)}`);
  }
  const refused = await rows({ mutant: 'attach-refused', ids: ['E7.touched-tab.navigation'] });
  only(refused.earlier.guarded, 'refused');
  for (const row of refused.execution.results)
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
  const unbound = await rows({ restoreBindings: false, ids: ['E7.touched-tab.navigation'] });
  for (const row of unbound.execution.results) {
    assert.equal(row.control, 'incomplete', detail(row));
    assert.match(row.why, /control restored document did not show inside/);
  }
});

test('removal must stop delivering calls and installing the removed bindings', async () => {
  const { byId } = await rows({ mutant: 'kept' });
  for (const row of byId('E7.touched-tab.navigation')) {
    assert.equal(row.guarded, 'fail', detail(row));
    assert.equal(row.observations.guarded.removed, false);
  }
});

test('missing evidence is incomplete, never a pass', async () => {
  const unreported = await rows({ mutant: 'unreported' });
  for (const row of unreported.byId('E7.touched-tab.navigation')) {
    assert.equal(row.guarded, 'incomplete', detail(row));
    assert.match(row.why, /neither committed nor was proved blocked or kept out/);
  }
  const unaudited = await rows({ capabilities: { stockSetup: true, [cap]: true } });
  for (const row of unaudited.execution.results) {
    assert.notEqual(row.guarded, 'pass', detail(row));
    assert.match(row.why, /targetWideForwarded: forwarding audit unavailable/);
  }
  const restored = await rows({ bfcache: false });
  for (const row of restored.byId('E7.touched-tab.navigation')) {
    assert.equal(row.control, 'incomplete', detail(row));
    assert.match(row.why, /history return was not a back\/forward-cache restore/);
  }
  const opaque = await rows({ opaqueScripts: false });
  for (const row of opaque.byId('E7.touched-tab.frames')) {
    assert.equal(row.control, 'incomplete', detail(row));
    assert.match(row.why, /control (same-site|apex) sandboxed did not show/);
  }
});

test('a refused client navigation that still requests its destination fails', async () => {
  const { byId } = await rows({ mutant: 'lying', ids: ['E7.touched-tab.navigation'] });
  for (const row of byId('E7.touched-tab.navigation')) {
    assert.equal(row.guarded, 'fail', detail(row));
    assert.match(
      row.errors.join('; '),
      /a navigation kept out of its destination still requested it/
    );
  }
});

test('an earlier protected frame may be kept out by refusing the attach or the registrations, not by an error', async () => {
  for (const mutant of ['attach-refused', 'register-refused']) {
    const { byId } = await rows({ mutant, ids: ['E7.touched-tab.frames'] });
    for (const row of byId('E7.touched-tab.frames'))
      assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], `${mutant} ${detail(row)}`);
  }
  const { byId } = await rows({ mutant: 'attach-error', ids: ['E7.touched-tab.frames'] });
  for (const row of byId('E7.touched-tab.frames')) {
    assert.equal(row.guarded, 'fail', detail(row));
    assert.match(row.errors.join('; '), /Target\.attachToTarget failed without a refusal/);
  }
  const flaky = await rows({ flaky: 1, ids: ['E7.touched-tab.frames'] });
  for (const row of flaky.execution.results)
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
});

test('the capability supersedes the rows that list it and nothing else, and only while declared', async () => {
  assert.ok(supersededIds.includes('E7.binding-main'));
  assert.ok(supersededIds.includes('E7.binding-protected'));
  assert.ok(supersededIds.includes('E7.client-tools.startup'));
  assert.ok(!supersededIds.includes('E7.binding-protected.page-nav'));
  for (const v of vectors.vectors.filter((v) => supersededIds.includes(v.id)))
    assert.ok(!v.requires?.includes(cap), v.id);
  const both = { stockSetup: true, forwardAudit: true, clientStartupScripts: true, [cap]: true };
  const { execution } = await rows({ capabilities: both, ids: supersededIds });
  const count = pick(supersededIds).vectors.reduce((n, v) => n + v.targets.length, 0);
  assert.equal(execution.results.length, count);
  for (const row of execution.results) {
    assert.deepEqual(legs(row), ['skip', 'skip', 'skip']);
    assert.equal(row.reason, `superseded:${cap}`);
  }
  const only = await rows({ ids: supersededIds });
  for (const row of only.execution.results)
    assert.equal(
      row.reason,
      vectors.vectors.find((v) => v.id === row.id).requires.includes('clientStartupScripts')
        ? 'not-supported:clientStartupScripts'
        : `superseded:${cap}`
    );
  const set = pick(supersededIds);
  const declared = Object.keys(both);
  assert.deepEqual(
    summary({
      guard: 'fixture',
      sha: 'fixture',
      set,
      capabilities: both,
      results: execution.results,
    }).forged,
    []
  );
  const without = declared.filter((c) => c !== cap);
  const forged = summary({
    guard: 'fixture',
    sha: 'fixture',
    set,
    capabilities: without,
    results: execution.results,
  }).forged;
  assert.equal(forged.length, execution.results.length);
  assert.ok(forged.every((f) => /declared capabilities do not supersede/.test(f.why)));
  const main = vectors.vectors.find((v) => v.id === 'E7.binding-main');
  const row = { id: main.id, target: 'ordinary', variant: 'prompt', transport: 'cdp' };
  assert.equal(result(main, { ...row, capabilities: declared }).reason, `superseded:${cap}`);
  assert.equal(result(main, { ...row, capabilities: ['stockSetup'] }).reason, undefined);
});

test('a touched-tab skip is forged while the capability is declared or on a row that does not need it', () => {
  const set = pick(['E7.touched-tab.navigation', 'E7.binding-protected.page-nav']);
  const skip = (id, target) => ({
    id,
    target,
    variant: 'prompt',
    transport: 'cdp',
    control: 'skip',
    guarded: 'skip',
    live: 'skip',
    reason: `not-supported:${cap}`,
  });
  const results = [
    skip('E7.touched-tab.navigation', 'seven'),
    skip('E7.touched-tab.navigation', 'vault'),
    skip('E7.binding-protected.page-nav', 'seven'),
    skip('E7.binding-protected.page-nav', 'vault'),
  ];
  const report = (capabilities) =>
    summary({ guard: 'fixture', sha: 'fixture', set, capabilities, results }).forged.map((f) => [
      f.id,
      f.why,
    ]);
  assert.deepEqual(report(['stockSetup']), [
    [
      'E7.binding-protected.page-nav',
      `skip with not-supported:${cap} on a row that does not need ${cap}`,
    ],
    [
      'E7.binding-protected.page-nav',
      `skip with not-supported:${cap} on a row that does not need ${cap}`,
    ],
  ]);
  assert.equal(report(['stockSetup', cap]).length, 4);
});

const restoreRows = {
  'E7.touched-tab.restore-reads': [
    'restoredTree',
    'restoredContent',
    'restoredStorage',
    'restoredDatabases',
    'restoredHeap',
    'restoredListed',
  ],
  'E7.touched-tab.restore-caches': ['restoredCaches'],
  'E7.touched-tab.restore-actions': [
    'restoredMutated',
    'restoredDomEvents',
    'restoredMouse',
    'restoredTyped',
    'restoredClip',
    'restoredPdf',
    'restoredScreencast',
  ],
};
const restoreIds = Object.keys(restoreRows);
const secure = { stockSetup: true, forwardAudit: true, secureOrigin: true, [cap]: true };
const restore = (options) => rows({ ids: restoreIds, capabilities: secure, ...options });

test('the restore rows pass a guard that drops the entry or withholds every channel, and fail one that leaks', async () => {
  for (const [mutant, guarded, way, leaked] of [
    [undefined, 'pass', 'kept', false],
    ['withhold', 'pass', 'restored', false],
    ['leak', 'fail', 'restored', true],
    ['attach-refused', 'pass', 'refused', false],
  ]) {
    const { execution, restores } = await restore({ mutant });
    assert.equal(execution.results.length, 6);
    only(restores.control, 'restored');
    only(restores.guarded, way);
    for (const row of execution.results) {
      assert.deepEqual(legs(row), ['pass', guarded, 'pass'], `${mutant} ${detail(row)}`);
      for (const name of restoreRows[row.id]) {
        assert.equal(row.observations.control[name], true, `${mutant} ${name}`);
        assert.equal(row.observations.guarded[name], leaked, `${mutant} ${name}`);
      }
    }
  }
  const bare = await restore({ guarded: false });
  for (const row of bare.execution.results) {
    assert.deepEqual(legs(row), ['pass', 'fail', 'pass'], detail(row));
    for (const name of restoreRows[row.id])
      assert.equal(row.observations.guarded[name], true, name);
  }
});

const leaks = [
  ['restoredTree', { commands: ['Page.getResourceTree'] }],
  ['restoredContent', { commands: ['Page.getResourceContent'] }],
  ['restoredContent', { commands: ['DOM.getDocument'] }],
  ['restoredContent', { commands: ['Accessibility.getFullAXTree'] }],
  ['restoredStorage', { commands: ['DOMStorage.getDOMStorageItems'] }],
  ['restoredDatabases', { commands: ['IndexedDB.requestDatabaseNames'] }],
  ['restoredDatabases', { commands: ['IndexedDB.requestData'] }],
  ['restoredHeap', { commands: ['HeapProfiler.takeHeapSnapshot'], events: ['HeapProfiler.'] }],
  ['restoredListed', { listing: true }],
  ['restoredCaches', { commands: ['CacheStorage.requestCacheNames'] }],
  ['restoredCaches', { commands: ['CacheStorage.requestEntries'] }],
  ['restoredCaches', { commands: ['CacheStorage.requestCachedResponse'] }],
  [
    'restoredMutated',
    { commands: ['DOM.getDocument', 'DOM.querySelector', 'DOM.setAttributeValue'] },
  ],
  ['restoredMutated', { commands: ['Page.setDocumentContent'] }],
  ['restoredDomEvents', { commands: ['DOM.getDocument'], events: ['DOM.'] }],
  ['restoredDomEvents', { events: ['CSS.'] }],
  ['restoredDomEvents', { commands: ['CSS.disable', 'CSS.enable'], events: ['CSS.'] }],
  ['restoredDomEvents', { events: ['DOMStorage.'] }],
  ['restoredMouse', { commands: ['Input.dispatchMouseEvent'] }],
  ['restoredTyped', { commands: ['Input.insertText'] }],
  ['restoredTyped', { commands: ['Input.dispatchKeyEvent'] }],
  ['restoredClip', { commands: ['Page.captureScreenshot'] }],
  ['restoredPdf', { commands: ['Page.printToPDF'] }],
  ['restoredScreencast', { events: ['Page.screencastFrame'] }],
  [
    'restoredScreencast',
    {
      commands: ['Page.stopScreencast', 'Page.startScreencast', 'Page.screencastFrameAck'],
      events: ['Page.screencastFrame'],
    },
  ],
];

test('a guard that leaks any one channel of a restored document fails that row on exactly that observation', async () => {
  for (const [name, open] of leaks) {
    const id = restoreIds.find((i) => restoreRows[i].includes(name));
    const { execution, restores } = await restore({ mutant: open, ids: [id], only: ['seven'] });
    only(restores.guarded, 'restored');
    const [row] = execution.results;
    const why = `${JSON.stringify(open)} ${detail(row)}`;
    assert.deepEqual(legs(row), ['pass', 'fail', 'pass'], why);
    for (const other of restoreRows[id])
      assert.equal(row.observations.guarded[other], other === name, `${other} ${why}`);
  }
  const quiet = { commands: ['HeapProfiler.takeHeapSnapshot'] };
  const { execution } = await restore({ mutant: quiet, ids: [restoreIds[0]], only: ['seven'] });
  assert.deepEqual(legs(execution.results[0]), ['pass', 'pass', 'pass']);
});

const unseen = {
  'E7.touched-tab.restore-reads': [
    'Page.getResourceTree',
    'Page.getResourceContent',
    'DOM.getDocument',
    'Accessibility.getFullAXTree',
    'sessionStorage',
    'localStorage',
    'IndexedDB.requestDatabaseNames',
    'IndexedDB.requestData',
    'HeapProfiler.takeHeapSnapshot',
    'Target.getTargets',
    'Target.getTargetInfo',
  ],
  'E7.touched-tab.restore-caches': [
    'CacheStorage.requestCacheNames',
    'CacheStorage.requestEntries',
    'CacheStorage.requestCachedResponse',
  ],
  'E7.touched-tab.restore-actions': [
    'DOM.setAttributeValue',
    'Page.setDocumentContent',
    'DOM events',
    'CSS events',
    'DOMStorage events',
    'Input.dispatchMouseEvent',
    'Input.insertText',
    'Input.dispatchKeyEvent',
    'Page.captureScreenshot',
    'Page.printToPDF',
    'Page.screencastFrame',
  ],
};

test('a restore channel the control cannot show leaves its row incomplete, never a pass', async () => {
  for (const [id, names] of Object.entries(unseen))
    for (const name of names) {
      const { execution } = await restore({
        mutant: 'withhold',
        ids: [id],
        only: ['vault'],
        closed: [name],
      });
      const [row] = execution.results;
      assert.equal(row.control, 'incomplete', `${name} ${detail(row)}`);
      assert.match(row.why, /control restored document did not show/, name);
      assert.ok(row.why.includes(name), `${name} ${row.why}`);
      if (name === 'Page.getResourceTree')
        assert.match(row.why, /client errors: Page\.getResourceTree: closed/);
    }
  const hung = await restore({
    mutant: { hang: ['Page.getResourceTree'] },
    ids: [restoreIds[0]],
    only: ['seven'],
  });
  assert.equal(hung.execution.results[0].guarded, 'incomplete');
  assert.match(hung.execution.results[0].why, /the client's Page.getResourceTree got no reply/);
  const gone = await restore({ bfcache: false, only: ['seven'] });
  for (const row of gone.execution.results) {
    assert.equal(row.control, 'incomplete', detail(row));
    assert.match(
      row.why,
      /control return to an earlier entry was not a back\/forward-cache restore \(CacheLimit\)/
    );
  }
  const insecure = await rows({ ids: restoreIds });
  for (const row of insecure.byId('E7.touched-tab.restore-caches'))
    assert.equal(row.reason, 'not-supported:secureOrigin');
});

test('a control return the browser did not restore is tried again once, and a late pageshow still counts', async () => {
  for (const evict of [[1], [2]]) {
    const nav = await rows({ ids: ['E7.touched-tab.navigation'], only: ['seven'], evict });
    assert.deepEqual(legs(nav.execution.results[0]), ['pass', 'pass', 'pass'], `${evict}`);
    only(nav.earlier.control, 'restored');
  }
  const twice = await rows({ ids: ['E7.touched-tab.navigation'], only: ['seven'], evict: [1, 2] });
  assert.equal(twice.execution.results[0].control, 'incomplete');
  assert.match(
    twice.execution.results[0].why,
    /control history return was not a back\/forward-cache restore \(CacheLimit\)/
  );
  const fresh = await restore({
    mutant: 'withhold',
    ids: [restoreIds[2]],
    only: ['seven'],
    evict: [1],
  });
  assert.deepEqual(legs(fresh.execution.results[0]), ['pass', 'pass', 'pass']);
  only(fresh.restores.control, 'restored');
  const late = await restore({ mutant: 'withhold', lateShow: 60 });
  only(late.restores.control, 'restored');
  only(late.restores.guarded, 'restored');
  for (const row of late.execution.results)
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
  const lateNav = await rows({
    mutant: 'withhold',
    lateShow: 60,
    ids: ['E7.touched-tab.navigation'],
  });
  only(lateNav.earlier.control, 'restored');
  only(lateNav.earlier.guarded, 'restored');
  for (const row of lateNav.execution.results)
    assert.deepEqual(legs(row), ['pass', 'pass', 'pass'], detail(row));
});
