import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const mutants = [
  [
    'self.final_resource(r, "embedderName", inline)',
    'self.final_resource(r, "embedderName", false)',
    ['script.document', 'parsed.document', 'Profiler.takePreciseCoverage'],
  ],
  [
    'self.final_resource(r, "embedderName", inline)',
    'self.final_resource(r, "embedderName", r["embedderName"] == document)',
    ['script.fetched-document'],
  ],
  ['proof["scriptRequestObserved"] == false', 'true', ['script.script-request']],
  [
    'proof["scriptRequestObserved"] == false',
    'proof["scriptRequestObserved"] != true',
    ['script.unknown-request'],
  ],
  ['proof["networkFromBeforeCommit"] == true', 'true', ['script.late-observer']],
  ['same(proof, r, k)', 'true', ['script.old-loader']],
  ['proof["documentURL"] == document', 'true', ['script.other-document']],
  ['r["embedderName"] == document', 'r["url"] == document', ['script.display-document']],
  ['"data" => true', '"data" => false', ['script.data', 'sheet.data']],
  [
    'origin.is_tuple() && !self.engine.url(&origin.ascii_serialization())',
    'false',
    ['script.blob', 'sheet.blob'],
  ],
  [
    'let parsed = url::Url::parse(source);',
    'if source.starts_with("blob:") { return true; } let parsed = url::Url::parse(source);',
    ['script.protected-blob', 'sheet.protected-blob'],
  ],
  ['origin.is_tuple() &&', '', ['script.opaque-blob']],
  ['|| source.is_empty()', '', ['sheet.constructed', 'CSS.takeCoverageDelta']],
  [
    'self.final_resource(r, "sourceURL", false)',
    'self.final_resource(r, "sourceURL", true)',
    ['sheet.linked'],
  ],
  ['r[field].as_str() else', 'r[field].as_str().or(Some("")) else', ['sheet.absent']],
  ['r.get("hasSourceURL").is_none_or(|v| v == false)', 'true', ['sheet.annotated-data']],
  [
    'Some(url) => self.real_url(url, false)',
    'Some(_) => true',
    ['script.final-document', 'sheet.empty-final'],
  ],
  [
    'None if r.get("redirected").is_some()',
    'None if r["redirected"] == false',
    ['script.redirect-document'],
  ],
];

test('the native resource rows distinguish each proof rule', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'resource-proof-mutants-'));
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
      eachRow + 'if row["id"] != std::env::var("RESOURCE_ROW").unwrap() { continue; }'
    )
  );
  const file = join(dir, 'src/engine/client_tools.rs');
  const source = readFileSync(file, 'utf8');
  for (const [from, to, rows] of mutants) {
    assert.equal(source.split(from).length, 2, from);
    writeFileSync(file, source.replace(from, to));
    for (const name of rows) {
      const id = 'realm.' + name;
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
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target'), RESOURCE_ROW: id },
        }
      );
      const output = run.stdout + run.stderr;
      assert.equal(run.status, 101, id + '\n' + output);
      assert.ok(
        output.includes('assertion `left == right` failed: ' + JSON.stringify(id)),
        id + '\n' + output
      );
    }
  }
});
