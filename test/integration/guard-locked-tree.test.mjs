import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const released = [
  'document-lock.tree.ordinary.frame',
  'document-lock.tree.ordinary.resource',
  'document-lock.tree.ordinary.error-child',
  'document-lock.tree.ordinary.foreign-parent',
  'document-lock.tree.ordinary.seed',
  'document-lock.tree.redacted.protected-resource',
];
const extensionTest = 'a_locked_extension_root_keeps_its_seal_when_the_catalog_does_not_protect_it';
const holdTest = 'a_locked_tree_keeps_its_seal_while_any_sign_in_hold_fact_is_not_false';
const custom = { [extensionTest]: 'locked extension root', [holdTest]: 'held tab' };
const mutants = [
  [
    'src/engine/reply.rs',
    'placed.class.sealed && !(self.release && placed.locked_ordinary)',
    'placed.class.sealed',
    released,
  ],
  [
    'src/engine/reply.rs',
    '!(self.release && placed.locked_ordinary)',
    '!placed.locked_ordinary',
    ['document-lock.tree.sealed.unobserved', 'document-lock.only-root-sealed'],
  ],
  [
    'src/engine/reply.rs',
    '} else if self.sealed(placed) {',
    '} else if placed.class.sealed {',
    ['document-lock.tree.ordinary.frame', 'document-lock.tree.ordinary.seed'],
  ],
  [
    'src/engine/reply.rs',
    'if self.root_sealed()',
    'if self.page.root_sealed()',
    ['document-lock.tree.ordinary.frame', 'document-lock.tree.ordinary.resource'],
  ],
  [
    'src/engine/reply.rs',
    'placed.class.protected || self.sealed(placed) {',
    'placed.class.protected || placed.class.sealed {',
    [
      'document-lock.tree.ordinary.resource',
      'document-lock.tree.ordinary.seed',
      'document-lock.tree.redacted.protected-resource',
    ],
  ],
  [
    'src/engine/page.rs',
    '&& origin_read != OriginRead::Failed\n',
    '',
    ['document-lock.tree.sealed.failed-origin-read'],
  ],
  [
    'src/engine/page.rs',
    '&& f.url != self.rules().error_page.url\n',
    '',
    [
      'document-lock.tree.sealed.ordinary-error-root',
      'document-lock.tree.sealed.unmeasured-error-root',
    ],
  ],
  [
    'src/engine/page.rs',
    '&& (class.origin.is_some() || !self.inheriting(&f.url))',
    '',
    ['document-lock.tree.sealed.unknown-origin'],
  ],
  ['src/engine/page.rs', '&& !extension\n', '', [extensionTest]],
  [
    'src/engine/reply.rs',
    '.get("signInHold")',
    '.get("signInHeld")',
    [
      'document-lock.tree.sealed.sign-in-hold.frame',
      'document-lock.tree.sealed.sign-in-hold.resource',
    ],
  ],
  [
    'src/engine/reply.rs',
    '.is_none_or(|v| *v == false)',
    '.is_none()',
    ['document-lock.tree.ordinary.unheld'],
  ],
  ['src/engine/reply.rs', '*v == false', '*v != true', [holdTest]],
];

test('the native locked tree rows reject each mutant of the locked root release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'locked-tree-mutants-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const part of [
    ...globSync('*.json', { cwd: root }),
    'src',
    'schema',
    ...globSync('*-wasm', { cwd: root }),
    'test/integration',
    'Cargo.toml',
    'Cargo.lock',
    'rust-toolchain.toml',
  ]) {
    cpSync(join(root, part), join(dir, part), { recursive: true });
  }
  const harness = join(dir, 'test/integration/engine.rs');
  const testSource = readFileSync(harness, 'utf8');
  const eachRow = 'for row in v["rows"].as_array().unwrap() {';
  assert.equal(testSource.split(eachRow).length, 2);
  writeFileSync(
    harness,
    testSource.replace(
      eachRow,
      eachRow + 'if row["id"] != std::env::var("LOCKED_TREE_ROW").unwrap() { continue; }'
    )
  );
  for (const [file, from, to, rows] of mutants) {
    const path = join(dir, file);
    const source = readFileSync(path, 'utf8');
    assert.equal(source.split(from).length, 2, from);
    writeFileSync(path, source.replace(from, to));
    for (const id of rows) {
      const named = custom[id];
      const run = spawnSync(
        'cargo',
        [
          'test',
          '--locked',
          '--all-features',
          '--test',
          'engine',
          named ? id : 'mixed_page_vectors_run_through_native_decisions',
          '--',
          '--exact',
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target'), LOCKED_TREE_ROW: id },
        }
      );
      const output = run.stdout + run.stderr;
      assert.equal(run.status, 101, id + '\n' + output);
      assert.ok(
        output.includes('assertion `left == right` failed: ' + (named ?? JSON.stringify(id))),
        id + '\n' + output
      );
    }
    writeFileSync(path, source);
  }
});
