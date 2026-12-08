import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  addedLines,
  changePaths,
  commonAddedLines,
  comparisonBase,
  coverageOptions,
  guardDiff,
  verifyCases,
  verifyGuardCoverage,
  verifyLocalCoverage,
} from '../../scripts/guard-coverage.mjs';
import { artifacts } from '../../scripts/guard-coverage-engine.mjs';
import { stagedLines } from '../../scripts/guard-coverage-local.mjs';
import {
  checkRootModules,
  browserFree as ciTests,
  generated,
  localTests,
  sourcesOf,
  suiteLimits,
} from '../../scripts/guard-coverage-suites.mjs';

const root = process.cwd();
const repo = new URL('../../', import.meta.url);
const file = 'guard-driver.mjs';
const sources = new Set([file, 'guard-runner.mjs']);
const changed = new Map([[file, new Set([2, 3])]]);
const lcov = (name, counts) =>
  `SF:${name}\n${counts.map(([n, hits]) => `DA:${n},${hits}`).join('\n')}\nend_of_record\n`;
const browserFree = lcov(file, [
  [2, 1],
  [3, 0],
]);
const hosted = lcov(file, [
  [2, 0],
  [3, 1],
]);
const verify = (reports, delta = changed) =>
  verifyGuardCoverage({
    root,
    reports: { selected: lcov('guard-runner.mjs', [[1, 1]]), ...reports },
    sources,
    changed: delta,
  });

test('guard coverage selects changed guard sources and gate changes, not unrelated changes', () => {
  const tracked = new Set(['a.mjs', 'b.mjs']);
  const plan = (before, after, files) =>
    guardDiff(before, after, tracked, files, ['gate.mjs'], (f) => new Set([f === 'a.mjs' ? 1 : 2]));
  assert.equal(plan(['a.mjs'], ['a.mjs'], ['other.mjs']), null);
  assert.deepEqual(plan(['a.mjs'], ['a.mjs'], ['gate.mjs']), new Map());
  assert.deepEqual(
    [...plan(['a.mjs'], ['a.mjs', 'b.mjs'], ['a.mjs', 'b.mjs'])],
    [
      ['a.mjs', new Set([1])],
      ['b.mjs', new Set([2])],
    ]
  );
  assert.throws(() => plan(['a.mjs', 'b.mjs'], ['b.mjs'], []), /removed from coverage/);
  assert.throws(() => plan(['a.mjs'], ['a.mjs', 'absent.mjs'], []), /missing guard source/);
});

test('combined guard coverage credits a changed line from either suite, once per source', () => {
  assert.doesNotThrow(() => verify({ browserFree, hosted }));
  for (const absent of [
    undefined,
    '',
    'SF:guard-driver.mjs\nDA:2,1\n',
    'SF:guard-driver.mjs\nDA:2,1\nbrokenend_of_record',
  ]) {
    assert.throws(() => verify({ browserFree, hosted: absent }), /hosted guard coverage/);
    assert.throws(() => verify({ browserFree: absent, hosted }), /browserFree guard coverage/);
  }
  assert.throws(() => verify({ browserFree, hosted: browserFree }), /guard-driver\.mjs:3/);
  assert.throws(() => verify({ browserFree: hosted, hosted }), /guard-driver\.mjs:2/);
  assert.throws(
    () => verify({ browserFree, hosted, selected: undefined }),
    /selected guard coverage/
  );
});

test('an unrelated, unmeasured or partially reported changed module cannot pass', () => {
  const other = lcov('guard-runner.mjs', [[2, 3]]);
  assert.throws(
    () => verify({ browserFree: other, hosted: other }),
    /missing or unexercised guard source/
  );
  assert.throws(
    () => verify({ browserFree: other, hosted: other }, new Map()),
    /missing or unexercised guard source/
  );
  assert.throws(
    () => verify({ browserFree, hosted: lcov('test-helper.mjs', [[3, 1]]) }),
    /did not exercise/
  );
  assert.throws(
    () => verify({ browserFree, hosted }, new Map([[file, new Set([4])]])),
    /guard-driver\.mjs:4/
  );
});

test('PR coverage uses the tested merge parent; invalid bases and checkout overrides fail', () => {
  const eventBase = 'a'.repeat(40),
    base = 'b'.repeat(40),
    head = 'c'.repeat(40),
    pr = 'd'.repeat(40);
  const pick = (event, supplied, checkout = head, parents = [base, pr], override = false) =>
    comparisonBase(event, supplied, head, checkout, parents, override);
  assert.equal(pick('pull_request', eventBase), base);
  assert.equal(pick('merge_group', eventBase), eventBase);
  assert.equal(pick('push', base), base);
  for (const args of [
    ['pull_request', head],
    ['push', 'bad'],
    ['push', base, pr],
    ['pull_request', base, head, []],
    ['push', base, head, [], true],
    ['other', base],
  ])
    assert.throws(() => pick(...args));
});

