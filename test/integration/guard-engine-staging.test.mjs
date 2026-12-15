import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { artifacts, parkedEngine } from '../../scripts/guard-coverage-engine.mjs';
import { localTests } from '../../scripts/guard-coverage-suites.mjs';

function planned(deltas, data = {}, indexed = artifacts) {
  return parkedEngine((cmd, ...args) => {
    if (cmd === 'ls-files')
      return indexed.map((f) => `100644 ${'a'.repeat(40)} 0\t${f}\0`).join('');
    if (cmd === 'show') return data[args[0]] ?? assert.fail(args[0]);
    assert.equal(cmd, 'diff');
    assert.ok(args.includes('--cached') && args.includes('--raw') && args.includes('--no-renames'));
    const paths = deltas[args.at(-2)];
    if (typeof paths === 'string') return paths;
    return paths
      .map((f) => `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0${f}\0`)
      .join('');
  }, Object.keys(deltas));
}

test('a parked bundle must match one complete parent, with different inputs from that parent', () => {
  const input = 'schema/engine-vectors.schema.json';
  assert.equal(planned({ HEAD: artifacts, MAIN: [input] }), true);
  assert.equal(planned({ HEAD: [input], MAIN: artifacts }), true);
  assert.equal(planned({ HEAD: [input], MAIN: [] }), false);
  assert.equal(
    planned({ HEAD: [artifacts[0], input], MAIN: [...artifacts.slice(1), input] }),
    false
  );
  assert.equal(planned({ HEAD: [input] }, {}, artifacts.slice(1)), false);
  assert.equal(
    planned({ HEAD: `:100644 100755 ${'b'.repeat(40)} ${'b'.repeat(40)} M\0${input}\0` }),
    false
  );
  assert.throws(() => planned({ HEAD: 'truncated' }), /incomplete staged engine diff/);
  assert.throws(() => planned({ HEAD: `unmerged\0${input}\0` }), /invalid staged engine diff/);
  assert.equal(
    planned({
      HEAD: ['test/integration/guard-forged.test.mjs', 'src/guard.rs', 'guard-vectors.json'],
    }),
    false
  );
});

test('schema changes outside the engine decision vectors keep guard-module checks active', () => {
  for (const name of [
    'catalog',
    'browsers',
    'corpus',
    'protected',
    'guard-vectors',
    'debugger-stage1',
  ]) {
    const schema = 'schema/' + name + '.schema.json';
    assert.equal(planned({ HEAD: ['command-scope.mjs', schema] }), false, schema);
  }
});

test('engine build inputs include the staged Rust modules, bundlers and only relevant npm changes', () => {
  const modules = {
    ':src/engine/mod.rs': 'mod scope;\nmod settlement;\npub mod source_evidence;\n',
  };
  for (const f of [
    'src/engine/scope.rs',
    'src/engine/source_evidence.rs',
    'src/origin_policy.rs',
    'src/engine/event.table',
    'origin-wasm/src/lib.rs',
    'engine-wasm/Cargo.toml',
    'engine-vectors.json',
    'catalog.json',
    'Cargo.lock',
    'rust-toolchain.toml',
    'engine/runtime.mjs',
    'scripts/startup-gate.txt',
    'scripts/origin-idna.mjs',
  ])
    assert.equal(planned({ HEAD: [f] }, modules), true, f);
  assert.equal(planned({ HEAD: ['src/engine/unused.rs'] }, modules), false);
  for (const [file, field, name, other] of [
    ['package.json', 'devDependencies', 'esbuild', 'lefthook'],
    ['package-lock.json', 'packages', 'node_modules/binaryen', 'node_modules/lefthook'],
  ]) {
    const pkg = (version) => (field === 'packages' ? { version } : version);
    const prior = JSON.stringify({ [field]: { [name]: pkg('1') } });
    const check = (k) =>
      planned(
        { HEAD: [file] },
        {
          ['HEAD:' + file]: prior,
          [':' + file]: JSON.stringify({ [field]: { [name]: pkg('1'), [k]: pkg('2') } }),
        }
      );
    assert.equal(check(other), false);
    assert.equal(check(name), true);
  }
});

