import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sheets = 'src/engine/sheet_urls.rs';
const reply = 'src/engine/reply.rs';
const event = 'src/engine/event.rs';
const network = 'src/engine/network_urls.rs';
const references = 'src/engine/references.rs';
const mutants = [
  [
    references,
    'None if a.host_str() == b.host_str() => {',
    'None if false => {',
    [
      'sheet-form.annotated.scheme-relative',
      'sheet-form.inline.backslash-relative',
      'sheet-form.header-map.tab-newline',
      'sheet-form.media.scheme-relative',
      'sheet-form.request-url.backslash-relative',
      'sheet-form.location.scheme-relative',
    ],
  ],
  [
    references,
    'None if a.host_str() == b.host_str() => {',
    'None if true => {',
    ['sheet-origin.annotated-relative-label'],
  ],
  [
    references,
    'let candidates: Vec<Url> = match Url::parse(value) {',
    'let candidates: Vec<Url> = match Url::parse("") {',
    [
      'sheet-form.annotated.no-slashes',
      'sheet-form.other-field.no-slashes',
      'sheet-form.set-text-map.no-slashes',
      'sheet-form.ordinary-location.no-slashes',
    ],
  ],
  [
    references,
    'Err(_) => match base.and_then(|base| base.join(value).ok()) {',
    'Err(_) => match None::<Url> {',
    ['network-origin.relative-location', 'network-origin.nested-link', 'network-origin.http-base'],
  ],
  [
    references,
    'let hit = candidates.iter().find(|u| self.url_read_only(u.as_str()));',
    'let hit = candidates.iter().find(|u| self.url(u.as_str()));',
    ['network-origin.opaque-blob'],
  ],
  [
    references,
    'protected: hit.is_some(),',
    'protected: true,',
    ['sheet-origin.ordinary', 'network-origin.ordinary'],
  ],
  [
    references,
    '"https://a.ordinary.invalid/",\n    "https://b.ordinary.invalid/",',
    '"https://a.ordinary.invalid/",\n    "https://a.ordinary.invalid/",',
    ['sheet-origin.annotated-relative-label'],
  ],
  [
    references,
    'protected: self.url_read_only(value),',
    'protected: false,',
    ['sheet-origin.map-unresolvable'],
  ],
  [
    references,
    'origin: self.url_class(url.as_str()).origin.unwrap_or_default(),',
    'origin: String::new(),',
    [
      'sheet-form.annotated.scheme-relative',
      'sheet-form.location.backslash',
      'protected-sheet.own-vault',
    ],
  ],
  [
    sheets,
    'let reference = self.reference(text, None);\n            if !(all || reference.protected) {',
    'let reference = self.reference(text, None);\n            if !all {',
    ['sheet-form.media.absolute', 'sheet-form.media.tab-newline', 'sheet-origin.media-queries'],
  ],
  [
    sheets,
    'let reference = self.reference(text, None);\n            if !(all || reference.protected) {',
    'let reference = self.reference(text, None);\n            if !reference.protected {',
    ['sheet-origin.initial-query', 'sheet-origin.matched-styles'],
  ],
  [
    sheets,
    'text(header, "sourceURL"),\n            text(receipt, "sourceURL"),\n            text(receipt, "finalURL"),',
    'text(header, "sourceURL"),\n            text(receipt, "sourceURL"),',
    ['sheet-origin.initial-query', 'protected-sheet.final-vault', 'sheet-form.final.backslash'],
  ],
  [
    sheets,
    'text(header, "sourceURL"),\n            text(receipt, "sourceURL"),\n            text(receipt, "finalURL"),',
    'text(receipt, "finalURL"),',
    ['sheet-origin.blob-fragment'],
  ],
  [
    sheets,
    '.cut_fields(out.get_mut("header")?.as_object_mut()?, cut);',
    '.cut_fields(out.get_mut("header")?.as_object_mut()?, true);',
    ['sheet-form.other-field.relative', 'sheet-origin.ordinary'],
  ],
  [network, '["Network.", "Fetch."', '["Fetch.", "Fetch."', ['network-origin.request']],
  [network, '"Network.", "Fetch.",', '"Network.", "Network.",', ['network-origin.fetch']],
  [network, '"Fetch.", "Audits.",', '"Fetch.", "Fetch.",', ['network-origin.audits']],
  [network, '"Audits.", "Log.",', '"Audits.", "Audits.",', ['network-origin.log']],
  [network, '"Log.", "Console.",', '"Log.", "Log.",', ['network-origin.console']],
  [network, '"Console.", "CSS."]', '"Console.", "Console."]', ['network-origin.font']],
  [
    network,
    ".trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')",
    ".trim_start_matches('\\u{0}')",
    ['network-origin.refresh'],
  ],
  [network, "if value[at..].starts_with([';', ',']) {", 'if false {', ['network-origin.refresh']],
  [
    network,
    '.is_some_and(|k| k.eq_ignore_ascii_case("url"))',
    '.is_some_and(|k| k == "url")',
    ['network-origin.refresh'],
  ],
  [network, 'let eq = skip(at + 3);', 'let eq = at + 3;', ['network-origin.refresh']],
  [network, "rest.trim_end_matches(['\\'', '\"'])", 'rest', ['network-origin.refresh']],
  [network, 'at = token;', 'at = start + 1;', ['network-origin.embedded']],
  [network, '.find(char::is_whitespace)', '.find(delimiter)', ['network-origin.embedded']],
  [
    network,
    "matches!(c, '<' | '>' | '\"' | '\\'')",
    "matches!(c, '<' | '>' | '\\'')",
    ['network-origin.embedded'],
  ],
  [
    network,
    "matches!(c, '<' | '>' | '\"' | '\\'')",
    "matches!(c, '\"' | '\\'')",
    ['network-origin.embedded'],
  ],
  [network, '.find(char::is_whitespace)', '.find(char::is_control)', ['network-origin.backslash']],
  [
    network,
    'text[start..end].trim_end_matches(TRAILING).len()',
    'text[start..end].len()',
    ['network-origin.request', 'network-origin.embedded'],
  ],
  [network, "'>', '\"'", "'\"', '\"'", ['network-origin.nested-link-extra-info']],
  [network, "']', '}'", "']', ']'", ['network-origin.embedded']],
  [network, "',', '.'", "',', ','", ['network-origin.embedded']],
  [network, "matches!(c, b'/' | b'\\\\')", "matches!(c, b'/')", ['network-origin.backslash']],
  [
    network,
    'map.get("name"), map.get("value")',
    'map.get("nameX"), map.get("value")',
    ['network-origin.fetch-link'],
  ],
  [
    network,
    'map.get_mut("requestHeadersText").filter(|_| own)',
    'map.get_mut("requestHeadersText")',
    ['network-origin.nested-link-ordinary'],
  ],
  [network, 'at = close;', 'at = open;', ['network-origin.nested-link']],
  [
    network,
    '.map_or(value.len(), |c| open + c)',
    '.map_or(open, |c| open + c)',
    ['network-origin.nested-link'],
  ],
  [
    network,
    'let skip = value.len() - value.trim_start().len();',
    'let skip = 0;',
    ['network-origin.nested-link'],
  ],
  [network, 'at += line.len();', 'at += 0;', ['network-origin.nested-link']],
  [
    network,
    '(Some(a), Some(b)) if b > a + 1 => vec![(a + 1, b)],',
    '(Some(_), Some(_)) => Vec::new(),',
    ['network-origin.nested-link'],
  ],
  [
    network,
    'map.get_mut("headersText")',
    'map.get_mut("headersTextX")',
    ['network-origin.nested-link'],
  ],
  [
    network,
    '[&str; 4] = ["https:", "http:", "wss:", "ws:"]',
    '[&str; 2] = ["https:", "http:"]',
    ['network-origin.backslash'],
  ],
  [
    network,
    '"https:", "http:", "wss:"',
    '"https:", "https:", "wss:"',
    ['network-origin.backslash'],
  ],
  [
    network,
    'let lower = text.to_ascii_lowercase();',
    'let lower = text.to_owned();',
    ['network-origin.backslash'],
  ],
  [network, 'if self.url_read_only(url) {', 'if self.url(url) {', ['network-origin.unparseable']],
  [
    network,
    '"location" | "content-location" => out.push((0, value.len())),',
    '"content-location" => out.push((0, value.len())),',
    ['network-origin.relative-location'],
  ],
  [network, '"link" => {', '"no-link" => {', ['network-origin.relative-location']],
  [network, '"refresh" => {', '"no-refresh" => {', ['network-origin.relative-location']],
  [network, "rest.trim_start_matches(['\\'', '\"'])", 'rest', ['network-origin.relative-location']],
  [
    network,
    'match name.to_ascii_lowercase().as_str() {',
    'match name {',
    ['network-origin.relative-location'],
  ],
  [
    network,
    'Value::String(text) if hop && key == ":path" => *text = "/".into(),',
    '',
    ['network-origin.h2-path'],
  ],
  [
    network,
    'let hop = authority.is_some_and(|u| self.url_read_only(&u));',
    'let hop = authority.is_some();',
    ['network-origin.h2-ordinary'],
  ],
  [
    network,
    'if let Value::String(text) = item {',
    'if let (Value::String(text), false) = (item, true) {',
    ['network-origin.list'],
  ],
  [
    network,
    'Value::Object(map) if depth < 64 =>',
    'Value::Object(map) if depth < 640 =>',
    ['network-origin.deep'],
  ],
  [
    network,
    '(out != *params).then_some(Event::Rewrite { params: out })',
    'Some(Event::Rewrite { params: out })',
    ['network-origin.ordinary'],
  ],
  [
    event,
    '.network_event(&f.method, cleaned.as_ref().unwrap_or(p))',
    '.network_event("", p)',
    ['network-origin.request', 'network-origin.fetch'],
  ],
  [
    sheets,
    'key.to_ascii_lowercase().ends_with("url")',
    'key == "sourceURL" || key == "sourceMapURL"',
    ['sheet-origin.other-url-field'],
  ],
  [sheets, 'if key == "sourceMapURL" {', 'if key == "sourceMap" {', ['sheet-origin.map-absolute']],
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
    ['sheet-origin.map-scheme-relative', 'sheet-form.header-map.backslash'],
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
    'todo.extend(map.values_mut().map(|v| (v, id.clone(), depth + 1)));',
    '',
    ['sheet-origin.matched-styles'],
  ],
  [
    sheets,
    'todo.extend(items.iter_mut().map(|v| (v, inherited.clone(), depth + 1)));',
    '',
    ['sheet-origin.matched-styles', 'sheet-origin.media-queries'],
  ],
  [
    sheets,
    '(v, id.clone(), depth + 1)',
    '(v, None, depth + 1)',
    ['sheet-origin.matched-styles-nested'],
  ],
  [
    sheets,
    '(v, inherited.clone(), depth + 1)',
    '(v, None, depth + 1)',
    ['sheet-origin.matched-styles-nested'],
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
  [event, '.sheet_event(p)', '.sheet_event(&Value::Null)', ['sheet-origin.final-query']],
];

