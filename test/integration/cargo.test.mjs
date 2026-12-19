import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('the crate tests pass with every feature on the locked dependencies', () => {
  const run = spawnSync('cargo', ['test', '--locked', '--all-features'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  assert.equal(run.status, 0, output.slice(-20000));
  const passed = [...output.matchAll(/^test result: ok\. (\d+) passed; 0 failed/gm)].reduce(
    (sum, match) => sum + Number(match[1]),
    0
  );
  assert.ok(passed > 0, 'no Rust test ran');
  assert.doesNotMatch(output, /^test result: FAILED/m);
});

test('the native cache-name vectors reject unchecked reply projectors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-name-mutants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const part of [
    ...globSync('*.json', { cwd: root }),
    'Cargo.toml',
    'Cargo.lock',
    'rust-toolchain.toml',
    'src',
    'schema',
    ...globSync('*-wasm', { cwd: root }),
    'test/integration',
  ]) {
    cpSync(join(root, part), join(dir, part), { recursive: true });
  }
  const path = join(dir, 'src/engine/delivery.rs');
  const source = readFileSync(path, 'utf8');
  const project = '.filter_map(|cache| self.cache_entry(cache, scope))';
  const mutants = [
    [project, '.cloned()', 'cacheNames.origin-rejects-partition'],
    [
      project,
      '.filter_map(|cache| fields(cache, "cacheId securityOrigin storageKey storageBucket? cacheName"))',
      'cacheNames.origin-rejects-partition',
    ],
    [
      'Some(expected) => key == expected,',
      'Some(_) => true,',
      'cacheNames.exact-partition-and-origin',
    ],
  ];
  for (const [from, to, id] of mutants) {
    assert.equal(source.split(from).length, 2, from);
    writeFileSync(path, source.replace(from, to));
    const run = spawnSync(
      'cargo',
      [
        'test',
        '--locked',
        '--all-features',
        '--test',
        'engine',
        'mixed_page_vectors_run_through_native_decisions',
        '--',
        '--exact',
      ],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') } }
    );
    const output = run.stdout + run.stderr;
    assert.equal(run.status, 101, output);
    assert.ok(output.includes('assertion `left == right` failed: ' + JSON.stringify(id)), output);
  }
});

test('the engine feature requires the IDNA crates and data versions Cargo.lock pins', () => {
  const manifest = readFileSync(join(root, 'Cargo.toml'), 'utf8');
  const lock = readFileSync(join(root, 'Cargo.lock'), 'utf8');
  const engine = /^engine = \[(.*)\]$/m.exec(manifest)?.[1] ?? '';
  for (const name of ['idna_adapter', 'icu_normalizer', 'icu_properties']) {
    const floor = new RegExp(`^${name} = \\{ version = "([0-9.]+)"`, 'm').exec(manifest)?.[1];
    const locked = new RegExp(`^name = "${name}"\\nversion = "([0-9.]+)"`, 'm').exec(lock)?.[1];
    assert.ok(engine.includes(`"dep:${name}"`), name);
    assert.ok(floor && locked, name);
    assert.equal(locked.split('.').slice(0, floor.split('.').length).join('.'), floor, name);
  }
});
