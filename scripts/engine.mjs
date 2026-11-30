import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const run = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
const sysroot = run('rustc', ['--print', 'sysroot']);
const hash = run('rustc', ['-vV']).match(/^commit-hash: ([0-9a-f]{40})$/m)[1];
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
  ['build', '-j', '2', '--locked', '-p', 'slicc-engine-wasm', '--target', target, '--release'],
  {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  }
);
const bytes = readFileSync(join(out, target, 'release', 'slicc_engine_wasm.wasm'));
const dir = join(cwd, 'engine');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'engine.wasm'), bytes);
writeFileSync(
  join(dir, 'engine-wasm.mjs'),
  `const base64 =
  '${bytes.toString('base64')}';
export default Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
`
);
