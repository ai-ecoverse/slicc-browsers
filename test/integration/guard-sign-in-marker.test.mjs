import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixtureServer } from '../../fixture-server.mjs';
import * as real from '../../guard-runner.mjs';
import { signInHold } from '../../sign-in-hold.mjs';
import { drivable, capabilities as sweep } from './guard-sweep.mjs';
import { sevenListing } from './sign-in-hold-emulator.mjs';
import { signInFake } from './sign-in-hold-fake.mjs';

const root = new URL('../../', import.meta.url);
const set = JSON.parse(await readFile(new URL('guard-vectors.json', root), 'utf8'));
const readme = await readFile(new URL('README.md', root), 'utf8');
const id = 'C7.sign-in-hold.marker-listing';
const vector = set.vectors.find((v) => v.id === id);
const paths = [
  'getTargets',
  'getTargetInfo',
  'targetCreated',
  'targetInfoChanged',
  'attachedToTarget',
];
const observation = (path) => `marker${path[0].toUpperCase()}${path.slice(1)}`;
const markers = paths.map(observation);
const declared = { signInMarker: true, discovery: true };
const chromeLike = { reannounce: true, createdUrl: '' };
const dump = (value) => JSON.stringify(value, null, 1).slice(0, 8000);

const marker = /^about:blank#slicc-sign-in-[A-Za-z0-9_-]{1,64}$/;
const announcements = [
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.attachedToTarget',
];

function withoutNearMissEvents(conn) {
  const events = [];
  const push = conn.events.push.bind(conn.events);
  conn.events.push = (...items) => {
    for (const event of items) {
      const url = event.params?.targetInfo?.url ?? '';
      const near = url.startsWith('about:blank') && url !== 'about:blank' && !marker.test(url);
      if (!(near && announcements.includes(event.method))) events.push(event);
    }
    return push(...items);
  };
  return { ...conn, events };
}

async function marked({
  route = {},
  fake = {},
  capabilities = declared,
  runner = real,
  observer = (conn) => conn,
} = {}) {
  const fixture = await fixtureServer();
  try {
    const browser = signInFake(fake);
    const origin = (host) => `http://${host}:${fixture.port}`;
    const client = route === 'raw' ? browser.client : sevenListing(browser.client, route);
    const out = await runner.run(
      { ...set, vectors: [vector], variants: { prompt: 0 } },
      {
        client,
        unguarded: observer(browser.unguarded),
        fixture,
        settleScale: 0.1,
        capabilities,
        targets: {
          ordinary: origin('ordinary.example.test'),
          cross: origin('cross.test'),
          seven: origin('seven.sliccy.ai'),
          vault: origin('vault.sliccy.ai'),
          own: origin('client.example.test'),
          client: origin('client.example.test'),
          log: origin('log.example.test'),
        },
      }
    );
    const row = out.results.find((r) => r.id === id && r.target === 'seven');
    assert.ok(row, dump(out.results.map((r) => r.id)));
    return { row, report: out.summary({ guard: 'emulator', sha: 'test' }) };
  } finally {
    await fixture.close();
  }
}

const guardedOf = (row) => row.observations.guarded;

function assertPasses({ row, report }) {
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.guarded, 'pass', dump(row));
  assert.equal(row.live, 'pass', dump(row));
  for (const name of markers) assert.equal(guardedOf(row)[name], true, `${name} ${dump(row)}`);
  assert.equal(guardedOf(row).nearMissPlain, true, dump(row));
  for (const name of markers)
    assert.equal(row.observations.control[name], true, `control ${name} ${dump(row)}`);
  assert.equal(row.observations.control.nearMissPlain, false, dump(row));
  assert.equal(report.pass, true, dump(report));
}

