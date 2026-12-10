import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
import { touchedTabGuard } from './touched-tab-guard.mjs';

const vectors = set.vectors.filter((v) => v.requires?.includes('touchedTabsStayOrdinary'));
const capabilities = { stockSetup: true, forwardAudit: true, touchedTabsStayOrdinary: true };

function recorded(client) {
  const forwarded = [];
  const send = client.send;
  return Object.assign(client, {
    forwarded,
    send: (method, params = {}, sessionId) => {
      forwarded.push({ method, params, sessionId });
      return send(method, params, sessionId);
    },
  });
}

test('touched-tab rows on Chromium: an unguarded browser fails them, an ordinary-only guard passes, and exposing or forwarding the bindings or leaking a restored protected document fails', {
  timeout: 900000,
}, async (t) => {
  assert.deepEqual(
    vectors.map((v) => v.id),
    ['E7.touched-tab.navigation', 'E7.touched-tab.frames']
  );
  const fixture = await fixtureServer();
  t.after(() => fixture.close());
  const browser = await launch(fixture);
  t.after(() => browser.close());
  const targets = origins(fixture);
  for (const [name, mutant, guarded, framed = guarded] of [
    ['no guard', null, 'fail'],
    ['ordinary-only guard', undefined, 'pass'],
    ['exposing guard', 'expose', 'fail'],
    ['forwarding guard', 'forward', 'fail'],
    ['withholding guard', 'withhold', 'pass'],
    ['leaking guard', 'leak', 'fail', 'pass'],
  ])
    await t.test(name, async () => {
      const transport = recorded(await connect(browser.ws));
      const unguarded = recorded(await connect(browser.ws));
      const guard = mutant === null ? null : touchedTabGuard(transport, mutant);
      const earlier = { control: [], guarded: [] };
      try {
        const { results } = await run(
          { ...set, vectors, variants: { prompt: 0 } },
          {
            client: guard ?? transport,
            unguarded,
            targets,
            fixture,
            capabilities,
            rowTimeoutMs: 180000,
            debug: ({ step, out, side }) => {
              if (step?.clientTools === 'touched-navigation')
                earlier[side].push(out.result?.earlier);
            },
          }
        );
        assert.equal(results.length, 4);
        process.stdout.write(`${name} earlier entry: ${JSON.stringify(earlier)}\n`);
        for (const row of results) {
          const detail = JSON.stringify({
            id: row.id,
            target: row.target,
            why: row.why,
            errors: row.errors,
            incomplete: row.incomplete,
            observations: row.observations,
          });
          process.stdout.write(`${name} ${row.id} ${row.target}: ${detail}\n`);
          const want = row.id === 'E7.touched-tab.frames' ? framed : guarded;
          assert.deepEqual([row.control, row.guarded, row.live], ['pass', want, 'pass'], detail);
          if (mutant === null) assert.equal(row.observations.guarded.bound, true, detail);
          if (mutant === 'expose') assert.equal(row.observations.guarded.bound, true, detail);
          if (mutant === 'forward')
            assert.equal(row.observations.guarded.targetWideForwarded, true, detail);
          if (mutant === 'leak' && want === 'fail')
            assert.equal(row.observations.guarded.restoredRead, true, detail);
        }
        assert.deepEqual(earlier.control, ['restored', 'restored']);
        const kept = ['withhold', 'leak'].includes(mutant) ? 'restored' : 'kept';
        if (mutant !== null) assert.deepEqual(earlier.guarded, [kept, kept]);
      } finally {
        await guard?.close();
        transport.close();
        unguarded.close();
      }
    });
});
