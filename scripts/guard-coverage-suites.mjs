import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coverageOptions, verifyCases } from './guard-coverage.mjs';

export const whole = (...names) =>
  new Map(names.map((name) => [`test/integration/${name}.test.mjs`, []]));
export const localTests = whole(
  'guard-coverage',
  'guard-runner-record',
  'guard-exit-steps',
  'guard-forged',
  'guard-raw-cdp',
  'guard-startup',
  'guard-context-lifecycle',
  'guard-kept-origins'
);
export const browserFree = new Map([...localTests, ...whole('guard-frame-read')]);

const read = (file) => readFileSync(file, 'utf8');
export const sourcesOf = (contents) => {
  const script = JSON.parse(contents).scripts['test:unit:guard'];
  const sources = [...script.matchAll(/(?:^| )--test-coverage-include=(\S+)/g)].map((m) => m[1]);
  if (
    !sources.includes('guard-runner.mjs') ||
    sources.some((f) => !/^(?:[\w-]+\/)*[\w-]+\.mjs$/.test(f))
  )
    throw Error('invalid guard coverage source manifest');
  return sources;
};

export function suiteLimits(local) {
  return local
    ? {
        args: [
          '--test-concurrency=1',
          '--test-timeout=60000',
          '--test-force-exit',
          '--test-isolation=none',
        ],
        options: { timeout: 180000, killSignal: 'SIGKILL' },
      }
    : { args: ['--test-concurrency=2'], options: {} };
}

function bounded(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, options);
    let failure;
    child.on('error', (error) => {
      failure = error;
    });
    child.once('close', (code, signal) => {
      if (failure || code !== 0 || options.signal.aborted)
        reject(failure ?? Error('local guard tests ended: ' + (signal ?? code)));
      else resolve();
    });
  });
}

export async function collect(dir, part, expected, sources, local) {
  const cwd = local?.cwd ?? process.cwd();
  const limits = suiteLimits(Boolean(local));
  const cases = join(dir, part + '.jsonl');
  const lcov = join(dir, part + '.lcov');
  const names = [...expected.values()].flat();
  const args = [
    '--experimental-vm-modules',
    '--no-warnings',
    '--test',
    ...limits.args,
    ...coverageOptions(sources, names),
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    '--test-reporter-destination=' + lcov,
    '--test-reporter=' + pathToFileURL(join(cwd, 'scripts/guard-coverage.mjs')).href,
    '--test-reporter-destination=' + cases,
    ...expected.keys(),
  ];
  const options = { cwd, stdio: 'inherit', ...limits.options };
  if (local) await bounded(args, { ...options, signal: local.signal });
  else execFileSync(process.execPath, args, options);
  verifyCases(cwd, read(cases), expected);
  console.log(
    `guard coverage: ${part} verified ${expected.size} test files${names.length ? `, ${names.length} selected cases` : ''}`
  );
  return read(lcov);
}
