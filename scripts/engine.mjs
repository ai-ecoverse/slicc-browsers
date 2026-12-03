import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEngineJS, features } from './engine-js.mjs';

const cwd = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
let dir = join(cwd, 'engine');
if (args.length === 2 && args[0] === '--out-dir') {
  dir = args[1];
  mkdirSync(dir);
} else if (args.length || process.platform === 'darwin') {
  process.stderr.write(
    'Release wasm is built on Linux; use --out-dir <new-directory> for a scratch build.\n'
  );
  process.exit(1);
}
const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
const sysroot = run('rustc', ['--print', 'sysroot']);
const version = run('rustc', ['-vV']);
process.stdout.write(`${version}\n`);
const hash = version.match(/^commit-hash: ([0-9a-f]{40})$/m)[1];
const home = realpathSync(process.env.CARGO_HOME || join(homedir(), '.cargo'));
const target = 'wasm32-unknown-unknown';
const flags = [
  [cwd, '/checkout'],
  [home, '/cargo'],
  [sysroot, '/sysroot'],
  [join(sysroot, 'lib/rustlib/src/rust'), `/rustc/${hash}`],
].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
const { target_directory: out } = JSON.parse(
  run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'])
);
execFileSync(
  'cargo',
  [
    'build',
    '-j',
    '2',
    '--locked',
    '-p',
    'slicc-engine-wasm',
    '-p',
    'slicc-origin-wasm',
    '--target',
    target,
    '--release',
  ],
  {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  }
);
const slim = join(out, target, 'release', 'slicc-origin.wasm');
execFileSync(
  process.execPath,
  [
    join(cwd, 'node_modules/binaryen/bin/wasm-opt'),
    join(out, target, 'release', 'slicc_origin_wasm.wasm'),
    '-Oz',
    ...features,
    '-o',
    slim,
  ],
  { cwd, stdio: 'inherit' }
);
execFileSync(
  process.execPath,
  [
    join(cwd, 'scripts/startup-bundle.mjs'),
    slim,
    join(args.length ? dir : cwd, 'startup-bundle.json'),
  ],
  { cwd, stdio: 'inherit' }
);
const wasm = join(dir, 'engine.wasm');
execFileSync(
  process.execPath,
  [
    join(cwd, 'node_modules/binaryen/bin/wasm-opt'),
    join(out, target, 'release', 'slicc_engine_wasm.wasm'),
    '-Oz',
    ...features,
    '-o',
    wasm,
  ],
  { cwd, stdio: 'inherit' }
);
const bytes = readFileSync(wasm);
process.stdout.write(
  `engine.wasm: ${bytes.length} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex')}\n`
);
writeFileSync(
  join(dir, 'engine-wasm.mjs'),
  `const base64 =
  '${bytes.toString('base64')}';
export default Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
`
);
execFileSync(
  process.execPath,
  [
    join(cwd, 'scripts/protected-bundle.mjs'),
    '--write',
    wasm,
    join(args.length ? dir : cwd, 'protected.mjs'),
  ],
  { cwd, stdio: 'inherit' }
);
for (const { path, contents } of await buildEngineJS(wasm)) {
  const name = basename(path);
  writeFileSync(join(args.length || name === 'engine-js.mjs' ? dir : cwd, name), contents);
  process.stdout.write(`${name}: ${contents.length} bytes\n`);
}
