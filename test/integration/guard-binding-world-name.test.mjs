import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { engine as jsEngine } from '@ai-ecoverse/slicc-browsers/engine-js';
import catalog from '../../catalog.json' with { type: 'json' };
import { engine } from '../../engine.mjs';
import vectors from '../../engine-vectors.json' with { type: 'json' };
import { protectedOrigins } from '../../protected.mjs';

const wasm = engine();
const bindings = {
  wasm,
  js: jsEngine(),
  standalone: protectedOrigins(catalog.protectedOrigins),
};
const world = 'executionContextName';
const facts = (row) => ({
  method: row.method,
  params: row.params,
  page: vectors.pages[row.page],
  addressed: vectors.proofs[row.addressed],
  ...(row.op === 'reply' ? { result: row.result, observed: row.observed } : {}),
});
const withoutWorld = ({ [world]: _, ...params }) => params;
const rows = vectors.rows.filter(
  (row) =>
    ['Runtime.addBinding', 'Runtime.removeBinding'].includes(row.method) &&
    Object.hasOwn(row.params ?? {}, world)
);
const empty = rows.filter((row) => row.method === 'Runtime.addBinding' && row.params[world] === '');
const refuse = { action: 'refuse', reason: 'surface.protected' };
const allow = (replyFilter) => ({ action: 'allow', replyFilter });
const bindingProofs = Object.keys(vectors.proofs).filter((key) => {
  const proof = JSON.stringify(vectors.proofs[key]);
  return proof.includes('bindingNameCheck') || proof.includes('bindingScoped');
});

test('an empty world name is decided like an absent one in every binding', () => {
  for (const [name, e] of Object.entries(bindings))
    for (const row of empty) {
      const f = facts(row);
      assert.deepEqual(e[row.op](f), row.expect, `${name} ${row.id}`);
      assert.deepEqual(
        e[row.op]({ ...f, params: withoutWorld(f.params) }),
        row.expect,
        `${name} ${row.id} absent`
      );
    }
  const ids = new Set(empty.map((row) => row.id));
  for (const id of [
    'binding.empty-world.admitted',
    'binding.empty-world.reply',
    'binding.empty-world.context',
    'binding.empty-world.protectedTop',
    'binding.empty-world.sealedSeven',
    'binding.empty-world.failedOriginRead',
    'binding.empty-world.misflagged-initial',
    'binding.empty-world.loader-missing',
    'binding.empty-world.unparseable-root',
    'binding.empty-world.unobserved',
    'binding.empty-world.next-commit',
    'binding.empty-world.stale-unique',
    'binding.empty-world.stale-loader',
    'binding.empty-world.shadow',
  ])
    assert.ok(ids.has(id), id);
  assert.ok(empty.some((row) => isDeepStrictEqual(row.expect, allow('emulateBinding'))));
  assert.ok(empty.some((row) => isDeepStrictEqual(row.expect, allow('ack'))));
});

test('empty and absent world names agree on every page and binding proof, and named worlds keep their gate', () => {
  assert.ok(bindingProofs.length >= 10, bindingProofs.join(' '));
  const shapes = [{}, { executionContextId: 4 }, { executionContextId: 7 }];
  let admitted = 0;
  for (const [name, e] of Object.entries({ wasm, js: bindings.js }))
    for (const [pageId, page] of Object.entries(vectors.pages))
      for (const proof of [...bindingProofs, 'document-lock'])
        for (const shape of shapes) {
          const f = {
            method: 'Runtime.addBinding',
            page,
            addressed: vectors.proofs[proof],
            params: { name: 'sample', ...shape },
          };
          let base;
          try {
            base = e.command(f);
          } catch {
            continue;
          }
          const at = `${name} ${pageId} ${proof} ${JSON.stringify(shape)}`;
          const refused = base.action === 'refuse' ? base : refuse;
          if (base.action === 'allow') admitted++;
          assert.deepEqual(e.command({ ...f, params: { ...f.params, [world]: '' } }), base, at);
          const named = e.command({ ...f, params: { ...f.params, [world]: 'utility' } });
          assert.deepEqual(named, shape.executionContextId ? refused : base, at);
          assert.deepEqual(
            e.command({ ...f, params: { ...f.params, [world]: null } }),
            refused,
            at
          );
        }
  assert.ok(admitted > 0);
});

const real = (op, f) => wasm[op](f);
const emptyIn = (f) => f.method === 'Runtime.addBinding' && f.params[world] === '';
const fresh = (f) => ({
  ...f.addressed,
  bindingNameCheck: {
    ...Object.fromEntries(
      ['sessionId', 'revision', 'frameId', 'loaderId', 'uniqueId'].map((k) => [
        k,
        f.addressed?.realm?.[k],
      ])
    ),
    name: f.params.name,
    absent: true,
  },
});
const mutants = {
  'an empty world name refused, as in 1.84.4': (op, f) => (emptyIn(f) ? refuse : real(op, f)),
  'an empty world name read as a named world': (op, f) =>
    real(op, emptyIn(f) ? { ...f, params: { ...f.params, [world]: 'utility' } } : f),
  'an empty world name admitted in any document': (op, f) =>
    emptyIn(f) && op === 'command'
      ? allow(f.params.executionContextId ? 'ack' : 'emulateBinding')
      : real(op, f),
  'an empty world name admitted with a stale or missing name proof': (op, f) =>
    real(op, emptyIn(f) ? { ...f, addressed: fresh(f) } : f),
  'an empty world name forwarded as a target-wide registration': (op, f) =>
    emptyIn(f) && op === 'command' && !f.params.executionContextId
      ? { action: 'allow' }
      : real(op, f),
  'any world name that is not a nonempty string read as absent': (op, f) =>
    real(
      op,
      f.method === 'Runtime.addBinding' && typeof f.params[world] !== 'string'
        ? { ...f, params: withoutWorld(f.params) }
        : f
    ),
  'an empty world name dropped from Runtime.removeBinding as well': (op, f) =>
    real(
      op,
      f.method === 'Runtime.removeBinding' && f.params[world] === ''
        ? { ...f, params: withoutWorld(f.params) }
        : f
    ),
};

test('the world-name rows hold for the shipped engine', () => {
  for (const row of rows) assert.deepEqual(real(row.op, facts(row)), row.expect, row.id);
});

for (const [name, mutant] of Object.entries(mutants))
  test(`mutant ${name} fails the world-name rows`, () => {
    assert.ok(
      rows.some((row) => !isDeepStrictEqual(mutant(row.op, facts(row)), row.expect)),
      name
    );
  });
