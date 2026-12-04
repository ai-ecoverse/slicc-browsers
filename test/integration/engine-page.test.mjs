import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { engine as jsEngine } from '@ai-ecoverse/slicc-browsers/engine-js';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import vectors from '../../engine-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

function facts({
  op,
  page,
  frame,
  method,
  params,
  observed,
  result,
  addressed,
  context,
  url,
  ownerProtected,
  backendError,
  observedGeneration,
}) {
  if (op === 'har') return { url, ownerProtected };
  if (op === 'capture') return frame;
  if (op === 'page') return vectors.pages[page];
  return {
    method,
    params,
    observed,
    result,
    backendError,
    observedGeneration,
    page: vectors.pages[page],
    addressed: vectors.proofs[addressed],
    context: vectors.proofs[context],
  };
}

test('mixed-page decisions agree in the standalone matcher, wasm and batch ABI', () => {
  const e = engine();
  const js = jsEngine();
  const standalone = protectedOrigins(catalog.protectedOrigins);
  for (const row of vectors.rows) {
    const input = facts(row);
    const args = row.op === 'har' ? [input.url, input.ownerProtected] : [input];
    for (const binding of [e, js, standalone])
      assert.deepEqual(binding[row.op](...args), row.expect, row.id);
  }
  assert.deepEqual(
    e.batch(vectors.rows.map((row) => ({ op: row.op, ...facts(row) }))),
    vectors.rows.map((row) => row.expect)
  );
});

test('sealed payload projection has no delivery fallback', () => {
  const params = {
    frameId: 'f',
    url: 'https://example.test/private',
    message: 'fixture',
    type: 'alert',
  };
  for (const e of [engine(), jsEngine(), protectedOrigins(catalog.protectedOrigins)]) {
    assert.deepEqual(e.projectSealedPayload('Page.javascriptDialogOpening', params), {
      frameId: 'f',
      url: 'https://example.test',
      message: '',
      defaultPrompt: '',
      type: 'alert',
    });
    assert.equal(e.projectSealedPayload('Runtime.consoleAPICalled', params), null);
  }
});

test('every mixed allowlist entry has a positive and a missing-proof row, with no prefix rules', () => {
  for (const op of ['command', 'event']) {
    const names = readFileSync(new URL(`../../src/engine/${op}.table`, import.meta.url), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[0]);
    assert.equal(new Set(names).size, names.length);
    for (const method of names) {
      assert.match(method, /^[A-Z][A-Za-z]+\.[a-z][A-Za-z]+$/);
      for (const suffix of ['proved', 'unproved']) {
        const row = vectors.rows.find((r) => r.id === `${op}.${method}.${suffix}`);
        assert.equal(row?.method, method);
        assert.equal(engine().page(vectors.pages[row.page]).mixed, true, row.id);
        assert.ok(
          (suffix === 'proved'
            ? ['allow', 'pass', 'rewrite']
            : ['refuse', 'drop', 'internal']
          ).includes(row.expect.action),
          row.id
        );
      }
    }
  }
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

test('invalid frame identity or evidence is an input error, not a clean page or partial result', () => {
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
