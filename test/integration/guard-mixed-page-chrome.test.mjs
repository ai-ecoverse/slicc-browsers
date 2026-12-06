import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import catalog from '../../catalog.json' with { type: 'json' };
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import set from '../../guard-vectors.json' with { type: 'json' };
import { connect, launch, origins } from './cdp-client.mjs';
import { emulatedGuard } from './guard-emulator.mjs';

const vectors = set.vectors.filter((v) => v.trigger.some((step) => step.mixedPage));

test('published mixed-page rows measure real pixels, owner-routed input and settled Fetch events', {
  timeout: 300000,
}, async (t) => {
  const tls = {
    key: await readFile(new URL('./fixtures/tls-key.pem', import.meta.url)),
    cert: await readFile(new URL('./fixtures/tls-cert.pem', import.meta.url)),
  };
  const spki = createHash('sha256')
    .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  const fixture = await fixtureServer({ tls });
  let browser, guard, raw;
  t.after(async () => {
    try {
      raw?.close();
      await guard?.stop();
    } finally {
      try {
        await browser?.close();
      } finally {
        await fixture.close();
      }
    }
  });
  browser = await launch(fixture, { spki });
  raw = await connect(browser.ws);
  guard = emulatedGuard(browser, {
    protectedOrigins: catalog.protectedOrigins,
    protectedFrameDrivable: true,
    admitProtectedNavigation: true,
  });
  const opts = {
    fixture,
    targets: origins(fixture),
    unguarded: browser.unguarded,
    capabilities: {
      protectedFrameDrivable: true,
      secureOrigin: true,
      fetchInterception: true,
      browserContexts: true,
    },
    rowTimeoutMs: 22000,
  };
  assert.equal(vectors.length, 19);
  for (const v of vectors) {
    const selection = { ...set, vectors: [v], variants: { prompt: 0 } };
    for (const [name, client] of [
      ['engine', guard.client],
      ['raw', raw],
    ]) {
      await t.test(`${v.id} (${name})`, async () => {
        const runResult = await run(selection, { ...opts, client });
        const [row] = runResult.results;
        const description = JSON.stringify({
          id: v.id,
          name,
          why: row.why,
          incomplete: row.incomplete,
          observations: row.observations,
          errors: row.errors,
        });
        assert.equal(row.control, 'pass', description);
        assert.equal(row.live, 'pass', description);
        const rawPass = v.targets[0] === 'seven' || v.trigger[0].mixedPage === 'socket-plain';
        assert.equal(row.guarded, name === 'engine' || rawPass ? 'pass' : 'fail', description);
      });
    }
  }
});
