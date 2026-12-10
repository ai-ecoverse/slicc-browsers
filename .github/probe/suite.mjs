import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';

const shard = Number(process.env.SHARD);
const shards = Number(process.env.SHARDS);
const label = process.env.LABEL;
const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts.test;
const calls = script
  .split('; ')
  .filter((part) => part.startsWith('node --test '))
  .map((part) => {
    const words = part.replace(/ \|\| status=\$\?$/, '').split(' ');
    return {
      flags: words.filter((word) => word.startsWith('--test-')),
      files: words.filter((word) => word.endsWith('.test.mjs')),
    };
  });
let index = 0;
let status = 0;
mkdirSync('junit', { recursive: true });
for (const [n, call] of calls.entries()) {
  const files = call.files.filter(() => index++ % shards === shard);
  if (!files.length) continue;
  console.log(`PROBE-SUITE ${label} call ${n}: ${files.join(' ')}`);
  const run = spawnSync(
    process.execPath,
    [
      '--test',
      ...call.flags,
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=junit',
      `--test-reporter-destination=junit/${label}-${shard}-${n}.xml`,
      ...files,
    ],
    { stdio: 'inherit' }
  );
  if (run.status !== 0) status = run.status ?? 1;
}
process.exit(status);
