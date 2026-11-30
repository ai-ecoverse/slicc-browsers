import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

test('a compatible nonempty consumer list is not valid in the shipped catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-validation-'));
  try {
    await cp(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true });
    for (const f of await readdir(root))
      if (
        (f.endsWith('.mjs') ||
          f.endsWith('.json') ||
          ['schema', 'corpus', 'node_modules'].includes(f)) &&
        f !== 'catalog.json'
      )
        await symlink(join(root, f), join(dir, f));
    const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
    catalog.credentialOrigins.origins = ['https://signin.example.test'];
    await writeFile(join(dir, 'catalog.json'), JSON.stringify(catalog));
    const run = node(join(dir, 'scripts/validate.mjs'));
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), 'catalog.json: shipped credential origins must be empty');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('corpus.json is the bundle of corpus/', () => {
  const run = node('scripts/corpus.mjs', '--check');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^corpus: PASS \d+ cases\n$/);
});
