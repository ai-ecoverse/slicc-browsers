import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addedLines, commonAddedLines, verifyLocalCoverage } from './guard-coverage.mjs';
import { parkedEngine } from './guard-coverage-engine.mjs';
import { collect, localTests, sourcesOf } from './guard-coverage-suites.mjs';

const local = new Set([
  'classifier.mjs',
  'classifier-rules.mjs',
  'command-scope.mjs',
  'context-lifecycle.mjs',
  'guard-driver.mjs',
  'startup.mjs',
]);
const rawGit = (...args) =>
  execFileSync('git', args, { timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 });
const git = (...args) => rawGit(...args).toString('utf8');
const changes = [
  'diff',
  '--cached',
  '--no-renames',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
];
const read = (file) => readFileSync(file, 'utf8');

export function stagedLines(run, parents, file, source) {
  return commonAddedLines(
    parents.map((parent) => {
      const range = [parent, '--', file];
      const stat = run(...changes, '--numstat', ...range);
      if (!stat) return new Set();
      const fields = /^(\d+)\t\d+\t[^\n]+\n$/.exec(stat);
      if (!fields) throw Error(`unmeasurable staged guard source: ${file}`);
      return addedLines(run(...changes, '-U0', ...range), source, Number(fields[1]));
    })
  );
}

function indexDigest() {
  return createHash('sha256')
    .update(rawGit('ls-files', '--stage', '-z'))
    .digest('hex');
}

async function main(args) {
  if (
    process.env.NODE_OPTIONS ||
    process.env.C10_REFERENCE_RUNNER ||
    [...localTests.values()].some((names) => names.length)
  )
    throw Error('expected unfiltered local guard tests without overrides');
  const index = indexDigest();
  const all = sourcesOf(git('show', ':package.json'));
  if (
    args.length !== all.length ||
    args.some((arg, i) => arg !== '--test-coverage-include=' + all[i]) ||
    [...local].some((file) => !all.includes(file))
  )
    throw Error('invalid local guard source manifest');
  git(
    'diff',
    '--quiet',
    '--no-ext-diff',
    '--',
    'package.json',
    'lefthook.yml',
    'scripts/guard-coverage*.mjs'
  );
  const merge = git('rev-parse', '--git-path', 'MERGE_HEAD').trim();
  const others = existsSync(merge) ? read(merge).trim().split('\n') : [];
  if (others.some((sha) => !/^[a-f0-9]{40}$/.test(sha))) throw Error('invalid merge parent');
  const parents = ['HEAD', ...others];
  if (parkedEngine(git, parents)) {
    if (indexDigest() !== index) throw Error('guard test index changed');
    console.log('deferred to CI: engine bytes are stale in this commit');
    return;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slicc-guard-local-')));
  const controller = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = () => controller.abort();
  for (const signal of signals) process.on(signal, stop);
  try {
    const cwd = join(dir, 'tree');
    mkdirSync(cwd);
    git('checkout-index', '--all', '--prefix=' + cwd + '/');
    symlinkSync(realpathSync('node_modules'), join(cwd, 'node_modules'), 'junction');
    const changed = new Map(
      [...local].map((file) => [file, stagedLines(git, parents, file, read(join(cwd, file)))])
    );
    const report = await collect(dir, 'browserFree', localTests, local, {
      cwd,
      signal: controller.signal,
    });
    if (controller.signal.aborted || indexDigest() !== index)
      throw Error('guard run interrupted or index changed');
    verifyLocalCoverage(cwd, local, changed, report);
    console.log(
      `guard coverage: staged index ${index}, ${local.size} local modules; CI must verify the complete guard diff`
    );
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2));
