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
    'self.final_resource(r, "embedderName", inline, assessed)',
    'self.final_resource(r, "embedderName", false, assessed)',
    ['script.document', 'parsed.document', 'Profiler.takePreciseCoverage'],
  ],
  [
    'self.final_resource(r, "embedderName", inline, assessed)',
    'self.final_resource(r, "embedderName", self.committed_url(r).is_some_and(|url| r["embedderName"] == url), assessed)',
    ['script.fetched-document'],
  ],
  [
    'proof["scriptRequestObserved"] == false',
    'true',
    ['script.script-request', 'script.late-request-release'],
  ],
  [
    'proof["scriptRequestObserved"] == false',
    'proof["scriptRequestObserved"] != true',
    ['script.unknown-request'],
  ],
  ['proof["networkFromBeforeCommit"] == true', 'true', ['script.late-observer']],
  ...Object.entries({
    sessionId: 'old-session',
    revision: 'old-revision',
    frameId: 'other-frame',
    loaderId: 'old-loader',
  }).map(([key, row]) => [
    'same(proof, r, k)',
    '*k == ' + JSON.stringify(key) + ' || same(proof, r, k)',
    ['script.' + row],
  ]),
  [
    "document.split_once('#').map_or(document, |(url, _)| url)",
    'document',
    ['script.committed-fragment'],
  ],
  [
    'self.committed_url(r).is_some_and',
    'self.owner(r).map(|owner| owner.facts.url.as_str()).is_some_and',
    [
      'history.push-state.command',
      'history.push-state.source',
      'history.push-state.coverage',
      'history.replace-state.command',
      'history.replace-state.source',
      'history.replace-state.coverage',
      'history.changed-commit.command',
      'history.changed-commit.coverage',
    ],
  ],
  ['!same(commit, r, "sessionId")', 'false', ['history.other-session.command']],
  ['!same(commit, r, "loaderId")', 'false', ['history.prior-loader.command']],
  [
    '.get(text(r, "frameId")?)?',
    '.as_object()?.values().next()?',
    ['history.commit-on-other-frame.command'],
  ],
  [
    'self.committed_url(r).is_some_and',
    'self.committed_url(r).or_else(|| text(proof, "documentURL")).is_some_and',
    ['history.no-commit.command'],
  ],
  ['proof["documentURL"] == document', 'true', ['script.other-document']],
  ['r["embedderName"] == document', 'r["url"] == document', ['script.display-document']],
  ['r["embedderName"] == document', 'true', ['script.after-push-state']],
  ['field == "embedderName"', 'false', ['script.data']],
  ['r["ownerNode"].as_u64().is_some_and(|id| id > 0)', 'false', ['sheet.data-link']],
  [
    'r["ownerNode"].as_u64().is_some_and(|id| id > 0)',
    'true',
    ['sheet.imported-data', 'CSS.takeCoverageDelta'],
  ],
  ['h.get("ownerNode") == Some(node)', 'true', ['sheet.unmatched-owner-node']],
  [
    'origin.is_tuple() && shown(&origin.ascii_serialization())',
    'origin.is_tuple()',
    ['custom-catalog'],
  ],
  [
    'origin.is_tuple() && shown(&origin.ascii_serialization())',
    'false',
    ['script.blob', 'sheet.blob', 'sheet.protected-blob'],
  ],
  [
    '|o: &str| self.engine.shown_resource(o, sheet)',
    '|o: &str| self.engine.shown_resource(o, false)',
    ['sheet.protected-blob'],
  ],
  [
    'let parsed = url::Url::parse(source);',
    'if source.starts_with("blob:") { return true; } let parsed = url::Url::parse(source);',
    ['script.protected-blob', 'protected-sheet.blob-extension'],
  ],
  ['origin.is_tuple() &&', '', ['script.opaque-blob']],
  ['|| source.is_empty()', '', ['sheet.constructed', 'CSS.takeCoverageDelta']],
  [
    'self.final_resource(r, "sourceURL", false, assessed)',
    'self.final_resource(r, "sourceURL", true, assessed)',
    ['sheet.linked'],
  ],
  ['r[field].as_str() else', 'r[field].as_str().or(Some("")) else', ['sheet.absent']],
  ['r.get("hasSourceURL").is_none_or(|v| v == false)', 'true', ['sheet.annotated-flag']],
  ['r["hasSourceURL"] == true', 'false', ['sheet.annotated-data']],
  ['r["hasSourceURL"] == true', 'r.get("hasSourceURL").is_some()', ['sheet.annotated-flag']],
  ['r["isInline"] == false', 'true', ['sheet.annotated-inline-flag']],
  [
    '.is_none_or(|u| self.real_url(u, false, true))',
    '.is_none_or(|_| true)',
    ['protected-sheet.annotated-final-extension'],
  ],
  [
    '.is_none_or(|u| self.real_url(u, false, true))',
    '.is_none_or(|u| self.real_url(u, false, false))',
    ['sheet.annotated-protected-final'],
  ],
  [
    'Some(url) => self.real_url(url, false, sheet)',
    'Some(_) => true',
    ['script.final-document', 'protected-sheet.final-extension'],
  ],
  [
    'Some(url) => self.real_url(url, false, sheet)',
    'Some(url) => self.real_url(url, false, false)',
    ['sheet.empty-final', 'protected-sheet.final-vault'],
  ],
  [
    'r["redirected"] == false || sheet && r["redirected"] == true',
    'r["redirected"] == false',
    ['protected-sheet.redirect-unknown'],
  ],
  [
    'r["redirected"] == false || sheet && r["redirected"] == true',
    'r["redirected"] == false || sheet',
    ['protected-sheet.redirected-string'],
  ],
  [
    'r["redirected"] == false || sheet && r["redirected"] == true',
    'r["redirected"] == false || r["redirected"] == true',
    ['script.redirect-document', 'protected-sheet.script-redirect-unknown.parsed'],
  ],
  [
    'let sheet = field == "sourceURL";',
    'let sheet = true;',
    ['protected-sheet.script-vault.parsed'],
  ],
  ['let sheet = field == "sourceURL";', 'let sheet = false;', ['protected-sheet.own-vault']],
  [
    '(parsed.is_err() || !self.engine.shown_resource(source, sheet))',
    '(parsed.is_err() || self.engine.url(source))',
    ['protected-sheet.own-vault', 'protected-sheet.blob-vault'],
  ],
  [
    'sheet && matches!(class.role, Role::Seven | Role::Slicc | Role::Extra)',
    'sheet',
    ['protected-sheet.own-extension', 'protected-sheet.own-browser', 'protected-sheet.own-file'],
  ],
  [
    'sheet && matches!(class.role, Role::Seven | Role::Slicc | Role::Extra)',
    'sheet && matches!(class.role, Role::Slicc | Role::Extra)',
    ['protected-sheet.own-seven', 'protected-sheet.final-seven'],
  ],
  [
    'sheet && matches!(class.role, Role::Seven | Role::Slicc | Role::Extra)',
    'sheet && matches!(class.role, Role::Seven | Role::Extra)',
    ['protected-sheet.own-vault', 'protected-sheet.final-vault'],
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
      const custom = name === 'custom-catalog';
      const id = name.startsWith('protected-sheet.') ? name : 'realm.' + name;
      const run = spawnSync(
        'cargo',
        [
          'test',
          '--locked',
          '--all-features',
          '--test',
          'engine',
          custom
            ? 'blob_resources_check_the_tuple_origin_without_catalog_unwrapping'
            : 'mixed_page_vectors_run_through_native_decisions',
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
        output.includes(
          'assertion `left == right` failed: ' + (custom ? 'protected-blob' : JSON.stringify(id))
        ),
        id + '\n' + output
      );
    }
  }
});
