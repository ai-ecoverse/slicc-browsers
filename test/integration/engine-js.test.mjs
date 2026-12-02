import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as wasm from '@ai-ecoverse/slicc-browsers/engine';
import * as js from '@ai-ecoverse/slicc-browsers/engine-js';
import * as protectedWasm from '@ai-ecoverse/slicc-browsers/protected.mjs';
import * as standalone from '@ai-ecoverse/slicc-browsers/protected-js.mjs';
import catalog from '../../catalog.json' with { type: 'json' };
import vectors from '../../protected.json' with { type: 'json' };

test('the JS artifacts require no dynamic code; the standalone file fits in 2 MiB', () => {
  for (const path of ['engine/engine-js.mjs', 'protected-js.mjs']) {
    const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
    assert.doesNotMatch(bytes.toString(), /WebAssembly|(?:eval|Function|import)\s*\(/);
    assert.ok(bytes.length <= 2 * 1024 * 1024, `${path}: ${bytes.length} bytes`);
  }
  assert.deepEqual(Object.keys(js), Object.keys(wasm));
  assert.deepEqual(Object.keys(standalone), Object.keys(protectedWasm));
});

function compare(calls) {
  const config = { extraOrigins: vectors.origins };
  const a = js.engine(config);
  const b = wasm.engine(config);
  for (let i = 0; i < calls.length; i += 64) {
    const batch = calls.slice(i, i + 64);
    assert.equal(JSON.stringify(a.batch(batch)), JSON.stringify(b.batch(batch)), `batch at ${i}`);
  }
}

test('every protected-origin row has the same JSON answer from JS and wasm', () => {
  const operations = {
    urls: ['url', 'urlClass', 'unparseable', 'har'],
    targets: ['target', 'targetClass'],
    frames: ['frame', 'frameClass'],
    zoneHosts: ['zoneHost'],
    foreignWorlds: ['foreignWorld', 'extensionFrame'],
    inheritingUrls: ['inheriting'],
    cookieDomains: ['cookieDomain'],
    storageKeys: ['storageKey'],
    kept: ['kept'],
    keptTargets: ['keptTarget'],
  };
  const { origins, ...groups } = vectors;
  const calls = [
    { op: 'info' },
    ...Object.keys(catalog.refusals).map((key) => ({ op: 'refusal', key })),
    ...origins.map((url) => ({ op: 'urlClass', url })),
  ];
  for (const [group, rows] of Object.entries(groups)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      for (const op of operations[group]) {
        if (op === 'extensionFrame') calls.push({ op, url: row.origin });
        else if (op === 'url') {
          calls.push({ op, url: row.url }, { op, url: row.url, readOnly: true });
        } else calls.push({ ...row, op });
      }
    }
  }
  compare(calls);
});

test('generated documents, contexts, and storage keys give byte-identical answers', () => {
  const calls = [];
  for (const scheme of ['https', 'ws', 'file', 'chrome-extension']) {
    for (const host of ['example.test', 'seven.sliccy.ai', 'ü.example', '[::1]', '[']) {
      for (const path of ['', ':8443/a', '/🦊', '/\ud800', '/%20?q=%00']) {
        const url = `${scheme}://${host}${path}`;
        calls.push(
          { op: 'urlClass', url },
          { op: 'targetClass', url: 'about:blank', contextOrigin: url },
          { op: 'storageKey', key: `https://example.test/^0${url}` },
          { op: 'frameClass', url: `view-source:${url}` }
        );
      }
    }
  }
  compare(calls);
});

test('each JS binding owns its memory and restores its original config after an error', async () => {
  const extra = 'https://münchen.example';
  const a = await js.loadEngine({ extraOrigins: [extra] });
  const b = js.engine();
  assert.deepEqual(Object.keys(a), Object.keys(wasm.engine()));
  assert.equal(a.url(extra), true);
  assert.equal(b.url(extra), false);
  const frame = { url: `${extra}/${'x'.repeat(128 * 1024)}` };
  assert.deepEqual(b.frameClass(frame), wasm.engine().frameClass(frame));
  assert.throws(() => a.batch([{ op: 'unknown' }]), /unknown engine op/);
  assert.equal(a.url(extra), true);
  assert.equal(b.url(extra), false);
  const matcher = standalone.protectedOrigins(catalog.protectedOrigins, [extra]);
  assert.equal(matcher.url(extra), true);
  assert.equal(
    standalone.credentialOrigins().refusal(),
    protectedWasm.credentialOrigins().refusal()
  );
});
