import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addedLines,
  changePaths,
  comparisonBase,
  coverageOptions,
  guardDiff,
  verifyCases,
  verifyGuardCoverage,
} from './guard-coverage.mjs';

const whole = (...names) => new Map(names.map((name) => [`test/integration/${name}.test.mjs`, []]));
const browserFree = whole(
  'guard-coverage',
  'guard-runner-record',
  'guard-exit-steps',
  'guard-forged',
  'guard-frame-read',
  'guard-raw-cdp',
  'guard-startup',
  'guard-context-lifecycle',
  'guard-kept-origins'
);
const hosted = whole(
  'validate',
  'guard-mixed-page',
  'guard-binding-capabilities',
  'guard-snapshot-settle',
  'guard-recovery-subscription',
  'guard-cookie-plant-jar-audit',
  'guard-control-premises',
  'guard-protected-worker',
  'guard-protected-parent-iframes'
);
const selected = new Map([
  [
    'test/integration/guard-sealed-attach.test.mjs',
    [
      'the before-commit replay rejects a forwarded raw tree and needs the ordered raw witness',
      'published route transcripts require raw receipts, ordinary delivery and withheld guarded events',
    ],
  ],
  [
    'test/integration/guard-explicit-attach.test.mjs',
    [
      'the explicit rows are gated on explicitAttach alone and never on auto-attach',
      ...['on', 'off'].flatMap((mode) =>
        ['hiding', 'redacting'].map(
          (how) =>
            `browserContexts ${mode}: a ${how} explicit guard passes both rows and nobody resumes a debugger`
        )
      ),
    ],
  ],
]);

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024 });
const read = (file) => readFileSync(file, 'utf8');
const sourcesOf = (contents) => {
  const script = JSON.parse(contents).scripts['test:unit:guard'];
  const sources = [...script.matchAll(/(?:^| )--test-coverage-include=(\S+)/g)].map((m) => m[1]);
  if (
    !sources.includes('guard-runner.mjs') ||
    sources.some((f) => !/^(?:[\w-]+\/)*[\w-]+\.mjs$/.test(f))
  )
    throw Error('invalid guard coverage source manifest');
  return sources;
};

function collect(dir, part, expected, sources) {
  const cases = join(dir, part + '.jsonl');
  const lcov = join(dir, part + '.lcov');
  const names = [...expected.values()].flat();
  execFileSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      '--no-warnings',
      '--test',
      '--test-concurrency=2',
      ...coverageOptions(sources, names),
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=lcov',
      '--test-reporter-destination=' + lcov,
      '--test-reporter=' + new URL('./guard-coverage.mjs', import.meta.url).href,
      '--test-reporter-destination=' + cases,
      ...expected.keys(),
    ],
    { stdio: 'inherit' }
  );
  verifyCases(process.cwd(), read(cases), expected);
  console.log(
    `guard coverage: ${part} verified ${expected.size} test files${names.length ? `, ${names.length} selected cases` : ''}`
  );
  return read(lcov);
}

function main(supplied) {
  const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_SHA, NODE_OPTIONS, C10_REFERENCE_RUNNER } =
    process.env;
  const header = git('cat-file', 'commit', 'HEAD').split('\n\n', 1)[0];
  const parents = [...header.matchAll(/^parent ([a-f0-9]{40})$/gm)].map((m) => m[1]);
  const base = comparisonBase(
    GITHUB_EVENT_NAME,
    supplied,
    GITHUB_SHA,
    git('rev-parse', 'HEAD').trim(),
    parents,
    GITHUB_ACTIONS !== 'true' || NODE_OPTIONS || C10_REFERENCE_RUNNER
  );
  if (base !== supplied)
    console.log(`guard coverage: using checkout parent ${base} rather than event base ${supplied}`);
  if (!hasCommit(base)) git('fetch', '--no-tags', 'origin', base);
  const current = sourcesOf(read('package.json'));
  const prior = sourcesOf(git('show', base + ':package.json'));
  const sources = new Set([...current, ...prior]);
  const { files, renames } = changePaths(
    git('diff', '--find-renames', '--name-status', '-z', base, 'HEAD'),
    prior,
    current
  );
  const tracked = new Set(
    git('ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...sources).split('\0')
  );
  const gate = [
    'lefthook.yml',
    'scripts/guard-coverage-ci.mjs',
    'scripts/guard-coverage.mjs',
    'test/integration/guard-coverage.test.mjs',
    ...browserFree.keys(),
    ...hosted.keys(),
    ...selected.keys(),
  ];
  const changed = guardDiff(prior, current, tracked, files, gate, (f) => {
    const from = renames.get(f);
    const diff = [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      from ? '--find-renames' : '--no-renames',
    ];
    const range = [base, 'HEAD', '--', ...(from ? [from] : []), f];
    const stat = /^(\d+)\t\d+\t[^\n]+\n$/.exec(git(...diff, '--numstat', ...range));
    if (!stat) throw Error(`unmeasurable guard diff: ${f}`);
    return addedLines(git(...diff, '-U0', ...range), read(f), Number(stat[1]));
  });
  if (!changed) {
    console.log('guard coverage: no guard diff');
    return;
  }
  const measured = new Set(current);
  const start = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'slicc-guard-coverage-'));
  try {
    git('diff', '--exit-code', 'HEAD', '--', ...sources);
    const reports = {};
    for (const [part, tests] of Object.entries({ browserFree, hosted, selected })) {
      console.log(`guard coverage: collecting ${part} on ${process.env.GITHUB_SHA}`);
      reports[part] = collect(dir, part, tests, measured);
    }
    git('diff', '--exit-code', 'HEAD', '--', ...sources);
    verifyGuardCoverage({ root: process.cwd(), sources: measured, changed, reports });
    console.log(
      `guard coverage: PASS ${base}..${process.env.GITHUB_SHA}, ${measured.size} guard sources, ${[...changed.values()].reduce((n, lines) => n + lines.size, 0)} changed lines, ${(Date.now() - start) / 1000}s`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function hasCommit(base) {
  try {
    git('cat-file', '-e', `${base}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv[2]);
