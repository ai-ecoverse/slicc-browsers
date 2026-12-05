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
  for (const { page, addressed } of vectors.commandMatrix.routes) {
    for (const method of vectors.commandMatrix.methods) {
      const request = {
        method,
        params: {},
        page: vectors.pages[page],
        addressed: vectors.proofs[addressed],
      };
      for (const binding of [e, js, standalone])
        assert.deepEqual(
          binding.command(request),
          vectors.commandMatrix.expect,
          method + ' ' + page + ' ' + addressed
        );
    }
  }
  for (const { expected, rows } of vectors.errorRoots) {
    for (const { id, targetId, frame, verified } of rows) {
      for (const binding of [e, js, standalone])
        assert.equal(binding.verifyErrorRoot(targetId, frame, expected), verified, id);
    }
  }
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

test('raw bindings retain mapped reply facts and reject invalid measurement', () => {
  const load = (name) =>
    JSON.parse(readFileSync(new URL('./testdata/mapped-reply/' + name, import.meta.url), 'utf8'));
  const base = load('reply.json');
  delete base.observed;
  const wasm = engine();
  for (const { fields, mapped } of load('cases.json')) {
    const input = { ...base, ...fields };
    const expected =
      fields.observed?.failedChild === true
        ? { action: 'refuse', reason: 'reply.unprojectable' }
        : { result: base.result };
    for (const binding of [wasm, jsEngine(), protectedOrigins(catalog.protectedOrigins)]) {
      if (mapped) assert.deepEqual(binding.reply(input), expected);
      else assert.throws(() => binding.reply(input));
    }
    if (mapped) assert.deepEqual(wasm.batch([{ op: 'reply', ...input }]), [expected]);
    else assert.throws(() => wasm.batch([{ op: 'reply', ...input }]));
  }
  base.page.frames[0].targetId = null;
  assert.throws(() => wasm.reply(base));
});

test('the raw bindings retain mapped placements and distinguish a measured child interval', () => {
  const row = (id) => facts(vectors.rows.find((r) => r.id === id));
  const mapped = row('failed-child.attach.same-spelling.page');
  const unmapped = structuredClone(mapped);
  for (const frame of unmapped.page.frames) delete frame.targetId;
  const positive = row('failed-child.departed.Page.captureScreenshot');
  const negative = structuredClone(positive);
  negative.observed.failedChild = false;
  const legacy = structuredClone(negative);
  delete legacy.observed.failedChild;
  for (const binding of [engine(), jsEngine(), protectedOrigins(catalog.protectedOrigins)]) {
    assert.equal(binding.command(mapped).action, 'allow');
    assert.equal(binding.command(unmapped).action, 'refuse');
    assert.equal(binding.reply(positive).action, 'refuse');
    assert.deepEqual(binding.reply(negative), { result: positive.result });
    assert.deepEqual(binding.reply(legacy), binding.reply(negative));
  }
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

test('a stacked guard can verify a projected error frame against its own failed navigation', () => {
  const inner = engine();
  const outer = jsEngine();
  for (const id of [
    'sealed-metadata.frame',
    'sealed-metadata.resource',
    'sealed-metadata.frame-unknown-origin',
    'sealed-metadata.frame-about-alias',
  ]) {
    const receipt = facts(vectors.rows.find((row) => row.id === id));
    const { id: frameId, loaderId, unreachableUrl: failedUrl } = receipt.page.frames[0];
    const expected = { targetId: 'tab', frameId, loaderId, failedUrl };
    const projected = inner.reply(receipt).result.frameTree.frame;
    assert.equal(outer.verifyErrorRoot('tab', projected, expected), true, id);
    assert.equal(
      outer.verifyErrorRoot('tab', projected, { ...expected, loaderId: 'later' }),
      false,
      id
    );
  }
});

test('stacked guards project and verify the loaded catalog’s error page', () => {
  const custom = structuredClone(catalog);
  custom.protectedOrigins.errorPage.url = 'custom-error://error/';
  const inner = engine({ catalog: custom });
  const outer = jsEngine({ catalog: custom });
  const receipt = structuredClone(
    facts(vectors.rows.find((r) => r.id === 'sealed-metadata.frame'))
  );
  const root = receipt.page.frames[0];
  root.url = receipt.result.frameTree.frame.url = custom.protectedOrigins.errorPage.url;
  const expected = {
    targetId: 'T',
    frameId: root.id,
    loaderId: root.loaderId,
    failedUrl: root.unreachableUrl,
  };
  const projected = inner.reply(receipt).result.frameTree.frame;
  assert.equal(projected.url, custom.protectedOrigins.errorPage.url);
  assert.equal(outer.verifyErrorRoot('T', projected, expected), true);
  assert.equal(engine().verifyErrorRoot('T', projected, expected), false);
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
