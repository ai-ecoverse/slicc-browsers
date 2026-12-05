import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addedLines,
  changePaths,
  comparisonBase,
  coverageOptions,
  guardDiff,
  verifyCases,
  verifyGuardCoverage,
} from '../../scripts/guard-coverage.mjs';

const root = process.cwd();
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

test('guard diff lines use the new source, ignoring removed and blank lines', () => {
  const source = 'first\n\nthird\nfourth\nfifth\n';
  const diff =
    '@@ -1 +1,3 @@\n-one\n+first\n+\n+third\n@@ -4,2 +4,0 @@\n-x\n-y\n@@ -8 +5 @@\n-a\n+fifth\n';
  assert.deepEqual([...addedLines(diff, source, 4)], [1, 3, 5]);
  assert.throws(() => addedLines('@@ -1 +9 @@\n-x\n+y\n', source, 1), /does not match/);
  assert.throws(() => addedLines('unparsed', source, 1), /incomplete guard source diff/);
  assert.throws(() => addedLines(diff, source, 5), /incomplete guard source diff/);
});
