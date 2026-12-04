import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fixtureServer } from '../../fixture-server.mjs';
import { launch } from './cdp-client.mjs';

export async function clientToolBrowser(t, options = {}) {
  const tls = {
    key: await readFile(new URL('./fixtures/tls-key.pem', import.meta.url)),
    cert: await readFile(new URL('./fixtures/tls-cert.pem', import.meta.url)),
  };
  const spki = createHash('sha256')
    .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  const fixture = await fixtureServer({ tls });
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await fixture.close();
    }
  });
  browser = await launch(fixture, { ...options, spki });
  return { fixture, browser };
}
