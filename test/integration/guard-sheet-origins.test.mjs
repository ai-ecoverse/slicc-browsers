import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sheets = 'src/engine/sheet_urls.rs';
const reply = 'src/engine/reply.rs';
const event = 'src/engine/event.rs';
const mutants = [
  [
    sheets,
    'key.to_ascii_lowercase().ends_with("url")',
    'key == "sourceURL" || key == "sourceMapURL"',
    ['sheet-origin.other-url-field'],
  ],
  [
    sheets,
    '.is_none_or(|u| self.url(u.as_str()))',
    '.is_some_and(|u| self.url(u.as_str()))',
    ['sheet-origin.map-unresolvable'],
  ],
  [
    sheets,
    'Url::parse("https://ordinary.invalid/")',
    'Url::parse("about:blank")',
    ['sheet-origin.map-ordinary', 'sheet-origin.opaque-child.box-ordinary-map'],
  ],
  [
    sheets,
    'if !url_field(key) || !(all || self.protected_reference(text)) {',
    'if !url_field(key) || !all {',
    ['sheet-origin.media-queries'],
  ],
  [
    sheets,
    'if !url_field(key) || !(all || self.protected_reference(text)) {',
    'if !url_field(key) || !self.protected_reference(text) {',
    ['sheet-origin.initial-query', 'sheet-origin.matched-styles'],
  ],
  [
    sheets,
    'if !url_field(key) || !(all || self.protected_reference(text)) {',
    'if !(all || self.protected_reference(text)) {',
    ['sheet-origin.final-query'],
  ],
  [sheets, 'if key == "sourceMapURL" {', 'if key == "sourceMap" {', ['sheet-origin.map-absolute']],
  [
    sheets,
    'self.url_class(text).origin.unwrap_or_default()',
    'String::new()',
    ['sheet-origin.final-query', 'protected-sheet.own-vault'],
  ],
  [
    sheets,
    '.any(|u| Url::parse(u).is_ok() && engine.url(u))',
    '.any(|u| engine.url(u))',
    ['sheet-origin.annotated-relative-ordinary'],
  ],
  [
    sheets,
    '[text(receipt, "sourceURL"), text(receipt, "finalURL")]',
    '[text(receipt, "sourceURL"), None]',
    ['sheet-origin.initial-query', 'protected-sheet.final-vault'],
  ],
  [
    sheets,
    '[text(receipt, "sourceURL"), text(receipt, "finalURL")]',
    '[None, text(receipt, "finalURL")]',
    ['protected-sheet.own-vault', 'sheet-origin.blob-fragment'],
  ],
  [sheets, '(receipt.get("finalURL").is_none()', '(true', ['resource.redirect-ordinary.sheet']],
  [sheets, '&& receipt["redirected"] == true', '', ['sheet-origin.map-ordinary']],
  [sheets, '&& receipt["isInline"] != true', '', ['sheet-origin.inline-redirected']],
  [
    sheets,
    '&& receipt.get("hasSourceURL").is_none_or(|v| v == false))',
    ')',
    ['sheet-origin.annotated-redirect-unknown', 'annotated-sheet.annotated-redirected'],
  ],
  [
    sheets,
    '[text(header, "sourceMapURL"), text(receipt, "sourceMapURL")]',
    '[None, text(receipt, "sourceMapURL")]',
    ['sheet-origin.map-scheme-relative', 'sheet-origin.opaque-child.box-map'],
  ],
  [
    sheets,
    '[text(header, "sourceMapURL"), text(receipt, "sourceMapURL")]',
    '[text(header, "sourceMapURL"), None]',
    ['sheet-origin.map-receipt'],
  ],
  [
    sheets,
    '(out != *p).then_some(out)',
    'Some(out)',
    ['realm.sheet.empty-final', 'client-sheet.inspector-redirected'],
  ],
  [
    sheets,
    'if !self.sheet_cut(',
    'if self.sheet_cut(',
    ['protected-sheet.own-vault', 'sheet-origin.ordinary'],
  ],
  [
    sheets,
    'text(params, "styleSheetId").map(str::to_owned)',
    'None::<String>',
    ['sheet-origin.set-text'],
  ],
  [sheets, 'if depth > 64 {', 'if depth > 640 {', ['sheet-origin.deep']],
  [
    sheets,
    'self.sheet_cut(receipt, receipt)',
    'false',
    ['sheet-origin.matched-styles', 'sheet-origin.media-queries'],
  ],
  [
    sheets,
    'todo.extend(map.values_mut().map(|v| (v, None, depth + 1)));',
    '',
    ['sheet-origin.matched-styles'],
  ],
  [
    sheets,
    'todo.extend(items.iter_mut().map(|v| (v, None, depth + 1)));',
    '',
    ['sheet-origin.matched-styles', 'sheet-origin.media-queries'],
  ],
  [
    reply,
    'if !mixed && facts.method.starts_with("CSS.") {',
    'if false {',
    ['sheet-origin.matched-styles', 'sheet-origin.deep'],
  ],
  [
    reply,
    'if n.get("resources")',
    'if false && n.get("resources")',
    ['sheet-origin.resource-tree'],
  ],
  [
    reply,
    '.is_none_or(|u| self.url(u))',
    '.is_some_and(|u| self.url(u))',
    ['sheet-origin.resource-tree-unnamed'],
  ],
  [
    event,
    '.sheet_event(p)',
    '.sheet_event(&Value::Null)',
    ['protected-sheet.own-vault', 'sheet-origin.final-query'],
  ],
];

test('the style sheet origin rows distinguish each rule', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sheet-origin-mutants-'));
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
      eachRow + 'if row["id"] != std::env::var("SHEET_ROW").unwrap() { continue; }'
    )
  );
  const run = (id) =>
    spawnSync(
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
        env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target'), SHEET_ROW: id },
      }
    );
  const ids = [...new Set(mutants.flatMap(([, , , rows]) => rows))];
  for (const id of ids) {
    const clean = run(id);
    assert.equal(clean.status, 0, id + '\n' + clean.stdout + clean.stderr);
  }
  for (const [path, from, to, rows] of mutants) {
    const file = join(dir, path);
    const source = readFileSync(file, 'utf8');
    assert.equal(source.split(from).length, 2, from);
    writeFileSync(file, source.replace(from, to));
    try {
      for (const id of rows) {
        const mutated = run(id);
        const output = mutated.stdout + mutated.stderr;
        assert.equal(mutated.status, 101, id + '\n' + output);
        assert.ok(
          output.includes('assertion `left == right` failed: ' + JSON.stringify(id)),
          from + ' ' + id + '\n' + output
        );
      }
    } finally {
      writeFileSync(file, source);
    }
  }
});
