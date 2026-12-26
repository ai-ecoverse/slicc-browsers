import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addedLines,
  changePaths,
  comparisonBase,
  guardDiff,
  verifyGuardCoverage,
} from './guard-coverage.mjs';
import {
  browserFree,
  checkRootModules,
  collect,
  sourcesOf,
  whole,
} from './guard-coverage-suites.mjs';

const hosted = whole(
  'validate',
  'guard-mixed-page',
  'guard-coverage-redirect',
  'guard-binding-capabilities',
  'guard-touched-tab',
  'guard-snapshot-settle',
  'guard-recovery-subscription',
  'guard-cookie-plant-jar-audit',
  'guard-control-premises',
  'guard-protected-worker',
  'guard-protected-parent-iframes',
  'guard-sign-in-hold',
  'guard-sign-in-hold-opener-commit',
  'guard-close-protected-shapes',
  'guard-sign-in-marker',
  'guard-redirect-carrier',
  'guard-redirect-session-end',
  'guard-history-lock-back',
  'guard-extension-frame-cast',
  'guard-extension-frame-attach',
  'guard-world-paint',
  'guard-extension-frame-mouse',
  'guard-extension-frame-key',
  'guard-extension-frame-click',
  'guard-document-events',
  'guard-browser-ui',
  'guard-unparseable-wipe',
  'guard-sealed-child',
  'guard-pre-beacon-seal',
  'guard-baseline-prerender',
  'guard-unsent-reference',
  'guard-popup-child',
  'guard-control-events',
  'engine',
  'seven-corpus'
);
const selected = new Map([
  [
    'test/integration/guard-error-page-events.test.mjs',
    [
      ...[
        'the seed check',
        'the commit check, once per method',
        'the commit and reload checks',
        'the history seed check',
      ].map((name) => `a leak names only its methods at ${name}`),
      'a console leak only on the second seal fails the sticky row',
    ],
  ],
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
  [
    'test/integration/guard-redirect-secret.test.mjs',
    [
      'nested protected URL redaction retains embedded headers and removes query and fragment secrets',
    ],
  ],
]);

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024 });
const read = (file) => readFileSync(file, 'utf8');
async function main(supplied) {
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
  checkRootModules(git('ls-tree', '--name-only', '-z', 'HEAD').split('\0'), current);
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
    'scripts/guard-coverage-engine.mjs',
    'scripts/guard-coverage-suites.mjs',
    'scripts/guard-coverage-local.mjs',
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
      reports[part] = await collect(dir, part, tests, measured);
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
  await main(process.argv[2]);
