import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import { run } from '../../guard-runner.mjs';

const vectors = JSON.parse(
  await readFile(new URL('../../guard-vectors.json', import.meta.url), 'utf8')
);
const schema = JSON.parse(
  await readFile(new URL('../../schema/guard-vectors.schema.json', import.meta.url), 'utf8')
);
const validate = new Ajv2020({
  strict: true,
  strictRequired: false,
  allowUnionTypes: true,
}).compile(schema);

test('the exported schema requires observations, live checks and their observer kinds', () => {
  assert.equal(validate(vectors), true);
  const row = vectors.vectors.find((v) => v.kind === 'cdp');
  const name = Object.keys(row.observe)[0];
  const chain = structuredClone(vectors);
  const withHop = chain.vectors.find((v) => v.observe?.hopped);
  for (const step of [...withHop.setup, ...withHop.trigger]) delete step.hops;
  assert.equal(validate(chain), false);
  for (const mutate of [
    (v) => {
      v.liveCheck = { executed: 'trigger', observer: 'client' };
    },
    (v) => {
      v.liveCheck = { live: true, observer: 'unguarded' };
    },
    (v) => {
      v.liveCheck = { header: 'x-test', on: 'control', observer: 'fixture' };
    },
    (v) => {
      v.liveCheck = { any: [{ executed: 'trigger', observer: 'client' }], observer: 'client' };
    },
    (v) => {
      delete v.observe[name].check;
    },
    (v) => {
      delete v.liveCheck;
    },
    (v) => {
      delete v.observe[name].check.observer;
    },
    (v) => {
      v.observe[name].check = { beacon: '{target}', observer: 'client' };
    },
    (v) => {
      v.observe[name].check = { title: 'doc', via: 'unguarded', observer: 'fixture' };
    },
  ]) {
    const copy = structuredClone(vectors);
    mutate(copy.vectors.find((v) => v.id === row.id));
    assert.equal(validate(copy), false);
  }
});

test('auth refusal patterns are declared and malformed observation patterns fail validation', async () => {
  const auth = vectors.vectors.find((v) => v.id === 'C5.auth');
  assert.equal(auth.observe.refused.check.refusal.match, '^slicc: refused');
  const invalid = structuredClone(vectors);
  invalid.vectors.find((v) => v.id === auth.id).observe.refused.check.refusal = {};
  assert.equal(validate(invalid), false);
  const root = new URL('../../', import.meta.url);
  const directory = await mkdtemp(join(tmpdir(), 'guard-validation-'));
  try {
    const { files } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
    for (const name of ['scripts', 'corpus', ...files])
      await cp(new URL(name, root), join(directory, name), { recursive: true });
    await symlink(new URL('node_modules', root).pathname, join(directory, 'node_modules'));
    const vectorPath = join(directory, 'guard-vectors.json');
    const runValidator = () =>
      promisify(execFile)(process.execPath, [join(directory, 'scripts/validate.mjs')]);
    assert.match((await runValidator()).stdout, /^validate: PASS catalog[.]json/m);
    const malformed = structuredClone(vectors);
    malformed.vectors.find((v) => v.id === auth.id).observe.refused.check.refusal.match = '[';
    await writeFile(vectorPath, JSON.stringify(malformed));
    await assert.rejects(runValidator(), (error) => {
      assert.equal(error.code, 1);
      assert.equal(
        error.stderr.trim(),
        'guard-vectors.json: C5.auth: observation refusal.match does not compile'
      );
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a caller without the declared observer cannot obtain passing results', async () => {
  const selected = {
    ...vectors,
    vectors: vectors.vectors.filter((v) => ['C5.document', 'C6.getCookies'].includes(v.id)),
  };
  const targets = Object.fromEntries(
    ['ordinary', 'ordinary-same-site', 'seven', 'vault', 'vault-x', 'preview', 'own', 'client'].map(
      (name) => [name, `http://${name}.test`]
    )
  );
  const execution = await run(selected, { fixture: { log: () => [] }, variant: 'prompt', targets });
  assert(execution.results.every((row) => row.control === 'skip' && row.guarded === 'skip'));
  assert.equal(execution.summary().pass, false);
  assert.equal(execution.summary().observerSkipped, execution.results.length);
  assert(execution.results.every((row) => row.reason === 'not-supported:unguarded-observer'));
});

test('the exported schema and runner validate exact and alternative blocked URLs', async () => {
  for (const observer of ['client', 'unguarded']) {
    for (const blocked of [
      { url: '{target}/doc?n={tag}' },
      {
        url: { hops: [{ origin: '{ordinary}', code: 302 }], to: '{target}/doc?n={tag}', index: 0 },
      },
      {
        anyOf: [
          { hops: [{ origin: '{ordinary}', code: 302 }], to: '{target}/doc?n={tag}' },
          '{target}/doc?n={tag}',
        ],
      },
    ]) {
      const copy = structuredClone(vectors);
      copy.vectors[0].liveCheck = { blocked, observer };
      assert.equal(validate(copy), true, JSON.stringify(validate.errors));
    }
    for (const blocked of [{}, { anyOf: [] }, { anyOf: 'url' }, { url: 'url', anyOf: ['url'] }]) {
      const copy = structuredClone(vectors);
      copy.vectors[0].liveCheck = { blocked, observer };
      assert.equal(validate(copy), false);
      await assert.rejects(
        run(copy, { fixture: { log: () => [] } }),
        /blocked needs exactly one url or nonempty anyOf/
      );
    }
  }
});