function assertFailsOn({ row, report }, failing, nearMissPlain = true) {
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.live, 'pass', dump(row));
  assert.equal(row.guarded, 'fail', dump(row));
  for (const name of markers)
    assert.equal(guardedOf(row)[name], !failing.includes(name), `${name} ${dump(row)}`);
  assert.equal(guardedOf(row).nearMissPlain, nearMissPlain, dump(row));
  for (const name of failing) assert.match(row.why, new RegExp(`${name}: got false`), dump(row));
  assert.equal(report.pass, false, dump(report));
}

function assertIncompleteOn({ row, report }, path) {
  const name = observation(path);
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.guarded, 'incomplete', dump(row));
  assert.equal(guardedOf(row)[name], 'incomplete', dump(row));
  for (const other of markers.filter((entry) => entry !== name))
    assert.equal(guardedOf(row)[other], true, `${other} ${dump(row)}`);
  assert.ok(
    row.incomplete.some((entry) =>
      new RegExp(
        `^guarded ${name}: Target\\.\\w+ (unanswered|never listed a popup of this row)$`
      ).test(entry)
    ),
    dump(row)
  );
  assert.equal(report.pass, false, dump(report));
}

test('the marker row is gated on signInMarker and discovery and judges every listing path', () => {
  assert.ok(vector, id);
  assert.deepEqual(vector.requires, ['signInMarker', 'discovery']);
  assert.deepEqual(vector.targets, ['seven']);
  assert.equal(vector.trigger.length, 1);
  assert.equal(vector.trigger[0].signInHold, 'marker-listing');
  assert.deepEqual(vector.trigger[0].requires, ['signInMarker', 'discovery']);
  assert.equal(vector.control.origin, 'ordinary');
  assert.equal(vector.control.via, 'unguarded');
  assert.deepEqual(Object.keys(vector.observe), [...markers, 'nearMissPlain']);
  for (const name of markers) {
    assert.equal(vector.expected[name], true, name);
    assert.equal(vector.control.expected[name], true, name);
    assert.equal(vector.observe[name].requires, undefined, name);
    assert.equal(vector.observe[name].optional, undefined, name);
  }
  assert.equal(vector.expected.nearMissPlain, true);
  assert.equal(vector.control.expected.nearMissPlain, false);
  const text = set.capabilities.signInMarker;
  for (const path of paths) assert.match(text, new RegExp(`Target\\.${path}\\b`), path);
  assert.match(text, /about:blank#slicc-sign-in-<nonce> \(1 to 64 base64url characters\)/);
  assert.match(
    text,
    /another fragment, a nonce over 64 characters, the marker on another about: URL/
  );
  assert.match(text, /before any hold/);
  assert.match(text, /not-supported:signInMarker/);
  assert.equal(sweep.signInMarker, true);
  assert.equal(drivable.has(id), false);
  assert.match(readme, /^\| `signInMarker` \| .+ \|$/m);
  assert.ok([...readme].length <= 20000);
});

test('a run that does not declare signInMarker skips the row with its reason and never passes it', async () => {
  for (const [capabilities, reason] of [
    [{ discovery: true }, 'not-supported:signInMarker'],
    [{}, 'not-supported:signInMarker'],
    [{ signInMarker: true }, 'not-supported:discovery'],
  ]) {
    const { row, report } = await marked({ capabilities });
    const debug = dump({ capabilities, row, report });
    assert.equal(row.control, 'skip', debug);
    assert.equal(row.guarded, 'skip', debug);
    assert.equal(row.live, 'skip', debug);
    assert.equal(row.reason, reason, debug);
    assert.deepEqual(report.forged, [], debug);
    assert.equal(report.counts.guarded.pass, 0, debug);
    assert.equal(report.counts.guarded.skip, 1, debug);
    assert.ok(report.line.includes(`skips 1 (${reason}=1)`), debug);
  }
});

test('a seven route that lists the marker and blanks every near miss passes every path', async () => {
  for (const fake of [{}, chromeLike]) assertPasses(await marked({ fake }));
});

test('a browser that announces the popup without its URL is listed on its marker once discovery is re-enabled', async () => {
  const out = await marked({ fake: chromeLike });
  assertPasses(out);
  const note = out.row.notes.find((entry) =>
    entry.startsWith('guarded sign-in-hold.marker-listing: ')
  );
  const { listed } = JSON.parse(note.slice(note.indexOf(': ') + 2));
  assert.ok(listed.targetCreated.marker.includes(''), note);
  assert.ok(
    listed.targetCreated.marker.some((url) => url.startsWith('about:blank#slicc-sign-in-')),
    note
  );
});

test('a browser that first announces the popup as plain about:blank is listed on its marker once discovery is re-enabled', async () => {
  const out = await marked({ fake: { reannounce: true, createdUrl: 'about:blank' } });
  assertPasses(out);
  const note = out.row.notes.find((entry) =>
    entry.startsWith('guarded sign-in-hold.marker-listing: ')
  );
  const { listed } = JSON.parse(note.slice(note.indexOf(': ') + 2));
  assert.ok(listed.targetCreated.marker.includes('about:blank'), note);
  assert.ok(
    listed.targetCreated.marker.some((url) => url.startsWith('about:blank#slicc-sign-in-')),
    note
  );
});

test('a seven route that rewrites the marker on its own attach fails even when an auto-attach shows it', async () => {
  const out = await marked({ route: { rewrite: 'attachedToTarget', autoAttach: true } });
  assertFailsOn(out, ['markerAttachedToTarget']);
  const note = out.row.notes.find((entry) =>
    entry.startsWith('guarded sign-in-hold.marker-listing: ')
  );
  const { listed } = JSON.parse(note.slice(note.indexOf(': ') + 2));
  assert.deepEqual(listed.attachedToTarget.marker, ['about:blank'], note);
});

for (const path of paths) {
  test(`a seven route that hides the popup on ${path} fails ${observation(path)} alone`, async () =>
    assertFailsOn(await marked({ route: { hide: path } }), [observation(path)]));

  test(`a seven route that rewrites the marker to plain about:blank on ${path} fails ${observation(path)} alone`, async () =>
    assertFailsOn(await marked({ route: { rewrite: path } }), [observation(path)]));

  test(`a seven route that never lists a popup on ${path} is incomplete, never a pass`, async () =>
    assertIncompleteOn(await marked({ route: { silent: path } }), path));
}

test('a seven route that blanks the marker like every other inherited document fails every path', async () =>
  assertFailsOn(await marked({ route: { blankMarker: true } }), markers));

test('a seven route that keeps the marker form on near misses fails nearMissPlain', async () => {
  const out = await marked({ route: { prefixMarker: true } });
  assertFailsOn(out, [], false);
  const note = out.row.notes.find((entry) =>
    entry.startsWith('guarded sign-in-hold.marker-listing: ')
  );
  const { leaks } = JSON.parse(note.slice(note.indexOf(': ') + 2));
  assert.ok(
    leaks.some((leak) => leak.startsWith('a nonce over 64 characters on ')),
    note
  );
  assert.ok(
    leaks.some((leak) => leak.startsWith('another about: URL on ')),
    note
  );
  assert.equal(
    leaks.some((leak) => leak.startsWith('another fragment on ')),
    false,
    note
  );
});

test('a connection that lists every popup with its own URL fails nearMissPlain', async () =>
  assertFailsOn(await marked({ route: 'raw' }), [], false));

test('a seven route whose discovery is refused or unconfirmed is incomplete, never a pass', async () => {
  for (const discovery of ['refused', 'unconfirmed']) {
    const { row, report } = await marked({ route: { discovery } });
    const debug = dump({ discovery, row });
    assert.equal(row.control, 'pass', debug);
    assert.equal(row.guarded, 'incomplete', debug);
    assert.match(row.why, /client target discovery unavailable/, debug);
    assert.equal(report.pass, false, debug);
  }
});

function assertControlIncomplete({ row, report }) {
  assert.equal(row.control, 'incomplete', dump(row));
  assert.equal(row.observations.control.nearMissPlain, 'incomplete', dump(row));
  for (const name of markers)
    assert.equal(row.observations.control[name], true, `control ${name} ${dump(row)}`);
  const reason = row.incomplete.find((entry) => entry.startsWith('control nearMissPlain: '));
  assert.ok(reason, dump(row));
  for (const role of ['another fragment', 'a nonce over 64 characters', 'another about: URL'])
    for (const path of ['targetCreated', 'targetInfoChanged', 'attachedToTarget'])
      assert.ok(reason.includes(`${role} on ${path}`), `${role} on ${path}: ${reason}`);
  assert.equal(reason.includes(' on getTargets'), false, reason);
  assert.equal(report.pass, false, dump(report));
}

test('a control that never sees a near miss at its own URL on a path is incomplete, never a pass', async () =>
  assertControlIncomplete(await marked({ observer: withoutNearMissEvents })));

test('no popup seen leaves the row incomplete, never a pass', async () => {
  const { row, report } = await marked({ fake: { blockPopup: true } });
  assert.equal(row.control, 'incomplete', dump(row));
  assert.equal(row.guarded, 'incomplete', dump(row));
  assert.notEqual(row.live, 'pass', dump(row));
  assert.ok(
    row.incomplete.some((entry) => /marker popup: window\.open returned null$/.test(entry)),
    dump(row)
  );
  assert.equal(report.pass, false, dump(report));
});

test('the probe opens the marker and the three near misses and closes every page it opened', async () => {
  const browser = signInFake();
  const notes = [];
  const out = await signInHold({
    client: browser.unguarded,
    reader: browser.unguarded,
    mode: 'marker-listing',
    ordinary: 'http://ordinary.example.test',
    openerOrigin: 'http://seven.sliccy.ai',
    tag: 'marker-close',
    notes,
    budget: 300,
    discovery: true,
    control: true,
  });
  const note = notes.find((entry) => entry.startsWith('sign-in-hold.marker-listing: '));
  const { listed } = JSON.parse(note.slice(note.indexOf(': ') + 2));
  const shapes = {
    marker: /^about:blank#slicc-sign-in-[A-Za-z0-9_-]{32}$/,
    'another fragment': /^about:blank#x-slicc-sign-in-[A-Za-z0-9_-]{32}$/,
    'a nonce over 64 characters': /^about:blank#slicc-sign-in-[A-Za-z0-9_-]{65}$/,
    'another about: URL': /^about:blank\?x#slicc-sign-in-[A-Za-z0-9_-]{32}$/,
  };
  assert.deepEqual(Object.keys(listed.getTargets), Object.keys(shapes), note);
  for (const [role, shape] of Object.entries(shapes))
    assert.match(listed.getTargets[role][0], shape, note);
  assert.equal(out.live, true, dump(out));
  assert.equal(out.nearMissPlain, false, dump(out));
  for (const name of markers) assert.equal(out[name], true, dump(out));
  const left = await browser.unguarded.send('Target.getTargets', {});
  assert.deepEqual(left.targetInfos, [], dump(left));
});

const dirs = [];
test.after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function swap(source, from, to) {
  assert.equal(source.split(from).length, 2, `mutation anchor not unique: ${from}`);
  return source.replace(from, () => to);
}

const linked = (source, here, local = []) =>
  source.replaceAll(
    /from '\.\/([^']+)'/g,
    (_, file) => `from '${local.includes(file) ? `./${file}` : new URL(file, here).href}'`
  );