test('the origin-only rows distinguish each rule', { timeout: 900000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sheet-origin-mutants-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const parts = [
    ...globSync('*.json', { cwd: root }),
    'src',
    'schema',
    ...globSync('*-wasm', { cwd: root }),
    'test/integration',
    'Cargo.toml',
    'Cargo.lock',
    'rust-toolchain.toml',
  ];
  const eachRow = 'for row in v["rows"].as_array().unwrap() {';
  const check = 'assert_eq!(got, want, "{}", row["id"]);';
  const ids = [...new Set(mutants.flatMap(([, , , rows]) => rows))];
  const workers = Array.from({ length: Math.min(4, availableParallelism()) }, (_, i) => {
    const cwd = join(dir, 'w' + i);
    for (const part of parts) cpSync(join(root, part), join(cwd, part), { recursive: true });
    const harness = join(cwd, 'test/integration/engine.rs');
    const source = readFileSync(harness, 'utf8');
    assert.equal(source.split(eachRow).length, 2);
    assert.equal(source.split(check).length, 2);
    writeFileSync(
      harness,
      source
        .replace(
          eachRow,
          eachRow +
            'let id = row["id"].as_str().unwrap(); if !std::env::var("SHEET_ROWS").unwrap().split(\',\').any(|r| r == id) { continue; } println!("sheet-row-ran {id}");'
        )
        .replace(check, 'if got != want { println!("sheet-row-failed {id}"); }')
    );
    return cwd;
  });
  const run = (cwd, rows) =>
    new Promise((resolve, reject) => {
      const child = spawn(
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
          '--nocapture',
        ],
        {
          cwd,
          env: {
            ...process.env,
            CARGO_TARGET_DIR: join(cwd, 'target'),
            CARGO_PROFILE_DEV_DEBUG: '0',
            SHEET_ROWS: rows.join(','),
          },
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (status) => {
        const lines = (kind) =>
          new Set(
            [...stdout.matchAll(new RegExp(`^sheet-row-${kind} (\\S+)$`, 'gm'))].map((m) => m[1])
          );
        resolve({ status, ran: lines('ran'), failed: lines('failed'), output: stdout + stderr });
      });
    });
  const clean = async (cwd) => {
    const result = await run(cwd, ids);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual([...result.ran].sort(), [...ids].sort(), result.output);
    assert.deepEqual([...result.failed], [], result.output);
  };
  await clean(workers[0]);
  await Promise.all(workers.slice(1).map(clean));
  const queue = [...mutants];
  await Promise.all(
    workers.map(async (cwd) => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [path, from, to, rows] = next;
        const file = join(cwd, path);
        const source = readFileSync(file, 'utf8');
        assert.equal(source.split(from).length, 2, from);
        writeFileSync(file, source.replace(from, to));
        try {
          const mutated = await run(cwd, rows);
          assert.equal(mutated.status, 0, from + '\n' + mutated.output);
          for (const id of rows) {
            assert.ok(mutated.ran.has(id), from + ' ' + id + '\n' + mutated.output);
            assert.ok(mutated.failed.has(id), from + ' ' + id + '\n' + mutated.output);
          }
        } finally {
          writeFileSync(file, source);
        }
      }
    })
  );
});
