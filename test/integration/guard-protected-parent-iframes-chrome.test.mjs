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
  'C3.protected-parent-iframes',
  'C3.protected-parent-srcdoc',
  'C3.protected-parent-sandboxed-srcdoc',
];
const vectors = set.vectors.filter((v) => ids.includes(v.id));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('protected-parent iframe rows judge each iframe by its own origin in real Chrome', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  const targets = origins(fixture);
  const guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    extraOrigins: [targets.seven, targets.vault],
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
            errors: ['protected-parent probe timed out'],
            observations: {},
          },
        ]),
      ]);
      rows.push(...timed);
    }
    for (const row of rows) {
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
      assert.equal(row.observations.guarded.hostAttachRefused, true, row.id);
      const target = row.observations.guarded;
      if (target.iframeListed === 'not-supported') {
        assert.ok(
          row.id.includes('srcdoc') && row.notes.some((note) => note.includes('srcdoc-no-oopif')),
          row.id
        );
      } else {
        const visible = row.id !== 'C3.protected-parent-srcdoc';
        assert.equal(target.iframeListed, visible, row.id);
        assert.equal(target.attachSession, visible, row.id);
        assert.equal(target.attachRefused, !visible, row.id);
      }
    }
  } finally {
    await guard.stop();
    await browser.close();
    await fixture.close();
  }
});
