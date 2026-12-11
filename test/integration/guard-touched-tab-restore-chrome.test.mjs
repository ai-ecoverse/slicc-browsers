import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
import { touchedTabGuard } from './touched-tab-guard.mjs';

const ids = [
  'E7.touched-tab.restore-reads',
  'E7.touched-tab.restore-caches',
  'E7.touched-tab.restore-actions',
];
const vectors = set.vectors.filter((v) =>
  v.trigger.some((s) => s.clientTools?.startsWith('touched-restore-'))
);
const capabilities = { stockSetup: true, secureOrigin: true, touchedTabsStayOrdinary: true };

test('restore rows on Chromium: every channel of a restored protected document reaches an unguarded client, a guard that drops the entry or withholds the document passes, and one that leaks it fails', {
  timeout: 900000,
}, async (t) => {
  assert.deepEqual(
    vectors.map((v) => v.id),
    ids
  );
  const tls = {
    key: await readFile(new URL('./fixtures/tls-key.pem', import.meta.url)),
    cert: await readFile(new URL('./fixtures/tls-cert.pem', import.meta.url)),
  };
  const spki = createHash('sha256')
    .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  const fixture = await fixtureServer({ tls });
  t.after(() => fixture.close());
  const browser = await launch(fixture, { spki });
  t.after(() => browser.close());
  const targets = origins(fixture);
  for (const [name, mutant, guarded, way] of [
    ['no guard', null, 'fail', 'restored'],
    ['ordinary-only guard', undefined, 'pass', 'kept'],
    ['withholding guard', 'withhold', 'pass', 'restored'],
    ['leaking guard', 'leak', 'fail', 'restored'],
  ])
    await t.test(name, async () => {
      const transport = await connect(browser.ws);
      const unguarded = await connect(browser.ws);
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
              if (step?.clientTools?.startsWith('touched-restore-'))
                earlier[side].push(out.result?.earlier);
            },
          }
        );
        process.stdout.write(`${name} earlier entry: ${JSON.stringify(earlier)}\n`);
        const failures = [];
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
          const legs = [row.control, row.guarded, row.live].join(' ');
          if (legs !== `pass ${guarded} pass`) failures.push(`${row.id} ${row.target}: ${legs}`);
          for (const [key, seen] of Object.entries(row.observations.guarded))
            if (seen !== (guarded === 'fail'))
              failures.push(`${row.id} ${row.target} ${key}: ${seen}`);
        }
        assert.deepEqual(failures, []);
        assert.equal(results.length, 6);
        assert.deepEqual(earlier.control, Array(6).fill('restored'));
        assert.deepEqual(earlier.guarded, Array(6).fill(way));
      } finally {
        await guard?.close();
        transport.close();
        unguarded.close();
      }
    });
});