test('the staged guard command defers source-only changes, not red tests, uncovered lines or artifact edits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-staged-engine-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'repo');
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'PATHEXT', 'TMP', 'TEMP', 'TMPDIR']
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]])
  );
  const options = { cwd, env, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' };
  const git = (...args) => execFileSync('git', args, options).trim();
  const write = (file, text) => {
    const name = join(cwd, file);
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, text);
  };
  git('init', '--quiet');
  for (const part of ['', '-engine', '-local', '-suites']) {
    const name = `scripts/guard-coverage${part}.mjs`;
    write(name, readFileSync(new URL('../../' + name, import.meta.url)));
  }
  const local = [
    'classifier',
    'classifier-rules',
    'command-scope',
    'context-lifecycle',
    'guard-driver',
    'startup',
  ];
  const args = ['guard-runner', ...local].map((name) => `--test-coverage-include=${name}.mjs`);
  write(
    'package.json',
    JSON.stringify({
      scripts: { 'test:unit:guard': ['node scripts/guard-coverage-local.mjs', ...args].join(' ') },
    })
  );
  for (const file of artifacts) write(file, 'baseline\n');
  write('engine-vectors.json', '[]\n');
  write('schema/guard-vectors.schema.json', '{}\n');
  for (const m of local) write(m + '.mjs', 'export const value = () => 1;\n');
  for (const f of localTests.keys())
    write(
      f,
      `import assert from 'node:assert/strict';\nimport {test} from 'node:test';\n${local.map((name, i) => `import {value as n${i}} from '../../${name}.mjs';`).join('\n')}\ntest('arithmetic', () => assert.equal(${local.map((_, i) => `n${i}()`).join('+')}, 6));\n`
    );
  git('add', '--all');
  const fixtureGit = (...args) =>
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args);
  const commit = (...parents) =>
    fixtureGit(
      'commit-tree',
      git('write-tree'),
      ...parents.flatMap((p) => ['-p', p]),
      '-m',
      'arithmetic fixture'
    );
  const base = commit();
  git('update-ref', 'HEAD', base);
  const stage = (f, text) => {
    write(f, text);
    git('add', '--', f);
  };
  const check = (code, expected) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/guard-coverage-local.mjs', ...args],
      options
    );
    assert.ifError(result.error);
    const out = result.stdout + result.stderr;
    assert.equal(result.status, code, out);
    assert.match(out, expected);
    if (code === 0) assert.doesNotMatch(out, /test files|staged index/);
  };
  stage('classifier.mjs', 'export const value = () => 2;\n');
  check(1, /7 !== 6/);
  stage(
    'classifier.mjs',
    'export const value = () => 1;\nexport function unused() {\n  return 2;\n}\n'
  );
  stage('schema/guard-vectors.schema.json', '{"type":"object"}\n');
  write('engine-vectors.json', '[1]\n');
  check(1, /uncovered guard lines: .*classifier\.mjs:3/);
  stage('schema/guard-vectors.schema.json', '{}\n');
  git('add', '--', 'engine-vectors.json');
  check(0, /^deferred to CI: engine bytes are stale in this commit\s*$/);
  stage(artifacts[0], 'updated\n');
  check(1, /uncovered guard lines: .*classifier\.mjs:3/);
  for (const file of artifacts.slice(1)) stage(file, 'updated\n');
  check(1, /uncovered guard lines: .*classifier\.mjs:3/);
  stage('engine-vectors.json', '[]\n');
  check(1, /uncovered guard lines: .*classifier\.mjs:3/);
  stage('classifier.mjs', 'export const value = () => 1;\n');
  const donor = commit(base);
  for (const file of artifacts) stage(file, 'baseline\n');
  stage('engine-vectors.json', '[2]\n');
  git('update-ref', 'HEAD', commit(base));
  fixtureGit('merge', '--no-ff', '--no-commit', donor);
  check(0, /^deferred to CI: engine bytes are stale in this commit\s*$/);
});
