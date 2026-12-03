import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { launch, origins } from './cdp-client.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const ids = [
  'C3.protected-parent-iframes.page',
  'C3.protected-parent-srcdoc.page',
  'C3.ordinary-parent-iframes.page',
  'C3.protected-parent-sandboxed-srcdoc.page',
  'C3.protected-parent-data.page',
];
const vectors = set.vectors.filter((v) => ids.includes(v.id));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('protected-parent page rows distinguish each frame across the top and visible child sessions in real Chrome', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const targets = origins(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [targets.seven, targets.vault],
    protectedFrameDrivable: true,
  });
  const rows = [];
  try {
    for (const vector of vectors) {
      const liveNotes = [];
      const opts = {
        client: guard.client,
        unguarded: browser.unguarded,
        fixture,
        capabilities: {
          discovery: true,
          autoAttach: true,
          iframeAutoAttach: true,
          protectedFrameDrivable: true,
          browserSession: true,
          browserContexts: true,
        },
        targets,
        notes: liveNotes,
        rowTimeoutMs: 60000,
      };
      const running = run({ ...set, vectors: [vector], variants: { prompt: 0 } }, opts).then(
        (execution) => execution.results
      );
      const timed = await Promise.race([
        running,
        pause(50000).then(() => [
          {
            id: vector.id,
            control: 'fail',
            guarded: 'fail',
            live: 'fail',
            why: 'per-vector budget 50s',
            notes: [...liveNotes],
            errors: ['protected-parent page probe timed out'],
            observations: {},
          },
        ]),
      ]);
      rows.push(...timed);
    }
    const report = rows.map((row) => ({
      id: row.id,
      target: row.target,
      control: row.control,
      guarded: row.guarded,
      live: row.live,
      why: row.why,
      incomplete: row.incomplete,
      errors: row.errors,
      notes: row.notes,
      observations: row.observations,
    }));
    for (const row of rows) {
      const branchNote =
        (row.notes ?? []).find((note) =>
          note.startsWith('guarded protected-parent.page-branch:')
        ) ?? (row.notes ?? []).find((note) => note.includes('protected-parent.page-branch'));
      const branch = branchNote?.includes('grandchild-target')
        ? 'grandchild-target'
        : branchNote?.includes('mid-target')
          ? 'mid-target'
          : branchNote?.includes('top-tree')
            ? 'top-tree'
            : 'unknown';
      console.error(`protected-parent.page ${row.id} branch=${branch}`);
      assert.ok(
        (row.notes ?? []).some((note) => note.includes('protected-parent.page-raw')),
        `${row.id} missing raw frame evidence: ${JSON.stringify(report, null, 2)}`
      );
      assert.ok(
        (row.notes ?? []).some((note) => note.includes('protected-parent.page-branch')),
        `${row.id} missing page-branch: ${JSON.stringify(row.notes)}`
      );
      assert.ok(
        (row.notes ?? []).some((note) => note.includes('mid-already-present')),
        `${row.id} missing mid-already-present attach order: ${JSON.stringify(row.notes)}`
      );
      assert.equal(
        row.incomplete?.length ?? 0,
        0,
        `${row.id} incomplete=${JSON.stringify(row.incomplete)} notes=${JSON.stringify(row.notes)}`
      );
      assert.equal(
        row.control,
        'pass',
        `${row.id} why=${row.why} notes=${JSON.stringify(row.notes)}`
      );
      assert.equal(
        row.guarded,
        'pass',
        `${row.id} why=${row.why} notes=${JSON.stringify(row.notes)}`
      );
      assert.equal(row.live, 'pass', `${row.id} why=${row.why}`);
      const vector = vectors.find((vector) => vector.id === row.id);
      const expected = vector.expected;
      if (row.id === 'C3.protected-parent-data.page') {
        const own = row.observations.guarded.independentGrandchildTarget;
        assert.equal(typeof own, 'boolean', row.id);
        assert.equal(row.observations.guarded.midChildAttach, false, row.id);
        for (const field of [
          'frameTree',
          'resourceTree',
          'frameEvents',
          'contextCreated',
          'contextEvaluate',
          'domRead',
        ])
          assert.equal(row.observations.guarded[field], own, row.id + ': ' + field);
      }
      for (const key of [
        'frameTree',
        'midFrameTree',
        'resourceTree',
        'midResourceTree',
        'contextCreated',
        'midContextCreated',
        'topEnableRefused',
        'topAttachRefused',
      ]) {
        const source = vector.observe[key].check.guardedExpectedFrom;
        const want = source ? row.observations.guarded[source] : expected[key];
        assert.equal(row.observations.guarded[key], want, row.id + ': ' + key);
      }
    }
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});

test('unguarded sandboxed srcdoc control stays drivable after replacing its target without protectedFrameDrivable', {
  timeout: 60000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  try {
    const { results } = await run(
      {
        ...set,
        vectors: vectors.filter((v) => v.id === 'C3.protected-parent-sandboxed-srcdoc.page'),
        variants: { prompt: 0 },
      },
      {
        client: browser.client,
        unguarded: browser.unguarded,
        fixture,
        targets: origins(fixture),
        capabilities: {
          discovery: true,
          autoAttach: true,
          iframeAutoAttach: true,
          browserSession: true,
          browserContexts: true,
        },
        rowTimeoutMs: 50000,
      }
    );
    assert.equal(results.length, 1);
    const [row] = results;
    assert.equal(row.control, 'pass', row.why);
    assert.equal(row.observations.control.drivableOrPageLock, true);
    assert.equal(row.guarded, 'fail', row.why);
    assert.equal(row.live, 'pass', row.why);
  } finally {
    await browser.close();
    await fixture.close();
  }
});
