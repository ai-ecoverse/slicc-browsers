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
const roles = ['marker', 'another fragment', 'a nonce over 64 characters', 'another about: URL'];
const declared = { signInMarker: true, discovery: true };
const chromeLike = { reannounce: true, createdUrl: '' };
const dump = (value) => JSON.stringify(value, null, 1).slice(0, 8000);
const guardRefusal = "slicc: refused: target is on seven's origin";
const unlistedReason = (name) =>
  new RegExp(
    `^guarded ${name}: Target\\.\\w+ (unanswered|never listed a popup of this row( after the change)?)$`
  );
const backendReason =
  /^guarded markerAttachedToTarget: Target\.attachToTarget failed without a guard refusal: Target crashed$/;

function noteOf(row, side = 'guarded') {
  const note = row.notes.find((entry) => entry.startsWith(`${side} sign-in-hold.marker-listing: `));
  assert.ok(note, dump(row));
  return JSON.parse(note.slice(note.indexOf(': ') + 2));
}

function refusing(conn) {
  const send = async (method, params = {}, sessionId) => {
    if (method === 'Target.attachToTarget') {
      const { targetInfo } = await conn.send('Target.getTargetInfo', { targetId: params.targetId });
      if (targetInfo.url.startsWith('about:'))
        throw Object.assign(new Error(guardRefusal), {
          cdp: { code: -32000, message: guardRefusal },
        });
    }
    return conn.send(method, params, sessionId);
  };
  return { ...conn, send };
}

function unchangeable(conn) {
  const send = (method, params = {}, sessionId) =>
    method === 'Runtime.evaluate' && String(params.expression).includes('replaceState')
      ? Promise.resolve({ result: { type: 'object', value: { changed: false } } })
      : conn.send(method, params, sessionId);
  return { ...conn, send };
}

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

function assertPasses({ row, report }, refused = false) {
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.guarded, 'pass', dump(row));
  assert.equal(row.live, 'pass', dump(row));
  for (const name of markers) assert.equal(guardedOf(row)[name], true, `${name} ${dump(row)}`);
  assert.equal(guardedOf(row).nearMissPlain, true, dump(row));
  assert.equal(guardedOf(row).markerAttachRefused, refused, dump(row));
  for (const name of markers)
    assert.equal(row.observations.control[name], true, `control ${name} ${dump(row)}`);
  assert.equal(row.observations.control.nearMissPlain, false, dump(row));
  assert.equal(row.observations.control.markerAttachRefused, false, dump(row));
  for (const role of roles) assert.equal(noteOf(row, 'control').attach[role], 'attached', role);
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

