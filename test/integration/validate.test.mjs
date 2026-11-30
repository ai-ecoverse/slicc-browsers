import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });

test('every data file passes its schema and the rules a schema cannot express', () => {
  const run = node('scripts/validate.mjs');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^validate: PASS catalog\.json \(\d+ browsers\), \d+ corpus cases, /m);
});

test('cookie decision validation rejects drift, duplicate input sets and a missing suite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cookie-decisions-'));
  try {
    await cp(join(root, 'scripts'), join(directory, 'scripts'), { recursive: true });
    for (const path of [
      'schema',
      'corpus',
      'node_modules',
      'catalog.json',
      'corpus.json',
      'guard-vectors.json',
      'debugger-stage1.json',
      'protected.mjs',
      'seven.mjs',
      'extension-frames-rules.mjs',
      'extension-frame.mjs',
    ])
      await symlink(join(root, path), join(directory, path));
    const v = JSON.parse(await readFile(join(root, 'protected.json'), 'utf8'));
    for (const [rows, error] of [
      [
        v.cookieDecisions.map((r, i) => (i ? r : { ...r, decision: 'hide' })),
        /expected hide, got pass/,
      ],
      [[...v.cookieDecisions, v.cookieDecisions[0]], /duplicate cookieDecisions input/],
      [
        v.cookieDecisions.map((r, i) => (i === 1 ? { ...r, name: v.cookieDecisions[0].name } : r)),
        /duplicate cookie decision name/,
      ],
      [[], /missing cookieDecisions/],
    ]) {
      await writeFile(
        join(directory, 'protected.json'),
        JSON.stringify({ ...v, cookieDecisions: rows })
      );
      const result = node(join(directory, 'scripts/validate.mjs'));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('corpus.json is the bundle of corpus/', () => {
  const run = node('scripts/corpus.mjs', '--check');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^corpus: PASS \d+ cases\n$/);
});