test('a measured source can be renamed but not moved outside the coverage manifest', () => {
  const status = ['R100', file, 'renamed.mjs', 'M', 'other', ''].join('\0');
  assert.deepEqual(changePaths(status, [file], ['renamed.mjs']), {
    files: [file, 'renamed.mjs', 'other'],
    renames: new Map([['renamed.mjs', file]]),
  });
  assert.throws(() => changePaths(status, [file], []), /unmeasured renamed/);
  assert.throws(() => changePaths('M\0truncated', [], []), /incomplete git status/);
});

test('test-module directories do not exclude the measured emulator and case names are literal', () => {
  const emulator = 'test/integration/mixed-page-emulator.mjs';
  const options = coverageOptions([emulator], ['a.b', 'x(y)']);
  assert.ok(options.includes('--test-coverage-include=' + emulator));
  assert.deepEqual(
    options.filter((s) => s.startsWith('--test-coverage-exclude')),
    ['--test-coverage-exclude=**/*.test.mjs']
  );
  const pattern = new RegExp(
    options.find((s) => s.startsWith('--test-name-pattern=')).split('=')[1]
  );
  assert.ok(pattern.test('a.b') && pattern.test('x(y)'));
  assert.ok(!pattern.test('axb') && !pattern.test('xy') && !pattern.test('x(y) extra'));
  assert.ok(!coverageOptions([emulator], []).some((s) => s.startsWith('--test-name-pattern')));
});

test('a selected assertion must pass in the right host, once, not just load or skip', () => {
  const files = new Map([
    ['a.test.mjs', ['x', 'y']],
    ['b.test.mjs', ['z']],
  ]);
  const entry = (file, name, status = 'pass', suite = false) =>
    JSON.stringify({ file, name, status, suite });
  const x = entry('a.test.mjs', 'x');
  const y = entry('a.test.mjs', 'y');
  const z = entry('b.test.mjs', 'z');
  const check = (...rows) => verifyCases(root, rows.join('\n'), files);
  assert.doesNotThrow(() => check(x, y, z, entry('a.test.mjs', 'not selected', 'skip')));
  for (const wrong of [
    [],
    [x, z],
    [x, y, y, z],
    [x, y, entry('a.test.mjs', 'z')],
    [x, y, entry('b.test.mjs', 'z', 'skip')],
    [x, y, entry('b.test.mjs', 'z', 'todo')],
    [x, y, entry('b.test.mjs', 'z', 'fail')],
    [x, y, entry('b.test.mjs', 'z', 'pass', true)],
  ])
    assert.throws(() => check(...wrong));
  assert.throws(
    () => verifyCases(root, entry('a.test.mjs', 'a.test.mjs'), new Map([['a.test.mjs', []]])),
    /no passing tests/
  );
});

test('local coverage has its own required report and does not credit a hosted-only line', () => {
  const local = new Set([file]);
  assert.throws(
    () => verifyLocalCoverage(root, local, changed, undefined),
    /browserFree guard coverage/
  );
  assert.throws(
    () => verifyLocalCoverage(root, local, changed, browserFree),
    /guard-driver\.mjs:3/
  );
  assert.doesNotThrow(() =>
    verifyLocalCoverage(root, local, new Map([[file, new Set([2])]]), browserFree)
  );
  assert.throws(
    () => verifyLocalCoverage(root, sources, new Map(), browserFree),
    /missing or unexercised/
  );
});

test('local guard collection has hard limits without changing CI test arguments', () => {
  assert.deepEqual(suiteLimits(false), { args: ['--test-concurrency=2'], options: {} });
  assert.deepEqual(suiteLimits(true), {
    args: [
      '--test-concurrency=1',
      '--test-timeout=60000',
      '--test-force-exit',
      '--test-isolation=none',
    ],
    options: { timeout: 180000, killSignal: 'SIGKILL' },
  });
});

test('the normal guard entry runs only explicit unfiltered in-memory test files locally', () => {
  const pkg = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  const sources = sourcesOf(pkg);
  assert.equal(
    JSON.parse(pkg).scripts['test:unit:guard'],
    [
      'node scripts/guard-coverage-local.mjs',
      ...sources.map((f) => '--test-coverage-include=' + f),
    ].join(' ')
  );
  const path = (name) => 'test/integration/guard-' + name + '.test.mjs';
  const names = [
    'coverage',
    'runner-record',
    'exit-steps',
    'forged',
    'raw-cdp',
    'startup',
    'context-lifecycle',
    'kept-origins',
  ];
  assert.deepEqual(
    [...localTests],
    names.map((name) => [path(name), []])
  );
  assert.deepEqual([...ciTests], [...localTests, [path('frame-read'), []]]);
});

