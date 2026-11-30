import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const [mode, input = join(root, 'engine/engine.wasm'), dest = join(root, 'protected.mjs')] =
  process.argv.slice(2);
if (!['--write', '--check'].includes(mode)) throw new Error('expected --write or --check');
const wasm = resolve(input);
const output = resolve(dest);
const result = await build({
  absWorkingDir: root,
  entryPoints: ['engine/protected.mjs'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  keepNames: true,
  legalComments: 'none',
  loader: { '.wasm': 'binary' },
  inject: ['scripts/engine-utf8.mjs'],
  plugins: [
    {
      name: 'canonical-engine-bytes',
      setup(build) {
        build.onResolve({ filter: /^\.\/engine\/engine-wasm\.mjs$/ }, () => ({ path: wasm }));
      },
    },
  ],
});
const bytes = result.outputFiles[0].contents;
if (mode === '--write') writeFileSync(output, bytes);
else if (!readFileSync(output).equals(bytes)) throw new Error('protected.mjs is out of date');