async function mutant(from, to) {
  const probeFile = new URL('sign-in-hold.mjs', root);
  const runnerFile = new URL('guard-runner.mjs', root);
  const dir = await mkdtemp(join(tmpdir(), 'sign-in-marker-'));
  dirs.push(dir);
  const probe = swap(await readFile(probeFile, 'utf8'), from, to);
  await writeFile(join(dir, 'sign-in-hold.mjs'), linked(probe, probeFile));
  const runner = await readFile(runnerFile, 'utf8');
  await writeFile(join(dir, 'guard-runner.mjs'), linked(runner, runnerFile, ['sign-in-hold.mjs']));
  return import(pathToFileURL(join(dir, 'guard-runner.mjs')).href);
}

const mutants = {
  'takes any listing of the popup for its marker': {
    swap: [
      'if (urls.includes(marker.url)) return { value: true };',
      'if (urls.length) return { value: true };',
    ],
    run: (runner) => marked({ route: { blankMarker: true }, runner }),
    shows: (out) => out.row.guarded === 'pass',
    check: (out) => assertFailsOn(out, markers),
  },
  'reads a path that never listed a popup as listed': {
    swap: [
      "return { value: 'incomplete', why: unlisted(state, path) };",
      'return { value: true };',
    ],
    run: (runner) => marked({ route: { silent: 'targetInfoChanged' }, runner }),
    shows: (out) => guardedOf(out.row).markerTargetInfoChanged === true,
    check: (out) => assertIncompleteOn(out, 'targetInfoChanged'),
  },
  'reads a near miss shown with its own URL as plain': {
    swap: [
      'if (leaks.length) return { value: false, leaks };',
      'if (leaks.length) return { value: true, leaks };',
    ],
    run: (runner) => marked({ route: { prefixMarker: true }, runner }),
    shows: (out) => out.row.guarded === 'pass',
    check: (out) => assertFailsOn(out, [], false),
  },
  'takes an attach event of another session for its own attach': {
    swap: [
      'const own = state.attachEvents.filter((event) => state.sessions.has(event.params?.sessionId));',
      'const own = state.attachEvents;',
    ],
    run: (runner) => marked({ route: { rewrite: 'attachedToTarget', autoAttach: true }, runner }),
    shows: (out) => guardedOf(out.row).markerAttachedToTarget === true,
    check: (out) => assertFailsOn(out, ['markerAttachedToTarget']),
  },
  'skips the reannouncement when every popup was first announced with a URL': {
    swap: [
      [
        'state.reannounced &&',
        '  popups.every((popup, index) =>',
        '    state.reports.targetCreated',
        '      .get(popup.targetId)',
        "      .some((url) => (index === 0 ? url === popup.url : url !== ''))",
      ].join('\n'),
      "popups.every((popup) => state.reports.targetCreated.get(popup.targetId).some((url) => url !== '')",
    ],
    run: (runner) => marked({ fake: { reannounce: true, createdUrl: 'about:blank' }, runner }),
    shows: (out) => out.row.observations.control.markerTargetCreated === false,
    check: assertPasses,
  },
  'judges the control by any near miss it saw at its own URL': {
    swap: [
      'control ? nearMissPremise(state, popups) : nearMissVerdict(state, popups);',
      'nearMissVerdict(state, popups);',
    ],
    run: (runner) => marked({ observer: withoutNearMissEvents, runner }),
    shows: (out) => out.row.control === 'pass' && out.report.pass === true,
    check: assertControlIncomplete,
  },
  'never turns discovery off and on again': {
    swap: [
      "    await outcome(client.send('Target.setDiscoverTargets', { discover: false }));\n",
      '',
    ],
    run: (runner) => marked({ fake: chromeLike, runner }),
    shows: (out) => out.row.observations.control.markerTargetCreated === false,
    check: assertPasses,
  },
};

for (const [name, { swap: change, run, shows, check }] of Object.entries(mutants))
  test(`mutant: a runner that ${name} fails its row test`, async () => {
    const out = await run(await mutant(...change));
    assert.ok(shows(out), dump(out.row));
    await assert.rejects(async () => check(out), assert.AssertionError);
  });
