import assert from 'node:assert/strict';
import test from 'node:test';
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
  const standalone = protectedOrigins(catalog.protectedOrigins);
  for (const row of vectors.rows) {
    const input = facts(row);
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
  assert.deepEqual(e.reply(facts(row)), { result: { rects: [] } });
});

test('ambiguous frame identity is an input error, not a clean page or a partial result', () => {
  const e = engine();
  for (const frames of [
    [{}],
    [{ id: 'x' }, { id: 'x', parentId: 'y' }],
    [{ id: 'a' }, { id: 'b' }],
  ]) {
    assert.throws(() => e.page({ frames }));
    assert.throws(() => e.reply({ method: 'Page.getFrameTree', result: {}, page: { frames } }));
  }
  assert.deepEqual(e.page({ frames: [] }), { mixed: false, frames: {} });
});