test('every root module is a measured guard source or a listed generated file', () => {
  const sources = sourcesOf(readFileSync(new URL('package.json', repo), 'utf8'));
  const files = readdirSync(repo, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  assert.ok(files.includes('guard-runner.mjs') && files.includes('sign-in-hold.mjs'));
  assert.doesNotThrow(() =>
    checkRootModules([...files, 'scripts/new.mjs', 'test/integration/new.mjs'], sources)
  );
  for (const name of ['new-module.mjs', 'new-module.js', 'new-module.cjs'])
    assert.throws(
      () => checkRootModules([...files, name], sources),
      new RegExp(`neither measured nor generated: ${name.replace('.', '\\.')}$`)
    );
  assert.throws(
    () =>
      checkRootModules(
        files,
        sources.filter((f) => f !== 'sign-in-hold.mjs')
      ),
    /neither measured nor generated: sign-in-hold\.mjs$/
  );
  for (const file of generated.keys()) {
    assert.throws(
      () =>
        checkRootModules(
          files.filter((f) => f !== file),
          sources
        ),
      /invalid generated root module/
    );
    assert.throws(
      () => checkRootModules(files, [...sources, file]),
      /invalid generated root module/
    );
  }
});

test('generated root modules match their generator or the engine outputs lint rebuilds', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-generated-roots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(new URL('scripts/sealed-events.mjs', repo), join(dir, 'scripts/sealed-events.mjs'));
  copyFileSync(new URL('catalog.json', repo), join(dir, 'catalog.json'));
  const result = spawnSync(process.execPath, [join(dir, 'scripts/sealed-events.mjs')], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
  assert.equal(result.status, 0, result.stderr);
  const text = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const lint = JSON.parse(text(new URL('package.json', repo))).scripts.lint;
  const rebuilt = /artifacts='([^']+)'/.exec(lint)[1].split(' ');
  const owned = [...generated].filter(([, by]) => by === 'scripts/sealed-events.mjs');
  assert.deepEqual(
    readdirSync(dir)
      .filter((f) => f.endsWith('.mjs'))
      .sort(),
    owned.map(([file]) => file).sort()
  );
  for (const [file] of owned) assert.equal(text(new URL(file, repo)), text(join(dir, file)), file);
  for (const [file, by] of generated) {
    if (by === 'scripts/sealed-events.mjs') continue;
    assert.equal(by, 'npm run engine', file);
    assert.ok(artifacts.includes(file) && rebuilt.includes(file), file);
  }
});

test('local staged lines require complete indexed hunks and numstat against each parent', () => {
  const source = 'left\nright\nnew\n';
  const staged =
    (numbers, additions = 2) =>
    (...args) => {
      assert.ok(args.includes('--cached'));
      assert.deepEqual(args.slice(-2), ['--', file]);
      const parent = args.at(-3);
      if (args.includes('--numstat')) return additions + '\t0\t' + file + '\n';
      assert.ok(args.includes('-U0'));
      return numbers[parent].map((n) => '@@ -0,0 +' + n + ' @@\n+x\n').join('');
    };
  const nums = { HEAD: [1, 3], MAIN: [2, 3] };
  assert.deepEqual([...stagedLines(staged(nums), ['HEAD', 'MAIN'], file, source)], [3]);
  assert.deepEqual([...stagedLines(staged(nums), ['HEAD'], file, source)], [1, 3]);
  assert.deepEqual([...stagedLines(() => '', ['HEAD'], file, source)], []);
  assert.throws(() => stagedLines(staged(nums, 3), ['HEAD'], file, source), /incomplete/);
  assert.throws(() => stagedLines(() => '-\t-\tx\n', ['HEAD'], file, source), /unmeasurable/);
});

test('local merge coverage counts a new resolution line but not a whole incoming parent', () => {
  const left = new Set([2, 4]);
  const right = new Set([3, 4]);
  assert.deepEqual([...commonAddedLines([left])], [2, 4]);
  assert.deepEqual([...commonAddedLines([left, right])], [4]);
  assert.deepEqual([...commonAddedLines([left, new Set()])], []);
  assert.throws(() => commonAddedLines([]), /missing staged guard diff/);
});

test('guard diff lines use the new source, ignoring removed and blank lines', () => {
  const source = 'first\n\nthird\nfourth\nfifth\n';
  const diff =
    '@@ -1 +1,3 @@\n-one\n+first\n+\n+third\n@@ -4,2 +4,0 @@\n-x\n-y\n@@ -8 +5 @@\n-a\n+fifth\n';
  assert.deepEqual([...addedLines(diff, source, 4)], [1, 3, 5]);
  assert.throws(() => addedLines('@@ -1 +9 @@\n-x\n+y\n', source, 1), /does not match/);
  assert.throws(() => addedLines('unparsed', source, 1), /incomplete guard source diff/);
  assert.throws(() => addedLines(diff, source, 5), /incomplete guard source diff/);
});
