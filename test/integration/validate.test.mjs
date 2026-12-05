import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateOrdinaryFixture } from '../../ordinary-fixture-rules.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });

test('every data file passes its schema and the rules a schema cannot express', () => {
  const run = node('scripts/validate.mjs');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^validate: PASS catalog\.json \(\d+ browsers\), \d+ corpus cases, /m);
});

async function validateMutation(change, name = 'catalog.json') {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-validation-'));
  try {
    await cp(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true });
    for (const f of await readdir(root)) {
      if (
        f !== name &&
        (f.endsWith('.mjs') ||
          f.endsWith('.json') ||
          ['schema', 'corpus', 'engine', 'node_modules'].includes(f))
      )
        await symlink(join(root, f), join(dir, f));
    }
    const data = JSON.parse(await readFile(join(root, name), 'utf8'));
    change(data);
    await writeFile(join(dir, name), JSON.stringify(data));
    return node(join(dir, 'scripts/validate.mjs'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the already-ordinary premise cannot silently become a blank setup or spread to a lifetime row', async () => {
  const run = await validateMutation((set) => {
    const get = (mode) => set.vectors.find((v) => v.id === 'C8.failed-child.' + mode);
    [get('properties').setup, get('mid-dom').setup] = [
      get('mid-dom').setup,
      get('properties').setup,
    ];
    const errors = [];
    for (const mode of ['properties', 'mid-dom', 'stock-playwright'])
      validateOrdinaryFixture(get(mode), (e) => errors.push(e));
    assert.deepEqual(
      errors.map((e) => e.split(':')[0]),
      ['C8.failed-child.properties', 'C8.failed-child.mid-dom']
    );
  }, 'guard-vectors.json');
  assert.equal(run.status, 1);
  for (const mode of ['properties', 'mid-dom'])
    assert.ok(
      run.stderr.includes(
        'C8.failed-child.' +
          mode +
          ': ordinary-fixture setup needs its own non-default browser context'
      )
    );
});

test('a compatible nonempty consumer list is not valid in the shipped catalog', async () => {
  const run = await validateMutation((c) => {
    c.credentialOrigins.origins = ['https://signin.example.test'];
  });
  assert.equal(run.status, 1);
  assert.equal(run.stderr.trim(), 'catalog.json: shipped credential origins must be empty');
});

test('the catalog validator rejects unknown, missing, duplicate and malformed refusals', async () => {
  const run = await validateMutation(({ refusals }) => {
    delete refusals['url.history'];
    refusals.unknown = refusals['url.invalid'];
    refusals['engine.failure'] = 'invalid';
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /refusals: property name must be valid/);
  assert.match(run.stderr, /missing refusal url\.history/);
  assert.match(run.stderr, /duplicate refusal text/);
  assert.match(run.stderr, /refusals\/engine\.failure: must match pattern/);
});

test('engine vector IDs are unique and each named partition exists', async () => {
  const run = await validateMutation((v) => {
    v.rows[1].id = v.rows[0].id;
    v.rows[1].page = 'missing';
    v.rows.find((r) => r.op === 'command').addressed = 'missing';
  }, 'engine-vectors.json');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /engine-vectors.json: duplicate row/);
  assert.match(run.stderr, /engine-vectors.json: unknown page missing/);
  assert.match(run.stderr, /engine-vectors.json: unknown proof missing/);
});

test('a retained positive requires an explicit nonzero page generation', async () => {
  const run = await validateMutation(({ pages }) => {
    delete pages['positive-frameTree'].protectedGeneration;
    pages['positive-resourceTree'].protectedGeneration = 0;
  }, 'engine-vectors.json');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /positive-frameTree.*required property 'protectedGeneration'/);
  assert.match(run.stderr, /positive-resourceTree\/protectedGeneration.*must be >= 1/);
});

test('validate checks both missing and spurious unparseable URL flags', async () => {
  const run = await validateMutation((rows) => {
    const spurious = rows.urls.find((row) => !row.unparseable);
    delete rows.urls.find((row) => row.unparseable).unparseable;
    spurious.unparseable = true;
  }, 'protected.json');
  assert.equal(run.status, 1);
  assert.equal(run.stderr.match(/unparseable flag disagrees/g)?.length, 2);
});

test('catalog validation keeps world schemes separate from capture schemes', async () => {
  const run = await validateMutation(({ protectedOrigins: rules }) => {
    rules.extensionWorlds.schemes = ['chrome-extension'];
    rules.extensionFrames.schemes.push('moz-extension');
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /extensionWorlds.schemes must cover/);
  assert.match(run.stderr, /extensionFrames.schemes must stay/);
});

test('shipped sealed rules name content and cannot allow an unreviewed command', async () => {
  const run = await validateMutation(({ protectedOrigins: r }) => {
    r.sealedContent = r.sealedContent.filter((s) => s !== 'Runtime.runScript');
    r.sealedAllowed.push('IO.read', 'Other.inspect');
    r.sealedAllowed = r.sealedAllowed.filter((s) => s !== 'Page.reload');
  });
  assert.match(run.stderr, /missing sealedContent Runtime.runScript/);
  assert.match(run.stderr, /missing sealedAllowed Page.reload/);
  assert.match(run.stderr, /sealedAllowed includes content method IO.read/);
  assert.match(run.stderr, /unknown sealedAllowed Other.inspect/);
});

test('corpus.json is the bundle of corpus/', () => {
  const run = node('scripts/corpus.mjs', '--check');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^corpus: PASS \d+ cases\n$/);
});
