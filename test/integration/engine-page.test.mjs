import assert from 'node:assert/strict';
import test from 'node:test';
import { engine as jsEngine } from '@ai-ecoverse/slicc-browsers/engine-js';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import vectors from '../../engine-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

function facts({ op, page, frame, method, params, observed, result }) {
  if (op === 'capture') return frame;
  if (op === 'page') return vectors.pages[page];
  return { method, params, observed, result, page: vectors.pages[page] };
}

test('mixed-page decisions agree in the standalone matcher, wasm and batch ABI', () => {
  const e = engine();
  const js = jsEngine();
  const standalone = protectedOrigins(catalog.protectedOrigins);
  for (const row of vectors.rows) {
    const input = facts(row);
    assert.equal(JSON.stringify(js[row.op](input)), JSON.stringify(e[row.op](input)), row.id);
    assert.deepEqual(e[row.op](input), row.expect, row.id);
    assert.deepEqual(standalone[row.op](input), row.expect, row.id);
  }
  assert.deepEqual(
    e.batch(vectors.rows.map((row) => ({ op: row.op, ...facts(row) }))),
    vectors.rows.map((row) => row.expect)
  );
});

test('capture roles and extension method restrictions follow the loaded catalog', () => {
  const custom = structuredClone(catalog);
  custom.seven.excludedLabels.push('other');
  custom.seven.excludedLabels = custom.seven.excludedLabels.filter((l) => l !== 'vault');
  custom.protectedOrigins.extensionFrames.whilePresent = [];
  const e = engine({ catalog: custom });
  assert.equal(e.capture({ url: 'https://other.sliccy.ai/path' }), 'blank');
  assert.equal(e.capture({ url: 'https://vault.sliccy.ai/path' }), 'allow');
  const row = vectors.rows.find((r) => r.id === 'extension.pdf');
  assert.deepEqual(e.reply(facts(row)), { result: row.result });
});

test('ambiguous frame identity is an input error, not a clean page or a partial result', () => {
  const e = engine();
  const js = jsEngine();
  for (const { id, page, error } of vectors.invalidPages) {
    for (const m of [e, js, protectedOrigins(catalog.protectedOrigins)]) {
      assert.throws(() => m.page(page), { message: error }, id);
      assert.throws(
        () => m.reply({ method: 'Page.getFrameTree', result: {}, page }),
        { message: error },
        id
      );
    }
    assert.throws(() => e.batch([{ op: 'page', ...page }]), { message: error }, id);
  }
  assert.deepEqual(e.page({ frames: [] }), { mixed: false, frames: {} });
});