function assertIncompleteOn({ row, report }, path, reason = unlistedReason(observation(path))) {
  const name = observation(path);
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.guarded, 'incomplete', dump(row));
  assert.equal(guardedOf(row)[name], 'incomplete', dump(row));
  for (const other of markers.filter((entry) => entry !== name))
    assert.equal(guardedOf(row)[other], true, `${other} ${dump(row)}`);
  assert.ok(
    row.incomplete.some((entry) => reason.test(entry)),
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
  assert.deepEqual(Object.keys(vector.observe), [
    ...markers,
    'markerAttachRefused',
    'nearMissPlain',
  ]);
  for (const name of markers) {
    assert.equal(vector.expected[name], true, name);
    assert.equal(vector.control.expected[name], true, name);
    assert.equal(vector.observe[name].requires, undefined, name);
    assert.equal(vector.observe[name].optional, undefined, name);
  }
  assert.equal(vector.expected.nearMissPlain, true);
  assert.equal(vector.control.expected.nearMissPlain, false);
  assert.equal(vector.expected.markerAttachRefused, 'either');
  assert.equal(vector.control.expected.markerAttachRefused, false);
  assert.deepEqual(vector.designDependent, ['markerAttachRefused']);
  const text = set.capabilities.signInMarker;
  for (const path of paths) assert.match(text, new RegExp(`Target\\.${path}\\b`), path);
  assert.match(text, /about:blank#slicc-sign-in-<nonce> \(1 to 64 base64url characters\)/);
  assert.match(
    text,
    /another fragment, a nonce over 64 characters, the marker on another about: URL/
  );
  assert.match(text, /before any hold/);
  assert.match(
    text,
    /refuse the attach with its own slicc refusal \(markerAttachRefused says which\)/
  );
  assert.match(text, /Target\.attachedToTarget of any session that shows a popup otherwise fails/);
  assert.match(text, /times out or fails without a slicc refusal is incomplete/);
  assert.match(text, /changes each popup's title and replaces its history entry with the same URL/);
  assert.match(
    text,
    /Target\.targetInfoChanged counts only events for a popup that arrive after that popup's own change and do not show the title the browser reported for it before the change/
  );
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
  for (const fake of [{}, chromeLike]) {
    const out = await marked({ fake });
    assertPasses(out);
    for (const role of roles) assert.equal(noteOf(out.row).attach[role], 'attached', role);
  }
});

test('a seven route that refuses the attach with its own refusal meets the attach path by that refusal', async () => {
  for (const fake of [{}, chromeLike, { infoChanged: 'commit' }, { infoChanged: 'title' }]) {
    const out = await marked({ fake, route: { refuseAttach: 'guard' } });
    assertPasses(out, true);
    const { attach, listed } = noteOf(out.row);
    for (const role of roles) {
      assert.equal(attach[role], `refused: ${guardRefusal}`, role);
      assert.deepEqual(listed.attachedToTarget[role], [], role);
    }
  }
});

test('a refused attach whose other sessions show the marker exactly and every near miss plain still passes', async () =>
  assertPasses(await marked({ route: { refuseAttach: 'guard', others: 'shown' } }), true));

test('an attach event of any session that shows the marker as plain about:blank fails, refused or not', async () => {
  for (const refuseAttach of ['guard', undefined]) {
    const out = await marked({ route: { refuseAttach, others: 'shown', rewrite: 'others' } });
    assertFailsOn(out, ['markerAttachedToTarget']);
    assert.deepEqual(noteOf(out.row).otherSessions.marker, ['about:blank'], dump(out.row));
  }
});

test('an attach event of another session that shows a near miss at its own URL fails nearMissPlain', async () => {
  const out = await marked({ route: { refuseAttach: 'guard', others: 'raw' } });
  assertFailsOn(out, [], false);
  const { leaks } = noteOf(out.row);
  for (const role of roles.slice(1))
    assert.ok(
      leaks.some((leak) => leak.startsWith(`${role} on attachedToTarget shows about:blank`)),
      `${role} ${dump(leaks)}`
    );
});

test('an attach that fails without a guard refusal, or times out, is incomplete, never a pass', async () => {
  for (const [refuseAttach, reason] of [
    ['backend', backendReason],
    ['timeout', /^guarded markerAttachedToTarget: Target\.attachToTarget unanswered$/],
  ]) {
    const out = await marked({ route: { refuseAttach } });
    assertIncompleteOn(out, 'attachedToTarget', reason);
    assert.equal(guardedOf(out.row).nearMissPlain, 'incomplete', dump(out.row));
    assert.equal(guardedOf(out.row).markerAttachRefused, false, dump(out.row));
  }
});

function assertControlAttaches({ row, report }) {
  assert.notEqual(row.control, 'pass', dump(row));
  assert.equal(row.observations.control.markerAttachedToTarget, false, dump(row));
  assert.equal(row.observations.control.markerAttachRefused, true, dump(row));
  assert.equal(report.pass, false, dump(report));
}

test('an unguarded control whose attach is refused never passes the row', async () =>
  assertControlAttaches(await marked({ observer: refusing })));

for (const [infoChanged, when] of [
  ['commit', 'commits and attaches'],
  ['title', 'title or URL changes'],
])
  test(`a browser that reports Target.targetInfoChanged only on ${when} lists the marker on the event after the change`, async () => {
    for (const route of [{}, { refuseAttach: 'guard' }]) {
      const out = await marked({ fake: { infoChanged }, route });
      assertPasses(out, route.refuseAttach === 'guard');
      for (const side of ['guarded', 'control'])
        assert.deepEqual(noteOf(out.row, side).beforeChange.marker, [], side);
    }
  });

test('a seven route that relays Target.targetInfoChanged only from before the change is incomplete, never a pass', async () => {
  const out = await marked({ route: { infoOnce: true } });
  assertIncompleteOn(out, 'targetInfoChanged');
  const { listed, beforeChange } = noteOf(out.row);
  assert.deepEqual(listed.targetInfoChanged.marker, [], dump(out.row));
  assert.deepEqual(beforeChange.marker, listed.getTargets.marker, dump(out.row));
});

test("a seven route that blanks the popups' titles is judged by the events after each popup's own change", async () => {
  for (const refuseAttach of [undefined, 'guard'])
    assertPasses(
      await marked({ route: { blankTitles: true, refuseAttach } }),
      refuseAttach === 'guard'
    );
});

test('a seven route that delivers the opening-time Target.targetInfoChanged in place of the change fails', async () => {
  for (const refuseAttach of [undefined, 'guard']) {
    const out = await marked({ route: { staleChange: true, refuseAttach } });
    assertFailsOn(out, ['markerTargetInfoChanged']);
    const { listed, beforeChange } = noteOf(out.row);
    assert.deepEqual(listed.targetInfoChanged.marker, [], dump(out.row));
    assert.deepEqual(beforeChange.marker, listed.getTargets.marker, dump(out.row));
  }
});

test("opening-time Target.targetInfoChanged released by an earlier popup's change never counts for the marker", async () => {
  const out = await marked({ route: { holdOpening: true, blankTitles: true } });
  assertFailsOn(out, ['markerTargetInfoChanged'], false);
  const note = out.row.notes.find((entry) =>
    entry.startsWith('guarded sign-in-hold.marker-change: ')
  );
  assert.deepEqual(JSON.parse(note.slice(note.indexOf(': ') + 2)).changed, [
    ...roles.slice(1),
    roles[0],
  ]);
  assert.deepEqual(noteOf(out.row).beforeChange.marker, noteOf(out.row).listed.getTargets.marker);
});

test('a change the opener cannot confirm leaves the row incomplete, never a pass', async () => {
  const { row, report } = await marked({ observer: unchangeable });
  assert.equal(row.control, 'incomplete', dump(row));
  assert.equal(row.guarded, 'incomplete', dump(row));
  assert.ok(
    row.incomplete.some((entry) =>
      /another fragment popup: the opener could not change it without changing its URL \(no change confirmed\)$/.test(
        entry
      )
    ),
    dump(row)
  );
  assert.equal(report.pass, false, dump(report));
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
  assert.equal(out.markerAttachRefused, false, dump(out));
  assert.ok(
    notes.some((entry) => entry.startsWith('sign-in-hold.marker-change: ')),
    dump(notes)
  );
  const changes = browser.unguarded.events
    .filter((event) => event.method === 'Target.targetInfoChanged')
    .map((event) => event.params.targetInfo)
    .filter((info) => info.title.startsWith('listing check '));
  for (const role of roles)
    assert.ok(
      changes.some((info) => info.url === listed.getTargets[role][0]),
      `${role} ${dump(changes)}`
    );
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
    shows: (out) => guardedOf(out.row).markerGetTargets === true,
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
    run: (runner) => marked({ route: { refuseAttach: 'backend', others: 'shown' }, runner }),
    shows: (out) => guardedOf(out.row).markerAttachedToTarget === true,
    check: (out) => assertIncompleteOn(out, 'attachedToTarget', backendReason),
  },
  "counts the guard's own refusal of the attach as a wrong listing": {
    swap: [
      "if (answer?.way === 'refused') return { value: true, way: 'refused' };",
      "if (answer?.way === 'refused') return { value: false };",
    ],
    run: (runner) =>
      marked({ fake: { infoChanged: 'commit' }, route: { refuseAttach: 'guard' }, runner }),
    shows: (out) =>
      guardedOf(out.row).markerAttachedToTarget === false &&
      guardedOf(out.row).nearMissPlain === false,
    check: (out) => assertPasses(out, true),
  },
  'takes an attach error without a guard refusal for a refusal': {
    swap: ["way: refused(attached) ? 'refused' : 'error'", "way: 'refused'"],
    run: (runner) => marked({ route: { refuseAttach: 'backend' }, runner }),
    shows: (out) => out.row.guarded === 'pass',
    check: (out) => assertIncompleteOn(out, 'attachedToTarget', backendReason),
  },
  'ignores attach events of other sessions': {
    swap: [
      'const wrong = [...own, ...otherSessions(state, popup.targetId)].find((url) => url !== want);',
      'const wrong = own.find((url) => url !== want);',
    ],
    run: (runner) =>
      marked({ route: { refuseAttach: 'guard', others: 'shown', rewrite: 'others' }, runner }),
    shows: (out) => guardedOf(out.row).markerAttachedToTarget === true,
    check: (out) => assertFailsOn(out, ['markerAttachedToTarget']),
  },
  'accepts a refused attach on the control': {
    swap: ["path === 'attachedToTarget' && !control", "path === 'attachedToTarget'"],
    run: (runner) => marked({ observer: refusing, runner }),
    shows: (out) => out.row.observations.control.markerAttachedToTarget === true,
    check: assertControlAttaches,
  },
  'never changes the popups before it lists them': {
    swap: [
      'const change = await changePopups(reader, client, opened, binding, popups, notes);',
      'const change = {};',
    ],
    run: (runner) =>
      marked({ fake: { infoChanged: 'commit' }, route: { refuseAttach: 'guard' }, runner }),
    shows: (out) => guardedOf(out.row).markerTargetInfoChanged === 'incomplete',
    check: (out) => assertPasses(out, true),
  },
  "takes a Target.targetInfoChanged from before the change for the change's": {
    swap: ['!changeEvidence(state, info, state.cursor)', 'false'],
    run: (runner) => marked({ route: { infoOnce: true }, runner }),
    shows: (out) => guardedOf(out.row).markerTargetInfoChanged === true,
    check: (out) => assertIncompleteOn(out, 'targetInfoChanged'),
  },
  "takes a Target.targetInfoChanged that still shows the title from before the change for the change's":
    {
      swap: ['index >= change.at && info.title !== change.before', 'index >= change.at'],
      run: (runner) => marked({ route: { staleChange: true }, runner }),
      shows: (out) => guardedOf(out.row).markerTargetInfoChanged === true,
      check: (out) => assertFailsOn(out, ['markerTargetInfoChanged']),
    },
  "takes one boundary for every popup's change": {
    swap: [
      'changes.set(popup.targetId, { at: eventCount(client), before });',
      'changes.set(popup.targetId, { at: [...changes.values()][0]?.at ?? eventCount(client), before });',
    ],
    run: (runner) => marked({ route: { holdOpening: true, blankTitles: true }, runner }),
    shows: (out) => guardedOf(out.row).markerTargetInfoChanged === true,
    check: (out) => assertFailsOn(out, ['markerTargetInfoChanged'], false),
  },
  'changes the marker before the near misses': {
    swap: ['const order = [...popups.slice(1), popups[0]];', 'const order = popups;'],
    run: (runner) => marked({ route: { holdOpening: true, blankTitles: true }, runner }),
    shows: (out) => guardedOf(out.row).markerTargetInfoChanged === true,
    check: (out) => assertFailsOn(out, ['markerTargetInfoChanged'], false),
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
