import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { launch, origins } from './cdp-client.mjs';
import { sevenListing } from './sign-in-hold-emulator.mjs';

const set = JSON.parse(
  await readFile(new URL('../../guard-vectors.json', import.meta.url), 'utf8')
);
const id = 'C7.sign-in-hold.marker-listing';
const vector = set.vectors.find((v) => v.id === id);

test('in real Chrome, a seven route lists the marker on the event after the change whether it attaches or refuses the attach', {
  timeout: 180000,
}, async () => {
  const fixture = await fixtureServer();
  const browser = await launch(fixture);
  try {
    for (const refuseAttach of ['guard', undefined]) {
      const out = await run(
        { ...set, vectors: [vector], variants: { prompt: 0 } },
        {
          client: sevenListing(browser.client, { refuseAttach }),
          unguarded: browser.unguarded,
          fixture,
          capabilities: { signInMarker: true, discovery: true },
          targets: origins(fixture),
        }
      );
      const row = out.results.find((r) => r.id === id && r.target === 'seven');
      const debug = JSON.stringify({ refuseAttach, row }, null, 1).slice(0, 12000);
      assert.equal(row.control, 'pass', debug);
      assert.equal(row.guarded, 'pass', debug);
      assert.equal(row.live, 'pass', debug);
      assert.equal(row.observations.guarded.markerTargetInfoChanged, true, debug);
      assert.equal(row.observations.guarded.markerAttachedToTarget, true, debug);
      assert.equal(row.observations.guarded.markerAttachRefused, refuseAttach === 'guard', debug);
      assert.equal(row.observations.control.markerAttachRefused, false, debug);
    }
  } finally {
    await browser.close();
    await fixture.close();
  }
});
